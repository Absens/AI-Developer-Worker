import { AiWorkspace } from "../src/domain/aiWorkspace.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMemoryConfig } from "../src/config.js";
import { FileMemoryStore } from "../src/domain/memoryStore.js";
import { AssistantLearning } from "../src/domain/telegramAssistant/learning.js";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  InMemoryProjectManagerStore,
  type ProjectGoal,
  type ProjectManagerConfig,
  type ProjectManagerOrchestrator,
  type ProjectTaskProposalDraft,
} from "../src/domain/projectManager/index.js";
import { InMemoryTaskTrackerClient } from "../src/domain/taskTracker/index.js";
import type { CreateTaskInput, TaskActor } from "../src/domain/taskTracker/index.js";
import { defaultObservabilityConfig } from "../src/observability/config.js";
import { InMemoryMetricsRegistry } from "../src/observability/metrics.js";
import { ObservabilityHttpServer } from "../src/observability/server.js";
import { InMemoryWorkerStateRegistry } from "../src/observability/state.js";
import type { ProjectManagerApiDependencies } from "../src/observability/taskTrackerHumanApi.js";
import type { TaskTrackerUiConfig } from "../src/models/types.js";

const servers: ObservabilityHttpServer[] = [];

const human: TaskActor = {
  owner: "human",
  id: "dev-1",
  displayName: "Developer One",
};

const baseTaskInput = (overrides: Partial<CreateTaskInput> = {}): CreateTaskInput => ({
  title: "Implement UI",
  description: "Build the human workflow UI.",
  createdBy: human,
  repositoryName: "developer",
  repoPathKey: "developer",
  baseBranch: "main",
  queue: "DEV",
  tags: ["ai_dev"],
  priority: "normal",
  acceptanceCriteria: ["Task can be created."],
  status: "ready",
  ...overrides,
});

const developerHeaders = {
  "content-type": "application/json",
  "x-task-tracker-user": "dev-1",
  "x-task-tracker-role": "developer",
};

const operatorHeaders = {
  "content-type": "application/json",
  "x-task-tracker-user": "ops-1",
  "x-task-tracker-role": "operator",
};

const viewerHeaders = {
  "content-type": "application/json",
  "x-task-tracker-user": "viewer-1",
  "x-task-tracker-role": "viewer",
};

const createServer = async (
  tracker: InMemoryTaskTrackerClient | undefined | null = new InMemoryTaskTrackerClient(),
  taskTrackerUiOverrides: Partial<TaskTrackerUiConfig> = {},
  projectManager?: ProjectManagerApiDependencies,
  memory?: FileMemoryStore,
  workspace?: AiWorkspace,
) => {
  const config = {
    ...defaultObservabilityConfig(),
    enabled: false,
    host: "127.0.0.1",
    port: 0,
    baseUrl: "http://127.0.0.1",
    taskTrackerUi: {
      ...defaultObservabilityConfig().taskTrackerUi,
      enabled: true,
      systemToken: "system-token",
      ...taskTrackerUiOverrides,
    },
  };
  const metrics = new InMemoryMetricsRegistry();
  const state = new InMemoryWorkerStateRegistry();
  state.update({
    workerId: "worker-1",
    state: "idle",
    repositoryName: "developer",
  });
  const server = new ObservabilityHttpServer({
    config,
    metrics,
    state,
    readiness: () => ({ ready: true, reason: "ready" }),
    repositories: () => ["developer"],
    memory: () => memory,
    workspace,
    ...(tracker ? { taskTracker: tracker } : {}),
    ...(projectManager ? { projectManager } : {}),
  });
  servers.push(server);
  await server.start();
  const address = server.address() as AddressInfo;
  return {
    tracker,
    state,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
};

const requestJson = async (
  baseUrl: string,
  path: string,
  options: RequestInit = {},
) => {
  const response = await fetch(`${baseUrl}${path}`, options);
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : undefined,
    contentType: response.headers.get("content-type"),
  };
};

const requestStatus = async (
  baseUrl: string,
  path: string,
  options: RequestInit = {},
) => {
  const response = await fetch(`${baseUrl}${path}`, options);
  return { status: response.status, body: await response.text() };
};

const createProjectGoal = async (
  store: InMemoryProjectManagerStore,
  overrides: {
    sourceAnalysisId?: string;
    sourceRunId?: string;
    repositoryName?: string;
    title?: string;
    riskLevel?: ProjectGoal["riskLevel"];
    suggestedTaskProposals?: ProjectTaskProposalDraft[];
  } = {},
): Promise<ProjectGoal> => {
  const [goal] = await store.createGoalsFromAnalysis({
    sourceAnalysisId: overrides.sourceAnalysisId ?? "analysis-1",
    ...(overrides.sourceRunId ? { sourceRunId: overrides.sourceRunId } : {}),
    repositoryName: overrides.repositoryName ?? "developer",
    goals: [
      {
        title: overrides.title ?? "Improve task visibility",
        problemStatement: "Operators cannot see enough project-level context.",
        desiredOutcome: "Project-level goals are visible and reviewable.",
        successMetrics: ["Goals can be reviewed from the human API."],
        evidenceRefs: [
          {
            kind: "metric",
            ref: "pm:test",
            summary: "Project manager analysis found a visibility gap.",
          },
        ],
        priority: "normal",
        riskLevel: overrides.riskLevel ?? "low",
        suggestedTaskProposals: overrides.suggestedTaskProposals ?? [],
      },
    ],
  });
  return goal!;
};

const projectManagerConfig = (
  overrides: Partial<ProjectManagerConfig> = {},
): ProjectManagerConfig => ({
  enabled: true,
  runOnce: false,
  intervalMinutes: 1440,
  maxGoalsPerRun: 5,
  maxTaskProposalsPerGoal: 5,
  defaultAutonomyLevel: "proposal_only",
  autoApproveLowRisk: false,
  allowedTaskTypes: ["documentation", "tests_only", "dependency_update"],
  repositoryScanEnabled: false,
  repositoryScanMaxFiles: 200,
  requireHumanGoalApproval: true,
  ...overrides,
});

const projectGoalTaskProposalDraft = (
  overrides: Partial<ProjectTaskProposalDraft> = {},
): ProjectTaskProposalDraft => ({
  title: "Add PM proposal regression coverage",
  description: "Add coverage for PM goal-to-task proposal idempotency.",
  taskType: "tests_only",
  acceptanceCriteria: [
    "Repeated PM proposal command returns the same task.",
    "Repeated PM proposal command returns the same goal-task link.",
  ],
  expectedBlastRadius: "tests only",
  evidenceRefs: [
    {
      kind: "file",
      ref: "tests/humanTaskApi.test.ts",
    },
  ],
  ...overrides,
});

const fakeProjectManagerRunner = (): Pick<
  ProjectManagerOrchestrator,
  "runAnalysisOnce" | "runReplanOnce" | "runStrategyOnce"
> => ({
  runAnalysisOnce: vi.fn(async () => {
    throw new Error("unexpected analysis run");
  }),
  runReplanOnce: vi.fn(async () => {
    throw new Error("unexpected replan run");
  }),
  runStrategyOnce: vi.fn(async () => {
    throw new Error("unexpected strategy run");
  }),
});

describe("Phase 7F human task API", () => {
  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
  });

  it("revises and accepts a task with role and concurrency checks", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "approval-flow", status: "new" }));
    const { baseUrl } = await createServer(tracker);
    const revise = (description: string, headers = developerHeaders) => requestJson(
      baseUrl, `/api/tasks/${task.id}/revisions`, {
        method: "POST", headers,
        body: JSON.stringify({ description, expectedStatus: "new", expectedRevisionNumber: 1 }),
      },
    );
    expect((await revise("Viewer edit", viewerHeaders)).status).toBe(403);
    const edits = await Promise.all([revise("First edit"), revise("Second edit")]);
    expect(edits.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect((await tracker.getTask(task.id)).revisions).toHaveLength(2);

    const accept = (expectedRevisionNumber: number | undefined, headers = developerHeaders) => requestJson(
      baseUrl, `/api/tasks/${task.id}/commands/accept-result`, {
        method: "POST", headers,
        body: JSON.stringify({ reason: "Критерии проверены", expectedStatus: "human_testing", expectedRevisionNumber }),
      },
    );
    expect((await accept(2)).status).toBe(409);
    await tracker.markReady(task.id);
    for (const status of ["claimed", "analyzing", "validating", "review", "human_testing"] as const) {
      await tracker.setStatus(task.id, status);
    }
    expect((await accept(2, viewerHeaders)).status).toBe(403);
    expect((await accept(undefined)).status).toBe(400);
    expect((await accept(2.5)).status).toBe(400);

    const criteriaEdit = await requestJson(baseUrl, `/api/tasks/${task.id}/revisions`, {
      method: "POST", headers: developerHeaders,
      body: JSON.stringify({ acceptanceCriteria: ["Новый критерий приёмки."] }),
    });
    expect(criteriaEdit.status).toBe(200);
    expect((await tracker.getTask(task.id)).status).toBe("human_testing");
    expect((await accept(2)).status).toBe(409);
    const results = await Promise.all([accept(3), accept(3)]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    const accepted = await tracker.getTask(task.id);
    expect(accepted.status).toBe("done");
    expect(accepted.events.at(-1)).toMatchObject({
      kind: "task_status_changed",
      actor: { id: "dev-1", owner: "human" },
      message: "Критерии проверены",
      payload: { from: "human_testing", to: "done" },
    });
  });

  it("follows its own cursor when the page ends with a long accepted task ID", async () => {
    const { baseUrl } = await createServer();
    const id = "a".repeat(900);
    for (const taskId of ["normal", id]) {
      const created = await requestJson(baseUrl, "/api/tasks", {
        method: "POST", headers: developerHeaders,
        body: JSON.stringify({ id: taskId, title: "Pagination fixture", description: "Task body", status: "new" }),
      });
      expect(created.status).toBe(201);
    }
    const first = await requestJson(baseUrl, "/api/tasks?limit=1", { headers: viewerHeaders });
    expect(first.body.tasks).toMatchObject([{ id }]);
    expect(first.body.nextCursor.length).toBeGreaterThan(1024);
    const next = await requestJson(baseUrl, `/api/tasks?limit=1&cursor=${first.body.nextCursor}`, { headers: viewerHeaders });
    expect(next.status).toBe(200);
    expect(next.body.tasks).toMatchObject([{ id: "normal" }]);
    expect(next.body.nextCursor).toBeUndefined();
  });

  it("serves read endpoints without falling back to the removed embedded task UI", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "task-read" }));
    await tracker.recordValidation(task.id, {
      workerId: "worker-1",
      status: "passed",
      summary: "Tests passed.",
      validation: {
        changed: true,
        testsPassed: true,
        lintPassed: true,
        gates: [],
        diagnostic: "ok",
      },
    });
    await tracker.recordMergeRequest(task.id, {
      workerId: "worker-1",
      branch: "feature/task-read",
      outcome: "created",
      mergeRequest: {
        id: 1,
        iid: 1,
        url: "https://gitlab.example/mr/1",
        title: "MR",
        sourceBranch: "feature/task-read",
        targetBranch: "main",
      },
    });
    const { baseUrl } = await createServer(tracker);

    const html = await fetch(`${baseUrl}/tasks`);
    expect(html.status).toBe(503);
    expect(await html.text()).not.toContain("Internal Task Tracker");

    const session = await requestJson(baseUrl, "/api/session", {
      headers: developerHeaders,
    });
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({
      user: { id: "dev-1", displayName: "dev-1", service: "human" },
      role: "developer",
      authMode: "trusted_proxy",
      apiPath: "/api",
      uiPath: "/tasks",
      capabilities: {
        canReadTasks: true,
        canCreateTask: true,
        canHold: false,
        canCreateSystemTask: false,
        canReadProjectGoals: false,
        canApproveProjectGoals: false,
        canProposeProjectGoalTasks: false,
        canCompleteProjectGoals: false,
        canMarkProjectGoalsStale: false,
        canRunProjectManager: false,
      },
    });

    const systemSession = await requestJson(baseUrl, "/api/session", {
      headers: { authorization: "Bearer system-token" },
    });
    expect(systemSession.body).toMatchObject({
      user: { id: "system", service: "system" },
      role: "admin",
      capabilities: { canCreateSystemTask: true },
    });

    const listed = await requestJson(baseUrl, "/api/tasks?status=ready");
    expect(listed.status).toBe(200);
    expect(listed.body.tasks[0]).toMatchObject({
      id: "task-read",
      latestValidationSummary: "Tests passed.",
      mergeRequestUrl: "https://gitlab.example/mr/1",
    });

    const detail = await requestJson(baseUrl, "/api/tasks/task-read");
    expect(detail.body.summary).toMatchObject({
      id: "task-read",
      branch: "feature/task-read",
    });
    expect((await requestJson(baseUrl, "/api/tasks/task-read/events")).body.events).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "task_created" })]),
    );
    expect(
      (await requestJson(baseUrl, "/api/tasks/task-read/agent-context-preview")).body
        .agentContext,
    ).toMatchObject({ taskId: "task-read", status: "ready" });
  });

  it("allows viewers to list and get project goals", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const goal = await createProjectGoal(projectManagerStore);
    await projectManagerStore.linkGoalTask({
      goalId: goal.id,
      taskId: "task-1",
      linkType: "suggested",
    });
    await createProjectGoal(projectManagerStore, {
      sourceAnalysisId: "analysis-2",
      title: "Unrelated goal",
    });
    const { baseUrl } = await createServer(new InMemoryTaskTrackerClient(), {}, {
      store: projectManagerStore,
    });

    const listed = await requestJson(
      baseUrl,
      "/api/project-goals?repositoryName=developer&sourceAnalysisId=analysis-1&status=proposed",
      { headers: viewerHeaders },
    );
    expect(listed.status).toBe(200);
    expect(listed.body.goals).toHaveLength(1);
    expect(listed.body.goals[0]).toMatchObject({
      id: goal.id,
      repositoryName: "developer",
      sourceAnalysisId: "analysis-1",
      status: "proposed",
    });
    expect(listed.body.linkedTaskCounts[goal.id]).toBe(1);

    const repeatedStatusList = await requestJson(
      baseUrl,
      "/api/project-goals?repositoryName=developer&status=proposed&status=approved",
      { headers: viewerHeaders },
    );
    expect(repeatedStatusList.status).toBe(200);
    expect(repeatedStatusList.body.goals.map((entry: { id: string }) => entry.id)).toEqual(
      expect.arrayContaining([goal.id]),
    );

    const detail = await requestJson(baseUrl, `/api/project-goals/${goal.id}`, {
      headers: viewerHeaders,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.goal).toMatchObject({ id: goal.id });
    expect(detail.body.auditEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "project_goal_created" }),
      ]),
    );
    expect(detail.body.taskLinks).toEqual([
      expect.objectContaining({ taskId: "task-1", linkType: "suggested" }),
    ]);

    const invalidStatus = await requestJson(
      baseUrl,
      "/api/project-goals?status=unsupported",
      { headers: viewerHeaders },
    );
    expect(invalidStatus.status).toBe(400);
    expect(invalidStatus.body.error).toContain("Unsupported project goal status");
  });

  it("reports dependency-aware project manager session capabilities", async () => {
    const storeOnly = await createServer(null, {}, {
      store: new InMemoryProjectManagerStore(),
    });
    const storeOnlySession = await requestJson(storeOnly.baseUrl, "/api/session", {
      headers: operatorHeaders,
    });
    expect(storeOnlySession.body.capabilities).toMatchObject({
      canReadProjectGoals: true,
      canApproveProjectGoals: true,
      canProposeProjectGoalTasks: false,
      canCompleteProjectGoals: true,
      canMarkProjectGoalsStale: true,
      canRunProjectManager: false,
    });

    const withTracker = await createServer(new InMemoryTaskTrackerClient(), {}, {
      store: new InMemoryProjectManagerStore(),
    });
    const trackerSession = await requestJson(withTracker.baseUrl, "/api/session", {
      headers: operatorHeaders,
    });
    expect(trackerSession.body.capabilities).toMatchObject({
      canReadProjectGoals: true,
      canApproveProjectGoals: true,
      canProposeProjectGoalTasks: true,
      canCompleteProjectGoals: true,
      canMarkProjectGoalsStale: true,
      canRunProjectManager: false,
    });

    const withRunner = await createServer(null, {}, {
      store: new InMemoryProjectManagerStore(),
      runner: {
        runAnalysisOnce: async () => {
          throw new Error("unused test runner");
        },
        runReplanOnce: async () => {
          throw new Error("unused test runner");
        },
        runStrategyOnce: async () => {
          throw new Error("unused test runner");
        },
      },
    });
    const runnerSession = await requestJson(withRunner.baseUrl, "/api/session", {
      headers: operatorHeaders,
    });
    expect(runnerSession.body.capabilities).toMatchObject({
      canReadProjectGoals: true,
      canApproveProjectGoals: true,
      canProposeProjectGoalTasks: false,
      canCompleteProjectGoals: true,
      canMarkProjectGoalsStale: true,
      canRunProjectManager: true,
    });
  });

  it("protects project goal approval and rejection by role", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const approveGoal = await createProjectGoal(projectManagerStore, {
      title: "Approve this goal",
    });
    const rejectGoal = await createProjectGoal(projectManagerStore, {
      title: "Reject this goal",
    });
    const reasonAliasGoal = await createProjectGoal(projectManagerStore, {
      title: "Reject this goal with reason",
    });
    const missingReasonGoal = await createProjectGoal(projectManagerStore, {
      title: "Reject this goal without reason",
    });
    const completeGoal = await createProjectGoal(projectManagerStore, {
      title: "Complete this goal",
    });
    const staleGoal = await createProjectGoal(projectManagerStore, {
      title: "Mark this goal stale",
    });
    await projectManagerStore.approveGoal(completeGoal.id, { actor: human });
    await projectManagerStore.activateGoal(completeGoal.id, { actor: human });
    const { baseUrl } = await createServer(new InMemoryTaskTrackerClient(), {}, {
      store: projectManagerStore,
    });

    const viewerApprove = await requestJson(
      baseUrl,
      `/api/project-goals/${approveGoal.id}/commands/approve`,
      {
        method: "POST",
        headers: viewerHeaders,
      },
    );
    expect(viewerApprove.status).toBe(403);

    const viewerReject = await requestJson(
      baseUrl,
      `/api/project-goals/${rejectGoal.id}/commands/reject`,
      {
        method: "POST",
        headers: viewerHeaders,
        body: JSON.stringify({ rejectionReason: "Out of scope." }),
      },
    );
    expect(viewerReject.status).toBe(403);

    const approved = await requestJson(
      baseUrl,
      `/api/project-goals/${approveGoal.id}/commands/approve`,
      {
        method: "POST",
        headers: developerHeaders,
      },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.goal).toMatchObject({
      id: approveGoal.id,
      status: "approved",
      approvedBy: { owner: "human", id: "dev-1" },
    });

    const rejected = await requestJson(
      baseUrl,
      `/api/project-goals/${rejectGoal.id}/commands/reject`,
      {
        method: "POST",
        headers: developerHeaders,
        body: JSON.stringify({ rejectionReason: "Out of scope." }),
      },
    );
    expect(rejected.status).toBe(200);
    expect(rejected.body.goal).toMatchObject({
      id: rejectGoal.id,
      status: "rejected",
      rejectionReason: "Out of scope.",
      rejectedBy: { owner: "human", id: "dev-1" },
    });

    const rejectedWithReasonAlias = await requestJson(
      baseUrl,
      `/api/project-goals/${reasonAliasGoal.id}/commands/reject`,
      {
        method: "POST",
        headers: developerHeaders,
        body: JSON.stringify({ reason: "Not aligned." }),
      },
    );
    expect(rejectedWithReasonAlias.status).toBe(200);
    expect(rejectedWithReasonAlias.body.goal).toMatchObject({
      id: reasonAliasGoal.id,
      status: "rejected",
      rejectionReason: "Not aligned.",
    });

    const missingReason = await requestJson(
      baseUrl,
      `/api/project-goals/${missingReasonGoal.id}/commands/reject`,
      {
        method: "POST",
        headers: developerHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(missingReason.status).toBe(400);
    expect(missingReason.body.error).toContain("reason is required");

    const viewerComplete = await requestJson(
      baseUrl,
      `/api/project-goals/${completeGoal.id}/commands/complete`,
      {
        method: "POST",
        headers: viewerHeaders,
      },
    );
    expect(viewerComplete.status).toBe(403);

    const completed = await requestJson(
      baseUrl,
      `/api/project-goals/${completeGoal.id}/commands/complete`,
      {
        method: "POST",
        headers: developerHeaders,
      },
    );
    expect(completed.status).toBe(200);
    expect(completed.body.goal).toMatchObject({
      id: completeGoal.id,
      status: "completed",
      completedBy: { owner: "human", id: "dev-1" },
    });

    const viewerStale = await requestJson(
      baseUrl,
      `/api/project-goals/${staleGoal.id}/commands/stale`,
      {
        method: "POST",
        headers: viewerHeaders,
        body: JSON.stringify({ reason: "Superseded by a newer plan." }),
      },
    );
    expect(viewerStale.status).toBe(403);

    const stale = await requestJson(
      baseUrl,
      `/api/project-goals/${staleGoal.id}/commands/stale`,
      {
        method: "POST",
        headers: developerHeaders,
        body: JSON.stringify({ reason: "Superseded by a newer plan." }),
      },
    );
    expect(stale.status).toBe(200);
    expect(stale.body.goal).toMatchObject({
      id: staleGoal.id,
      status: "stale",
      staleReason: "Superseded by a newer plan.",
      staleBy: { owner: "human", id: "dev-1" },
    });
  });

  it("allows operators to create project goal task proposals and links idempotently", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const projectManagerStore = new InMemoryProjectManagerStore();
    const goal = await createProjectGoal(projectManagerStore, {
      sourceRunId: "pm-run-1",
      suggestedTaskProposals: [projectGoalTaskProposalDraft()],
    });
    await projectManagerStore.approveGoal(goal.id, { actor: human });
    const projectManagerDependencies = {
      store: projectManagerStore,
      configForRepository: () =>
        projectManagerConfig({
          maxTaskProposalsPerGoal: 1,
          defaultAutonomyLevel: "proposal_only",
        }),
      executionProfileForRepository: () => ({
        repoPathKey: "developer",
        baseBranch: "test",
        queue: "FRONTEND",
        tags: ["ai_dev"],
      }),
    } satisfies ProjectManagerApiDependencies;
    const { baseUrl } = await createServer(tracker, {}, projectManagerDependencies);

    const developerAttempt = await requestJson(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/propose-tasks`,
      {
        method: "POST",
        headers: developerHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(developerAttempt.status).toBe(403);

    const first = await requestJson(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/propose-tasks`,
      {
        method: "POST",
        headers: operatorHeaders,
        body: JSON.stringify({}),
      },
    );
    const repeated = await requestJson(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/propose-tasks`,
      {
        method: "POST",
        headers: operatorHeaders,
        body: JSON.stringify({}),
      },
    );

    expect(first.status).toBe(200);
    expect(repeated.status).toBe(200);
    expect(first.body.tasks).toHaveLength(1);
    expect(repeated.body.tasks[0].id).toBe(first.body.tasks[0].id);
    expect(repeated.body.taskLinks[0].id).toBe(first.body.taskLinks[0].id);
    expect(first.body.taskLinks).toEqual([
      expect.objectContaining({
        goalId: goal.id,
        taskId: first.body.tasks[0].id,
        linkType: "proposed_task",
      }),
    ]);
    expect(first.body.tasks[0]).toMatchObject({
      title: "Add PM proposal regression coverage",
      status: "triage",
      repositoryName: "developer",
      repoPathKey: "developer",
      baseBranch: "test",
      queue: "FRONTEND",
      tags: expect.arrayContaining(["ai_proposal", "ai_dev"]),
      source: { kind: "ai_proposal" },
      proposal: {
        supervisorStatus: "proposed",
        autonomyLevel: "proposal_only",
        evidenceRefs: expect.arrayContaining([
          expect.objectContaining({
            kind: "external_url",
            ref: `urn:project-manager:goal:${goal.id}`,
          }),
          expect.objectContaining({
            kind: "external_url",
            ref: "urn:project-manager:run:pm-run-1",
          }),
        ]),
      },
    });
    await expect(projectManagerStore.listGoalTaskLinks(goal.id)).resolves.toHaveLength(1);
    await expect(tracker.listTasks({ repositoryName: "developer" })).resolves.toHaveLength(
      1,
    );

    const proposals = await requestJson(baseUrl, "/api/proposals", {
      headers: viewerHeaders,
    });
    expect(proposals.body.proposals[0]).toMatchObject({
      id: first.body.tasks[0].id,
      projectGoals: [
        {
          id: goal.id,
          title: goal.title,
          status: "approved",
          priority: "normal",
          riskLevel: "low",
          repositoryName: "developer",
          problemStatement: "Operators cannot see enough project-level context.",
          desiredOutcome: "Project-level goals are visible and reviewable.",
        },
      ],
      proposal: {
        supervisorStatus: "proposed",
        suggestedAcceptanceCriteria: [
          "Repeated PM proposal command returns the same task.",
          "Repeated PM proposal command returns the same goal-task link.",
        ],
      },
    });

    const detail = await requestJson(
      baseUrl,
      `/api/tasks/${first.body.tasks[0].id}`,
      { headers: viewerHeaders },
    );
    expect(detail.body.projectGoals).toEqual([
      expect.objectContaining({
        id: goal.id,
        title: goal.title,
        status: "approved",
        priority: "normal",
        riskLevel: "low",
        repositoryName: "developer",
        problemStatement: "Operators cannot see enough project-level context.",
        desiredOutcome: "Project-level goals are visible and reviewable.",
      }),
    ]);
  });

  it("includes linked task summaries in project goal detail responses", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const linkedTask = await tracker.createTask(
      baseTaskInput({
        id: "linked-task",
        title: "Linked PM task",
      }),
    );
    const projectManagerStore = new InMemoryProjectManagerStore();
    const goal = await createProjectGoal(projectManagerStore);
    await projectManagerStore.linkGoalTask({
      goalId: goal.id,
      taskId: linkedTask.id,
      linkType: "proposed_task",
    });
    const { baseUrl } = await createServer(tracker, {}, {
      store: projectManagerStore,
    });

    const detail = await requestJson(baseUrl, `/api/project-goals/${goal.id}`, {
      headers: viewerHeaders,
    });

    expect(detail.status).toBe(200);
    expect(detail.body.linkedTasks).toEqual([
      expect.objectContaining({
        id: "linked-task",
        title: "Linked PM task",
        repositoryName: "developer",
      }),
    ]);
  });

  it("rejects project goal task proposal command for non-approved goal statuses", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const proposed = await createProjectGoal(projectManagerStore, {
      title: "Proposed goal",
      suggestedTaskProposals: [projectGoalTaskProposalDraft()],
    });
    const rejected = await createProjectGoal(projectManagerStore, {
      title: "Rejected goal",
      suggestedTaskProposals: [projectGoalTaskProposalDraft()],
    });
    const completed = await createProjectGoal(projectManagerStore, {
      title: "Completed goal",
      suggestedTaskProposals: [projectGoalTaskProposalDraft()],
    });
    const stale = await createProjectGoal(projectManagerStore, {
      title: "Stale goal",
      suggestedTaskProposals: [projectGoalTaskProposalDraft()],
    });
    await projectManagerStore.rejectGoal(rejected.id, {
      actor: human,
      rejectionReason: "Out of scope.",
    });
    await projectManagerStore.approveGoal(completed.id, { actor: human });
    await projectManagerStore.activateGoal(completed.id, { actor: human });
    await projectManagerStore.completeGoal(completed.id, { actor: human });
    await projectManagerStore.markGoalStale(stale.id, {
      actor: human,
      staleReason: "Evidence aged out.",
    });
    const { baseUrl, tracker } = await createServer(new InMemoryTaskTrackerClient(), {}, {
      store: projectManagerStore,
      configForRepository: () => projectManagerConfig(),
    });

    for (const goal of [proposed, rejected, completed, stale]) {
      const response = await requestJson(
        baseUrl,
        `/api/project-goals/${goal.id}/commands/propose-tasks`,
        {
          method: "POST",
          headers: operatorHeaders,
          body: JSON.stringify({}),
        },
      );
      expect(response.status).toBe(409);
      expect(response.body.error).toContain("Cannot propose tasks");
    }
    await expect(tracker?.listTasks({ repositoryName: "developer" })).resolves.toEqual(
      [],
    );
  });

  it("creates task proposals for active goals with bounded fan-out", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const projectManagerStore = new InMemoryProjectManagerStore();
    const goal = await createProjectGoal(projectManagerStore, {
      suggestedTaskProposals: [
        projectGoalTaskProposalDraft({
          title: "Add active goal proposal coverage",
          evidenceRefs: [{ kind: "file", ref: "tests/humanTaskApi.test.ts" }],
        }),
        projectGoalTaskProposalDraft({
          title: "Document active goal proposal command",
          taskType: "documentation",
          acceptanceCriteria: ["Active goal command behavior is documented."],
          evidenceRefs: [{ kind: "file", ref: "docs/ENV_CONFIGURATION.md" }],
        }),
        projectGoalTaskProposalDraft({
          title: "Skipped by PM fan-out limit",
          evidenceRefs: [{ kind: "metric", ref: "pm-fanout-limit" }],
        }),
      ],
    });
    await projectManagerStore.approveGoal(goal.id, { actor: human });
    await projectManagerStore.activateGoal(goal.id, { actor: human });
    const { baseUrl } = await createServer(tracker, {}, {
      store: projectManagerStore,
      configForRepository: () =>
        projectManagerConfig({
          maxTaskProposalsPerGoal: 2,
          defaultAutonomyLevel: "proposal_only",
        }),
    });

    const response = await requestJson(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/propose-tasks`,
      {
        method: "POST",
        headers: operatorHeaders,
        body: JSON.stringify({}),
      },
    );

    expect(response.status).toBe(200);
    expect(response.body.tasks.map((task: { title: string }) => task.title)).toEqual([
      "Add active goal proposal coverage",
      "Document active goal proposal command",
    ]);
    expect(response.body.taskLinks).toHaveLength(2);
    await expect(projectManagerStore.listGoalTaskLinks(goal.id)).resolves.toEqual([
      expect.objectContaining({
        taskId: response.body.tasks[0].id,
        linkType: "proposed_task",
      }),
      expect.objectContaining({
        taskId: response.body.tasks[1].id,
        linkType: "proposed_task",
      }),
    ]);
  });

  it("keeps high-risk project goal task proposals out of the executable queue", async () => {
    const tracker = new InMemoryTaskTrackerClient({
      autonomyPolicy: {
        autoExecuteLowRiskEnabled: true,
        repositories: {
          developer: {
            autoExecuteLowRiskEnabled: true,
            allowedTaskTypes: ["documentation", "tests_only"],
            dailyProposalLimit: 10,
            windowProposalLimit: 10,
          },
        },
      },
    });
    const projectManagerStore = new InMemoryProjectManagerStore();
    const goal = await createProjectGoal(projectManagerStore, {
      riskLevel: "high",
      suggestedTaskProposals: [projectGoalTaskProposalDraft()],
    });
    await projectManagerStore.approveGoal(goal.id, { actor: human });
    const { baseUrl } = await createServer(tracker, {}, {
      store: projectManagerStore,
      configForRepository: () =>
        projectManagerConfig({ defaultAutonomyLevel: "auto_execute_low_risk" }),
    });

    const response = await requestJson(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/propose-tasks`,
      {
        method: "POST",
        headers: operatorHeaders,
        body: JSON.stringify({}),
      },
    );

    expect(response.status).toBe(200);
    expect(response.body.tasks[0]).toMatchObject({
      status: "triage",
      proposal: {
        supervisorStatus: "proposed",
        autonomyLevel: "proposal_only",
      },
    });
  });

  it("keeps low-risk project goal task proposals in the approval workflow", async () => {
    const tracker = new InMemoryTaskTrackerClient({
      autonomyPolicy: {
        autoExecuteLowRiskEnabled: true,
        repositories: {
          developer: {
            autoExecuteLowRiskEnabled: true,
            allowedTaskTypes: ["documentation", "tests_only"],
            dailyProposalLimit: 10,
            windowProposalLimit: 10,
          },
        },
      },
    });
    const projectManagerStore = new InMemoryProjectManagerStore();
    const goal = await createProjectGoal(projectManagerStore, {
      riskLevel: "low",
      suggestedTaskProposals: [projectGoalTaskProposalDraft()],
    });
    await projectManagerStore.approveGoal(goal.id, { actor: human });
    const { baseUrl } = await createServer(tracker, {}, {
      store: projectManagerStore,
      configForRepository: () =>
        projectManagerConfig({ defaultAutonomyLevel: "auto_execute_low_risk" }),
    });

    const response = await requestJson(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/propose-tasks`,
      {
        method: "POST",
        headers: operatorHeaders,
        body: JSON.stringify({}),
      },
    );

    expect(response.status).toBe(200);
    expect(response.body.tasks[0]).toMatchObject({
      status: "triage",
      proposal: {
        supervisorStatus: "proposed",
        autonomyLevel: "proposal_only",
      },
    });
    await expect(tracker.listTasks({ statuses: ["ready"] })).resolves.toEqual([]);
  });

  it("returns method-aware errors for project goal routes", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const goal = await createProjectGoal(projectManagerStore);
    const { baseUrl } = await createServer(new InMemoryTaskTrackerClient(), {}, {
      store: projectManagerStore,
    });

    const getApprove = await requestStatus(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/approve`,
      { headers: developerHeaders },
    );
    expect(getApprove.status).toBe(405);

    const getProposeTasks = await requestStatus(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/propose-tasks`,
      { headers: operatorHeaders },
    );
    expect(getProposeTasks.status).toBe(405);

    const malformedProposeTasks = await requestJson(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/propose-tasks`,
      {
        method: "POST",
        headers: operatorHeaders,
        body: "{",
      },
    );
    expect(malformedProposeTasks.status).toBe(400);
    expect(malformedProposeTasks.body.error).toContain(
      "request body must be valid JSON",
    );

    const getComplete = await requestStatus(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/complete`,
      { headers: developerHeaders },
    );
    expect(getComplete.status).toBe(405);

    const getStale = await requestStatus(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/stale`,
      { headers: developerHeaders },
    );
    expect(getStale.status).toBe(405);

    const postGoal = await requestStatus(baseUrl, `/api/project-goals/${goal.id}`, {
      method: "POST",
      headers: developerHeaders,
      body: JSON.stringify({}),
    });
    expect(postGoal.status).toBe(405);

    const unknownSuffix = await requestStatus(
      baseUrl,
      `/api/project-goals/${goal.id}/commands/archive`,
      {
        method: "POST",
        headers: developerHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(unknownSuffix.status).toBe(404);
  });

  it("allows operators to run the project manager without a task tracker", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const calls: Array<{ repositoryName: string; trigger?: string }> = [];
    const runner: Pick<
      ProjectManagerOrchestrator,
      "runAnalysisOnce" | "runReplanOnce" | "runStrategyOnce"
    > = {
      runAnalysisOnce: async (input) => {
        calls.push(input);
        return {
          run: {
            id: "pm-run-1",
            repositoryName: input.repositoryName,
            mode: "analysis",
            trigger: input.trigger ?? "manual",
            status: "completed",
            analysisId: "analysis-1",
            proposedGoalIds: ["goal-1"],
            proposedTaskIds: [],
            startedAt: "2026-05-25T00:00:00.000Z",
            completedAt: "2026-05-25T00:01:00.000Z",
          },
          analysis: {
            id: "analysis-1",
            repositoryName: input.repositoryName,
            analysisKind: "analysis",
            summary: "Manual analysis completed.",
            healthSignals: [],
            proposedGoals: [],
            staleGoalIds: [],
            goalReplans: [],
            strategyAnalysisLenses: [],
            strategyOpportunities: [],
            strategyGoalLinks: [],
            strategyQuestions: [],
            createdAt: "2026-05-25T00:01:00.000Z",
          },
        };
      },
      runReplanOnce: async () => {
        throw new Error("unexpected replan run");
      },
      runStrategyOnce: async () => {
        throw new Error("unexpected strategy run");
      },
    };
    const { baseUrl } = await createServer(null, {}, {
      store: projectManagerStore,
      runner,
    });

    const response = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ repositoryName: "developer" }),
    });

    expect(response.status).toBe(200);
    expect(calls).toEqual([{ repositoryName: "developer", trigger: "manual" }]);
    expect(response.body.result.run).toMatchObject({
      id: "pm-run-1",
      trigger: "manual",
      status: "completed",
    });
  });

  it("allows operators to run explicit project manager analysis mode", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const calls: Array<{ repositoryName: string; trigger?: string }> = [];
    const runner: Pick<
      ProjectManagerOrchestrator,
      "runAnalysisOnce" | "runReplanOnce" | "runStrategyOnce"
    > = {
      runAnalysisOnce: async (input) => {
        calls.push(input);
        return {
          run: {
            id: "pm-run-analysis-1",
            repositoryName: input.repositoryName,
            mode: "analysis",
            trigger: input.trigger ?? "manual",
            status: "completed",
            analysisId: "analysis-explicit-1",
            proposedGoalIds: ["goal-analysis-1"],
            proposedTaskIds: [],
            startedAt: "2026-05-25T00:00:00.000Z",
            completedAt: "2026-05-25T00:01:00.000Z",
          },
          analysis: {
            id: "analysis-explicit-1",
            repositoryName: input.repositoryName,
            analysisKind: "analysis",
            summary: "Explicit analysis completed.",
            healthSignals: [],
            proposedGoals: [],
            staleGoalIds: [],
            goalReplans: [],
            strategyAnalysisLenses: [],
            strategyOpportunities: [],
            strategyGoalLinks: [],
            strategyQuestions: [],
            createdAt: "2026-05-25T00:01:00.000Z",
          },
        };
      },
      runReplanOnce: async () => {
        throw new Error("unexpected replan run");
      },
      runStrategyOnce: async () => {
        throw new Error("unexpected strategy run");
      },
    };
    const { baseUrl } = await createServer(null, {}, {
      store: projectManagerStore,
      runner,
    });

    const response = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ repositoryName: "developer", mode: "analysis" }),
    });

    expect(response.status).toBe(200);
    expect(calls).toEqual([{ repositoryName: "developer", trigger: "manual" }]);
    expect(response.body.result.run).toMatchObject({
      id: "pm-run-analysis-1",
      trigger: "manual",
      status: "completed",
    });
  });

  it("allows operators to run project manager replans", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const calls: Array<{
      repositoryName: string;
      trigger?: string;
      replanReason: string;
    }> = [];
    const runner: Pick<
      ProjectManagerOrchestrator,
      "runAnalysisOnce" | "runReplanOnce" | "runStrategyOnce"
    > = {
      runAnalysisOnce: async () => {
        throw new Error("unexpected analysis run");
      },
      runReplanOnce: async (input) => {
        calls.push(input);
        return {
          run: {
            id: "pm-run-replan-1",
            repositoryName: input.repositoryName,
            mode: "replan",
            trigger: input.trigger ?? "manual",
            status: "completed",
            analysisId: "analysis-replan-1",
            proposedGoalIds: ["goal-replan-1"],
            proposedTaskIds: [],
            startedAt: "2026-05-25T00:00:00.000Z",
            completedAt: "2026-05-25T00:01:00.000Z",
          },
          analysis: {
            id: "analysis-replan-1",
            repositoryName: input.repositoryName,
            analysisKind: "replan",
            summary: "Manual replan completed.",
            healthSignals: [],
            proposedGoals: [],
            staleGoalIds: [],
            goalReplans: [],
            strategyAnalysisLenses: [],
            strategyOpportunities: [],
            strategyGoalLinks: [],
            strategyQuestions: [],
            createdAt: "2026-05-25T00:01:00.000Z",
          },
        };
      },
      runStrategyOnce: async () => {
        throw new Error("unexpected strategy run");
      },
    };
    const { baseUrl } = await createServer(null, {}, {
      store: projectManagerStore,
      runner,
    });

    const response = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({
        repositoryName: "developer",
        mode: "replan",
        replanReason: "manual: failed linked task",
      }),
    });

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        repositoryName: "developer",
        trigger: "manual",
        replanReason: "manual: failed linked task",
      },
    ]);
    expect(response.body.result.run).toMatchObject({
      id: "pm-run-replan-1",
      trigger: "manual",
      status: "completed",
    });
  });

  it("allows operators to run project manager strategy mode with a bounded brief", async () => {
    const now = "2026-05-25T00:01:00.000Z";
    const runner: Pick<
      ProjectManagerOrchestrator,
      "runAnalysisOnce" | "runReplanOnce" | "runStrategyOnce"
    > = {
      runAnalysisOnce: vi.fn(async () => {
        throw new Error("unexpected analysis run");
      }),
      runReplanOnce: vi.fn(async () => {
        throw new Error("unexpected replan run");
      }),
      runStrategyOnce: vi.fn<ProjectManagerOrchestrator["runStrategyOnce"]>(async (input) => ({
        run: {
          id: "pm_run_strategy",
          repositoryName: input.repositoryName,
          trigger: "manual",
          mode: "strategy" as const,
          status: "completed" as const,
          proposedGoalIds: [],
          proposedTaskIds: [],
          startedAt: now,
          completedAt: now,
        },
        analysis: {
          id: "pm_analysis_strategy",
          repositoryName: input.repositoryName,
          analysisKind: "strategy" as const,
          summary: "Strategy completed.",
          healthSignals: [],
          proposedGoals: [],
          staleGoalIds: [],
          goalReplans: [],
          strategyAnalysisLenses: [],
          strategyOpportunities: [],
          strategyGoalLinks: [],
          strategyQuestions: [],
          strategyBrief: input.strategyBrief,
          createdAt: now,
        },
        strategy: {
          summary: "Strategy completed.",
          analysisLenses: [],
          opportunities: [],
          goalLinks: [],
          questionsForHuman: [],
        },
      })),
    };
    const projectManagerStore = new InMemoryProjectManagerStore();
    const { baseUrl } = await createServer(new InMemoryTaskTrackerClient(), {}, {
      store: projectManagerStore,
      runner,
      executionProfileForRepository: () => ({
        baseBranch: "main",
        queue: "default",
        tags: ["pm"],
      }),
    });

    const response = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({
        repositoryName: "developer",
        mode: "strategy",
        strategyBrief: "Focus on operator confidence.",
      }),
    });

    expect(response.status).toBe(200);
    expect(runner.runStrategyOnce).toHaveBeenCalledWith({
      repositoryName: "developer",
      trigger: "manual",
      strategyBrief: "Focus on operator confidence.",
      repositoryProfile: {
        baseBranch: "main",
        queue: "default",
        tags: ["pm"],
      },
    });
    expect(response.body).toMatchObject({
      result: {
        run: { mode: "strategy", status: "completed" },
        analysis: { analysisKind: "strategy" },
        strategy: { summary: "Strategy completed." },
      },
    });
  });

  it("rejects oversized strategy briefs before starting a strategy run", async () => {
    const runner = fakeProjectManagerRunner();
    const { baseUrl } = await createServer(new InMemoryTaskTrackerClient(), {}, {
      store: new InMemoryProjectManagerStore(),
      runner,
    });

    const response = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({
        repositoryName: "developer",
        mode: "strategy",
        strategyBrief: "x".repeat(2001),
      }),
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain("strategyBrief must be at most 2000 characters");
    expect(runner.runStrategyOnce).not.toHaveBeenCalled();
  });

  it("lets viewers read stored strategy analyses", async () => {
    const store = new InMemoryProjectManagerStore();
    await store.recordAnalysis({
      repositoryName: "developer",
      analysisKind: "strategy",
      summary: "Strategy summary.",
      healthSignals: [],
      proposedGoals: [],
      staleGoalIds: [],
      goalReplans: [],
      strategyAnalysisLenses: [{ lens: "strategy", summary: "Frame." }],
      strategyOpportunities: [],
      strategyGoalLinks: [],
      strategyQuestions: [],
    });
    await store.recordAnalysis({
      repositoryName: "developer",
      analysisKind: "analysis",
      summary: "Operational summary.",
      healthSignals: [],
      proposedGoals: [],
      staleGoalIds: [],
      goalReplans: [],
    });

    const { baseUrl } = await createServer(new InMemoryTaskTrackerClient(), {}, { store });

    const response = await requestJson(
      baseUrl,
      "/api/project-manager/analyses?repositoryName=developer&analysisKind=strategy",
      { headers: viewerHeaders },
    );

    expect(response.status).toBe(200);
    expect(response.body.analyses).toEqual([
      expect.objectContaining({
        repositoryName: "developer",
        analysisKind: "strategy",
        summary: "Strategy summary.",
        strategy: expect.objectContaining({
          summary: "Strategy summary.",
          analysisLenses: [expect.objectContaining({ lens: "strategy" })],
        }),
      }),
    ]);
  });

  it("rejects project manager replans without a replan reason", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const calls: string[] = [];
    const runner: Pick<
      ProjectManagerOrchestrator,
      "runAnalysisOnce" | "runReplanOnce" | "runStrategyOnce"
    > = {
      runAnalysisOnce: async () => {
        calls.push("analysis");
        throw new Error("unexpected analysis run");
      },
      runReplanOnce: async () => {
        calls.push("replan");
        throw new Error("unexpected replan run");
      },
      runStrategyOnce: async () => {
        calls.push("strategy");
        throw new Error("unexpected strategy run");
      },
    };
    const { baseUrl } = await createServer(null, {}, {
      store: projectManagerStore,
      runner,
    });

    const missing = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ repositoryName: "developer", mode: "replan" }),
    });
    const blank = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({
        repositoryName: "developer",
        mode: "replan",
        replanReason: "   ",
      }),
    });

    expect(missing.status).toBe(400);
    expect(missing.body.error).toContain("replanReason is required");
    expect(blank.status).toBe(400);
    expect(blank.body.error).toContain("replanReason is required");
    expect(calls).toEqual([]);
  });

  it("rejects unsupported project manager run modes", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const calls: string[] = [];
    const runner: Pick<
      ProjectManagerOrchestrator,
      "runAnalysisOnce" | "runReplanOnce" | "runStrategyOnce"
    > = {
      runAnalysisOnce: async () => {
        calls.push("analysis");
        throw new Error("unexpected analysis run");
      },
      runReplanOnce: async () => {
        calls.push("replan");
        throw new Error("unexpected replan run");
      },
      runStrategyOnce: async () => {
        calls.push("strategy");
        throw new Error("unexpected strategy run");
      },
    };
    const { baseUrl } = await createServer(null, {}, {
      store: projectManagerStore,
      runner,
    });

    const response = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ repositoryName: "developer", mode: "unsupported" }),
    });
    const blank = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ repositoryName: "developer", mode: "   " }),
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain("mode must be one of: analysis, replan, strategy");
    expect(blank.status).toBe(400);
    expect(blank.body.error).toContain("mode must be one of: analysis, replan, strategy");
    expect(calls).toEqual([]);
  });

  it("prevents viewers and developers from running project manager replans", async () => {
    const projectManagerStore = new InMemoryProjectManagerStore();
    const calls: string[] = [];
    const runner: Pick<
      ProjectManagerOrchestrator,
      "runAnalysisOnce" | "runReplanOnce" | "runStrategyOnce"
    > = {
      runAnalysisOnce: async () => {
        calls.push("analysis");
        throw new Error("unexpected analysis run");
      },
      runReplanOnce: async () => {
        calls.push("replan");
        throw new Error("unexpected replan run");
      },
      runStrategyOnce: async () => {
        calls.push("strategy");
        throw new Error("unexpected strategy run");
      },
    };
    const { baseUrl } = await createServer(null, {}, {
      store: projectManagerStore,
      runner,
    });

    const response = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        repositoryName: "developer",
        mode: "replan",
        replanReason: "manual: failed linked task",
      }),
    });
    const developer = await requestJson(baseUrl, "/api/project-manager/runs", {
      method: "POST",
      headers: developerHeaders,
      body: JSON.stringify({
        repositoryName: "developer",
        mode: "replan",
        replanReason: "manual: failed linked task",
      }),
    });

    expect(response.status).toBe(403);
    expect(developer.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("returns 503 for project manager routes when dependencies are absent", async () => {
    const missingProjectManager = await createServer(null);
    const listResponse = await requestJson(
      missingProjectManager.baseUrl,
      "/api/project-goals",
      { headers: viewerHeaders },
    );
    expect(listResponse.status).toBe(503);
    expect(listResponse.body.error).toContain("Project manager API is not configured");

    const missingRunner = await createServer(null, {}, {
      store: new InMemoryProjectManagerStore(),
    });
    const runResponse = await requestJson(
      missingRunner.baseUrl,
      "/api/project-manager/runs",
      {
        method: "POST",
        headers: operatorHeaders,
        body: JSON.stringify({ repositoryName: "developer" }),
      },
    );
    expect(runResponse.status).toBe(503);
    expect(runResponse.body.error).toContain("Project manager runner is not configured");

    const missingProjectManagerPropose = await createServer(new InMemoryTaskTrackerClient());
    const missingProjectManagerProposeResponse = await requestJson(
      missingProjectManagerPropose.baseUrl,
      "/api/project-goals/pm_goal_missing/commands/propose-tasks",
      {
        method: "POST",
        headers: operatorHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(missingProjectManagerProposeResponse.status).toBe(503);
    expect(missingProjectManagerProposeResponse.body.error).toContain(
      "Project manager API is not configured",
    );

    const storeWithoutTracker = new InMemoryProjectManagerStore();
    const goal = await createProjectGoal(storeWithoutTracker, {
      suggestedTaskProposals: [projectGoalTaskProposalDraft()],
    });
    await storeWithoutTracker.approveGoal(goal.id, { actor: human });
    const missingTracker = await createServer(null, {}, {
      store: storeWithoutTracker,
      configForRepository: () => projectManagerConfig(),
    });
    const missingTrackerResponse = await requestJson(
      missingTracker.baseUrl,
      `/api/project-goals/${goal.id}/commands/propose-tasks`,
      {
        method: "POST",
        headers: operatorHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(missingTrackerResponse.status).toBe(503);
    expect(missingTrackerResponse.body.error).toContain(
      "Internal task tracker is not configured",
    );
  });

  it("creates a human task, previews agent context, and marks it ready", async () => {
    const { baseUrl } = await createServer();

    const created = await requestJson(baseUrl, "/api/tasks", {
      method: "POST",
      headers: developerHeaders,
      body: JSON.stringify({
        title: "Draft task",
        description: "Draft description.",
        repositoryName: "developer",
        repoPathKey: "developer",
        baseBranch: "main",
        queue: "DEV",
        acceptanceCriteria: ["Ready can be marked."],
      }),
    });
    expect(created.status).toBe(201);
    expect(created.body.task.status).toBe("new");

    const preview = await requestJson(
      baseUrl,
      `/api/tasks/${created.body.task.id}/agent-context-preview`,
    );
    expect(preview.body.agentContext).toMatchObject({
      title: "Draft task",
      status: "new",
    });

    const ready = await requestJson(
      baseUrl,
      `/api/tasks/${created.body.task.id}/commands/mark-ready`,
      {
        method: "POST",
        headers: developerHeaders,
        body: JSON.stringify({ reason: "Approved for execution." }),
      },
    );
    expect(ready.body.task.status).toBe("ready");
  });

  it("reports bearer and localhost session behavior without browser token storage", async () => {
    const bearerServer = await createServer(new InMemoryTaskTrackerClient(), {
      authMode: "bearer",
      agentToken: "agent-token",
    });

    const anonymousBearer = await requestJson(bearerServer.baseUrl, "/api/session");
    expect(anonymousBearer.status).toBe(401);

    const agentSession = await requestJson(bearerServer.baseUrl, "/api/session", {
      headers: { authorization: "Bearer agent-token" },
    });
    expect(agentSession.body).toMatchObject({
      user: { id: "agent-api", service: "agent" },
      role: "operator",
      authMode: "bearer",
      capabilities: {
        canReadTasks: true,
        canCreateTask: true,
        canHold: true,
        canCreateSystemTask: false,
      },
    });

    const localhostServer = await createServer(new InMemoryTaskTrackerClient(), {
      authMode: "localhost",
    });
    const localhostSession = await requestJson(localhostServer.baseUrl, "/api/session");
    expect(localhostSession.body).toMatchObject({
      user: { id: "localhost", displayName: "Localhost", service: "localhost" },
      role: "admin",
      authMode: "localhost",
      capabilities: {
        canReadTasks: true,
        canCreateTask: true,
        canHold: true,
        canCreateSystemTask: false,
      },
    });
  });

  it("creates system tasks idempotently with audit metadata", async () => {
    const { baseUrl } = await createServer();
    const body = {
      source: "scheduler",
      idempotencyKey: "nightly-1",
      createdBy: { owner: "external_source", id: "scheduler" },
      title: "Nightly system task",
      description: "Created by a scheduler.",
      repositoryName: "developer",
      repoPathKey: "developer",
      baseBranch: "main",
      queue: "DEV",
      acceptanceCriteria: ["Audit trail exists."],
      rawSourceMetadata: { schedule: "nightly" },
    };

    const first = await requestJson(baseUrl, "/api/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer system-token",
      },
      body: JSON.stringify(body),
    });
    const repeated = await requestJson(baseUrl, "/api/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer system-token",
      },
      body: JSON.stringify(body),
    });

    expect(first.status).toBe(201);
    expect(repeated.status).toBe(200);
    expect(repeated.body.task.id).toBe(first.body.task.id);
    expect(repeated.body.idempotent).toBe(true);
    expect(first.body.task).toMatchObject({
      source: { kind: "system", provider: "scheduler", externalKey: "nightly-1" },
      createdBy: { owner: "external_source", id: "scheduler" },
    });
  });

  it("creates and reviews AI proposals through the human API", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const { baseUrl } = await createServer(tracker);

    const proposed = await requestJson(baseUrl, "/api/proposals", {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({
        proposedBy: "agent-1",
        repositoryName: "developer",
        title: "Document flaky test handling",
        description: "Add a short runbook for flaky test handling.",
        proposalReason: "Repeated validation failures mention the same flaky test.",
        evidenceRefs: [
          {
            kind: "validation_failure",
            ref: "quality-gate:test:flaky-check",
            summary: "Same test failed twice.",
          },
        ],
        suggestedAcceptanceCriteria: ["Runbook explains the flaky test flow."],
        taskType: "documentation",
      }),
    });

    expect(proposed.status).toBe(201);
    expect(proposed.body.proposal).toMatchObject({
      supervisorStatus: "proposed",
      policyEvaluation: { decision: "requires_approval" },
    });

    const proposals = await requestJson(baseUrl, "/api/proposals");
    expect(proposals.body.proposals[0]).toMatchObject({
      id: proposed.body.task.id,
      proposal: {
        supervisorStatus: "proposed",
        suggestedAcceptanceCriteria: ["Runbook explains the flaky test flow."],
      },
    });

    const approved = await requestJson(
      baseUrl,
      `/api/tasks/${proposed.body.task.id}/commands/approve-proposal`,
      {
        method: "POST",
        headers: developerHeaders,
        body: JSON.stringify({ reason: "Safe documentation task." }),
      },
    );
    expect(approved.body.task.status).toBe("ready");
    expect(approved.body.task.proposal.supervisorStatus).toBe("approved");
    expect((await tracker.getTask(proposed.body.task.id)).events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "proposal_policy_decision" }),
        expect.objectContaining({ kind: "task_proposal_approved" }),
      ]),
    );
  });

  it("answers clarification, resumes, holds, retries, cancels, and approves decomposition", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const questionTask = await tracker.createTask(baseTaskInput({ id: "question-task" }));
    await tracker.claimNextTask({
      workerId: "worker-1",
      repositoryProfiles: [{ name: "developer", repoPathKey: "developer", queues: ["DEV"] }],
      leaseTtlSeconds: 60,
    });
    await tracker.setStatus(questionTask.id, "awaiting_human");
    await tracker.askClarification(questionTask.id, {
      workerId: "worker-1",
      summary: "Need API choice.",
      blockingReason: "Variant is unclear.",
      question: "Use v1 or v2?",
      options: ["v1", "v2"],
      resumeHint: "Reply with /resume.",
    });
    const holdTask = await tracker.createTask(baseTaskInput({ id: "hold-task" }));
    const failedTask = await tracker.createTask(baseTaskInput({ id: "failed-task" }));
    await tracker.setStatus(failedTask.id, "claimed");
    await tracker.setStatus(failedTask.id, "failed");
    const cancelTask = await tracker.createTask(baseTaskInput({ id: "cancel-task" }));
    const parent = await tracker.createTask(baseTaskInput({ id: "parent-task" }));
    const child = await tracker.createTask(baseTaskInput({ id: "child-task" }));
    await tracker.linkDependency({
      fromTaskId: parent.id,
      toTaskId: child.id,
      kind: "parent_child",
      reason: "Split into a child task.",
    });
    const { baseUrl } = await createServer(tracker);

    const questionId = (await tracker.getTask(questionTask.id)).clarificationQuestions[0]?.id;
    const answered = await requestJson(baseUrl, "/api/tasks/question-task/answers", {
      method: "POST",
      headers: developerHeaders,
      body: JSON.stringify({
        questionId,
        body: "Use v2.",
        command: { type: "resume", rawText: "/resume v2", choice: "v2" },
      }),
    });
    expect(answered.body.task.status).toBe("ready");
    expect(answered.body.task.humanAnswers[0]).toMatchObject({ body: "Use v2." });

    const resumed = await requestJson(baseUrl, "/api/tasks/question-task/commands/resume", {
      method: "POST",
      headers: developerHeaders,
      body: JSON.stringify({ reason: "Answer supplied." }),
    });
    expect(resumed.status).toBe(200);

    const held = await requestJson(baseUrl, `/api/tasks/${holdTask.id}/commands/hold`, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ reason: "Manual hold." }),
    });
    expect(held.body.task.status).toBe("blocked");

    const retried = await requestJson(baseUrl, `/api/tasks/${failedTask.id}/commands/retry`, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ reason: "Retry after fix." }),
    });
    expect(retried.body.task.status).toBe("ready");

    const cancelled = await requestJson(baseUrl, `/api/tasks/${cancelTask.id}/commands/cancel`, {
      method: "POST",
      headers: developerHeaders,
      body: JSON.stringify({ reason: "No longer needed." }),
    });
    expect(cancelled.body.task.status).toBe("cancelled");

    await requestJson(baseUrl, "/api/tasks/parent-task/commands/approve-decomposition", {
      method: "POST",
      headers: developerHeaders,
      body: JSON.stringify({ approve: true }),
    });
    const approved = await tracker.getTask(parent.id);
    expect(approved.decisions.at(-1)).toMatchObject({
      kind: "manual",
      payload: { yandexBridge: { approveChildMirroring: true } },
    });
    const detail = await requestJson(baseUrl, "/api/tasks/parent-task");
    expect(detail.body.children[0]).toMatchObject({
      id: "child-task",
      dependencyReason: "Split into a child task.",
    });
  });

  it("protects mutations by role and rejects anonymous writes", async () => {
    const { baseUrl } = await createServer();
    const createBody = {
      title: "Blocked write",
      description: "Should not be created.",
    };

    const viewer = await requestJson(baseUrl, "/api/tasks", {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify(createBody),
    });
    expect(viewer.status).toBe(403);

    const anonymous = await requestJson(baseUrl, "/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(createBody),
    });
    expect(anonymous.status).toBe(401);
  });

  it("returns an operations snapshot with safe allowlisted diagnostics", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const failed = await tracker.createTask(baseTaskInput({ id: "failed-ops" }));
    const claimed = await tracker.claimNextTask({
      workerId: "worker-1",
      repositoryProfiles: [{ name: "developer", repoPathKey: "developer", queues: ["DEV"] }],
      leaseTtlSeconds: 60,
    });
    expect(claimed?.task.id).toBe("failed-ops");
    await tracker.recordAgentRun(failed.id, {
      workerId: "worker-1",
      stage: "implementation",
      status: "failed",
      exitCode: 1,
      diagnostic: `TOKEN=super-secret ${"x".repeat(1500)}`,
    });
    await tracker.recordAgentRun(failed.id, {
      workerId: "worker-1",
      stage: "validation",
      status: "failed",
      diagnostic: "Second failure.",
    });
    await tracker.recordValidation(failed.id, {
      workerId: "worker-1",
      status: "failed",
      summary: "Unit tests failed.",
      validation: {
        changed: true,
        testsPassed: false,
        lintPassed: true,
        gates: [],
        diagnostic: "Authorization: Bearer super-secret-token",
      },
    });
    await tracker.recordValidation(failed.id, {
      workerId: "worker-1",
      status: "failed",
      summary: "Unit tests failed again.",
      validation: {
        changed: true,
        testsPassed: false,
        lintPassed: true,
        gates: [],
        diagnostic: "Repeated validation failure.",
      },
    });
    await tracker.setStatus(failed.id, "failed", "Validation failed.");
    const waiting = await tracker.createTask(baseTaskInput({ id: "waiting-ops" }));
    await tracker.setStatus(waiting.id, "claimed");
    await tracker.setStatus(waiting.id, "awaiting_human");
    await tracker.askClarification(waiting.id, {
      workerId: "worker-1",
      summary: "Need API choice.",
      blockingReason: "Variant is unclear.",
      question: "Use v1 or v2?",
      options: ["v1", "v2"],
      resumeHint: "Reply with /resume.",
    });
    const { baseUrl, state } = await createServer(tracker);
    state.update({
      workerId: "worker-1",
      state: "processing",
      repositoryName: "developer",
      issueKey: failed.id,
      stage: "validation",
      error: "Last run failed.",
    });

    const operations = await requestJson(baseUrl, "/api/operations", {
      headers: viewerHeaders,
    });

    expect(operations.status).toBe(200);
    expect(operations.body.workers[0]).toMatchObject({
      workerId: "worker-1",
      currentTaskId: "failed-ops",
      currentIssueKey: "failed-ops",
      currentStage: "validation",
      lastErrorSummary: "Last run failed.",
    });
    expect(operations.body.queueDepth).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          repositoryName: "developer",
          queue: "DEV",
          status: "failed",
          priority: "normal",
          depth: 1,
        }),
      ]),
    );
    expect(operations.body.failedTasks[0]).toMatchObject({
      id: "failed-ops",
      activeWorker: "worker-1",
    });
    expect(operations.body.repeatedFailures[0]).toMatchObject({ id: "failed-ops" });
    expect(operations.body.waitingForHuman[0]).toMatchObject({
      id: "waiting-ops",
      blockerReason: "Variant is unclear.",
    });
    const diagnostic = operations.body.taskDiagnostics.find(
      (entry: { taskId: string }) => entry.taskId === "failed-ops",
    );
    expect(diagnostic).toMatchObject({
      taskId: "failed-ops",
      failedAgentRuns: 2,
      repeatedValidationFailures: 2,
      latestFailedAgentRun: {
        workerId: "worker-1",
        status: "failed",
      },
      latestValidation: {
        status: "failed",
      },
    });
    expect(["Unit tests failed.", "Unit tests failed again."]).toContain(
      diagnostic.latestValidation.summary,
    );
    expect(diagnostic.latestFailedAgentRun.diagnostic).not.toContain("super-secret");
    expect(JSON.stringify(diagnostic)).not.toContain("Bearer super-secret-token");
    expect(JSON.stringify(diagnostic)).not.toContain("threadId");
    expect(JSON.stringify(diagnostic)).not.toContain("payload");
    expect(diagnostic.latestFailedAgentRun.diagnostic.length).toBeLessThan(1300);
  });
});

describe("abandoned execution recovery authorization", () => {
  it("requires operator role, explicit stopped confirmation and matching current state", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "abandoned-api" }));
    await tracker.setStatus(task.id, "claimed");
    await tracker.setStatus(task.id, "analyzing");
    const { baseUrl } = await createServer(tracker);
    const command = `/api/tasks/${task.id}/commands/recover-abandoned`;
    const body = { expectedStatus: "analyzing", previousExecutorStopped: true, reason: "Operator verified process shutdown." };
    const request = (headers: Record<string, string>, value: object) => requestJson(baseUrl, command, {
      method: "POST", headers, body: JSON.stringify(value),
    });
    expect((await request(developerHeaders, body)).status).toBe(403);
    expect((await request(operatorHeaders, { ...body, previousExecutorStopped: false })).status).toBeGreaterThanOrEqual(400);
    expect((await request(operatorHeaders, { ...body, expectedStatus: "implementing" })).status).toBeGreaterThanOrEqual(400);
    for (const action of ["mark-ready", "resume", "hold", "cancel", "retry"]) {
      expect((await requestJson(baseUrl, `/api/tasks/${task.id}/commands/${action}`, {
        method: "POST", headers: operatorHeaders, body: JSON.stringify({ reason: "Cannot bypass recovery" }),
      })).status).toBe(409);
    }
    expect((await tracker.getTask(task.id)).status).toBe("analyzing");
    const recovered = await request(operatorHeaders, body);
    expect(recovered.status).toBe(200);
    expect((await tracker.getTask(task.id)).status).toBe("ready");
  });
});

it("limits command center data to the selected project and checks operator rights and task state", async () => {
  const tracker = new InMemoryTaskTrackerClient();
  const { baseUrl } = await createServer(tracker);
  const { id } = await tracker.createTask(baseTaskInput());
  await tracker.createTask(baseTaskInput({ repositoryName: "other", repoPathKey: "other" }));
  const event = { source: "worker_agent" as const, kind: "agent_usage",
    payload: { agent: "qa/ui", model: "test", status: "completed", usage: {input: 8, cachedInput: 2, output: 4}, raw: "not-shared" } };
  await tracker.appendEvent(id, event);
  await tracker.appendEvent(id, { ...event, createdAt: "2020-01-01T00:00:00Z" });
  const view = await requestJson(baseUrl, "/api/command-center?days=1&repository=developer", { headers: viewerHeaders });
  expect(view.status).toBe(200);
  expect(view.body.tasks).toHaveLength(1);
  expect(view.body.usage).toMatchObject([{ calls: 1, input: 8, cached: 2, output: 4, completed: 1 }]);
  expect(JSON.stringify(view.body)).not.toContain("not-shared");
  const post = (headers: Record<string,string>, action = "priority") => requestJson(baseUrl, "/api/command-center/control", {
    method: "POST", headers, body: JSON.stringify({id, status: "ready", action, value: "high"}),
  });
  expect((await post(viewerHeaders)).status).toBe(403);
  expect((await post({...operatorHeaders, "sec-fetch-site":"cross-site"})).status).toBe(403);
  expect((await post(operatorHeaders)).status).toBe(200);
  expect((await tracker.getTask(id)).priority).toBe("high");
  expect((await post(operatorHeaders, "instruction")).status).toBe(200);
  expect((await tracker.getTask(id)).comments.at(-1)?.body).toBe("high");
  await tracker.setStatus(id, "blocked");
  expect((await post(operatorHeaders)).status).toBe(409);
  expect((await requestJson(baseUrl, "/api/command-center/lessons?repository=developer", {headers:operatorHeaders})).status).toBe(403);
});

it("allows only project-scoped transitions of memory proposals by admins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "console-memory-"));
  try {
    const store = new FileMemoryStore(parseMemoryConfig({ MEMORY_ENABLED: "true", MEMORY_DIR: dir }));
    await new AssistantLearning(store).command("/remember developer Проверяй округление.", ["developer"], 42, 1);
    const { baseUrl } = await createServer(undefined, {}, undefined, store);
    const headers = { ...operatorHeaders, "x-task-tracker-role": "admin" };
    const path = "/api/command-center/lessons?repository=developer";
    const view = await requestJson(baseUrl, path, { headers });
    expect(view.status).toBe(200);
    const id = view.body.rules[0].id;
    const decide = (action: string) => requestJson(baseUrl, path, { headers, method: "POST", body: JSON.stringify({id, action}) });
    expect((await decide("approve")).status).toBe(200);
    expect(await store.loadPromptRules("developer")).toHaveLength(1);
    expect((await decide("reject")).status).toBe(409);
    expect((await decide("revoke")).status).toBe(200);
    expect(await store.loadPromptRules("developer")).toEqual([]);
    expect((await requestJson(baseUrl, path + "-other", {headers})).status).toBe(400);
  } finally { await rm(dir, {recursive:true,force:true}); }
});

it("streams a project discussion, isolates history and queues the approved plan exactly once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "console-chat-"));
  try {
    const prompts: string[] = [];
    const workspace = new AiWorkspace(dir, () => ({
      model: "test", baseBranch: "main", queue: "DEV", tags: [], runner: {
        async runInitial(prompt, observe, options) {
          expect(options?.sandbox).toBe("read-only");
          prompts.push(prompt);
          observe?.({ kind: "codex_agent_message", type: "item.completed", mode: "new", message: "Изучаю тесты" });
          return { process: { exitCode: 0, stdout: "", stderr: "" }, finalMessage: "Добавить проверки",
            usage: { input: 100, cachedInput: 25, output: 10 } };
        },
      },
    }));
    const { baseUrl, tracker } = await createServer(undefined, {}, undefined, undefined, workspace);
    const admin = { ...operatorHeaders, "x-task-tracker-role": "admin" };
    const post = (body: object, headers: Record<string,string> = admin) =>
      fetch(baseUrl + "/api/workspace", { method: "POST", headers, body: JSON.stringify({repository:"developer", ...body}) });
    const first = { action: "send", version: 0, question: "План", file: { name: "test.md", text: "Проверить API" } };
    expect((await post(first, operatorHeaders)).status).toBe(403);
    expect((await post(first, { ...admin, origin: "https://other.invalid" })).status).toBe(403);
    expect((await post({ ...first, repository: "unknown" })).status).toBe(400);
    expect((await post({ ...first, file: { name: "../x.png", data: "AAAA" } })).status).toBe(400);
    const lines = (await (await post(first)).text()).trim().split("\n").map(line => JSON.parse(line));
    expect(lines[1].progress).toBe("Изучаю тесты");
    const { id, turns } = lines.at(-1).result.chat;
    expect(turns[0].usage.cachedInput).toBe(25);
    expect(prompts[0]).toContain("Проверить API");
    expect((await post({ action: "read", id }, { ...admin, "x-task-tracker-user": "someone" })).status).toBe(400);
    expect((await post({ ...first, id })).status).toBe(400);
    await (await post({ action: "send", id, version: 1, question: "Уточни" })).text();
    expect(prompts[1]).toContain("Добавить проверки");
    expect(await tracker!.listTasks({})).toHaveLength(0);
    const approve = { action:"approve", id, version:2, plan:"Утверждённый текст" };
    const result = await (await post(approve)).json();
    expect(result.activity.status).toBe("ready");
    expect((await (await post(approve)).json()).chat.taskId).toBe(result.chat.taskId);
    expect(await tracker!.listTasks({})).toMatchObject([{ description: approve.plan, repositoryName:"developer" }]);
    expect((await post({action:"delete",id,version:2})).status).toBe(200);
    expect((await (await post({action:"read"})).json()).threads).toEqual([]);
    const bearer = { authorization: "Bearer system-token", "content-type": "application/json" };
    const response = await (await post(first, bearer)).text();
    const systemChat = JSON.parse(response.trim().split("\n").at(-1)!).result.chat;
    const queued = await (await post({ ...approve, id:systemChat.id, version:1 }, bearer)).json();
    expect(queued.activity.status).toBe("ready");
  } finally { await rm(dir, {recursive:true,force:true}); }
});

describe("AI Quality Center", () => {
  async function setup(sha = "a".repeat(40)) {
    let now = Date.now();
    const tracker = new InMemoryTaskTrackerClient({ now: () => new Date(now++) });
    const { id } = await tracker.createTask(baseTaskInput());
    const { baseUrl } = await createServer(tracker, { agentToken: "agent-token" });
    for (const status of ["claimed", "analyzing", "validating"] as const) await tracker.setStatus(id, status);
    await tracker.recordValidation(id, { workerId:"worker", status:"passed", validation: {
      testsPassed:true, lintPassed:true, changed:true, diagnostic:"raw-log",
      gates:["lint","tests","build"].map(key => ({
        id:key, label:key, command:key === "build" ? "" : "private-command",
        diagnostic:"raw-log", stdout:"test data", status:key === "build" ? "skipped" : "passed",
      })),
    }});
    const validationId = (await tracker.getTask(id)).qualityGateRuns[0]!.id;
    const evidence = { revision:1, validationId, commit:"a".repeat(40) };
    const checks = Object.fromEntries(["logic","product","security","architecture","qa","ui"].map(area =>
      [area, {status:"passed",reason:"Подтверждено"}]));
    await tracker.appendEvent(id, {kind:"independent_review", source:"worker_agent",
      payload:{...evidence, summary:"Проверено", verdict:"approve", checks, warnings:[], blockers:[]}});
    await tracker.appendEvent(id, {kind:"quality_published", source:"worker_agent", payload:{...evidence, reviewed:true}});
    await tracker.setStatus(id, "review");
    await tracker.setStatus(id, "human_testing");
    await tracker.appendEvent(id, {kind:"human_testing_started", source:"gitlab_sync",payload:{sourceSha:sha}});
    const url = "/api/quality/" + id;
    const expectedUpdatedAt = (await tracker.getTask(id)).updatedAt;
    const data = { expectedUpdatedAt, expectedRevisionNumber:1, reason:"Проверено" };
    const send = (action: string, body: object = data, headers: Record<string,string> = developerHeaders) =>
      requestJson(baseUrl, url + "/" + action, { method:"POST", headers, body:JSON.stringify(body) });
    return { tracker, id, url, baseUrl, data, send };
  }

  it("uses the same evidence in the queue and detail view and accepts a current report only once", async () => {
    const { baseUrl, url, id, data, send } = await setup();
    const get = (path: string) => requestJson(baseUrl,path,{headers:viewerHeaders});
    expect((await get("/api/quality?repository=other")).body.tasks).toEqual([]);
    expect((await get("/api/quality?repository=developer")).body.tasks).toMatchObject([{id, state:"ready"}]);
    const report = (await get(url)).body;
    expect(report).toMatchObject({state:"ready",risk:"low",canAccept:true,canRework:true});
    expect(report.reviews[0].checks).toHaveLength(6);
    expect(report.attempts[0].gates[2].status).toBe("skipped");
    expect(JSON.stringify(report)).not.toMatch(/raw-log|private-command|test data/);
    expect((await send("accept", data, viewerHeaders)).status).toBe(403);
    expect((await send("accept", data, {...developerHeaders,authorization:"Bearer agent-token"})).status).toBe(403);
    expect((await send("rework", data, {...developerHeaders,origin:"https://other.invalid"})).status).toBe(403);
    expect((await send("accept", {...data,expectedUpdatedAt:"old"})).status).toBe(409);
    expect((await send("accept", {...data,reason:" "})).status).toBe(400);
    expect((await send("accept")).status).toBe(200);
    expect((await get(url)).body.state).toBe("accepted");
    expect((await send("rework")).status).toBe(409);
  });

  it("blocks acceptance of another GitLab SHA through both routes and returns feedback to the queue", async () => {
    const { baseUrl, url, id, data, send, tracker } = await setup("b".repeat(40));
    const get = async () => (await requestJson(baseUrl,url,{headers:viewerHeaders})).body;
    expect(await get()).toMatchObject({state:"blocked",canAccept:false,canRework:true,reviews:[{current:false}]});
    expect((await send("accept")).status).toBe(409);
    expect((await requestJson(baseUrl,"/api/tasks/"+id+"/commands/accept-result",{
      headers:developerHeaders, method:"POST", body:JSON.stringify({...data,expectedStatus:"human_testing"}),
    })).status).toBe(409);
    expect((await send("rework", {...data,reason:"Проверьте фильтр"})).status).toBe(200);
    expect((await tracker.getTask(id)).comments.at(-1)?.body).toBe("Проверьте фильтр");
    expect(await get()).toMatchObject({status:"ready",state:"pending",revision:2,attempts:[{current:false}]});
    expect((await send("rework")).status).toBe(409);
  });
});

it("reports unknown usage and a failed gate without exposing raw output or trusting fake events", async () => {
  const tracker = new InMemoryTaskTrackerClient();
  const { baseUrl } = await createServer(tracker);
  const { id } = await tracker.createTask(baseTaskInput());
  await tracker.recordValidation(id, { workerId:"worker", status:"failed", validation:{
    changed:true, testsPassed:false, lintPassed:true, diagnostic:"private-stdout",
    gates:[{id:"tests",label:"Tests",command:"run-tests",stdout:"private-stdout",
      status:"failed",diagnostic:"TOKEN=sample-secret"}],
  }});
  await tracker.appendEvent(id, {kind:"independent_review",source:"human",payload:{verdict:"approve"}});
  for (const usage of [{input:10,cachedInput:2,output:4},undefined]) {
    await tracker.appendEvent(id, {kind:"agent_usage",source:"worker_agent",payload:{model:"model",usage}});
  }
  const { body } = await requestJson(baseUrl, "/api/quality/"+id, {headers:viewerHeaders});
  expect(body).toMatchObject({state:"blocked",risk:"high",canAccept:false,reviews:[],
    usage:[{model:"model",input:10,cached:2,output:4,unknown:1}]});
  expect(JSON.stringify(body)).not.toMatch(/sample-secret|private-stdout/);
});
