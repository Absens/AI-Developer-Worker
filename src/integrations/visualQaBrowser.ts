import type { Browser, Page } from "playwright-core";
import { lstat, realpath } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";

const origin = "https://visual-qa.invalid";
const viewports = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
];
const assets = new Set([".html", ".css", ".js", ".mjs", ".json", ".png", ".jpg", ".jpeg", ".gif",
  ".svg", ".webp", ".avif", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".wasm"]);

export interface VisualCapture {
  imagePaths: string[];
  problems: string[];
}

export async function resolveAsset(root: string, pathname: string): Promise<string | undefined> {
  const segments = decodeURIComponent(pathname).split("/").slice(1);
  if (!segments.length || segments.some(s => !s || s.startsWith(".") || /[\\:\0]/.test(s))) return;
  const file = resolve(root, ...segments);
  if (!assets.has(extname(file).toLowerCase()) || await realpath(file) !== file) return;
  const stat = await lstat(file);
  if (stat.isFile() && stat.size <= 16 * 1024 * 1024) return file;
}

export async function withQaBrowser<T>(cwd: string, dir: string,
  run: (browser: Browser, root: string) => Promise<T>): Promise<T> {
  const workspace = await realpath(cwd);
  const root = resolve(workspace, dir);
  if (!root.startsWith(workspace + sep) || await realpath(root) !== root ||
      !await resolveAsset(root, "/index.html")) throw new Error("Missing static build");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    executablePath: process.env.VISUAL_QA_CHROMIUM_PATH || undefined,
    env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
    timeout: 15_000,
  });
  try { return await run(browser, root); }
  finally { await browser.close(); }
}

export async function withQaPage<T>(browser: Browser, root: string, route: string,
  viewport: { width: number; height: number }, run: (page: Page, crashed: () => boolean) => Promise<T>): Promise<T> {
  const { width, height } = viewport;
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block",
    acceptDownloads: false, reducedMotion: "reduce", locale: "ru-RU", timezoneId: "UTC" });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    let crashed = false;
    page.on("pageerror", () => { crashed = true; });
    await context.routeWebSocket("**/*", socket => socket.close());
    // Serve only the selected build in memory. Never forward a browser request to the network.
    await context.route("**/*", async request => {
      try {
        const url = new URL(request.request().url());
        if (url.origin !== origin || request.request().method() !== "GET") return await request.abort();
        const file = await resolveAsset(root, url.pathname).catch(() => undefined);
        const resource = file ?? (request.request().isNavigationRequest() &&
          !extname(url.pathname) ? await resolveAsset(root, "/index.html") : undefined);
        if (!resource) return await request.fulfill({ status: 404, body: "" });
        await request.fulfill({ path: resource, headers: {
          "Content-Security-Policy": "default-src 'self' data: blob: 'unsafe-inline'; object-src 'none'; frame-src 'none'; form-action 'none'",
        } });
      } catch { await request.abort().catch(() => {}); }
    });
    const response = await page.goto(origin + route, { waitUntil: "load" });
    if (!response?.ok()) throw new Error("Cannot render page");
    await page.waitForFunction(() => document.fonts.status === "loaded" &&
      (document.body.innerText.trim() || document.querySelector("img,svg,canvas,video,input,button")), undefined,
      { timeout: 4000 }).catch(() => {});
    return await run(page, () => crashed);
  } finally { await context.close(); }
}

export async function captureVisualQa(cwd: string, dir: string, route: string, output: string): Promise<VisualCapture> {
  return withQaBrowser(cwd, dir, async (browser, root) => {
    const result: VisualCapture = { imagePaths: [], problems: [] };
    for (const { name, width, height } of viewports) {
      await withQaPage(browser, root, route, { width, height }, async (page, crashed) => {
        const file = join(output, name + ".png");
        await page.screenshot({ path: file, animations: "disabled", caret: "hide" });
        result.imagePaths.push(file);
        const metrics = await page.evaluate(() => ({
          empty: !document.body.innerText.trim() && !document.querySelector("img,svg,canvas,video,input,button") &&
            getComputedStyle(document.body).backgroundImage === "none",
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          broken: Array.from(document.images).filter(img => img.getBoundingClientRect().width > 0 &&
            img.complete && !img.naturalWidth && Boolean(img.currentSrc)).length,
        }));
        const prefix = name + " (" + width + "×" + height + ")";
        if (metrics.empty) result.problems.push(prefix + " — пустая страница");
        if (metrics.overflow > 2) result.problems.push(prefix + " — горизонтальная прокрутка на " + metrics.overflow + " px");
        if (metrics.broken) result.problems.push(prefix + " — не загрузились изображения (" + metrics.broken + ")");
        if (crashed()) result.problems.push(prefix + " — необработанная ошибка JavaScript");
      });
    }
    return result;
  });
}
