import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  captureAcceptancePreview, previewAction, previewAvailable, previewLocation, removePreview, startPreviewCleanup,
} from "../src/integrations/acceptancePreview.js";
import { readAsset } from "../src/integrations/acceptancePreviewStore.js";

const roots: string[] = [];
function fixture(html = "<button>Fixture</button>") {
  const root = mkdtempSync(join(tmpdir(), "worker-preview-test-"));
  roots.push(root);
  const cwd = join(root, "project");
  const dist = join(cwd, "out/dist");
  const storage = join(root, "storage");
  mkdirSync(dist, { recursive: true });
  mkdirSync(storage, { mode: 0o755 });
  vi.stubEnv("WORKER_PREVIEW_ROOT", storage);
  writeFileSync(join(dist, "index.html"), html);
  return { root, cwd, dist, storage, capture: () => captureAcceptancePreview(cwd, "out/dist", "/checkout") };
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("persists only public static files in a private directory outside the disposable checkout", async () => {
  const { dist, cwd, capture } = fixture();
  for (const name of [".env", ".env.json", "auth.json", "credentials.json", "secrets.js", "app.js.map", "data.db"]) {
    writeFileSync(join(dist, name), "private");
  }
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "assets/app.js"), "public");
  symlinkSync(join(dist, "assets"), join(dist, "alias"));
  symlinkSync(join(dist, ".env"), join(dist, "linked.json"));
  const artifact = await capture();
  expect(Object.keys(artifact).sort()).toEqual(["expiresAt", "id", "path"]);
  expect(Date.parse(artifact.expiresAt)).toBeGreaterThan(Date.now());
  rmSync(cwd, { recursive: true });
  expect(await previewAvailable(artifact)).toBe(true);
  const location = await previewLocation(artifact);
  const copy = join(location.cwd, location.dir);
  expect(location.path).toBe("/checkout");
  expect(statSync(copy).mode & 0o777).toBe(0o700);
  expect(readdirSync(copy).sort()).toEqual(["assets", "index.html"]);
  expect(readFileSync(join(copy, "assets/app.js"), "utf8")).toBe("public");
  expect((await readAsset(artifact, "/assets/app.js", false)).body.toString()).toBe("public");
  await expect(readAsset(artifact, "/%2e%2e/metadata.json", false)).rejects.toThrow();
  for (const change of [{ id: "../" }, { path: "/admin" }, { expiresAt: new Date(0).toISOString() },
    { expiresAt: new Date(Date.now() + 2 * 86400_000).toISOString() }]) {
    expect(await previewAvailable({ ...artifact, ...change })).toBe(false);
  }
  await expect(removePreview({ ...artifact, id: ".." })).rejects.toThrow();
  expect(await previewAvailable(artifact)).toBe(true);
  await removePreview(artifact);
  expect(await previewAvailable(artifact)).toBe(false);
  expect(existsSync(location.cwd)).toBe(false);
  await removePreview(artifact);
});

it("fails closed on symlinked roots, escaped build paths and external routes", async () => {
  const { cwd, storage, dist, capture } = fixture();
  symlinkSync(dist, join(cwd, "link"));
  for (const dir of ["link", "../project/out/dist", "/tmp", ".", ".git", "out//dist"]) {
    await expect(captureAcceptancePreview(cwd, dir, "/")).rejects.toThrow();
  }
  for (const route of ["https://example.test", "//host", "/../file", "/a?token=test", "/%2E%2E/"]) {
    await expect(captureAcceptancePreview(cwd, "out/dist", route)).rejects.toThrow();
  }
  vi.stubEnv("WORKER_PREVIEW_ROOT", cwd);
  await expect(capture()).rejects.toThrow();
  vi.stubEnv("WORKER_PREVIEW_ROOT", join(cwd, "cache"));
  await expect(capture()).rejects.toThrow();
  expect(existsSync(join(cwd, "cache"))).toBe(false);
  const alias = join(storage, "..", "alias");
  symlinkSync(storage, alias);
  vi.stubEnv("WORKER_PREVIEW_ROOT", alias);
  await expect(capture()).rejects.toThrow();
});

it("does not copy hard links, oversized blobs or recognisable credentials, and removes failed copies", async () => {
  const { cwd, dist, storage, capture } = fixture();
  const file = join(dist, "other.js");
  writeFileSync(join(cwd, ".env"), "private");
  linkSync(join(cwd, ".env"), file);
  await expect(capture()).rejects.toThrow();
  rmSync(file);
  writeFileSync(file, "");
  truncateSync(file, 16 * 1024 * 1024 + 1);
  await expect(capture()).rejects.toThrow();
  writeFileSync(file, 'const API_KEY = "hidden-credential"');
  await expect(capture()).rejects.toThrow("Static preview unavailable");
  expect(readdirSync(join(storage, readdirSync(storage)[0]!))).toEqual([]);
});

it("checks stored links and reclaims expired builds after restart", async () => {
  const { cwd, capture } = fixture();
  const artifact = await capture();
  const { cwd: build, dir } = await previewLocation(artifact);
  const file = join(build, dir, "index.html");
  linkSync(file, join(cwd, "linked.html"));
  expect(await previewAvailable(artifact)).toBe(false);
  await expect(readAsset(artifact, "/", true)).rejects.toThrow();
  rmSync(file);
  symlinkSync(join(cwd, "linked.html"), file);
  expect(await previewAvailable(artifact)).toBe(false);
  await expect(readAsset(artifact, "/", true)).rejects.toThrow();
  utimesSync(build, new Date(0), new Date(0));
  const stop = startPreviewCleanup();
  try { await vi.waitFor(() => expect(existsSync(build)).toBe(false)); }
  finally { stop(); }
  expect(existsSync(join(cwd, "linked.html"))).toBe(true);
});

it("caps stored builds without deleting unexpired snapshots and rejects expired artifacts", async () => {
  const { capture } = fixture();
  const first = await capture();
  for (let i = 1; i < 32; i++) await capture();
  await expect(capture()).rejects.toThrow();
  expect(await previewAvailable(first)).toBe(true);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(first.expiresAt));
  try { expect(await previewAvailable(first)).toBe(false); }
  finally { clock.mockRestore(); }
  await removePreview(first);
  expect(await previewAvailable(await capture())).toBe(true);
});

it("refuses unsupported controls, including arbitrary URLs and scripts", async () => {
  const artifact = await fixture().capture();
  for (const body of [
    { action: "evaluate", script: "document.title" }, { action: "open", viewport: "wide" },
    { action: "open", url: "file:///tmp/other" }, { action: "open", sessionId: "chosen" },
  ]) await expect(previewAction(artifact, "one", body)).rejects.toThrow();
});

const chromium = it.skipIf(!process.env.VISUAL_QA_CHROMIUM_PATH);
chromium("returns JPEG frames, applies only owned controls and closes sessions on removal", async () => {
  const { dist, capture } = fixture(
    '<style>body {height:3000px} input{width:260px;height:40px}</style>' +
    '<input oninput="document.body.style.background=this.value"><script src="/app.js"></script>',
  );
  writeFileSync(join(dist, "app.js"), "document.body.style.background='yellow';");
  const artifact = await capture();
  const action = (body: Record<string, unknown>, owner = "one") => previewAction(artifact, owner, body);
  try {
    const frame = await action({ action: "open", viewport: "mobile" });
    if ("closed" in frame) throw new Error();
    expect(Object.keys(frame).sort()).toEqual(["height", "image", "sessionId", "width"]);
    expect(frame).toMatchObject({ width: 390, height: 844, image: expect.stringMatching(/^data:image\/jpeg;base64,\/9j\//) });
    const { sessionId } = frame;
    const refresh = { sessionId, action: "refresh" };
    await expect(action(refresh, "two")).rejects.toThrow();
    await expect(action({ sessionId, action: "close" }, "two")).rejects.toThrow();
    for (const body of [
      { action: "click", x: 390, y: 1 }, { action: "scroll", deltaY: 4000 },
      { action: "type", text: "TOKEN=private" }, { action: "type", text: "x".repeat(501) },
      { action: "key", key: "Control+L" }, { action: "refresh", expectedUrl: "https://example.org" },
    ]) await expect(action({ sessionId, ...body })).rejects.toThrow();
    await action({ sessionId, action: "click", x: 30, y: 30 });
    const typed = await action({ sessionId, action: "type", text: "green" });
    if ("closed" in typed) throw new Error();
    expect(typed.image).not.toBe(frame.image);
    await action({ sessionId, action: "key", key: "Tab" });
    await action({ sessionId, action: "scroll", deltaY: 500 });
    await action(refresh);
    expect(await action({ sessionId, action: "close" })).toEqual({ closed: true });
    await expect(action(refresh)).rejects.toThrow();
    const desktop = await action({ action: "open" });
    if ("closed" in desktop) throw new Error();
    expect(desktop).toMatchObject({ width: 1440, height: 900 });
    expect(desktop.sessionId).not.toBe(sessionId);
    await removePreview(artifact);
    await expect(action({ action: "refresh", sessionId: desktop.sessionId })).rejects.toThrow();
  } finally { await removePreview(artifact); }
}, 40_000);

chromium("does not connect to loopback, and refuses password entry", async () => {
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.end(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  const url = "http://127.0.0.1:" + address.port;
  const { dist, capture } = fixture('<input><img src="' + url + '">' +
    '<script src="/app.js"></script><script>fetch("' + url + '"); new WebSocket("' + url.replace("http", "ws") + '")</script>');
  // The rejection below also proves an external script from the build actually ran offline.
  writeFileSync(join(dist, "app.js"), 'const field=document.querySelector("input");field.type="password";field.focus()');
  const artifact = await capture();
  try {
    const frame = await previewAction(artifact, "owner", { action: "open" });
    if ("closed" in frame) throw new Error();
    await expect(previewAction(artifact, "owner", {
      action: "type", text: "test", sessionId: frame.sessionId,
    })).rejects.toThrow();
    expect(hits).toBe(0);
  } finally {
    server.close();
    await removePreview(artifact);
  }
}, 25_000);
