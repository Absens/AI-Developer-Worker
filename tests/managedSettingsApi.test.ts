import { afterEach, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { ObservabilityHttpServer } from "../src/observability/server.js";
import { defaultObservabilityConfig } from "../src/observability/config.js";
import { InMemoryMetricsRegistry } from "../src/observability/metrics.js";
import { InMemoryWorkerStateRegistry } from "../src/observability/state.js";
import { InMemoryTaskTrackerClient } from "../src/domain/taskTracker/index.js";
import { ManagedSettingsService } from "../src/domain/settings/service.js";
import { MemorySettingsStore } from "../src/domain/settings/store.js";
import { TokenCipher } from "../src/domain/settings/tokenCipher.js";
const servers: ObservabilityHttpServer[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => server.stop())); });
const setup = async (authMode: "trusted_proxy" | "bearer" = "trusted_proxy") => {
  const store = new MemorySettingsStore(); const tracker = new InMemoryTaskTrackerClient();
  const settings = new ManagedSettingsService(store, new TokenCipher(Buffer.alloc(32, 1).toString("base64")), {
    checkConnection: async () => {}, repositories: async () => ({ repositories: [], nextPage: null }),
    project: async (origin, _token, id) => {
      const name = id === "42" ? "team/platform/console" : "team/worker";
      return { id, name, cloneUrl: `${origin}/${name}.git`, defaultBranch: "main" };
    },
  }, { prepare: async () => {}, pathFor: id => `/tmp/${id}` }, ["https://gitlab.test", "https://gitlab.test:8443"]);
  const config = defaultObservabilityConfig(); config.port = 0; config.host = "127.0.0.1";
  config.taskTrackerUi = { ...config.taskTrackerUi, enabled: true, authMode, systemToken: "system-token", agentToken: "agent-token" };
  const server = new ObservabilityHttpServer({ config, metrics: new InMemoryMetricsRegistry(), state: new InMemoryWorkerStateRegistry(),
    readiness: () => ({ ready: true }), repositories: () => [], taskTracker: tracker, settings } as any);
  servers.push(server); await server.start();
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (path: string, role = "admin", method = "GET", body?: unknown, extra: Record<string,string> = {}) => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json", "x-task-tracker-user": "test", "x-task-tracker-role": role, ...extra }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };
  return { store, settings, tracker, request, base };
};

const enableProject = async (
  fixture: Awaited<ReturnType<typeof setup>>,
  connectionId: string,
  gitlabProjectId: string,
  baseBranch: string,
  headers: Record<string, string> = {},
) => {
  const definition = {
    name: "Demo", connectionId, gitlabProjectId, baseBranch,
    testCommand: "private-test-command", lintCommand: "private-lint-command",
  };
  const draft = await fixture.request("/api/settings/projects", "admin", "POST", {
    expectedRevision: (await fixture.store.read()).revision, definition,
  }, headers);
  expect(draft.status).toBe(201);
  const { id } = draft.body.projects.at(-1);
  const enabled = await fixture.request(`/api/settings/projects/${id}/state`, "admin", "POST", {
    expectedRevision: draft.body.revision, enabled: true,
  }, headers);
  expect(enabled.status).toBe(200);
  return { id, definition };
};
it("serves empty registry and advertises managed mode to an authorized session", async () => {
  const f = await setup();
  expect(await f.request("/api/settings")).toMatchObject({ status: 200, body: { projects: [], revision: 0 } });
  expect((await f.request("/api/session")).body.capabilities.canManageSettings).toBe(true);
});
it.each(["viewer", "developer", "operator"])("denies %s changes and secret-adjacent settings", async role => {
  const f = await setup();
  expect((await f.request("/api/settings", role)).status).toBe(403);
  expect((await f.request("/api/settings/connections", role, "POST", { name: "x" })).status).toBe(403);
});
it("denies agent tokens even with spoofed admin headers", async () => {
  const f = await setup(); expect((await f.request("/api/settings", "admin", "GET", undefined, { authorization: "Bearer agent-token" })).status).toBe(403);
});
it("rejects cross-origin admin writes", async () => {
  const f = await setup();
  expect((await f.request("/api/settings/connections", "admin", "POST", { name: "x" }, { origin: "https://evil.test" })).status).toBe(403);
});
it("adds a connection without echoing token and detects a stale edit", async () => {
  const f = await setup(); const body = { expectedRevision: 0, name: "GitLab", origin: "https://gitlab.test", token: "private-token-123" };
  const result = await f.request("/api/settings/connections", "admin", "POST", body);
  expect(result.status).toBe(201); expect(JSON.stringify(result.body)).not.toContain(body.token);
  expect((await f.request("/api/settings/connections", "admin", "POST", body)).status).toBe(409);
});
it("enforces registered project routing and rejects disabled or invented projects", async () => {
  const f = await setup();
  const response = await f.request("/api/tasks", "developer", "POST", { title: "Task", description: "Description", repositoryName: "invented", repoPathKey: "/etc" });
  expect(response.status).toBe(400);
});
it("validates, stores and applies optional project checks through the settings API", async () => {
  const f = await setup();
  const connection = await f.request("/api/settings/connections", "admin", "POST", {
    expectedRevision: 0, name: "GitLab", origin: "https://gitlab.test", token: "fixture-token",
  });
  const project = await enableProject(f, connection.body.connections[0].id, "42", "main");
  await f.settings.applyPending(project.id);
  const projectPath = `/api/settings/projects/${project.id}`;
  const expectedRevision = (await f.store.read()).revision;
  const invalid = await f.request(projectPath, "admin", "PUT", {
    expectedRevision, definition: { ...project.definition, coverageCommand: "coverage", coverageReportFile: "../summary.json" },
  });
  expect(invalid).toMatchObject({ status: 400, body: { error: expect.stringContaining("относительный путь") } });
  expect((await f.store.read()).revision).toBe(expectedRevision);

  const options = {
    premergeAcceptanceEnabled: true,
    buildCommand: "npm run build",
    previewDir: "dist/site",
    previewPath: "/checkout",
    securityScanCommand: "scan",
    sastCommand: "sast",
    coverageCommand: "coverage",
    coverageReportFile: "coverage/summary.json",
    minCoveragePercent: 78.5,
    tokenBudget: 12345,
    teamModeEnabled: true,
    agentProfiles: [{
      id: "ui", name: "UI", role: "frontend", enabled: true, model: "small-model",
      specialty: "UI forms", instructions: "Internal team preferences", budget: 2000, writePaths: ["web/"],
    }],
    visualRegressionCommand: "visual",
    maxReviewFixAttempts: 0,
  };
  const saved = await f.request(projectPath, "admin", "PUT", { expectedRevision, definition: { ...project.definition, ...options } });
  expect(saved).toMatchObject({
    status: 200, body: { projects: [{
      id: project.id, desired: options, active: { revision: 1 }, status: "pending",
    }] },
  });
  await f.settings.applyPending(project.id);
  expect((await f.settings.executionSnapshot(project.id))?.active).toMatchObject({ revision: 2, definition: options });
  const state = await f.request("/api/settings");
  expect(state.body.projects[0]).toMatchObject({ desired: options, active: { definition: options } });
  const task = await f.request("/api/tasks", "developer", "POST", {
    title: "Test", description: "Test team settings", repositoryName: project.id,
  });
  const taskId = task.body.task.id;
  await f.tracker.appendEvent(taskId, {
    kind: "managed_configuration_pinned", source: "worker_agent", actor: { owner: "worker_agent", id: "worker" },
    message: "Configuration pinned", payload: { revision: 2, definition: options },
  });
  for (const suffix of ["", "/events"]) {
    const response = await f.request(`/api/tasks/${taskId}${suffix}`, "viewer");
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).not.toContain("Internal team preferences");
    expect((response.body.task ?? response.body).events.at(-1).payload).toEqual({ revision: 2 });
  }
  expect((await f.tracker.getTask(taskId)).events.at(-1)?.payload?.definition).toMatchObject(options);
});
it("lists and routes two distinct active repositories, observes applied changes and rejects paused projects", async () => {
  const f = await setup();
  const connection = await f.request("/api/settings/connections", "admin", "POST", {
    expectedRevision: 0, name: "GitLab", origin: "https://gitlab.test:8443", token: "secret-not-a-real-token",
  });
  expect(connection.status).toBe(201);
  const connectionId = connection.body.connections[0].id;
  const consoleProject = await enableProject(f, connectionId, "42", "main");
  const workerProject = await enableProject(f, connectionId, "43", "develop");
  expect((await f.request("/api/project-catalog", "viewer")).body.projects).toEqual([]);
  await f.settings.applyPending(consoleProject.id);
  await f.settings.applyPending(workerProject.id);

  const catalog = await f.request("/api/project-catalog", "viewer");
  expect(catalog).toEqual({
    status: 200, body: { managed: true, projects: [
      { id: consoleProject.id, name: "Demo", repositoryName: consoleProject.id, repoPathKey: consoleProject.id,
        repositoryPath: "team/platform/console", gitlabHost: "gitlab.test:8443", baseBranch: "main", queue: "MANAGED", tags: ["ai_dev"] },
      { id: workerProject.id, name: "Demo", repositoryName: workerProject.id, repoPathKey: workerProject.id,
        repositoryPath: "team/worker", gitlabHost: "gitlab.test:8443", baseBranch: "develop", queue: "MANAGED", tags: ["ai_dev"] },
    ] },
  });

  for (const project of [consoleProject, workerProject]) {
    const result = await f.request("/api/tasks", "developer", "POST", {
      title: "Route safely", description: "Registered repository only", repositoryName: project.id,
      repoPathKey: "/etc", baseBranch: "other", queue: "OTHER",
    });
    expect(result.status).toBe(201);
    expect(result.body.task).toMatchObject({
      repositoryName: project.id, repoPathKey: project.id, baseBranch: project.definition.baseBranch, queue: "MANAGED",
    });
  }

  const edited = await f.request(`/api/settings/projects/${workerProject.id}`, "admin", "PUT", {
    expectedRevision: (await f.store.read()).revision, definition: { ...workerProject.definition, baseBranch: "release" },
  });
  expect(edited.status).toBe(200);
  expect((await f.request("/api/project-catalog", "viewer")).body.projects[1].baseBranch).toBe("develop");
  await f.settings.applyPending(workerProject.id);
  expect((await f.request("/api/project-catalog", "viewer")).body.projects[1].baseBranch).toBe("release");

  const paused = await f.request(`/api/settings/projects/${consoleProject.id}/state`, "admin", "POST", {
    expectedRevision: (await f.store.read()).revision, enabled: false,
  });
  expect(paused.status).toBe(200);
  expect((await f.request("/api/project-catalog", "viewer")).body.projects.map((project: { id: string }) => project.id))
    .toEqual([workerProject.id]);
  expect((await f.request("/api/repository-directory", "viewer")).body.repositories).toEqual([
    { id: consoleProject.id, name: "Demo", repositoryPath: "team/platform/console", gitlabHost: "gitlab.test:8443" },
    { id: workerProject.id, name: "Demo", repositoryPath: "team/worker", gitlabHost: "gitlab.test:8443" },
  ]);
  await Promise.all(Array.from({ length: 102 }, (_, index) => f.tracker.createTask({
    id: `newer-${String(index).padStart(3, "0")}`,
    title: "Recent work", description: "Fixture", createdBy: { id: "test", owner: "human" },
    repositoryName: workerProject.id, createdAt: "2099-01-01T00:00:00.000Z",
  })));
  const firstPage = await f.request("/api/tasks", "viewer");
  expect(firstPage.body.tasks).toHaveLength(100);
  expect(firstPage.body.tasks.every(({ repositoryName }: { repositoryName: string }) => repositoryName === workerProject.id)).toBe(true);
  const secondPage = await f.request(`/api/tasks?cursor=${firstPage.body.nextCursor}`, "viewer");
  expect(secondPage.body.tasks).toHaveLength(4);
  expect(secondPage.body.nextCursor).toBeUndefined();
  const byGitLabPath = await f.request("/api/tasks?search=team%2Fplatform%2Fconsole", "viewer");
  expect(byGitLabPath.body.tasks).toHaveLength(1);
  expect(byGitLabPath.body.tasks[0].repositoryName).toBe(consoleProject.id);
  expect((await f.request("/api/tasks", "developer", "POST", {
    title: "Paused project", description: "Cannot route a new task", repositoryName: consoleProject.id,
  })).status).toBe(400);
});
it("omits repository display metadata for invalid or missing legacy clone URLs", async () => {
  const f = await setup();
  const connection = await f.request("/api/settings/connections", "admin", "POST", {
    expectedRevision: 0, name: "GitLab", origin: "https://gitlab.test", token: "legacy-token",
  });
  const project = await enableProject(f, connection.body.connections[0].id, "42", "main");
  await f.settings.applyPending(project.id);

  for (const cloneUrl of [undefined, "invalid", "https://user:secret@gitlab.test/team/repo.git?key=secret",
    "https://unconfigured.test/team/repo.git"]) {
    await f.store.change(undefined, "fixture", "legacy_clone_url", (document) => {
      const active = document.projects[0]!.active!;
      if (cloneUrl === undefined) {
        Reflect.deleteProperty(active, "cloneUrl");
      } else {
        active.cloneUrl = cloneUrl;
      }
    });
    expect(await f.request("/api/project-catalog", "viewer")).toEqual({
      status: 200, body: { managed: true, projects: [
        { id: project.id, name: "Demo", repositoryName: project.id, repoPathKey: project.id,
          baseBranch: "main", queue: "MANAGED", tags: ["ai_dev"] },
      ] },
    });
  }
});
it("routes a bearer admin's idempotent task to the selected managed repository", async () => {
  const f = await setup("bearer");
  const headers = { authorization: "Bearer system-token" };
  const connection = await f.request("/api/settings/connections", "admin", "POST", {
    expectedRevision: 0, name: "GitLab", origin: "https://gitlab.test", token: "private-connection-token",
  }, headers);
  expect(connection.status).toBe(201);
  const project = await enableProject(f, connection.body.connections[0].id, "42", "main", headers);
  await f.settings.applyPending(project.id);

  const body = { title: "Create from console", description: "Fixture task", repositoryName: project.id,
    idempotencyKey: "console-submission-1", status: "ready" };
  const first = await f.request("/api/tasks", "admin", "POST", body, headers);
  expect(first).toMatchObject({
    status: 201, body: { idempotent: false, task: {
      repositoryName: project.id, repoPathKey: project.id, baseBranch: "main", queue: "MANAGED", status: "ready",
    } },
  });
  const repeated = await f.request("/api/tasks", "admin", "POST", body, headers);
  expect(repeated).toMatchObject({ status: 200, body: { idempotent: true, task: first.body.task } });
});
it("never echoes malformed JSON containing credentials", async () => {
  const f = await setup();
  const response = await fetch(f.base + "/api/settings/connections", { method: "POST", headers: { "content-type": "application/json", "x-task-tracker-user": "admin", "x-task-tracker-role": "admin" }, body: 'AbcDEfGh987654321' });
  expect(response.status).toBe(400);
  expect(await response.text()).not.toContain("AbcDEfGh987654321");
});

it("restricts agent controls to admins, validates CTO recipients and preserves encrypted credentials", async () => {
  const { request, store, settings } = await setup();
  const options = { ...(await settings.view()).agents, telegramEnabled: true, adminIds: "42, 43",
    ctoEnabled: true, ctoAdminId: "42", expectedRevision: 0, botToken: "12345:" + "x".repeat(35) };
  const save = (changes = {}, role = "admin") => request("/api/settings/agents", role, "PUT", { ...options, ...changes });
  expect((await save({}, "viewer")).status).toBe(403);
  for (const changes of [{ adminIds: "" }, { ctoAdminId: "777" }, { ctoTime: "25:00" }, { ctoTimeZone: "nowhere" },
    { botToken: "" }, { selfImprovementRepository: "unknown" }, { memoryEnabled: "false" }]) {
    expect((await save(changes)).status).toBe(400);
  }
  const response = await save();
  expect(response.status).toBe(200);
  expect(response.body.agents).toMatchObject({ botCredentialConfigured: true, adminIds: "42,43", status: "pending" });
  expect(JSON.stringify(response)).not.toContain("encryptedToken");
  expect(JSON.stringify([response, await store.read(), store.audit])).not.toContain(options.botToken);
  expect((await save()).status).toBe(409);
  expect((await save({ expectedRevision: 1, botToken: "" })).status).toBe(200);
  expect(settings.telegramToken((await store.read()).agents!)).toBe(options.botToken);
});

it("updates project manager capabilities and drops paused profiles on live reload", async () => {
  const fixture = await setup();
  const { request, settings, store } = fixture;
  const { ManagedAgentsController } = await import("../src/managedAgents.js");
  const { loadManagedBootstrap } = await import("../src/domain/settings/bootstrap.js");
  const { createProjectManagerStoreController } = await import("../src/app.js");
  const { Logger } = await import("../src/utils/logger.js");
  const { PostgresTaskTrackerClient } = await import("../src/integrations/internalTracker/postgresTaskTracker.js");
  const { InMemoryProjectManagerStore } = await import("../src/domain/projectManager/index.js");
  const { Pool } = await import("pg");
  const { fleet } = loadManagedBootstrap({ SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    SETTINGS_WORKSPACE_ROOT: "/tmp/settings", TASK_TRACKER_DATABASE_URL: "postgres://test@localhost/test",
    SETTINGS_GITLAB_ORIGINS: "https://gitlab.test" });
  const pool = new Pool();
  const controller = new ManagedAgentsController({ settings, root: "/tmp/settings", fleet, profiles: [],
    profile: (name, active) => ({ name, repoPath: "/tmp/demo", gitlabProjectId: "42", gitRemoteName: "origin",
      baseBranch: active.definition.baseBranch, queues: ["MANAGED"], tags: ["ai_dev"], testCommand: "test", lintCommand: "lint" }),
    manager: config => createProjectManagerStoreController(config, new PostgresTaskTrackerClient(pool), new Logger(), new InMemoryProjectManagerStore()).dependencies,
    telegram: () => { throw new Error("disabled"); }, warn: () => {} });
  try {
    await settings.addConnection({ name: "GitLab", origin: "https://gitlab.test", token: "fake" }, 0, "admin");
    const id = (await store.read()).connections[0]!.id;
    const project = await enableProject(fixture, id, "42", "main");
    await settings.applyPending(project.id, async () => {});
    const change = async (projectManagerEnabled: boolean) => {
      const view = await settings.view();
      await settings.saveAgents({ ...view.agents, projectManagerEnabled }, view.revision, "admin");
      await controller.refresh();
      expect((await request("/api/session")).body.capabilities.canRunProjectManager).toBe(projectManagerEnabled);
    };
    await change(true);
    expect(settings.projectManager?.configForRepository?.(project.id)?.enabled).toBe(true);
    await settings.setEnabled(project.id, false, (await store.read()).revision, "admin");
    await controller.refresh();
    expect(controller.fleet.repositories).toEqual([]);
    await change(false);
  } finally { await controller.stop(); await pool.end(); }
});

it("updates only the team under the registry revision and preserves commands hidden in the HTTP view", async () => {
  const f = await setup();
  const connection = await f.request("/api/settings/connections", "admin", "POST", {
    expectedRevision: 0, name: "GitLab", origin: "https://gitlab.test", token: "fixture-token",
  });
  const project = await enableProject(f, connection.body.connections[0].id, "42", "main");
  await f.settings.applyPending(project.id);
  const testCommand = "DUMMY_KEY=fixture npm test";
  await f.settings.saveProject(project.id, { ...project.definition, testCommand, tokenBudget: 70000 },
    (await f.store.read()).revision, "admin");
  const path = `/api/settings/projects/${project.id}/team`;
  const view = (await f.request("/api/settings")).body;
  expect(view.projects[0].desired.testCommand).toContain("[redacted]");
  const profile = { id: "data", role: "backend", enabled: true, name: "Data", specialty: "SQL",
    instructions: "Review queries", writePaths: ["src/db/"] };
  const body = { expectedRevision: view.revision, teamModeEnabled: true, agentProfiles: [profile] };
  expect((await f.request(path, "developer", "PUT", body)).status).toBe(403);
  for (const invalid of [{ testCommand: "ignored" }, { agentProfiles: null }, { teamModeEnabled: "false" },
    { agentProfiles: [{ ...profile, role: "reviewer" }] }, { agentProfiles: [profile, profile] }]) {
    expect((await f.request(path, "admin", "PUT", { ...body, ...invalid })).status).toBe(400);
  }
  const saved = await f.request(path, "admin", "PUT", body);
  expect(saved).toMatchObject({ status: 200, body: { projects: [{
    revision: 3, status: "pending", active: { revision: 1 },
    desired: { teamModeEnabled: true, agentProfiles: [profile], tokenBudget: 70000 },
  }] } });
  expect((await f.request(path, "admin", "PUT", { ...body, agentProfiles: [] })).status).toBe(409);
  expect(f.store.audit.at(-1)).toMatchObject({ action: "project_team_updated" });
  await f.settings.applyPending(project.id);
  expect((await f.settings.executionSnapshot(project.id))?.active).toMatchObject({
    revision: 3, definition: { ...project.definition, testCommand, tokenBudget: 70000, agentProfiles: [profile] },
  });
});
