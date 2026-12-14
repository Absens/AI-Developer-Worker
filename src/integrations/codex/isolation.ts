import { createHash } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { ConfigurationError } from "../../utils/errors.js";
import {
  executorDirectory, isolatedCommand, loadExecutionIsolation, withTemporaryDirectory,
} from "../../utils/executorIsolation.js";
import { runCommand, type CommandOptions } from "../../utils/shell.js";
import type { ProcessResult } from "../../models/types.js";

interface CodexMounts {
  readOnly: boolean;
  output?: string;
  images?: readonly string[];
}

// A fresh CLI home on every invocation. Only the session transcripts of the
// current checkout survive. Never expose the worker’s other projects or the
// whole parent CODEX_HOME, even to a read-only agent.
async function bindCodexHome(home: string, repository: string, persist: boolean, key: boolean): Promise<string[]> {
  const bindings = ["--size", "134217728", "--tmpfs", "/codex"];
  if (persist) {
    const pool = join(home, "worker-sessions");
    const id = createHash("sha256").update(repository).digest("hex");
    for (const dir of [pool, join(pool, id)]) {
      await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await executorDirectory(dir);
    }
    bindings.push("--bind", join(pool, id), "/codex/sessions");
  }
  for (const file of key ? ["config.toml"] : ["config.toml", "auth.json"]) {
    const path = join(home, file);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!info) continue;
    if (!info.isFile() || info.nlink !== 1) throw new ConfigurationError("Unsafe Codex configuration file.");
    bindings.push("--ro-bind", path, "/codex/" + file);
  }
  return bindings;
}

export async function buildIsolatedCodexCommand(input: CommandOptions, mounts: CodexMounts): Promise<CommandOptions> {
  const repository = await executorDirectory(input.cwd);
  const home = await executorDirectory(input.env?.CODEX_HOME ?? "");
  if (repository === home || repository.startsWith(home + "/") || home.startsWith(repository + "/")) {
    throw new ConfigurationError("CODEX_HOME and the repository must be separate directories.");
  }
  const paths = new Map<string, string>([[input.cwd, "/work"]]);
  const bindings = [
    mounts.readOnly ? "--ro-bind" : "--bind", repository, "/work",
    ...await bindCodexHome(home, repository, !!mounts.output, !!input.env?.CODEX_API_KEY?.trim()),
  ];
  for (const entry of await readdir(repository, { withFileTypes: true })) {
    if (entry.name === ".git") {
      if (!entry.isDirectory()) throw new ConfigurationError("Isolated Codex requires an ordinary .git directory.");
      bindings.push("--ro-bind", join(repository, ".git"), "/work/.git");
    } else if (entry.name === ".codex" || entry.name === ".agents") {
      if (!entry.isDirectory()) throw new ConfigurationError("Unsafe local Codex configuration.");
      bindings.push("--size", "1048576", "--tmpfs", "/work/" + entry.name, "--remount-ro", "/work/" + entry.name);
    } else if (/^(?:\.env(?:$|[._-])|\.npmrc$|\.netrc$|\.git-credentials$|auth\.json$)/i.test(entry.name)) {
      if (!entry.isFile()) throw new ConfigurationError("Unsafe credential file in executor workspace.");
      bindings.push("--ro-bind", "/dev/null", "/work/" + entry.name);
    }
  }
  if (mounts.output) {
    const output = await executorDirectory(mounts.output);
    bindings.push("--bind", output, "/result");
    for (const arg of input.args) {
      if (arg.startsWith(output + "/") && arg === join(output, basename(arg))) paths.set(arg, "/result/" + basename(arg));
    }
  }
  for (const [i, image] of (mounts.images ?? []).entries()) {
    if (!(await lstat(image)).isFile()) throw new ConfigurationError("Expected a regular image.");
    if (!isAbsolute(image) || await realpath(image) !== image) throw new ConfigurationError("Unsafe image path.");
    const dest = `/inputs/${i}.png`;
    paths.set(image, dest);
    bindings.push("--ro-bind", image, dest);
  }
  let command = input.command;
  if (isAbsolute(command) && !/^\/(?:usr|bin)\//.test(command)) {
    const binary = await lstat(command);
    if (!binary.isFile() || (binary.mode & 0o111) === 0 || await realpath(command) !== command) {
      throw new ConfigurationError("Expected an executable Codex binary.");
    }
    bindings.push("--ro-bind", command, "/tools/codex");
    command = "/tools/codex";
  }
  return isolatedCommand({ ...input, command, args: input.args.map(arg => paths.get(arg) ?? arg) }, bindings, "codex");
}

// Probes must not discover project-local configuration. A probe never sees a repository.
export async function runCodexProbe(input: CommandOptions, policy = loadExecutionIsolation()): Promise<ProcessResult> {
  return withTemporaryDirectory("codex-probe-", async cwd => {
    const probe = { ...input, cwd, timeoutMs: input.timeoutMs ?? 15_000 };
    return runCommand(policy.mode === "bubblewrap"
      ? await buildIsolatedCodexCommand(probe, { readOnly: true }) : probe);
  });
}

export async function readCodexOutput(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error("Invalid Codex output.");
    return await file.readFile("utf8");
  } finally { await file.close(); }
}
