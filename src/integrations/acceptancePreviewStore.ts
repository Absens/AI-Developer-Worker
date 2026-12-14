import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { validVisualQaSettings } from "../domain/visualQaConfig.js";

export interface PreviewArtifact {
  id: string;
  expiresAt: string;
  path: string;
}

const MiB = 1024 * 1024;
const ttl = 24 * 60 * 60_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const unavailable = () => new Error("Static preview unavailable");
const contentTypes = new Map(Object.entries({
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".otf": "font/otf", ".wasm": "application/wasm",
}));

const privateName = /^(?:\.|node_modules$|auth\.json$|(?:credentials?|secrets?|tokens?|passwords?|env|private[-_]?key|service[-_]?account)(?:$|[._-]))/i;
const credential = /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:Bearer\s+|sk-|glpat-|gh[pousr]_|github_pat_)[\w./+=~-]{8,}|https?:\/\/(?:[^\s/:@]+:[^\s/@]+@|hooks\.slack\.com\/services\/|api\.telegram\.org\/bot)/i;
const assignment = /\b(?:[\w-]{1,48}[_-])?(?:access[_-]?token|api[_-]?key|token|password|secret|private[_-]?key)["']?\s*[:=]\s*["'][^"'\s]{4,}["']/i;
const envSecret = /(?:^|[\s>])(?:[A-Z0-9_]{0,48}_)?(?:API_KEY|PRIVATE_KEY|TOKEN|PASSWORD|SECRET)\s*=\s*[^\s]/;
export const containsCredential = (value: string) => credential.test(value) || assignment.test(value) || envSecret.test(value);

async function checkedDirectory(path: string, privateDir = false): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || await realpath(path) !== path ||
      (privateDir && (stat.uid !== process.getuid?.() || stat.mode & 0o077))) throw unavailable();
}

async function archive(cwd?: string): Promise<string> {
  const configured = process.env.WORKER_PREVIEW_ROOT?.trim();
  const base = configured || tmpdir();
  if (!isAbsolute(base) || resolve(base) !== base || (cwd && (base === cwd || base.startsWith(cwd + sep)))) throw unavailable();
  // The volume mount may be 0755. Only the worker may read its private child.
  if (configured) {
    await checkedDirectory(dirname(base));
    await mkdir(base, { recursive: true, mode: 0o700 });
  }
  await checkedDirectory(base);
  const root = join(base, (configured ? "acceptance-" : "ai-developer-previews-") + process.getuid?.());
  if (cwd && (cwd === root || cwd.startsWith(root + sep))) throw unavailable();
  await mkdir(root, { mode: 0o700, recursive: true });
  await checkedDirectory(root, true);
  return root;
}

async function buildDirectory(artifact: PreviewArtifact): Promise<string> {
  if (typeof artifact.id !== "string" || !uuid.test(artifact.id)) throw unavailable();
  const build = join(await archive(), artifact.id);
  await checkedDirectory(build, true);
  return build;
}

async function readFile(path: string, maxBytes: number, stored = false): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes ||
        (stored && await realpath("/proc/self/fd/" + file.fd) !== path)) throw unavailable();
    const data = Buffer.alloc(stat.size);
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await file.read(data, offset, data.length - offset);
      if (!bytesRead) throw unavailable();
      offset += bytesRead;
    }
    return data;
  } finally { await file.close(); }
}

async function copyBuild(cwd: string, dir: string, build: string): Promise<void> {
  let entries = 0;
  let remaining = 100 * MiB;
  const deadline = Date.now() + 30_000;
  let index = false;
  const parts = dir.split("/");
  async function visit(input: string, dest: string, depth: number) {
    if (depth > 32 || Date.now() > deadline) throw unavailable();
    const handle = await open(input, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      // Pin every source directory, including the path to the configured build.
      const pinned = "/proc/self/fd/" + handle.fd;
      if (depth < parts.length) {
        await visit(join(pinned, parts[depth]!), dest, depth + 1);
        return;
      }
      await mkdir(dest, { mode: 0o700 });
      for await (const entry of await opendir(pinned)) {
        if (++entries > 4096 || Date.now() > deadline) throw unavailable();
        if (privateName.test(entry.name) || /[\\:\x00-\x1f]/.test(entry.name)) continue;
        const path = join(dest, entry.name);
        const source = join(pinned, entry.name);
        if (entry.isDirectory()) await visit(source, path, depth + 1);
        else if (entry.isFile() && contentTypes.has(extname(path).toLowerCase())) {
          const data = await readFile(source, Math.min(16 * MiB, remaining));
          remaining -= data.length;
          if (/\.(?:html|css|m?js|json|svg)$/i.test(path) && containsCredential(data.toString())) throw unavailable();
          await writeFile(path, data, { mode: 0o600, flag: "wx" });
          if (path === join(build, "public/index.html") && data.length) index = true;
        }
      }
    } finally { await handle.close(); }
  }
  await visit(cwd, join(build, "public"), 0);
  if (!index) throw unavailable();
}

async function sweep(root: string): Promise<number> {
  let count = 0;
  for await (const entry of await opendir(root)) {
    if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const stat = await lstat(directory).catch(() => undefined);
    if (!stat?.isDirectory()) continue;
    if (stat.mtimeMs + ttl > Date.now()) count++;
    else await rm(directory, { recursive: true, force: true });
  }
  return count;
}

export function startStoreCleanup(): () => void {
  const cleanup = () => { void archive().then(sweep).catch(() => {}); };
  cleanup();
  const interval = setInterval(cleanup, 15 * 60_000);
  interval.unref();
  return () => clearInterval(interval);
}

export async function captureAcceptancePreview(cwd: string, dir: string, path: string): Promise<PreviewArtifact> {
  if (!dir || !path || !validVisualQaSettings({ visualQaDir: dir, visualQaPath: path })) throw unavailable();
  await checkedDirectory(cwd);
  const root = await archive(cwd);
  const id = randomUUID();
  const build = join(root, id);
  await mkdir(build, { mode: 0o700 });
  try {
    // Reserve a slot before counting so concurrent builds cannot all take the last one.
    if (await sweep(root) > 32) throw unavailable();
    await copyBuild(cwd, dir, build);
    const artifact = { id, expiresAt: new Date(Date.now() + ttl).toISOString(), path };
    await writeFile(join(build, "metadata"), JSON.stringify(artifact), { flag: "wx", mode: 0o600 });
    return artifact;
  } catch {
    await rm(build, { recursive: true, force: true });
    throw unavailable();
  }
}

export async function previewAvailable(artifact: PreviewArtifact): Promise<boolean> {
  try {
    const { id, expiresAt, path } = artifact;
    if (!(Date.parse(expiresAt) > Date.now()) || !path ||
        !validVisualQaSettings({ visualQaDir: "dist", visualQaPath: path })) return false;
    const build = await buildDirectory(artifact);
    const meta = await readFile(join(build, "metadata"), 4096, true);
    await checkedDirectory(join(build, "public"), true);
    const index = await lstat(join(build, "public/index.html"));
    return index.isFile() && index.nlink === 1 && index.size > 0 && index.size <= 16 * MiB &&
      meta.toString() === JSON.stringify({ id, expiresAt, path });
  } catch { return false; }
}

/** Internal use only. Never return these filesystem paths via the API. */
export async function previewLocation(artifact: PreviewArtifact): Promise<{ cwd: string; dir: string; path: string }> {
  if (!await previewAvailable(artifact)) throw unavailable();
  return { cwd: await buildDirectory(artifact), dir: "public", path: artifact.path };
}

export async function deleteBuild(artifact: PreviewArtifact): Promise<void> {
  if (!uuid.test(artifact.id)) throw unavailable();
  await rm(join(await archive(), artifact.id), { recursive: true, force: true });
}

export async function readAsset(artifact: PreviewArtifact, pathname: string, navigation: boolean) {
  const decoded = decodeURIComponent(pathname);
  const path = navigation && !extname(decoded) ? "/index.html" : decoded;
  const contentType = contentTypes.get(extname(path).toLowerCase());
  if (!contentType || !(Date.parse(artifact.expiresAt) > Date.now()) || !path.startsWith("/") ||
      path.slice(1).split("/").some(part => !part || privateName.test(part) || /[\\:\x00-\x1f]/.test(part))) throw unavailable();
  const body = await readFile(join(await buildDirectory(artifact), "public", path), 16 * MiB, true);
  return { body, contentType };
}
