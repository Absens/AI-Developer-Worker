import { mkdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { AppConfig, GitService } from "../../models/types.js";
import { ConfigurationError, PermanentTaskError } from "../../utils/errors.js";
import { buildExecutionEnvironment } from "../../utils/executionEnvironment.js";
import { withTemporaryDirectory } from "../../utils/executorIsolation.js";
import { Logger } from "../../utils/logger.js";
import { runCommand, runShellCommand } from "../../utils/shell.js";

const branchNameForIssue = (issueKey: string): string => `feature/ai-task-${issueKey}`;

const trimOutput = (text: string): string => text.trim();
const gitObjectId = (value: string): string => {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) throw new Error("Invalid Git object ID.");
  return value;
};
const escapeDoubleQuotes = (text: string): string => text.replace(/"/g, '\\"');
const sanitizeRemoteOutput = (text: string): string =>
  text.replace(/https:\/\/([^@\s]+)@/g, "https://***@");
const isHttpRemote = (value: string): boolean => /^https?:\/\//i.test(value);
const isLocalRemote = (value: string): boolean =>
  /^(?:\.{0,2}[\\/]|[A-Za-z]:[\\/]|\/)/.test(value) || value.startsWith("file://");

const convertRemoteToHttps = (value: string): string | null => {
  const sshLikeMatch = value.match(/^git@([^:]+):(.+)$/);
  if (sshLikeMatch) {
    return `https://${sshLikeMatch[1]}/${sshLikeMatch[2]}`;
  }

  const sshUrlMatch = value.match(/^ssh:\/\/(?:.+@)?([^/]+)\/(.+)$/);
  if (sshUrlMatch) {
    return `https://${sshUrlMatch[1]}/${sshUrlMatch[2]}`;
  }

  if (isHttpRemote(value)) {
    try {
      const url = new URL(value);
      url.username = "";
      url.password = "";
      return url.toString();
    } catch {
      return value;
    }
  }

  return null;
};

export class RepositoryGitService implements GitService {
  private remoteAuthEnv: NodeJS.ProcessEnv | undefined;
  private readonly commitIdentityEnv: NodeJS.ProcessEnv | undefined;
  private repositoryPrepared = false;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.commitIdentityEnv = this.buildCommitIdentityEnv();
  }

  async assertRepositoryReady(): Promise<void> {
    await this.ensureRepositoryPrepared();
    await this.ensureCommitIdentity();
    const remoteList = await this.run("git remote -v");
    if (remoteList.exitCode === 0) {
      this.logger.info("Detected repository remotes.", {
        remotes: sanitizeRemoteOutput(trimOutput(remoteList.stdout)),
      });
    }
    await this.ensureSuccess("git fetch --all --prune");
  }

  async getCurrentBranch(): Promise<string> {
    const result = await this.run("git rev-parse --abbrev-ref HEAD");
    if (result.exitCode !== 0) {
      throw new Error(`Unable to determine current branch: ${result.stderr}`);
    }
    return trimOutput(result.stdout);
  }

  async hasChanges(): Promise<boolean> {
    const result = await this.run("git status --porcelain");
    if (result.exitCode !== 0) {
      throw new Error(`Unable to inspect git status: ${result.stderr}`);
    }
    return trimOutput(result.stdout) !== "";
  }

  async hasDiffFromBase(): Promise<boolean> {
    const result = await this.run(`git diff --quiet ${this.config.baseBranch}...HEAD`);
    if (result.exitCode === 0) {
      return false;
    }
    if (result.exitCode === 1) {
      return true;
    }
    throw new Error(`Unable to compare with base branch: ${result.stderr}`);
  }

  async syncBaseBranch(): Promise<void> {
    await this.ensureRepositoryPrepared();
    await this.ensureSuccess("git fetch --all --prune");
    await this.ensureSuccess(`git checkout ${this.config.baseBranch}`);
    await this.ensureSuccess(`git pull origin ${this.config.baseBranch}`);
  }

  async checkoutTaskBranch(issueKey: string): Promise<string> {
    return this.checkoutBranch(branchNameForIssue(issueKey));
  }

  async checkoutBranch(branch: string): Promise<string> {
    const currentBranch = await this.getCurrentBranch();
    const dirty = await this.hasChanges();

    if (dirty && currentBranch !== branch) {
      throw new PermanentTaskError(
        `Repository has uncommitted changes on ${currentBranch}; refusing to switch tasks.`,
      );
    }

    if (currentBranch === branch && dirty) {
      this.logger.warn("Continuing on dirty task branch after restart.", { branch });
      await this.ensureRepositoryPrepared();
      await this.ensureSuccess("git fetch --all --prune");
      return branch;
    }

    await this.syncBaseBranch();

    const localBranchCheck = await this.run(`git branch --list ${branch}`);
    if (trimOutput(localBranchCheck.stdout) !== "") {
      await this.ensureSuccess(`git checkout ${branch}`);
      return branch;
    }

    await this.ensureRepositoryPrepared();
    const remoteBranchCheck = await this.run(`git ls-remote --heads origin ${branch}`);
    if (trimOutput(remoteBranchCheck.stdout) !== "") {
      await this.ensureSuccess(`git checkout -b ${branch} origin/${branch}`);
      return branch;
    }

    await this.ensureSuccess(`git checkout -b ${branch}`);
    return branch;
  }

  async getDiffFromBase(): Promise<string> {
    const result = await this.run(`git diff --find-renames ${this.config.baseBranch}...HEAD`);
    if (result.exitCode !== 0) {
      throw new Error(`Unable to collect diff from base branch: ${result.stderr}`);
    }

    return result.stdout.trim();
  }

  async getChangedFilesFromBase(): Promise<string[]> {
    const result = await this.run(`git diff --name-only ${this.config.baseBranch}...HEAD`);
    if (result.exitCode !== 0) {
      throw new Error(`Unable to list changed files from base branch: ${result.stderr}`);
    }

    const worktreeResult = await this.run("git status --porcelain");
    if (worktreeResult.exitCode !== 0) {
      throw new Error(`Unable to inspect changed working tree files: ${worktreeResult.stderr}`);
    }

    const committedFiles = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const worktreeFiles = worktreeResult.stdout
      .split(/\r?\n/)
      .map((line) => line.slice(3).trim())
      .map((line) => line.split(" -> ").at(-1)?.trim() ?? line)
      .filter(Boolean);

    return [...new Set([...committedFiles, ...worktreeFiles])];
  }

  async getHeadSha(): Promise<string> {
    const result = await this.run("git rev-parse HEAD");
    if (result.exitCode !== 0) {
      throw new Error(`Unable to determine HEAD commit: ${result.stderr}`);
    }

    return trimOutput(result.stdout);
  }

  private async treeCommand(args: string[], overrides: NodeJS.ProcessEnv = {}): Promise<string> {
    const cwd = resolve(this.config.repoPath);
    const result = await runCommand({
      command: "git", args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      cwd, timeoutMs: 30_000, maxBufferBytes: 16_384,
      env: {
        ...buildExecutionEnvironment("git", {}, { PATH: process.env.PATH }),
        GIT_WORK_TREE: cwd, GIT_DIR: join(cwd, ".git"),
        GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
        GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
        GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0",
        ...overrides,
      },
    });
    if (result.timedOut || result.exitCode !== 0) throw new Error("Git tree command failed.");
    return result.stdout.trim();
  }

  async getHeadTree(expectedCommit?: string): Promise<string> {
    try {
      const ref = expectedCommit === undefined ? "HEAD" : gitObjectId(expectedCommit);
      if (expectedCommit !== undefined && await this.treeCommand(["rev-parse", "--verify", "HEAD^{commit}"]) !== ref) {
        throw new Error("HEAD changed.");
      }
      return gitObjectId(await this.treeCommand(["rev-parse", "--verify", ref + "^{tree}"]));
    } catch {
      throw new PermanentTaskError("Cannot read the committed Git tree.");
    }
  }

  async getValidationTree(): Promise<string> {
    try {
      return await withTemporaryDirectory("worker-validation-", async directory => {
        const root = await realpath(this.config.repoPath);
        if (directory.startsWith(root + sep)) throw new Error("Invalid temporary directory.");
        const head = gitObjectId(await this.treeCommand(["rev-parse", "--verify", "HEAD^{commit}"]));
        const common = await this.treeCommand(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
        if (!isAbsolute(common)) throw new Error("Invalid Git directory.");

        // Keep only blobs and trees in the real object database for withGitTreeWorkspace.
        // Private metadata also prevents checkout-local filters from running during add.
        await mkdir(join(directory, "refs"));
        await writeFile(join(directory, "HEAD"), head + "\n");
        if (head.length === 64) {
          await writeFile(join(directory, "config"), "[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n");
        }
        const env = {
          GIT_DIR: directory, GIT_INDEX_FILE: join(directory, "index"),
          GIT_OBJECT_DIRECTORY: join(common, "objects"),
        };
        await this.treeCommand(["read-tree", "HEAD"], env);
        await this.treeCommand(["-c", "core.excludesFile=" + join(common, "info", "exclude"), "add", "-A"], env);
        return gitObjectId(await this.treeCommand(["write-tree"], env));
      });
    } catch {
      throw new PermanentTaskError("Cannot prepare the Git tree for validation.");
    }
  }

  async commit(message: string): Promise<void> {
    await this.ensureSuccess("git add -A");
    const commitCommand = this.config.gitCommitNoVerify
      ? `git commit --no-verify -m "${message.replace(/"/g, '\\"')}"`
      : `git commit -m "${message.replace(/"/g, '\\"')}"`;
    this.logger.info("Creating git commit.", {
      skipHooks: this.config.gitCommitNoVerify,
    });
    const result = await this.run(commitCommand);
    if (result.exitCode !== 0) {
      throw new Error(
        [
          `Git commit failed with exit code ${result.exitCode}.`,
          this.config.gitCommitNoVerify
            ? "Repository hooks were skipped for this worker commit."
            : "Repository hooks were enabled for this worker commit. Set GIT_COMMIT_NO_VERIFY=true to bypass repository hooks and rely on TEST_COMMAND/LINT_COMMAND instead.",
          (result.stderr || result.stdout).trim(),
        ]
          .filter(Boolean)
          .join("\n\n"),
      );
    }
  }

  async getReviewBaseSha(): Promise<string> {
    const base = this.config.baseBranch;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(base)) throw new PermanentTaskError("Invalid review base.");
    const result = await this.run(`git merge-base refs/heads/${base} HEAD`);
    if (result.exitCode !== 0) throw new PermanentTaskError("Cannot determine review base.");
    return result.stdout.trim();
  }

  async push(branch: string, reviewedCommit?: string): Promise<void> {
    if (reviewedCommit !== undefined) {
      const remote = this.config.gitRemoteName;
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(reviewedCommit) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(remote) ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch) || branch === "main" || branch === this.config.baseBranch ||
          branch.includes("..") || branch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock")) ||
          branch.endsWith(".")) {
        throw new PermanentTaskError("Invalid reviewed commit or destination.");
      }
      await this.ensureRepositoryPrepared();
      // Push the reviewed object even if the local branch moves. Do not let a
      // repository's mirror/followTags settings publish any other references.
      const result = await runCommand({
        command: "git", cwd: this.config.repoPath, timeoutMs: 120_000, maxBufferBytes: 16_384,
        args: [
          "-c", `remote.${remote}.mirror=false`, "-c", "credential.helper=", "-c", "http.followRedirects=false",
          "push", "--no-follow-tags", "--recurse-submodules=no",
          ...(this.config.gitCommitNoVerify ? ["--no-verify"] : []),
          "--", remote, `${reviewedCommit}^{commit}:refs/heads/${branch}`,
        ],
        env: {
          ...buildExecutionEnvironment("git", this.remoteAuthEnv),
          GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "file:http:https",
        },
      });
      if (result.timedOut || result.exitCode !== 0) throw new Error("Cannot push the reviewed Git commit.");
      return;
    }
    await this.ensureRepositoryPrepared();
    const pushCommand = this.config.gitCommitNoVerify
      ? `git push --no-verify -u origin ${branch}`
      : `git push -u origin ${branch}`;
    await this.ensureSuccess(pushCommand);
  }

  private async ensureSuccess(command: string): Promise<void> {
    const result = await this.run(command);
    if (result.exitCode !== 0) {
      throw new Error(`Command failed: ${command}\n${result.stderr || result.stdout}`);
    }
  }

  private async ensureRepositoryPrepared(): Promise<void> {
    if (this.repositoryPrepared) {
      return;
    }

    const remoteName = this.config.gitRemoteName;
    const fetchUrl = await this.getRemoteUrl(remoteName);
    const pushUrl = await this.getRemoteUrl(remoteName, true);
    const desiredFetchUrl = this.resolveDesiredRemoteUrl(fetchUrl);
    const desiredPushUrl = this.resolveDesiredRemoteUrl(pushUrl);

    if (desiredFetchUrl !== fetchUrl) {
      this.logger.warn("Rewriting git fetch remote to HTTPS for worker access.", {
        remoteName,
        from: sanitizeRemoteOutput(fetchUrl),
        to: sanitizeRemoteOutput(desiredFetchUrl),
      });
      const result = await this.run(
        `git remote set-url ${remoteName} "${escapeDoubleQuotes(desiredFetchUrl)}"`,
        undefined,
      );
      if (result.exitCode !== 0) {
        throw new ConfigurationError(
          `Unable to rewrite fetch remote ${remoteName} to HTTPS. ${result.stderr || result.stdout}`,
        );
      }
    }

    if (desiredPushUrl !== pushUrl) {
      this.logger.warn("Rewriting git push remote to HTTPS for worker access.", {
        remoteName,
        from: sanitizeRemoteOutput(pushUrl),
        to: sanitizeRemoteOutput(desiredPushUrl),
      });
      const result = await this.run(
        `git remote set-url --push ${remoteName} "${escapeDoubleQuotes(desiredPushUrl)}"`,
        undefined,
      );
      if (result.exitCode !== 0) {
        throw new ConfigurationError(
          `Unable to rewrite push remote ${remoteName} to HTTPS. ${result.stderr || result.stdout}`,
        );
      }
    }

    this.remoteAuthEnv = this.buildRemoteAuthEnv(desiredFetchUrl);
    this.repositoryPrepared = true;
  }

  private async ensureCommitIdentity(): Promise<void> {
    const authorResult = await this.run("git var GIT_AUTHOR_IDENT");
    const committerResult = await this.run("git var GIT_COMMITTER_IDENT");
    if (authorResult.exitCode === 0 && committerResult.exitCode === 0) {
      return;
    }

    throw new ConfigurationError(
      [
        "Git commit identity is not configured for the mounted repository.",
        "Set git user.name and user.email in that repository, or provide GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL to the worker environment.",
        (authorResult.stderr || authorResult.stdout).trim(),
        (committerResult.stderr || committerResult.stdout).trim(),
      ]
        .filter(Boolean)
        .join(" "),
    );
  }

  private async getRemoteUrl(remoteName: string, push = false): Promise<string> {
    const command = push
      ? `git remote get-url --push ${remoteName}`
      : `git remote get-url ${remoteName}`;
    const result = await this.run(command, undefined);
    if (result.exitCode !== 0) {
      throw new ConfigurationError(
        `Unable to determine git remote URL for ${remoteName}. ${result.stderr || result.stdout}`,
      );
    }

    return trimOutput(result.stdout);
  }

  private resolveDesiredRemoteUrl(currentRemoteUrl: string): string {
    if (this.config.gitRepositoryUrl) {
      return this.config.gitRepositoryUrl;
    }

    if (isLocalRemote(currentRemoteUrl)) {
      return currentRemoteUrl;
    }

    const httpsRemoteUrl = convertRemoteToHttps(currentRemoteUrl);
    if (!httpsRemoteUrl) {
      throw new ConfigurationError(
        `Unsupported git remote URL format for worker repository: ${currentRemoteUrl}`,
      );
    }

    return httpsRemoteUrl;
  }

  private buildRemoteAuthEnv(remoteUrl: string): NodeJS.ProcessEnv | undefined {
    if (!isHttpRemote(remoteUrl)) {
      return undefined;
    }

    const origin = new URL(remoteUrl).origin;
    const credentials = Buffer.from(
      `${this.config.gitRepositoryUsername}:${this.config.gitRepositoryToken}`,
      "utf8",
    ).toString("base64");

    return {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: Basic ${credentials}`,
    };
  }

  private buildCommitIdentityEnv(): NodeJS.ProcessEnv | undefined {
    if (!this.config.gitAuthorName || !this.config.gitAuthorEmail) {
      return undefined;
    }

    return {
      GIT_AUTHOR_NAME: this.config.gitAuthorName,
      GIT_AUTHOR_EMAIL: this.config.gitAuthorEmail,
      GIT_COMMITTER_NAME: this.config.gitAuthorName,
      GIT_COMMITTER_EMAIL: this.config.gitAuthorEmail,
    };
  }

  private run(command: string, env?: NodeJS.ProcessEnv) {
    const needsRemoteAuth = /^git (?:fetch|pull|push|ls-remote)(?:\s|$)/.test(command);
    this.logger.info("Running git command.", { command });
    return runShellCommand(command, {
      cwd: this.config.repoPath,
      env: buildExecutionEnvironment("git", {
        ...(needsRemoteAuth ? this.remoteAuthEnv : {}),
        ...env,
        ...(this.commitIdentityEnv ?? {}),
      }),
    });
  }
}
