import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { RepositoryGitService } from "../src/integrations/git/service.js";
import { withGitTreeWorkspace } from "../src/integrations/settings/diagnosticWorkspace.js";
import type { AppConfig } from "../src/models/types.js";
import { withTemporaryDirectory } from "../src/utils/executorIsolation.js";
import { Logger } from "../src/utils/logger.js";

const execute = promisify(execFile);
const service = (repoPath: string) => new RepositoryGitService({ repoPath } as AppConfig, new Logger());

describe.skipIf(process.platform !== "linux")("Git validation tree", () => {
  it.each(["sha1", "sha256"])("exports the exact %s candidate without touching the working index", async format => {
    await withTemporaryDirectory("validation-tree-test-", async cwd => {
      const git = (...args: string[]) => execute("git", args, {
        cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
      const write = (file: string, value: string) => writeFile(join(cwd, file), value);
      await git("init", "--template=", "--object-format=" + format, "-b", "main");
      await git("config", "user.name", "Test");
      await git("config", "user.email", "test@example.test");
      await write(".gitignore", "ignored\n");
      await write(".gitattributes", "tracked filter=local\n");
      await write("tracked", "committed");
      await write("deleted", "old");
      await git("add", "-A");
      await git("commit", "-m", "baseline");

      await write("tracked", "staged");
      await git("add", "tracked");
      await write("tracked", "validated");
      await write("new file", "new");
      await unlink(join(cwd, "deleted"));
      await write("ignored", "ignored");
      await mkdir(join(cwd, ".git/info"), { recursive: true });
      await write(".git/info/exclude", "local-only\n");
      await write("local-only", "also ignored");
      const index = await readFile(join(cwd, ".git/index"));
      await git("config", "core.hooksPath", cwd);
      await writeFile(join(cwd, "post-index-change"), "#!/bin/sh\ntouch hook-ran\n", { mode: 0o755 });
      await git("config", "filter.local.clean", "touch filter-ran && cat");

      const repo = service(cwd);
      const original = await repo.getHeadTree();
      const before = (await git("rev-parse", "HEAD")).stdout.trim();
      expect(await repo.getHeadTree(before)).toEqual(original);
      const tree = await repo.getValidationTree();
      expect(tree).toHaveLength(format === "sha1" ? 40 : 64);
      expect(tree).not.toEqual(original);
      expect(await repo.getHeadTree()).toEqual(original);
      expect(await readFile(join(cwd, ".git/index"))).toEqual(index);
      expect(await readFile(join(cwd, "tracked"), "utf8")).toEqual("validated");
      expect(await readdir(cwd)).not.toContain("hook-ran");
      expect(await readdir(cwd)).not.toContain("filter-ran");
      await withGitTreeWorkspace(cwd, tree, async workspace => {
        expect((await readdir(workspace)).sort()).toEqual([".gitattributes", ".gitignore", "new file", "post-index-change", "tracked"]);
        expect(await readFile(join(workspace, "tracked"), "utf8")).toEqual("validated");
        expect(await readFile(join(workspace, "new file"), "utf8")).toEqual("new");
      });
      await git("config", "--unset", "core.hooksPath");
      await git("config", "--unset", "filter.local.clean");
      await git("add", "-A");
      await git("commit", "-m", "candidate");
      expect(await repo.getHeadTree()).toEqual(tree);
      await expect(repo.getHeadTree(before)).rejects.toThrow(/Cannot read/);
      await expect(repo.getHeadTree("HEAD")).rejects.toThrow(/Cannot read/);
    });
  });

  it("pushes only the pinned commit to a task ref despite a moving branch and mirror/tag configuration", async () => {
    await withTemporaryDirectory("validation-push-test-", async root => {
      const cwd = join(root, "project");
      const remote = join(root, "remote.git");
      await mkdir(cwd);
      const git = (...args: string[]) => execute("git", args, {
        cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
      await git("init", "--template=", "-b", "feature/test");
      await git("init", "--template=", "--bare", remote);
      await git("config", "user.name", "Test");
      await git("config", "user.email", "test@example.test");
      await git("remote", "add", "review", remote);
      await git("config", "remote.review.mirror", "true");
      await git("config", "push.followTags", "true");
      await git("commit", "--allow-empty", "-m", "approved");
      const commit = (await git("rev-parse", "HEAD")).stdout.trim();
      await git("tag", "-a", "v1", "-m", "must remain local");
      await git("commit", "--allow-empty", "-m", "unreviewed");
      const repo = new RepositoryGitService({
        repoPath: cwd, gitRemoteName: "review", baseBranch: "stable", gitCommitNoVerify: true,
      } as AppConfig, new Logger());
      for (const invalid of ["main", "stable", "feature/../main", "feature/test:main", "feature/.blocked"]) {
        await expect(repo.push(invalid, commit)).rejects.toThrow(/Invalid reviewed commit/);
      }
      await expect(repo.push("feature/test", "HEAD")).rejects.toThrow(/Invalid reviewed commit/);
      await repo.push("feature/test", commit);
      expect((await git("--git-dir", remote, "show-ref")).stdout.trim()).toBe(commit + " refs/heads/feature/test");
    });
  });

  it("fails closed without disclosing paths or Git diagnostic output", async () => {
    await withTemporaryDirectory("validation-tree-test-", async cwd => {
      const repo = service(cwd);
      await expect(repo.getValidationTree()).rejects.toThrow(/^Cannot prepare the Git tree for validation\.$/);
      await expect(repo.getHeadTree()).rejects.toThrow(/^Cannot read the committed Git tree\.$/);
    });
  });
});
