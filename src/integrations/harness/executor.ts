import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import type { Writable } from "node:stream";

export type Execute = (source: string, hash: string, input: unknown, timeoutMs: number) => Promise<unknown>;

const MAX_SOURCE = 16 * 1024;
const MAX_INPUT = 256 * 1024;
const MAX_OUTPUT = 64 * 1024;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Exact bytes from dedicated pipes become private read-only files inside bwrap.
// No artifact path, result file, writable shared directory, or shell on the host.
const loader = Buffer.from(`
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const source = readFileSync("/candidate.mjs");
if (createHash("sha256").update(source).digest("hex") !== process.argv[2]) process.exit(1);
const input = JSON.parse(readFileSync("/input.json", "utf8"));
const stringify = JSON.stringify;
const { default: run } = await import("/candidate.mjs");
const output = run(input);
if (output?.then) process.exit(1);
writeFileSync(1, stringify(output));
`);

// Classic BPF, linux/seccomp.h. Block sockets, fork and vfork. glibc retries
// clone3 with clone on ENOSYS. Permit clone only for threads (one address space,
// one CPU limit); RLIMIT_NPROC additionally bounds the number of threads.
function filter(): Buffer {
  const x64 = process.arch === "x64";
  const arch = x64 ? 0xc000003e : 0xc00000b7;
  const load = 0x20, eq = 0x15, hasBits = 0x45, ret = 0x06;
  const deny = 0x50001, allow = 0x7fff0000;
  type Instruction = [number, number, number, number];
  const rules: Instruction[] = [
    [load, 0, 0, 4], // seccomp_data.arch
    [eq, 1, 0, arch],
    [ret, 0, 0, deny],
    [load, 0, 0, 0], // seccomp_data.nr
    [hasBits, 0, 1, 0x40000000], // x32 ABI
    [ret, 0, 0, deny],
    [eq, 0, 1, 435], // clone3
    [ret, 0, 0, 0x50026],
    ...(x64 ? [41, 57, 58] : [198]).flatMap<Instruction>(n => [[eq, 0, 1, n], [ret, 0, 0, deny]]),
    [eq, 0, 3, x64 ? 56 : 220], // clone
    [load, 0, 0, 16], // seccomp_data.args[0]
    [hasBits, 1, 0, 0x10000], // CLONE_THREAD
    [ret, 0, 0, deny],
    [ret, 0, 0, allow],
  ];
  const bytes = Buffer.alloc(rules.length * 8);
  rules.forEach(([code, yes, no, arg], i) => {
    bytes.writeUInt16LE(code, i * 8);
    bytes.writeUInt8(yes, i * 8 + 2);
    bytes.writeUInt8(no, i * 8 + 3);
    bytes.writeUInt32LE(arg, i * 8 + 4);
  });
  return bytes;
}

// Official Node binary and its glibc dependencies on Debian/Ubuntu. No /usr,
// /proc, /dev, dynamic linker cache or system configuration from the host.
async function runtime(): Promise<string[]> {
  if (process.env.WORKER_EXECUTION_ISOLATION?.trim() !== "bubblewrap" ||
      process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) {
    throw new Error("isolation_unavailable");
  }
  for (const path of [process.execPath, "/usr/bin/bwrap", "/usr/bin/prlimit"]) {
    const stat = await lstat(path);
    if (!stat.isFile() || (stat.mode & 0o6022) !== 0 || await realpath(path) !== path) {
      throw new Error("isolation_unavailable");
    }
  }
  const x64 = process.arch === "x64";
  const ld = x64 ? "/lib64/ld-linux-x86-64.so.2" : "/lib/ld-linux-aarch64.so.1";
  const dir = x64 ? "/lib/x86_64-linux-gnu" : "/lib/aarch64-linux-gnu";
  const libs = ["libdl.so.2", "libstdc++.so.6", "libm.so.6", "libgcc_s.so.1", "libpthread.so.0", "libc.so.6"];
  return [
    "--ro-bind", process.execPath, "/node",
    ...[ld, ...libs.map(lib => `${dir}/${lib}`)].flatMap(path => ["--ro-bind", path, path]),
  ];
}

function invoke(args: string[], files: Buffer[], timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/prlimit", args, {
      cwd: "/", shell: false, env: {}, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
    });
    let failure: string | undefined;
    const stop = (reason: string) => {
      if (failure) return;
      failure = reason;
      // bwrap --die-with-parent kills the init of the private PID namespace.
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    child.once("error", () => stop("isolation_unavailable"));
    files.forEach((bytes, index) => {
      const pipe = child.stdio[index + 3] as Writable;
      pipe.on("error", () => stop("isolation_unavailable"));
      pipe.end(bytes);
    });

    let size = 0;
    const chunks: Buffer[] = [];
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.on("error", () => stop("execution_failed"));
      stream.on("data", (chunk: Buffer) => {
        if (failure) return;
        size += chunk.length;
        if (size > MAX_OUTPUT) stop("output_limit");
        else if (stream === child.stdout) chunks.push(chunk);
      });
    }
    child.once("close", code => {
      clearTimeout(timer);
      if (failure || code !== 0) return reject(new Error(failure ?? "execution_failed"));
      try {
        const bytes = Buffer.concat(chunks);
        const value: unknown = JSON.parse(bytes.toString("utf8"));
        // Reject multiple messages, duplicate keys, invalid UTF-8 and trailing data.
        if (!Buffer.from(JSON.stringify(value)).equals(bytes)) throw new Error();
        resolve(value);
      } catch {
        reject(new Error("invalid_output"));
      }
    });
  });
}

export const executeIsolated: Execute = async (source, hash, input, timeoutMs) => {
  if (typeof source !== "string" || Buffer.byteLength(source) > MAX_SOURCE ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error("input_limit");
  }
  const artifact = Buffer.from(source);
  if (digest(artifact) !== hash || artifact.toString("utf8") !== source) throw new Error("hash_mismatch");
  let data: Buffer;
  try {
    data = Buffer.from(JSON.stringify(input));
  } catch {
    throw new Error("input_limit");
  }
  if (data.length > MAX_INPUT) throw new Error("input_limit");
  const mounts = await runtime().catch(() => { throw new Error("isolation_unavailable"); });
  const args = [
    "--cpu=1:1", "--as=1073741824:1073741824", "--data=134217728:134217728", "--core=0:0",
    "--nproc=1024:1024", "--nofile=64:64", "--fsize=1048576:1048576", "--", "/usr/bin/bwrap",
    "--die-with-parent", "--new-session", "--unshare-user", "--disable-userns", "--unshare-net",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--hostname", "sandbox", "--cap-drop", "ALL", "--clearenv",
    ...mounts, "--ro-bind-data", "3", "/candidate.mjs", "--ro-bind-data", "4", "/loader.mjs",
    "--ro-bind-data", "5", "/input.json", "--seccomp", "6", "--remount-ro", "/", "--chdir", "/",
    "--", "/node", "--max-old-space-size=32", "--max-semi-space-size=2", "--v8-pool-size=1",
    "--jitless", "--no-warnings", "--disallow-code-generation-from-strings", "--no-addons",
    "--permission", "--allow-fs-read=/loader.mjs", "--allow-fs-read=/candidate.mjs",
    "--allow-fs-read=/input.json", "/loader.mjs", hash,
  ];
  return invoke(args, [artifact, loader, data, filter()], timeoutMs);
};

export const checkIsolation = async (): Promise<void> => {
  const source = "export default x => x";
  const ok = await executeIsolated(source, digest(Buffer.from(source)), true, 3_000).catch(() => false);
  if (ok !== true) throw new Error("isolation_unavailable");
};
