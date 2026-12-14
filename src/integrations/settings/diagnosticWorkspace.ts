import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, opendir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const MiB = 1024 * 1024;
const invalid = () => new Error("Cannot prepare an isolated diagnostic workspace.");
const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return part !== "" && part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
};

class Limit {
  private readonly deadline = Date.now() + 90_000;
  private entries = 0;
  private bytes = 0;
  remaining() {
    const ms = this.deadline - Date.now();
    if (ms <= 0) throw invalid();
    return ms;
  }
  count(bytes = 0) {
    this.remaining();
    this.bytes += bytes;
    if (++this.entries > 150_000 || this.bytes > 2 * 1024 * MiB || bytes > 256 * MiB) throw invalid();
  }
}

const privateNames = new Set([
  ".git", ".gitconfig", ".git-credentials", ".ssh", ".aws", ".docker", ".kube", ".gnupg", ".codex",
  ".envrc", ".pypirc", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
]);
const confidential = (name: string) => privateNames.has(name.toLowerCase())
  || /^(?:\.(?:env|npmrc|yarnrc|netrc)|auth\.json)(?:$|[._-])/i.test(name)
  || /^\.?(?:credentials|secrets?)(?:\.(?:json|ya?ml|toml|txt|xml|conf))?$/i.test(name)
  || /\.(?:env|pem|key|p12|pfx|jks)$/i.test(name);

// Under the project lock, use only a local object database. Alternates would allow
// Git to read from a second, unchecked repository. Never inherit checkout config.
async function checkObjects(objects: string, limit: Limit, depth = 0): Promise<void> {
  if (depth > 8 || !(await lstat(objects)).isDirectory()) throw invalid();
  for await (const entry of await opendir(objects)) {
    limit.count();
    if (entry.name === "alternates" || entry.name === "http-alternates") throw invalid();
    if (entry.isDirectory()) await checkObjects(join(objects, entry.name), limit, depth + 1);
    else if (!entry.isFile()) throw invalid();
  }
}

async function copyRef(source: string, dest: string, ref: string): Promise<void> {
  let from = source;
  const parts = ref.split("/");
  for (const [i, part] of parts.entries()) {
    from = join(from, part);
    const info = await lstat(from).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw invalid();
      return undefined;
    });
    if (!info) return;
    if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile() || info.size > 16 * MiB) throw invalid();
  }
  await mkdir(dirname(join(dest, ref)), { recursive: true });
  await copyFile(from, join(dest, ref), constants.COPYFILE_EXCL);
}

interface Blob { file: string; oid: string; size: number; mode: number }

async function exportTree(source: string, selection: { branch: string } | { tree: string }, gitDir: string, work: string, limit: Limit) {
  const repo = join(source, ".git");
  if (!(await lstat(repo)).isDirectory()) throw invalid();
  const objects = join(repo, "objects");
  await checkObjects(objects, limit);
  const ref = "branch" in selection ? "refs/remotes/origin/" + selection.branch : undefined;
  // Give Git an inert metadata directory, with no hooks, attributes, remotes or
  // index. Git resolves loose and packed references, including after git gc.
  await mkdir(join(gitDir, "refs"), { recursive: true });
  await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/unused\n");
  if (ref) {
    await copyRef(repo, gitDir, "packed-refs");
    await copyRef(repo, gitDir, ref);
  }
  const env = {
    PATH: "/usr/local/bin:/usr/bin:/bin", GIT_DIR: gitDir, GIT_OBJECT_DIRECTORY: objects,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
  };
  async function git(args: string[], input?: string, maxBuffer = 12 * MiB) {
    const command = execute("git", args, {
      cwd: gitDir, env, encoding: "buffer", timeout: Math.min(20_000, limit.remaining()), killSignal: "SIGKILL", maxBuffer,
    });
    command.child.stdin?.on("error", () => command.child.kill("SIGKILL"));
    command.child.stdin?.end(input);
    return (await command).stdout;
  }
  const lookup = () => "tree" in selection
    ? git(["rev-parse", "--verify", selection.tree + "^{tree}"])
    : git(["show-ref", "--verify", "--hash", ref!]);
  const sha = (await lookup().catch(async () => {
    // A SHA-256 repository needs its object format specified in the private config.
    await writeFile(join(gitDir, "config"), "[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n");
    return lookup();
  })).toString().trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw invalid();
  const tree = await git(["ls-tree", "-rlz", sha + ("tree" in selection ? "^{tree}" : "^{commit}"), "--"]);
  const entries = new TextDecoder("utf-8", { fatal: true }).decode(tree).split("\0");
  if (entries.pop() !== "" || entries.length > 50_000) throw invalid();

  // Bound memory independently of total tree size. --batch returns raw blob
  // bytes, without checkout filters or any export-ignore / export-subst rules.
  let batch: Blob[] = [];
  let size = 0;
  async function flush() {
    if (!batch.length) return;
    const data = await git(["cat-file", "--batch"], batch.map(b => b.oid + "\n").join(""), size + batch.length * 96);
    let offset = 0;
    for (const blob of batch) {
      limit.remaining();
      const header = Buffer.from(blob.oid + " blob " + blob.size + "\n");
      if (!data.subarray(offset, offset + header.length).equals(header)) throw invalid();
      offset += header.length;
      if (data[offset + blob.size] !== 10) throw invalid();
      await mkdir(dirname(blob.file), { recursive: true });
      await writeFile(blob.file, data.subarray(offset, offset + blob.size), { flag: "wx", mode: blob.mode });
      offset += blob.size + 1;
    }
    if (offset !== data.length) throw invalid();
    batch = [];
    size = 0;
  }
  for (const entry of entries) {
    if (entry.startsWith("120000 ") || entry.startsWith("160000 ")) continue; // symlink or submodule
    const match = /^(100644|100755) blob ([a-f0-9]{40,64}) +(\d+)\t(.+)$/u.exec(entry);
    if (!match) throw invalid();
    const [, mode, oid, length, path] = match;
    const parts = path!.split("/");
    if (parts.length > 100 || parts.some(p => !p || p === "." || p === ".." || p.includes("\\"))) throw invalid();
    if (parts.some(confidential) || parts.includes("node_modules")) continue;
    const bytes = Number(length);
    if (bytes > 64 * MiB) throw invalid();
    limit.count(bytes);
    if (batch.length >= 512 || size + bytes > 8 * MiB) await flush();
    batch.push({ file: join(work, path!), oid: oid!, size: bytes, mode: mode === "100755" ? 0o755 : 0o644 });
    size += bytes;
  }
  await flush();
}

async function checkDirectory(path: string) {
  if (!isAbsolute(path) || await realpath(path) !== path || !(await lstat(path)).isDirectory()) throw invalid();
}

async function emptyRoot(path: string) {
  await checkDirectory(dirname(path));
  try {
    await mkdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await checkDirectory(path);
    const dir = await opendir(path);
    try { if (await dir.read()) throw invalid(); }
    finally { await dir.close(); }
  }
}

type ModuleLinks = Map<string, Map<string, string>>;

async function copyRegular(input: string, output: string, limit: Limit, links?: ModuleLinks) {
  const handle = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw invalid();
    limit.count(Number(info.size));
    let targets: Iterable<string> = [output];
    if (info.nlink !== 1n) {
      // npm can hard-link a CLI (e.g. esbuild) to its platform binary. Require
      // every name to be independently admitted within this one dependency tree.
      if (!links || info.nlink < 2n) return;
      const key = `${info.dev}:${info.ino}:${info.ctimeNs}:${info.nlink}`;
      const parent = await stat(dirname(input), { bigint: true });
      const names = links.get(key) ?? new Map<string, string>();
      names.set(`${parent.dev}:${parent.ino}:${basename(input)}`, output);
      links.set(key, names);
      if (names.size !== Number(info.nlink)) return;
      links.delete(key);
      targets = names.values();
    }
    const mode = info.mode & 0o111n ? 0o755 : 0o644;
    for (const target of targets) {
      await copyFile("/proc/self/fd/" + handle.fd, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      if (Number(info.mode & 0o7777n) !== mode) await chmod(target, mode);
    }
  } finally { await handle.close(); }
}

async function copyFiles(source: string, dest: string, limit: Limit, modulesOnly: boolean) {
  await checkDirectory(source);
  if (!isAbsolute(dest) || dest === source || inside(source, dest) || inside(dest, source)) throw invalid();
  if (modulesOnly) await checkDirectory(dest);
  else await emptyRoot(dest);
  const links: { file: string; target: string }[] = [];
  async function visit(input: string, output: string, depth: number, hardLinks?: ModuleLinks) {
    if (depth > 100) throw invalid();
    const dir = await open(input, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      // Pin the open directory and files, never re-open through a mutable parent.
      const pinned = "/proc/self/fd/" + dir.fd;
      const files: string[] = [];
      const flush = async () => {
        // Wait for every in-flight write before closing the descriptor or cleaning up.
        const writes = await Promise.allSettled(files.splice(0).map(name =>
          copyRegular(join(pinned, name), join(output, name), limit, hardLinks)));
        if (writes.some(result => result.status === "rejected")) throw invalid();
      };
      for await (const entry of await opendir(pinned)) {
        const name = entry.name;
        if (confidential(name) || name === ".cache") {
          limit.count();
        } else if (entry.isFile()) {
          files.push(name);
          if (files.length === 16) await flush();
        } else {
          limit.count();
          const from = join(pinned, name);
          const file = join(output, name);
          if (entry.isDirectory()) {
            await mkdir(file);
            await visit(from, file, depth + 1, hardLinks);
          } else if (entry.isSymbolicLink() && basename(output) === ".bin" && basename(dirname(output)) === "node_modules") {
            const link = await readlink(from);
            const target = resolve(output, link);
            if (!isAbsolute(link) && inside(dirname(output), target)) links.push({ file, target });
          }
        }
      }
      await flush();
      limit.remaining();
    } finally { await dir.close(); }
  }

  // Pin every source component. O_NOFOLLOW on node_modules alone would still
  // follow a redirected parent such as apps/web.
  async function addModules(input: string, output: string, parts: string[]) {
    const dir = await open(input, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    if (!dir) return;
    try {
      const pinned = "/proc/self/fd/" + dir.fd;
      const part = parts.shift();
      if (part) {
        await addModules(join(pinned, part), output, parts);
        return;
      }
      const modules = join(pinned, "node_modules");
      const installed = await lstat(modules).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!installed) return;
      if (!installed.isDirectory()) throw invalid();
      const target = join(output, "node_modules");
      await mkdir(target);
      await visit(modules, target, 0, new Map());
    } finally { await dir.close(); }
  }

  // Discover projects in the fresh snapshot or clone, never in the dirty checkout.
  async function copyPackageDependencies(output: string, depth: number) {
    if (depth > 100) throw invalid();
    let project = depth === 0;
    for await (const entry of await opendir(output)) {
      limit.remaining();
      if (entry.isFile() && entry.name === "package.json") project = true;
      if (entry.isDirectory() && entry.name !== "node_modules" && !confidential(entry.name)) {
        await copyPackageDependencies(join(output, entry.name), depth + 1);
      }
    }
    if (project) await addModules(source, output, relative(dest, output).split(sep));
  }

  if (modulesOnly) await copyPackageDependencies(dest, 0);
  else await visit(source, dest, 0);
  // Only link directly to an ordinary file that was independently copied.
  for (const { file, target } of links) {
    limit.remaining();
    if ((await lstat(target).catch(() => undefined))?.isFile()) {
      await symlink(relative(dirname(file), target), file);
    }
  }
}

/** Copy the current working tree, including modified and new files, to an empty sandbox root. */
export async function copyProjectFiles(source: string, target: string): Promise<void> {
  await copyFiles(source, target, new Limit(), false);
}

/** Populate installed dependencies for the root and nested packages of a fresh clone. Never merge with an existing directory. */
export async function copyDependencies(source: string, target: string): Promise<void> {
  await copyFiles(source, target, new Limit(), true);
}

/** Linux diagnostic staging only. Caller holds the project lock and runs checks in its own sandbox. */
export async function withDiagnosticWorkspace<T>(source: string, baseBranch: string, run: (path: string) => Promise<T>): Promise<T> {
  if (typeof baseBranch !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(baseBranch) || baseBranch === "HEAD" ||
      baseBranch.includes("..") || baseBranch.endsWith(".") ||
      baseBranch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock"))) throw invalid();
  return withSnapshot(source, { branch: baseBranch }, run);
}

/** An uncommitted candidate tree from a private Git index, including new, non-ignored files. */
export async function withGitTreeWorkspace<T>(source: string, tree: string, run: (path: string) => Promise<T>): Promise<T> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw invalid();
  return withSnapshot(source, { tree }, run);
}

async function withSnapshot<T>(
  source: string, selection: { branch: string } | { tree: string }, run: (path: string) => Promise<T>,
): Promise<T> {
  const temp = await realpath(tmpdir());
  await checkDirectory(source);
  if (temp === source || inside(source, temp)) throw invalid();
  const root = await mkdtemp(join(temp, "worker-diagnostics-"));
  const work = join(root, "project");
  const metadata = join(root, "metadata");
  try {
    try {
      const limit = new Limit();
      await mkdir(work);
      await exportTree(source, selection, metadata, work, limit);
      await rm(metadata, { recursive: true, force: true });
      await copyFiles(source, work, limit, true);
      limit.remaining();
    } catch { throw invalid(); }
    return await run(work);
  } finally {
    await rm(root, { force: true, recursive: true, maxRetries: 2 });
  }
}
