import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExecutionIsolation, ProcessResult } from "../models/types.js";
import { ConfigurationError } from "./errors.js";
import { runCommand, type CommandOptions, type ShellOptions } from "./shell.js";

export function loadExecutionIsolation(env: NodeJS.ProcessEnv = process.env): ExecutionIsolation {
  const mode = env.WORKER_EXECUTION_ISOLATION?.trim() || "process";
  if (mode !== "process" && mode !== "bubblewrap") {
    throw new ConfigurationError("WORKER_EXECUTION_ISOLATION must be process or bubblewrap.");
  }
  const seconds = env.WORKER_COMMAND_TIMEOUT_SECONDS?.trim() || "300";
  if (!/^[1-9]\d{0,3}$/.test(seconds) || Number(seconds) > 3600) {
    throw new ConfigurationError("WORKER_COMMAND_TIMEOUT_SECONDS must be an integer from 1 to 3600.");
  }
  return { mode, timeoutMs: Number(seconds) * 1000 };
}

export async function withTemporaryDirectory<T>(prefix: string, run: (path: string) => Promise<T>): Promise<T> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await run(await realpath(path));
  } finally {
    await rm(path, { force: true, recursive: true, maxRetries: 2 });
  }
}

export async function executorDirectory(path: string): Promise<string> {
  const root = resolve(path);
  if (!path || root === "/" || root === "/usr" || root.startsWith("/usr/") || root === "/tmp" || root === "/home" ||
    await realpath(root) !== root || !(await lstat(root)).isDirectory()) {
    throw new ConfigurationError("Expected a dedicated executor directory without symbolic links.");
  }
  return root;
}

/** Only trusted adapters construct mounts. Never forward the parent environment to prlimit or bwrap. */
export function isolatedCommand(
  input: CommandOptions, mounts: string[], role: "project" | "codex",
): CommandOptions {
  const codex = role === "codex";
  const timeoutMs = input.timeoutMs;
  if (!timeoutMs || timeoutMs <= 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs > 2_147_483_647) {
    throw new ConfigurationError("An isolated command needs a bounded timeout.");
  }
  const cpu = Math.ceil(timeoutMs / 1000);
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp/home", TMPDIR: "/tmp", LANG: "C.UTF-8", CI: "true",
  };
  if (codex) {
    env.CODEX_HOME = "/codex";
    for (const key of ["CODEX_API_KEY", "OPENAI_API_KEY"]) {
      if (input.env?.[key]) env[key] = input.env[key];
    }
  }
  return {
    ...input, command: "/usr/bin/prlimit", cwd: "/", env,
    args: [
      `--cpu=${cpu}:${cpu}`, "--fsize=268435456:268435456", "--core=0:0", "--nofile=1024:1024",
      "--nproc=1024:1024", "--", "/usr/bin/bwrap", "--die-with-parent", "--new-session",
      "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--cap-drop", "ALL",
      ...(codex ? [] : ["--unshare-net", "--disable-userns"]),
      "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/sbin", "/sbin",
      "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev",
      "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
      ...(codex ? ["hosts", "resolv.conf", "nsswitch.conf", "ssl/certs"]
        .flatMap(file => ["--ro-bind-try", `/etc/${file}`, `/etc/${file}`]) : []),
      "--size", "268435456", "--tmpfs", "/tmp", "--dir", "/tmp/home",
      ...mounts, "--chdir", "/work", "--", input.command, ...input.args,
    ],
  };
}

export async function runIsolatedProjectCommand(
  command: string, options: ShellOptions, policy = loadExecutionIsolation(),
): Promise<ProcessResult> {
  if (policy.mode !== "bubblewrap") throw new ConfigurationError("Project isolation is disabled.");
  const workspace = await executorDirectory(options.cwd);
  const timeoutMs = Math.min(policy.timeoutMs, options.timeoutMs ?? policy.timeoutMs);
  // Only a private snapshot may be passed here, never the live checkout.
  return runCommand(isolatedCommand({ ...options, command: "/bin/sh", args: ["-c", command], timeoutMs },
    ["--bind", workspace, "/work"], "project"));
}

export async function checkExecutionIsolation(policy = loadExecutionIsolation()): Promise<boolean> {
  if (policy.mode !== "bubblewrap") return false;
  try {
    return await withTemporaryDirectory("worker-probe-", async cwd => {
      const probe = await runIsolatedProjectCommand("test -w /work && test -w /tmp && test ! -e /codex",
        { cwd, timeoutMs: 5_000, maxBufferBytes: 1024 }, policy);
      return probe.exitCode === 0 && !probe.timedOut;
    });
  } catch {
    return false;
  }
}

export async function assertExecutionIsolation(policy = loadExecutionIsolation()): Promise<void> {
  if (policy.mode === "bubblewrap" && !await checkExecutionIsolation(policy)) {
    throw new ConfigurationError("Bubblewrap unavailable. Check Linux user namespaces, bwrap and prlimit.");
  }
}
