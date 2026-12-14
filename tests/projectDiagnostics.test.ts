import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagedSettingsService } from "../src/domain/settings/service.js";
import { MemorySettingsStore } from "../src/domain/settings/store.js";
import { TokenCipher } from "../src/domain/settings/tokenCipher.js";
import {
  BranchUnavailableError, type DiagnosticsRuntime, type ProjectDiagnostics, type SettingsGateway, type SettingsWorkspace,
} from "../src/domain/settings/types.js";
import { defaultObservabilityConfig } from "../src/observability/config.js";
import { InMemoryMetricsRegistry } from "../src/observability/metrics.js";
import { ObservabilityHttpServer } from "../src/observability/server.js";
import { InMemoryWorkerStateRegistry } from "../src/observability/state.js";

const origin = "https://gitlab.test";
const token = "private-gitlab-credential";
const root = "/srv/private-checkouts";
const remote = {
  id: "42", name: "team/demo", cloneUrl: `${origin}/team/demo.git`, defaultBranch: "main",
  mrAccess: "likely", branchSha: "a".repeat(40),
} as const;
const commands = {
  typeCheckCommand: "private-typecheck", lintCommand: "private-lint",
  testCommand: "private-tests", buildCommand: "private-build",
};
const passed = {
  typecheck: { status: "pass", durationMs: 1 }, lint: { status: "pass", durationMs: 2 },
  tests: { status: "pass", durationMs: 3 }, build: { status: "pass", durationMs: 4 },
} as const;

async function fixture(state: "draft" | "ready" = "ready") {
  const store = new MemorySettingsStore();
  const checkConnection = vi.fn<SettingsGateway["checkConnection"]>().mockResolvedValue(undefined);
  const project = vi.fn<SettingsGateway["project"]>().mockResolvedValue(remote);
  const prepare = vi.fn<SettingsWorkspace["prepare"]>().mockResolvedValue(undefined);
  const inspect = vi.fn<NonNullable<SettingsWorkspace["inspect"]>>()
    .mockResolvedValue({ dependencies: "present", checkout: "ready" });
  const runtime = {
    hasUnfinishedTasks: vi.fn<DiagnosticsRuntime["hasUnfinishedTasks"]>().mockResolvedValue(false),
    checkCodex: vi.fn<DiagnosticsRuntime["checkCodex"]>().mockResolvedValue(undefined),
    checkIsolation: vi.fn<DiagnosticsRuntime["checkIsolation"]>().mockResolvedValue(true),
    validate: vi.fn<DiagnosticsRuntime["validate"]>().mockResolvedValue(passed),
  };
  const settings = new ManagedSettingsService(store, new TokenCipher(Buffer.alloc(32, 1).toString("base64")), {
    checkConnection,
    repositories: async () => ({ repositories: [], nextPage: null }),
    project,
  }, { prepare, inspect, pathFor: id => `${root}/${id}` }, [origin], false, runtime);
  await settings.addConnection({ name: "GitLab", origin, token }, 0, "admin");
  checkConnection.mockClear();
  const connection = (await store.read()).connections[0]!;
  const definition = { name: "Demo", connectionId: connection.id, gitlabProjectId: "42", baseBranch: "main", ...commands };
  await settings.saveProject(undefined, definition, 1, "admin");
  const id = (await store.read()).projects[0]!.id;
  if (state === "ready") {
    await settings.setEnabled(id, true, 2, "admin");
    await settings.applyPending(id);
    project.mockClear();
    prepare.mockClear();
  }
  const before = await store.read();
  const expectedRevision = before.revision;
  const expectPublic = (body: unknown) => {
    const text = JSON.stringify(body);
    for (const value of [token, connection.encryptedToken, remote.cloneUrl, root, ...Object.values(commands), "private-output"]) {
      expect(text).not.toContain(value);
    }
  };
  const expectUnchanged = async () => {
    expect(await store.read()).toEqual(before);
    expect(await store.workers()).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
  };
  return { id, settings, store, checkConnection, project, prepare, inspect, runtime, definition, expectedRevision, expectPublic, expectUnchanged };
}

const servers: ObservabilityHttpServer[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => server.stop())); });

async function api(authMode: "trusted_proxy" | "bearer" = "trusted_proxy") {
  const f = await fixture();
  const config = defaultObservabilityConfig();
  config.host = "127.0.0.1";
  config.port = 0;
  config.taskTrackerUi = { ...config.taskTrackerUi, enabled: true, authMode, systemToken: "admin-token", agentToken: "agent-token" };
  const server = new ObservabilityHttpServer({
    config, settings: f.settings, metrics: new InMemoryMetricsRegistry(), state: new InMemoryWorkerStateRegistry(),
    readiness: () => ({ ready: true, reason: "test" }), repositories: () => [],
  });
  await server.start();
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (body: unknown, headers: Record<string, string> = {}, id = f.id) => {
    const response = await fetch(`${base}/api/settings/projects/${id}/diagnostics`, {
      method: "POST",
      headers: {
        origin: base, "content-type": "application/json", "x-task-tracker-user": "tester",
        "x-task-tracker-role": "admin", ...headers,
      },
      body: JSON.stringify(body),
    });
    const result: unknown = await response.json();
    f.expectPublic(result);
    return { status: response.status, body: result };
  };
  return { ...f, post, request: { expectedRevision: f.expectedRevision, mode: "validate" } };
}

describe("Managed project diagnostics API", () => {
  it("requires an admin, rejects spoofed agent roles and checks the origin before probing the project", async () => {
    const f = await api();
    for (const role of ["viewer", "developer", "operator"]) {
      expect((await f.post(f.request, { "x-task-tracker-role": role })).status).toBe(403);
    }
    expect((await f.post(f.request, { authorization: "Bearer agent-token" })).status).toBe(403);
    expect((await f.post(f.request, { origin: "https://other.test" })).status).toBe(403);
    expect((await f.post(f.request, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await f.post(f.request, { "content-type": "text/plain" })).status).toBe(415);
    expect(f.checkConnection).not.toHaveBeenCalled();
    expect(f.project).not.toHaveBeenCalled();
    expect(f.runtime.validate).not.toHaveBeenCalled();
    await f.expectUnchanged();
  });

  it("accepts only a registry revision and a supported mode, never client commands or paths", async () => {
    const f = await api();
    for (const input of [
      null, [], { mode: "inspect" }, { expectedRevision: f.expectedRevision },
      { ...f.request, mode: "private-output" }, { ...f.request, mode: true },
      { ...f.request, expectedRevision: String(f.expectedRevision) }, { ...f.request, expectedRevision: -1 },
      { ...f.request, testCommand: commands.testCommand }, { ...f.request, repoPath: root },
    ]) {
      expect((await f.post(input)).status).toBe(400);
    }
    expect((await f.post(f.request, {}, randomUUID())).status).toBe(404);
    expect(f.checkConnection).not.toHaveBeenCalled();
    expect(f.project).not.toHaveBeenCalled();
    expect(f.runtime.validate).not.toHaveBeenCalled();
    await f.expectUnchanged();
  });

  it("rejects stale registry revisions and a busy checkout in both modes", async () => {
    const f = await api();
    const projectRevision = (await f.store.read()).projects[0]!.revision;
    expect(projectRevision).not.toBe(f.expectedRevision);
    for (const mode of ["inspect", "validate"]) {
      expect((await f.post({ mode, expectedRevision: projectRevision })).status).toBe(409);
      const locked = await f.store.withProjectLock(f.id, () => f.post({ ...f.request, mode }));
      expect(locked).toMatchObject({ acquired: true, result: { status: 409 } });
    }
    expect(f.checkConnection).not.toHaveBeenCalled();
    expect(f.project).not.toHaveBeenCalled();
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.runtime.validate).not.toHaveBeenCalled();
    await f.expectUnchanged();
  });

  it("returns an admin-only inspection report without preparing the checkout or running project commands", async () => {
    const f = await api("bearer");
    const body = { ...f.request, mode: "inspect" };
    expect((await f.post(body)).status).toBe(401);
    const result = await f.post(body, { authorization: "Bearer admin-token" });
    expect(result.status).toBe(200);
    const report = result.body as ProjectDiagnostics;
    expect(report).toEqual({
      projectId: f.id, projectRevision: 1, mode: "inspect", checkedAt: expect.any(String),
      status: "pass", canValidate: true, checks: expect.any(Array),
    });
    expect(new Date(report.checkedAt).toISOString()).toBe(report.checkedAt);
    const ids = report.checks.map(check => check.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining([
      "project", "gitlab", "repository", "branch", "permissions", "checkout", "dependencies", "team",
      "isolation", "codex", "tasks", "typecheck", "lint", "tests", "build", "model", "publish",
    ]));
    for (const check of report.checks) {
      expect(check).toMatchObject({
        label: expect.stringMatching(/\S/), detail: expect.stringMatching(/\S/),
        status: expect.stringMatching(/^(pass|warn|fail|skipped)$/),
      });
      if (["typecheck", "lint", "tests", "build", "model", "publish"].includes(check.id)) {
        expect(check.status).toBe("skipped");
      }
    }
    expect(f.project).toHaveBeenCalledWith(origin, token, "42", "main");
    expect(f.inspect).toHaveBeenCalledWith(f.id, remote.cloneUrl, "main", remote.branchSha);
    expect(f.runtime.validate).not.toHaveBeenCalled();
    await f.expectUnchanged();
  });

  it("validates the saved commands and reports only public outcomes, including failures and skipped steps", async () => {
    const f = await api();
    const failed = {
      ...passed, tests: { status: "fail", durationMs: 42, stdout: "private-output" }, build: { status: "skipped" },
    } as const;
    f.runtime.validate.mockResolvedValueOnce(failed);
    const result = await f.post(f.request);
    expect(result).toMatchObject({ status: 200, body: {
      projectId: f.id, projectRevision: 1, mode: "validate", status: "fail", canValidate: true,
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "lint", status: "pass", durationMs: 2 }),
        expect.objectContaining({ id: "tests", status: "fail", durationMs: 42 }),
        expect.objectContaining({ id: "build", status: "skipped" }),
      ]),
    } });
    expect(f.runtime.validate).toHaveBeenCalledTimes(1);
    expect(f.runtime.validate).toHaveBeenCalledWith(`${root}/${f.id}`, expect.objectContaining(f.definition));
    await f.expectUnchanged();
  });
});

describe("ManagedSettingsService diagnostics", () => {
  it("limits simultaneous probes across projects before taking a fourth lock and releases capacity on completion", async () => {
    const f = await fixture();
    for (const gitlabProjectId of ["43", "44", "45"]) {
      await f.settings.saveProject(undefined, { ...f.definition, gitlabProjectId }, (await f.store.read()).revision, "admin");
    }
    const { projects, revision } = await f.store.read();
    // A previous rejected request must not consume a slot.
    await expect(f.settings.diagnostics(randomUUID(), "inspect", revision)).rejects.toMatchObject({ status: 404 });
    const lock = vi.spyOn(f.store, "withProjectLock");
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    for (let i = 0; i < 3; i++) f.checkConnection.mockReturnValueOnce(pending);
    f.project.mockImplementation(async (_origin, _token, id) => ({ ...remote, id }));
    const running = projects.slice(0, 3).map(({ id }, index) =>
      f.settings.diagnostics(id, index === 0 ? "validate" : "inspect", revision));
    const fourth = projects[3]!.id;
    try {
      await vi.waitFor(() => expect(f.checkConnection).toHaveBeenCalledTimes(3));
      await expect(f.settings.diagnostics(fourth, "inspect", revision)).rejects.toMatchObject({
        status: 409, message: expect.stringContaining("Дождитесь"),
      });
      expect(lock).toHaveBeenCalledTimes(3);
    } finally {
      release();
      await Promise.all(running);
    }
    await expect(f.settings.diagnostics(fourth, "inspect", revision)).resolves.toMatchObject({ projectId: fourth });
    expect(lock).toHaveBeenCalledTimes(4);
  });

  it.each(["draft", "paused", "pending", "error"])("does not apply or run commands for a %s project", async state => {
    const f = await fixture(state === "draft" ? "draft" : "ready");
    if (state === "paused") await f.settings.setEnabled(f.id, false, f.expectedRevision, "admin");
    if (state === "pending" || state === "error") {
      await f.settings.saveProject(f.id, { ...f.definition, baseBranch: "next" }, f.expectedRevision, "admin");
      if (state === "error") {
        f.project.mockRejectedValueOnce(new Error(token));
        await f.settings.applyPending(f.id);
      }
    }
    const before = await f.store.read();
    expect(before.projects[0]!.status).toBe(state);
    const report = await f.settings.diagnostics(f.id, "validate", before.revision);
    expect(report).toMatchObject({ status: "fail", canValidate: false, projectRevision: before.projects[0]!.revision });
    f.expectPublic(report);
    expect(f.runtime.validate).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(await f.store.read()).toEqual(before);
  });

  it.each(["missing", "no_branch", "mismatch"] as const)("does not prepare a checkout on %s", async checkout => {
    const f = await fixture();
    f.inspect.mockResolvedValueOnce({ dependencies: "unknown", checkout });
    const report = await f.settings.diagnostics(f.id, "validate", f.expectedRevision);
    expect(report).toMatchObject({ status: "fail", canValidate: false });
    expect(report.checks).toContainEqual(expect.objectContaining({ id: "checkout", status: "fail" }));
    expect(f.runtime.validate).not.toHaveBeenCalled();
    await f.expectUnchanged();
  });

  it.each(["tasks", "isolation"])("blocks validation on a %s warning", async check => {
    const f = await fixture();
    if (check === "tasks") f.runtime.hasUnfinishedTasks.mockResolvedValueOnce(true);
    else f.runtime.checkIsolation.mockResolvedValueOnce(false);
    const report = await f.settings.diagnostics(f.id, "validate", f.expectedRevision);
    expect(report).toMatchObject({ status: "fail", canValidate: false });
    expect(report.checks).toContainEqual(expect.objectContaining({ id: check, status: "warn" }));
    expect(report.checks).toContainEqual(expect.objectContaining({ id: "validation", status: "fail" }));
    expect(f.runtime.validate).not.toHaveBeenCalled();
    await f.expectUnchanged();
  });

  it("distinguishes an inaccessible GitLab branch from a repository or connection failure", async () => {
    const f = await fixture();
    f.project.mockRejectedValueOnce(new BranchUnavailableError(token));
    const report = await f.settings.diagnostics(f.id, "validate", f.expectedRevision);
    expect(report).toMatchObject({ status: "fail", canValidate: false });
    expect(report.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "gitlab", status: "pass" }),
      expect.objectContaining({ id: "repository", status: "pass" }),
      expect.objectContaining({ id: "branch", status: "fail" }),
      expect.objectContaining({ id: "checkout", status: "skipped" }),
    ]));
    f.expectPublic(report);
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.runtime.validate).not.toHaveBeenCalled();
    await f.expectUnchanged();
  });

  it.each(["denied", "unknown", "likely"] as const)("reports %s MR access without attempting to publish", async mrAccess => {
    const f = await fixture();
    f.project.mockResolvedValueOnce({ ...remote, mrAccess });
    const report = await f.settings.diagnostics(f.id, "inspect", f.expectedRevision);
    const status = mrAccess === "likely" ? "pass" : "warn";
    expect(report).toMatchObject({ canValidate: true, status });
    expect(report.checks).toContainEqual(expect.objectContaining({ id: "permissions", status }));
    expect(report.checks).toContainEqual(expect.objectContaining({ id: "publish", status: "skipped" }));
    expect(f.runtime.validate).not.toHaveBeenCalled();
    await f.expectUnchanged();
  });

  it("reports a stale local branch and an unverified API key as warnings without modifying the checkout", async () => {
    const f = await fixture();
    f.inspect.mockResolvedValueOnce({ checkout: "stale", dependencies: "present" });
    f.runtime.checkCodex.mockResolvedValueOnce("key-present");
    const report = await f.settings.diagnostics(f.id, "validate", f.expectedRevision);
    expect(report).toMatchObject({ status: "warn", canValidate: true });
    for (const id of ["checkout", "codex"]) {
      expect(report.checks).toContainEqual(expect.objectContaining({ id, status: "warn" }));
    }
    expect(f.runtime.validate).toHaveBeenCalledTimes(1);
    await f.expectUnchanged();
  });

  it("does not return exception details from the GitLab, checkout or command adapters", async () => {
    const f = await fixture();
    const error = new Error(`private-output: ${root} ${token} ${commands.testCommand}`);
    for (const probe of [f.checkConnection, f.project, f.inspect, f.runtime.validate]) {
      probe.mockRejectedValueOnce(error);
      const report = await f.settings.diagnostics(f.id, "validate", f.expectedRevision);
      f.expectPublic(report);
      expect(report.status).toBe("fail");
    }
    expect(f.runtime.validate).toHaveBeenCalledTimes(1);
    await f.expectUnchanged();
  });

  it("rechecks the registry before executing commands when an admin edits the project during inspection", async () => {
    const f = await fixture();
    f.runtime.checkIsolation.mockImplementationOnce(async () => {
      await f.settings.saveProject(f.id, { ...f.definition, testCommand: "changed" }, f.expectedRevision, "admin");
      return true;
    });
    await expect(f.settings.diagnostics(f.id, "validate", f.expectedRevision)).rejects.toMatchObject({ status: 409 });
    expect(f.runtime.validate).not.toHaveBeenCalled();
    expect((await f.store.read()).projects[0]!.desired.testCommand).toBe("changed");
  });

  it("holds the worker lock during validation and discards a result superseded by a settings change", async () => {
    const f = await fixture();
    const worker = vi.fn(async () => {});
    f.runtime.validate.mockImplementationOnce(async () => {
      await f.store.withProjectLock(f.id, worker);
      await f.settings.setEnabled(f.id, false, f.expectedRevision, "admin");
      return passed;
    });
    await expect(f.settings.diagnostics(f.id, "validate", f.expectedRevision)).rejects.toMatchObject({ status: 409 });
    expect(worker).not.toHaveBeenCalled();
    expect((await f.store.withProjectLock(f.id, worker)).acquired).toBe(true);
    expect(worker).toHaveBeenCalledTimes(1);
  });
});
