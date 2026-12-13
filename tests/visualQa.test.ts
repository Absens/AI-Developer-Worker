import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runVisualQa } from "../src/domain/visualQa.js";
import { validVisualQaSettings } from "../src/domain/visualQaConfig.js";
import { resolveAsset } from "../src/integrations/visualQaBrowser.js";

const roots: string[] = [];
function directory() {
  const root = mkdtempSync(join(tmpdir(), "visual-fixture-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

it.each(["../dist", "C:/site", "/var/www", "app/.git", "build//docs", ".", "a\\b"])("rejects build path %s", dir => {
  expect(validVisualQaSettings({ visualQaDir: dir })).toBe(false);
});
it.each(["https://example.test", "//example.test", "/../file", "/page?token=test", "/%2e%2e/x"])("rejects route %s", path => {
  expect(validVisualQaSettings({ visualQaDir: "dist", visualQaPath: path })).toBe(false);
});
it("never serves private files, traversal or symlinks", async () => {
  const cwd = directory();
  const root = join(cwd, "dist");
  mkdirSync(root);
  writeFileSync(join(cwd, "outside.json"), "{}");
  writeFileSync(join(root, "index.html"), "demo");
  symlinkSync(join(cwd, "outside.json"), join(root, "linked.json"));
  expect(await resolveAsset(root, "/index.html")).toBe(join(root, "index.html"));
  for (const name of ["/linked.json", "/%2e%2e/outside.json", "/.env", "/.git/config", "/app.js.map"]) {
    expect(await resolveAsset(root, name)).toBeUndefined();
  }
});

const fixture = (message: string) => {
  vi.stubEnv("VISUAL_QA_ARTIFACTS_DIR", "");
  const cwd = directory();
  const capture = vi.fn(async (_cwd: string, _dir: string, _path: string, output: string) => {
    const imagePaths = ["desktop.png", "mobile.png"].map(name => join(output, name));
    imagePaths.forEach(file => writeFileSync(file, "fixture"));
    return { imagePaths, problems: [] };
  });
  const runInitial = vi.fn(async () => ({ process: { exitCode: 0, stdout: "", stderr: "" }, finalMessage: message }));
  const run = () => runVisualQa({ visualQaDir: "dist", visualQaPath: "/checkout" }, { cwd, capture, codex: { runInitial } });
  return { cwd, capture, runInitial, run };
};
it("sends both images read-only, reports actionable findings and removes temporary files", async () => {
  const f = fixture(JSON.stringify({ desktop: [], mobile: ["Checkout button clipped. TOKEN=hidden"] }));
  const result = await f.run();
  expect(result.status).toBe("failed");
  expect(result.diagnostic).toContain("mobile — Checkout button clipped");
  expect(result.diagnostic).not.toContain("hidden");
  const temp = f.capture.mock.calls[0]![3];
  expect(f.runInitial).toHaveBeenCalledWith(expect.stringContaining("/checkout"), undefined,
    expect.objectContaining({ sandbox: "read-only", imagePaths: [join(temp, "desktop.png"), join(temp, "mobile.png")] }));
  expect(existsSync(temp)).toBe(false);
});
it.each(["", "pass", "null", '{"desktop":[]}', '{"desktop":[],"mobile":[""]}'])("fails closed on %s", async raw => {
  const f = fixture(raw);
  expect((await f.run()).status).toBe("failed");
  expect(existsSync(f.capture.mock.calls[0]![3])).toBe(false);
});
it("archives only in a separate directory and exposes just the run ID", async () => {
  const f = fixture('{"desktop":[],"mobile":[]}');
  vi.stubEnv("VISUAL_QA_ARTIFACTS_DIR", f.cwd);
  expect((await f.run()).status).toBe("failed");
  expect(f.capture).not.toHaveBeenCalled();
  const archive = directory();
  vi.stubEnv("VISUAL_QA_ARTIFACTS_DIR", archive);
  const result = await f.run();
  expect(result.status).toBe("passed");
  expect(result.artifactPath).toMatch(/^worker-visual-qa-[a-zA-Z0-9]+$/);
  expect(existsSync(join(archive, result.artifactPath!, "mobile.png"))).toBe(true);
});
