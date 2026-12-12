import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildExecutionEnvironment } from "../../utils/executionEnvironment.js";
import type { RepositoryProfile } from "../../models/types.js";

const run = promisify(execFile);

// Read immutable blobs, never the active task's working tree.
export const readDeveloperSnapshot = async (
  profile: Pick<RepositoryProfile, "repoPath" | "baseBranch">,
  paths: readonly string[],
  discoverTests = false,
): Promise<{ commit: string; files: Map<string, string> }> => {
  const git = async (...args: string[]) => (await run("git", args, {
    cwd: profile.repoPath, env: buildExecutionEnvironment("git"),
    timeout: 10_000, maxBuffer: 2_000_000, encoding: "utf8",
  })).stdout;
  const local = "refs/heads/" + profile.baseBranch;
  const remote = "refs/remotes/origin/" + profile.baseBranch;
  await git("check-ref-format", local);
  const refs = (await git("for-each-ref", "--format=%(refname)", remote, local)).trim().split(/\r?\n/);
  const ref = refs.includes(remote) ? remote : local;
  const commit = (await git("rev-parse", "--verify", ref + "^{commit}")).trim();
  const read = (file: string) => git("cat-file", "blob", commit + ":" + file);
  const manifest = JSON.parse(await read("package.json"));
  if (manifest.name !== "ai-developer-worker") throw new Error("Unexpected Developer package.");
  const found = (await git("ls-tree", "-r", "--name-only", commit, "--", ...paths)).split(/\r?\n/);
  const files = new Map<string, string>();
  // Discover newly disabled tests even in modules added after the worker was built.
  if (discoverTests) {
    const matches = await git("grep", "-l", "-E", "^[[:space:]]*(describe|it|test)[.](skip|only)[(]",
      commit, "--", "tests/**/*.ts", "tests/*.ts").catch((error: unknown) => {
        if ((error as { code?: number }).code === 1) return "";
        throw error;
      });
    for (const match of matches.split(/\r?\n/).slice(0, 20)) {
      const file = match.slice(commit.length + 1);
      if (/^tests\/[a-zA-Z0-9._/-]{1,140}\.ts$/.test(file)) files.set(file, await read(file));
    }
  }
  for (const path of paths) {
    if (found.includes(path)) files.set(path, await read(path));
  }
  return { commit, files };
};
