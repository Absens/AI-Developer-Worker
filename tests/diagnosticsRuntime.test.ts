import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManagedSettingsService } from "../src/domain/settings/service.js";
import { MemorySettingsStore } from "../src/domain/settings/store.js";
import { TokenCipher } from "../src/domain/settings/tokenCipher.js";
import type { ProjectDefinition } from "../src/domain/settings/types.js";
import { createDiagnosticsRuntime } from "../src/integrations/settings/diagnosticsRuntime.js";
import { ManagedWorkspace } from "../src/integrations/settings/workspace.js";
import type { CodexGlobalConfig } from "../src/models/types.js";

const execute = promisify(execFile);
const projectId = randomUUID();
const definition: ProjectDefinition = {
  name: "Example", baseBranch: "main", gitlabProjectId: "42", connectionId: "connection",
  testCommand: "echo unexpected > ran", lintCommand: "echo unexpected > ran", maxFixAttempts: 1, timeoutSeconds: 30,
};
let root: string;
let cwd: string;
let codex: CodexGlobalConfig;

beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "diagnostic-runtime-"));
  cwd = join(root, projectId);
  codex = {
    home: join(root, "codex"), cliCommand: process.execPath, cliArgs: [join(root, "fake.cjs")],
    sandbox: "read-only", execArgs: [], timeoutMs: 15_000, progressLogIntervalMs: 1000,
    logFullEvents: false, questionMarker: "QUESTION", selfReviewEnabled: false, selfReviewMaxFixAttempts: 1,
  };
  await Promise.all([mkdir(cwd), mkdir(codex.home)]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

describe("Managed diagnostics without isolation", () => {
  it.each([false, true])("probes only the CLI in an empty directory and refuses project commands (API key = %s)", async useKey => {
    await writeFile(join(cwd, ".env"), "private");
    const calls = join(root, "calls.jsonl");
    await writeFile(codex.cliArgs[0]!, `
      const fs = require("node:fs");
      if (fs.readdirSync(".").length !== 0 || process.env.GITLAB_TOKEN) process.exit(1);
      fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n");
    `);
    const runtime = createDiagnosticsRuntime(codex, async () => false, {
      PATH: process.env.PATH, WORKER_EXECUTION_ISOLATION: "process", GITLAB_TOKEN: "private",
      ...(useKey ? { CODEX_API_KEY: "sample" } : {}),
    });
    expect(await runtime.checkCodex(cwd)).toBe(useKey ? "key-present" : undefined);
    const probes = (await readFile(calls, "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as { cwd: string; args: string[] });
    expect(probes.map(p => p.args)).toEqual(useKey ? [["--version"]] : [["--version"], ["login", "status"]]);
    for (const probe of probes) {
      expect(probe.cwd).not.toBe(cwd);
      expect(existsSync(probe.cwd)).toBe(false);
    }
    expect(await runtime.checkIsolation(cwd)).toBe(false);
    await expect(runtime.validate(cwd, definition)).rejects.toThrow();
    expect(existsSync(join(cwd, "ran"))).toBe(false);
  });
});

describe.runIf(process.env.WORKER_TEST_BUBBLEWRAP === "1")("Managed diagnostics in Bubblewrap", () => {
  it.each([false, true])("runs offline on a private copy of origin/main and suppresses command output (failure = %s)", async fail => {
    const git = (...args: string[]) => execute("git", args, {
      cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "" },
    });
    const origin = "https://gitlab.example.test";
    const cloneUrl = origin + "/team/project.git";
    await git("init", "--template=", "-b", "main");
    await git("remote", "add", "origin", cloneUrl);
    await writeFile(join(cwd, "tracked"), "base");
    await writeFile(join(cwd, "package.json"), "{}");
    await writeFile(join(cwd, ".env"), "private-file");
    await git("add", "-f", ".");
    await git("-c", "user.name=Tests", "-c", "user.email=tests@example.test", "commit", "-m", "base");
    const branchSha = (await git("rev-parse", "HEAD")).stdout.trim();
    await git("update-ref", "refs/remotes/origin/main", branchSha);
    await git("switch", "-c", "feature/local");
    await writeFile(join(cwd, "tracked"), "uncommitted");
    await writeFile(join(cwd, "untracked"), "private-file");
    await mkdir(join(cwd, "node_modules"));
    await writeFile(join(cwd, "node_modules", "dependency"), "installed");
    const index = await readFile(join(cwd, ".git", "index"));

    // Compare network namespace identities without sending traffic to any host.
    const network = await readlink("/proc/self/ns/net");
    vi.stubEnv("GITLAB_TOKEN", "private-env");
    vi.stubEnv("CODEX_API_KEY", "private-api-key");
    const desired = {
      ...definition,
      typeCheckCommand: `test "$PWD" = /work && net=$(readlink /proc/self/ns/net) && test "$net" != '${network}' && test ! -e /codex && test ! -e .git && test ! -e .env && test ! -e untracked`,
      lintCommand: 'test -z "$GITLAB_TOKEN$CODEX_API_KEY" && test "$(cat tracked)" = base && test "$(cat node_modules/dependency)" = installed',
      testCommand: `echo private-output && echo private-error >&2 && echo changed > tracked && echo modified > node_modules/dependency && ${fail ? "exit 1" : "true"}`,
      buildCommand: 'test "$(cat tracked)" = changed && echo built > artifact',
    };
    const store = new MemorySettingsStore();
    const cipher = new TokenCipher(Buffer.alloc(32, 1).toString("base64"));
    const config = await store.change(0, "test", "seed", data => {
      const id = definition.connectionId;
      data.connections.push({ id, name: "test", revision: 1, origin, encryptedToken: cipher.seal("private-gitlab", id) });
      data.projects.push({ id: projectId, enabled: true, status: "ready", revision: 1, desired,
        active: { revision: 1, cloneUrl, definition: desired } });
    });
    const runtime = createDiagnosticsRuntime({
      ...codex, cliCommand: "/bin/sh", cliArgs: ["-c", 'test "$*" = --version && test ! -e tracked', "fake-codex"],
    }, async () => false, { WORKER_EXECUTION_ISOLATION: "bubblewrap", CODEX_API_KEY: "private-api-key" });
    const settings = new ManagedSettingsService(store, cipher, {
      checkConnection: async () => {},
      repositories: async () => ({ repositories: [], nextPage: null }),
      project: async () => ({ ...definition, id: "42", defaultBranch: "main", branchSha, cloneUrl, mrAccess: "likely" }),
    }, new ManagedWorkspace(root), [origin], false, runtime);
    const report = await settings.diagnostics(projectId, "validate", config.revision);
    const statuses = Object.fromEntries(report.checks.map(check => [check.id, check.status]));
    expect(statuses).toMatchObject({
      checkout: "pass", dependencies: "pass", isolation: "pass", codex: "warn",
      typecheck: "pass", lint: "pass", tests: fail ? "fail" : "pass", build: fail ? "skipped" : "pass",
      model: "skipped", publish: "skipped",
    });
    expect(report.status).toBe(fail ? "fail" : "warn");
    expect(JSON.stringify(report)).not.toMatch(/private-|echo changed|node_modules\/dependency/);
    expect(await readFile(join(cwd, "tracked"), "utf8")).toBe("uncommitted");
    expect(await readFile(join(cwd, "node_modules", "dependency"), "utf8")).toBe("installed");
    expect(existsSync(join(cwd, "artifact"))).toBe(false);
    expect(await readFile(join(cwd, ".git", "index"))).toEqual(index);
    expect((await git("branch", "--show-current")).stdout.trim()).toBe("feature/local");
    expect(await store.read()).toEqual(config);
  }, 30_000);
});
