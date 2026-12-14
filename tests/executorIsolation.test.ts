import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runQualityGates } from "../src/domain/qualityGates.js";
import { captureAcceptancePreview, readAsset, deleteBuild } from "../src/integrations/acceptancePreviewStore.js";
import { buildIsolatedCodexCommand, readCodexOutput } from "../src/integrations/codex/isolation.js";
import { CliCodexRunner } from "../src/integrations/codex/runner.js";
import type { AppConfig } from "../src/models/types.js";
import {
  checkExecutionIsolation, isolatedCommand, loadExecutionIsolation, runIsolatedProjectCommand, withTemporaryDirectory,
} from "../src/utils/executorIsolation.js";
import { Logger } from "../src/utils/logger.js";

const policy = loadExecutionIsolation({ WORKER_EXECUTION_ISOLATION: "bubblewrap", WORKER_COMMAND_TIMEOUT_SECONDS: "10" });
let root: string, cwd: string, home: string, output: string;
beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "worker-isolation-test-"));
  cwd = join(root, "project");
  home = join(root, "codex");
  output = join(root, "output");
  for (const dir of [cwd, home, output, join(cwd, ".git")]) await mkdir(dir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

describe("Execution isolation policy", () => {
  it("keeps process mode explicit, rejects invalid settings, and never falls back to shell", async () => {
    const normal = loadExecutionIsolation({});
    expect(normal).toEqual({ mode: "process", timeoutMs: 300_000 });
    expect(await checkExecutionIsolation(normal)).toBe(false);
    await expect(runIsolatedProjectCommand("touch marker", { cwd }, normal)).rejects.toThrow();
    expect(existsSync(join(cwd, "marker"))).toBe(false);
    expect(() => loadExecutionIsolation({ WORKER_EXECUTION_ISOLATION: "auto" })).toThrow(/ISOLATION/);
    for (const value of ["0", "-1", "99s", "3601", "1.5"]) {
      expect(() => loadExecutionIsolation({ WORKER_COMMAND_TIMEOUT_SECONDS: value })).toThrow(/TIMEOUT/);
    }
  });

  it("limits the whole invocation and removes inherited credentials, including explicit allowlisted values", () => {
    const options = isolatedCommand({
      cwd, command: "/bin/sh", args: ["-c", "echo ok"], timeoutMs: 4100,
      env: { GITLAB_TOKEN: "private", CODEX_API_KEY: "private", NODE_OPTIONS: "private", EXTRA: "private" },
    }, ["--bind", cwd, "/work"], "project");
    expect(options.command).toBe("/usr/bin/prlimit");
    expect(options.args).toEqual(expect.arrayContaining(["--cpu=5:5", "--core=0:0", "--unshare-net", "--unshare-pid",
      "--unshare-user", "--die-with-parent", "--disable-userns", "--new-session", "--cap-drop"]));
    expect(JSON.stringify(options)).not.toContain("private");
    expect(options.env?.HOME).toBe("/tmp/home");
    expect(options.args.slice(-4)).toEqual(["--", "/bin/sh", "-c", "echo ok"]);
  });

  it("rejects links, unsafe home paths, and redirected output", async () => {
    const input = { cwd, command: "codex", args: [], timeoutMs: 5000, env: { CODEX_HOME: cwd } };
    await expect(buildIsolatedCodexCommand(input, { readOnly: false })).rejects.toThrow();
    await symlink(output, join(cwd, ".env"));
    await expect(buildIsolatedCodexCommand({ ...input, env: { CODEX_HOME: home } }, { readOnly: false })).rejects.toThrow();
    const path = join(output, "message");
    await symlink(join(cwd, "file"), path);
    await writeFile(join(cwd, "file"), "private");
    await expect(readCodexOutput(path)).rejects.toThrow();
  });

  it("mounts only the CLI files and the current checkout's sessions, keeping frontend secrets out", async () => {
    const input = { cwd, command: "codex", args: ["-C", cwd, "--output-last-message", join(output, "last")],
      timeoutMs: 3000, env: { CODEX_HOME: home, CODEX_API_KEY: "key", TELEGRAM_BOT_TOKEN: "other" } };
    await writeFile(join(home, "auth.json"), "{}");
    const a = await buildIsolatedCodexCommand(input, { readOnly: true, output });
    const b = await buildIsolatedCodexCommand({ ...input, cwd: output }, { readOnly: false });
    expect(a.env?.CODEX_API_KEY).toBe("key");
    expect(a.env?.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(a.args).not.toContain(home);
    expect(a.args).not.toContain(join(home, "auth.json"));
    expect(a.args).toContain("/codex/sessions");
    expect(b.args).not.toContain("/codex/sessions");
    expect(a.args.at(a.args.indexOf(cwd) - 1)).toBe("--ro-bind");
    expect(a.args.slice(-4)).toEqual(["-C", "/work", "--output-last-message", "/result/last"]);
  });

  it("rejects option-like session ids even before invoking the CLI", async () => {
    const runner = new CliCodexRunner({} as AppConfig, new Logger());
    await expect(runner.runResume("--yolo", "test")).rejects.toThrow(/thread ID/);
  });
});

describe.runIf(process.env.WORKER_TEST_BUBBLEWRAP === "1")("Real Linux executor isolation", () => {
  beforeEach(() => {
    vi.stubEnv("WORKER_EXECUTION_ISOLATION", "bubblewrap");
    vi.stubEnv("GITLAB_TOKEN", "worker-only");
  });

  it("shares only disposable build outputs between quality gates", async () => {
    await writeFile(join(cwd, ".env"), "private");
    await writeFile(join(cwd, "source"), "current");
    const config = {
      repoPath: cwd, lintCommand: "test ! -e .git && test ! -e .env && test -z \"$GITLAB_TOKEN\" && cp source compiled",
      testCommand: "grep -q current compiled && echo changed > source",
      buildCommand: "grep -q changed source",
    } as AppConfig;
    const results = await runQualityGates(config, { cwd });
    expect(results.filter(result => result.status === "failed")).toEqual([]);
    expect(results.filter(result => result.status === "passed")).toHaveLength(3);
    expect(await readFile(join(cwd, "source"), "utf8")).toBe("current");
    expect(existsSync(join(cwd, "compiled"))).toBe(false);
  });

  it("captures only the isolated build of the candidate Git tree before cleanup", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "--template=", "-b", "main");
    await writeFile(join(cwd, "page"), "<h1>New build</h1>");
    git("add", "page");
    const tree = git("write-tree");
    await writeFile(join(cwd, "page"), "a later edit");
    await mkdir(join(cwd, "dist"));
    await writeFile(join(cwd, "dist/index.html"), "stale");
    vi.stubEnv("WORKER_PREVIEW_ROOT", join(root, "preview"));
    const config = {
      repoPath: cwd, lintCommand: 'test ! -e .git && test ! -e dist && test -z "$GITLAB_TOKEN"',
      testCommand: "grep -q 'New build' page", buildCommand: "mkdir dist && cp page dist/index.html",
    } as AppConfig;
    let workspace: string | undefined;
    const checks = await runQualityGates(config, { cwd, validationTree: tree, onValidated: async path => {
      workspace = path;
      const preview = await captureAcceptancePreview(path, "dist", "/");
      try {
        expect((await readAsset(preview, "/", true)).body.toString()).toBe("<h1>New build</h1>");
      } finally { await deleteBuild(preview); }
    } });
    expect(checks.filter(c => c.status === "failed")).toEqual([]);
    expect(workspace).toBeTruthy();
    expect(existsSync(workspace!)).toBe(false);
    expect(await readFile(join(cwd, "dist/index.html"), "utf8")).toBe("stale");
  });

  it("times out even with a background child and cleans up on errors", async () => {
    expect(await checkExecutionIsolation(policy)).toBe(true);
    let path = "";
    await expect(withTemporaryDirectory("worker-sleep-", async cwd => {
      path = cwd;
      const result = await runIsolatedProjectCommand("sleep 20 & wait", { cwd, timeoutMs: 300 }, policy);
      expect(result.timedOut).toBe(true);
      throw new Error("stop");
    })).rejects.toThrow("stop");
    expect(existsSync(path)).toBe(false);
  }, 10_000);

  it("runs a fake CLI through the real sandbox for edits, read-only resume and review", async () => {
    const script = join(root, "fake-codex");
    await mkdir(join(cwd, ".codex"));
    await writeFile(join(cwd, ".codex", "config.toml"), "do not load");
    await writeFile(join(cwd, ".env"), "hidden");
    await writeFile(join(home, "private"), "not mounted");
    await writeFile(join(home, "auth.json"), "{}");
    await writeFile(join(cwd, ".git", "config"), "unchanged");
    const image = join(root, "input.png");
    await writeFile(image, "image");
    await writeFile(script, `#!/bin/sh
set -eu
test "$PWD" = /work
test ! -e /codex/private && test ! -e /work/.codex/config.toml || exit 2
test ! -s /work/.env
test -z "\${GITLAB_TOKEN:-}" || exit 3
if touch .git/private 2>/dev/null; then exit 4; fi
out= mode=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --sandbox) shift; mode="$1" ;;
    --output-last-message) shift; out="$1" ;;
    --image) shift; grep -q image "$1" ;;
    --output-schema) shift; test -s "$1" ;;
    --yolo|--full-auto|danger-full-access) exit 6 ;;
  esac
  shift
done
if [ "$mode" = workspace-write ]; then
  touch /work/created /codex/sessions/previous
else
  test "$mode" = read-only
  test -f /codex/sessions/previous
  if touch /work/intruder 2>/dev/null; then exit 5; fi
fi
cat > /dev/null
echo "$mode" > "$out"
echo '{"type":"turn.completed"}'
`, { mode: 0o700 });
    const config = { repoPath: cwd, codexCliCommand: script, codexCliArgs: ["--yolo"], codexExecArgs: ["--full-auto"],
      codexSandbox: "danger-full-access", codexHome: home, codexTimeoutMs: 6000, codexProgressLogIntervalMs: 5000,
      codexQuestionMarker: "QUESTION", baseBranch: "main" } as AppConfig;
    const logger = new Logger();
    vi.spyOn(logger, "info").mockImplementation(() => {});
    const runner = new CliCodexRunner(config, logger);
    const initial = await runner.runInitial("dummy", undefined, { imagePaths: [image], outputSchema: { type: "object" } });
    expect(initial.finalMessage?.trim()).toBe("workspace-write");
    expect((await runner.runResume("thread-1", "dummy", undefined, { sandbox: "read-only" })).finalMessage?.trim()).toBe("read-only");
    expect((await runner.runReview("dummy")).finalMessage?.trim()).toBe("read-only");
    expect(existsSync(join(cwd, "created"))).toBe(true);
    expect(existsSync(join(cwd, "intruder"))).toBe(false);
    expect(existsSync(join(cwd, ".git", "private"))).toBe(false);
  });
});
