import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { PermanentTaskError } from "../../utils/errors.js";
import { buildExecutionEnvironment } from "../../utils/executionEnvironment.js";

const execute = promisify(execFile);
const git = async (cwd: string, ...args: string[]): Promise<Buffer> => {
  const { stdout } = await execute("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "buffer", env: buildExecutionEnvironment("git"), timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
};
const head = async (cwd: string): Promise<string> => (await git(cwd, "rev-parse", "HEAD")).toString().trim();
const snapshot = async (cwd: string): Promise<{ branch: string; sha: string }> => {
  const branch = await git(cwd, "symbolic-ref", "HEAD");
  const sha = await head(cwd);
  if ((await git(cwd, "status", "--porcelain")).length) {
    throw new PermanentTaskError("Team implementation requires a clean working tree.");
  }
  return { branch: branch.toString(), sha };
};

const clone = async (source: string, destination: string): Promise<void> => {
  await git(source, "clone", "--no-local", "--depth=1", "--no-tags", "--", source, destination);
  await git(destination, "remote", "remove", "origin");
  if (await head(destination) !== await head(source)) throw new PermanentTaskError("Team baseline changed.");
};

const diff = (cwd: string, base: string): Promise<Buffer> =>
  git(cwd, "diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", base, "--");

export async function withTeamWorkspace(
  repoPath: string,
  work: (workspace: {
    staging: string;
    collect: (files: string[], run: (path: string) => Promise<void>) => Promise<Buffer>;
    integrate: (patches: Buffer[]) => Promise<void>;
  }) => Promise<void>,
  checkLease?: () => Promise<void>,
): Promise<void> {
  const repo = resolve(repoPath);
  const original = await snapshot(repo);
  const root = await mkdtemp(join(tmpdir(), "worker-team-"));
  const staging = join(root, "integration");
  let counter = 0;
  try {
    await clone(repo, staging);
    const base = await head(staging);
    if (original.sha !== base) throw new PermanentTaskError("Team baseline changed.");
    await work({
      staging,
      async collect(files, run) {
        const path = join(root, `agent-${++counter}`);
        await clone(staging, path);
        const start = await head(path);
        await run(path);
        await git(path, "add", "-A");
        const raw = await git(path, "diff", "--cached", "--raw", "-z", "--no-renames", start, "--");
        const entries = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\0");
        if (!raw.length) throw new PermanentTaskError("Team agent produced no changes.");
        for (let i = 0; i < entries.length - 1; i += 2) {
          if (!files.includes(entries[i + 1] ?? "") || !/^:(100644|100755|000000) (100644|100755|000000) /.test(entries[i] ?? "")) {
            throw new PermanentTaskError("Team agent changed an unassigned file or unsupported file type.");
          }
        }
        return diff(path, start);
      },
      async integrate(patches) {
        const file = join(root, "agent.patch");
        for (const patch of patches) {
          await writeFile(file, patch);
          await git(staging, "apply", "--index", "--", file);
        }
        await git(staging, "-c", "user.name=Team", "-c", "user.email=team@localhost",
          "commit", "--no-gpg-sign", "-m", "Integrate team wave");
      },
    });
    const combined = join(root, "combined.patch");
    await writeFile(combined, await diff(staging, base));
    const current = await snapshot(repo);
    if (original.branch !== current.branch || original.sha !== current.sha) {
      throw new PermanentTaskError("Task branch changed during team execution.");
    }
    await checkLease?.();
    await git(repo, "apply", "--index", "--", combined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
