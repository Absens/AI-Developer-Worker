import { randomUUID } from "node:crypto";
import type { Browser, Page } from "playwright-core";
import { redactSecrets } from "../observability/redaction.js";
import {
  containsCredential, deleteBuild, previewAvailable, readAsset, startStoreCleanup, type PreviewArtifact,
} from "./acceptancePreviewStore.js";

export {
  captureAcceptancePreview, previewAvailable, previewLocation, type PreviewArtifact,
} from "./acceptancePreviewStore.js";

interface Viewport { width: number; height: number }
export type PreviewResult = (Viewport & { sessionId: string; image: string }) | { closed: true };

interface Session {
  id: string;
  artifactId: string;
  owner: string;
  viewport: Viewport;
  expires: number;
  busy: boolean;
  browser?: Browser;
  page?: Page;
  timer?: NodeJS.Timeout;
}

const origin = "https://acceptance.invalid";
const sessions = new Map<string, Session>();
const invalid = () => new Error("Preview session unavailable");
const minute = 60_000;

async function close(session: Session): Promise<void> {
  if (!sessions.delete(session.id)) return;
  clearTimeout(session.timer);
  await session.browser?.close().catch(() => {});
}

export function startPreviewCleanup(): () => void {
  const stop = startStoreCleanup();
  return () => {
    stop();
    for (const session of sessions.values()) void close(session);
  };
}

export async function removePreview(artifact: PreviewArtifact): Promise<void> {
  const active = [...sessions.values()].filter(session => session.artifactId === artifact.id);
  await Promise.all([deleteBuild(artifact), ...active.map(close)]);
}

function arm(session: Session): void {
  clearTimeout(session.timer);
  session.timer = setTimeout(() => { void close(session); }, Math.min(5 * minute, session.expires - Date.now()));
  session.timer.unref();
}

// Unlike one-shot visual QA, the browser lives across multiple HTTP requests.
// No live profile, host environment, network fallback or URL chosen by the user.
async function launch(session: Session, artifact: PreviewArtifact): Promise<Page> {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    executablePath: process.env.VISUAL_QA_CHROMIUM_PATH || undefined,
    env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND", "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--js-flags=--max-old-space-size=256"],
    timeout: 10_000,
  });
  if (!sessions.has(session.id)) {
    await browser.close();
    throw invalid();
  }
  session.browser = browser;
  browser.once("disconnected", () => { void close(session); });
  const context = await browser.newContext({
    viewport: session.viewport, offline: true, serviceWorkers: "block", acceptDownloads: false,
    reducedMotion: "reduce", locale: "ru-RU", timezoneId: "UTC", permissions: [],
  });
  await context.addInitScript(() => {
    for (const key of ["open", "RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"]) {
      Object.defineProperty(window, key, { value: undefined, configurable: false, writable: false });
    }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(4_000);
  page.once("crash", () => { void close(session); });
  context.on("page", popup => { void popup.close().catch(() => {}); });
  await context.routeWebSocket("**/*", socket => socket.close());
  let requests = 0;
  let bytes = 0;
  const maxBytes = 200 * 1024 * 1024;
  // Keep the worker's memory bounded even if the page requests many large
  // images in parallel. Each queue holds at most one live file buffer.
  const queues = Array.from({ length: 3 }, () => Promise.resolve());
  await context.route("**/*", route => {
    if (++requests > 4096) return route.abort().catch(() => {});
    const lane = requests % queues.length;
    const serving = queues[lane]!.then(async () => {
      if (bytes >= maxBytes || !sessions.has(session.id)) return await route.abort();
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin || request.method() !== "GET" || request.frame() !== page.mainFrame()) {
        return await route.abort();
      }
      const resource = await readAsset(artifact, url.pathname, request.isNavigationRequest()).catch(() => undefined);
      if (!resource) return await route.fulfill({ status: 404, body: "" });
      bytes += resource.body.length;
      if (bytes > maxBytes) return await route.abort();
      await route.fulfill({ ...resource, headers: {
        "Content-Security-Policy": "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; " +
          "style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'none'; frame-src 'none'; " +
          "object-src 'none'; form-action 'none'; base-uri 'self'",
        "X-Content-Type-Options": "nosniff",
        "X-DNS-Prefetch-Control": "off",
      } });
    }).catch(() => route.abort().catch(() => {}));
    queues[lane] = serving;
    return serving;
  });
  const response = await page.goto(origin + artifact.path, { waitUntil: "load", timeout: 8_000 });
  if (!response?.ok()) throw invalid();
  return page;
}

type Input = Record<string, unknown>;
function validate(body: Input, viewport: Viewport): void {
  const { action, x, y, text, key, deltaY } = body;
  const fields: Record<string, string[]> = {
    open: [], click: ["x", "y"], type: ["text"], key: ["key"], scroll: ["deltaY", "x", "y"], refresh: [], close: [],
  };
  if (typeof action !== "string" || !Object.hasOwn(fields, action) ||
      (body.viewport !== undefined && body.viewport !== "desktop" && body.viewport !== "mobile")) throw invalid();
  const allowed = ["action", "viewport", ...fields[action]!];
  if (action !== "open") allowed.push("sessionId");
  if (Object.keys(body).some(k => !allowed.includes(k))) throw invalid();
  if (action === "click" || (action === "scroll" && (x !== undefined || y !== undefined))) {
    if (typeof x !== "number" || !Number.isInteger(x) || x < 0 || x >= viewport.width ||
        typeof y !== "number" || !Number.isInteger(y) || y < 0 || y >= viewport.height) throw invalid();
  }
  if (action === "scroll" && (typeof deltaY !== "number" || !Number.isInteger(deltaY) ||
      deltaY === 0 || Math.abs(deltaY) > 2000)) throw invalid();
  if (action === "type" && (typeof text !== "string" || !text.length || text.length > 500 ||
      /[\x00-\x1f\x7f]|(?:пароль|токен|authorization|ключ)\s*["']?\s*[:=]/i.test(text) ||
      containsCredential(text) || redactSecrets(text) !== text)) throw invalid();
  if (action === "key" && (typeof key !== "string" || !["Enter", "Tab", "Backspace", "Escape"].includes(key))) throw invalid();
}

async function interact(page: Page, body: Input, viewport: Viewport): Promise<string> {
  switch (body.action) {
    case "click": await page.mouse.click(body.x as number, body.y as number); break;
    case "scroll":
      await page.mouse.move((body.x as number) ?? viewport.width / 2, (body.y as number) ?? viewport.height / 2);
      await page.mouse.wheel(0, body.deltaY as number);
      break;
    case "key": await page.keyboard.press(body.key as string); break;
    case "type":
      if (await page.locator("input[type=password]:focus, input[autocomplete*=password]:focus").count()) throw invalid();
      await page.keyboard.insertText(body.text as string);
      break;
  }
  // Wheel and DOM event handlers may repaint after the input promise settles.
  await page.waitForTimeout(150);
  if (new URL(page.url()).origin !== origin) throw invalid();
  const frame = await page.screenshot({ type: "jpeg", quality: 82, timeout: 3_000 });
  return "data:image/jpeg;base64," + frame.toString("base64");
}

export async function previewAction(artifact: PreviewArtifact, owner: string, body: Input): Promise<PreviewResult> {
  if (!owner || !body || typeof body !== "object") throw invalid();
  const opening = body.action === "open";
  let session: Session;
  if (opening) {
    const viewport = body.viewport === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 };
    validate(body, viewport);
    const previous = [...sessions.values()].find(s => s.owner === owner);
    if (previous?.busy || (!previous && sessions.size >= 3)) throw invalid();
    if (previous) void close(previous);
    session = {
      id: randomUUID(), artifactId: artifact.id, owner, viewport, busy: false,
      expires: Math.min(Date.now() + 15 * minute, Date.parse(artifact.expiresAt)),
    };
    sessions.set(session.id, session);
  } else {
    const existing = typeof body.sessionId === "string" && sessions.get(body.sessionId);
    if (!existing || existing.owner !== owner || existing.artifactId !== artifact.id || existing.busy) throw invalid();
    session = existing;
    validate(body, session.viewport);
  }

  session.busy = true;
  let timeout: NodeJS.Timeout | undefined;
  const run = async (): Promise<PreviewResult> => {
    if (body.action === "close") {
      await close(session);
      return { closed: true };
    }
    if (!await previewAvailable(artifact) || !sessions.has(session.id) || Date.now() >= session.expires) throw invalid();
    if (opening) session.page = await launch(session, artifact);
    if (!session.page) throw invalid();
    const image = await interact(session.page, body, session.viewport);
    if (!sessions.has(session.id) || Date.now() >= session.expires) throw invalid();
    arm(session);
    return { sessionId: session.id, image, ...session.viewport };
  };
  try {
    return await Promise.race([run(), new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(invalid()), opening ? 20_000 : 6_000);
    })]);
  } catch {
    void close(session);
    throw invalid();
  } finally {
    clearTimeout(timeout);
    session.busy = false;
  }
}
