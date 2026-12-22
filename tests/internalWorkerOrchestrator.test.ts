import { qualityReport } from "../src/domain/qualityCenter.js";
import { describe, expect, it, vi } from "vitest";

import type { Sample } from "../src/domain/harness/diagnostics.js";
import { Observations } from "../src/domain/harness/observations.js";
import { contract, kind, move, scopeOf, stats } from "../src/domain/harness/policy.js";
import { empty, type Stage } from "../src/domain/harness/registry.js";
import { digest, limits } from "../src/domain/harness/settings.js";
import * as shell from "../src/utils/shell.js";
import { InternalWorkerOrchestrator } from "../src/domain/internalWorkerOrchestrator.js";
import {
  InMemoryTaskTrackerClient,
  type CreateTaskInput,
  type TaskActor,
} from "../src/domain/taskTracker/index.js";
import {
  InMemoryYandexBridgeStore,
  YANDEX_TRACKER_PROVIDER,
  YandexBridge,
  type YandexBridgeExternalSource,
} from "../src/integrations/yandexBridge/index.js";
import type {
  AppConfig,
  CodexExecution,
  CodexReviewRunOptions,
  CodexRunObserver,
  CodexRunOptions,
  CodexRunner,
  ExportDigestInput,
  ExternalIssueSnapshot,
  ExternalTransitionInput,
  ImportCandidatesInput,
  GitLabService,
  GitService,
  GlobalWorkerConfig,
  LogicalStatus,
  MergeRequestDiscussion,
  MergeRequestInfo,
  RepositoryProfile,
} from "../src/models/types.js";
import { PermanentTaskError, TemporaryIntegrationError } from "../src/utils/errors.js";
import { Logger } from "../src/utils/logger.js";

const worker: TaskActor = { owner: "worker_agent", id: "worker-1" };
const human: TaskActor = { owner: "human", id: "user-1" };

const statusMap: AppConfig["trackerStatusMap"] = {
  open: { statuses: ["Open"] },
  in_progress: { statuses: ["In Progress"], transition: "start" },
  waiting_for_answer: { statuses: ["Waiting"], transition: "wait" },
  review: { statuses: ["Review"], transition: "review" },
  failed: { statuses: ["Failed"], transition: "fail" },
  done: { statuses: ["Done"], transition: "done" },
};

const profile: RepositoryProfile = {
  name: "developer",
  repoPath: process.cwd(),
  gitlabProjectId: "1",
  gitRemoteName: "origin",
  baseBranch: "main",
  queues: ["DEV"],
  tags: ["ai_dev"],
  testCommand: `node -e "process.exit(0)"`,
  lintCommand: `node -e "process.exit(0)"`,
};

const createAppConfig = (overrides: Partial<AppConfig> = {}): AppConfig => ({
  trackerToken: "tracker-token",
  trackerOrgHeader: "X-Cloud-Org-ID",
  trackerOrgId: "org-id",
  trackerDefaultQueue: "DEV",
  trackerTag: "ai_dev",
  trackerStatusMap: statusMap,
  trackerApiBaseUrl: "http://localhost:9999/v3",
  gitlabUrl: "https://gitlab.example.com",
  gitlabToken: "gitlab-token",
  gitlabProjectId: "1",
  gitRemoteName: "origin",
  gitRepositoryToken: "gitlab-token",
  gitRepositoryUsername: "oauth2",
  gitCommitNoVerify: true,
  repoPath: process.cwd(),
  baseBranch: "main",
  pollIntervalMinutes: 30,
  pollIntervalMs: 30 * 60 * 1000,
  codexHome: "/codex-home",
  codexCliCommand: "codex",
  codexCliArgs: [],
  codexSandbox: "workspace-write",
  codexExecArgs: [],
  codexTimeoutMs: 30 * 60 * 1000,
  codexProgressLogIntervalMs: 30 * 1000,
  codexLogFullEvents: false,
  codexQuestionMarker: "AI_QUESTION:",
  codexSelfReviewEnabled: false,
  codexSelfReviewMaxFixAttempts: 1,
  maxFixAttempts: 2,
  maxReviewFixAttempts: 2,
  workerId: "worker-1",
  testCommand: `node -e "process.exit(0)"`,
  lintCommand: `node -e "process.exit(0)"`,
  runOnce: false,
  preflightOnly: false,
  preflightRunTargetCommands: true,
  ...overrides,
});

const createGlobalConfig = (): GlobalWorkerConfig => ({
  workerId: "worker-1",
  pollIntervalMinutes: 30,
  pollIntervalMs: 30 * 60 * 1000,
  runOnce: false,
  preflightOnly: false,
  preflightRunTargetCommands: true,
  maxFixAttempts: 2,
  maxReviewFixAttempts: 2,
  gitRepositoryToken: "gitlab-token",
  gitRepositoryUsername: "oauth2",
  gitCommitNoVerify: true,
  tracker: {
    token: "tracker-token",
    orgHeader: "X-Cloud-Org-ID",
    orgId: "org-id",
    statusMap,
    apiBaseUrl: "http://localhost:9999/v3",
  },
  gitlab: {
    url: "https://gitlab.example.com",
    token: "gitlab-token",
  },
  codex: {
    home: "/codex-home",
    cliCommand: "codex",
    cliArgs: [],
    sandbox: "workspace-write",
    execArgs: [],
    timeoutMs: 30 * 60 * 1000,
    progressLogIntervalMs: 30 * 1000,
    logFullEvents: false,
    questionMarker: "AI_QUESTION:",
    selfReviewEnabled: false,
    selfReviewMaxFixAttempts: 1,
  },
  coordination: {
    lockBackend: "none",
    lockTtlMs: 60_000,
    lockHeartbeatMs: 10_000,
  },
  priorityQueue: {
    manualOverrideTags: [],
    priorityWeights: {},
    tagBoosts: {},
    componentBoosts: {},
    deadlineBoost: { dueToday: 0, overdue: 0 },
    createdAtTieBreaker: "oldest",
  },
  repositories: [profile],
});

const baseTaskInput = (overrides: Partial<CreateTaskInput> = {}): CreateTaskInput => ({
  id: "internal-1",
  title: "Internal task",
  description: "Implement the task.",
  createdBy: human,
  repositoryName: "developer",
  repoPathKey: "developer",
  baseBranch: "main",
  queue: "DEV",
  tags: ["ai_dev"],
  status: "ready",
  taskType: "unknown",
  acceptanceCriteria: ["Task is handled."],
  ...overrides,
});

const moveReadyTaskToReview = async (
  tracker: InMemoryTaskTrackerClient,
  taskId: string,
): Promise<void> => {
  await tracker.setStatus(taskId, "claimed", "Claimed for setup.");
  await tracker.setStatus(taskId, "analyzing", "Analyzing for setup.");
  await tracker.setStatus(taskId, "implementing", "Implementing for setup.");
  await tracker.setStatus(taskId, "validating", "Validating for setup.");
  await tracker.setStatus(taskId, "review", "Review for setup.");
};

class FakeGitLabService implements GitLabService {
  readonly getCalls: number[] = [];
  readonly findAllCalls: string[] = [];
  readonly findOpenCalls: string[] = [];
  readonly createCalls: string[] = [];
  discussionCalls: number[] = [];
  replies: Array<{ iid: number; discussionId: string; body: string }> = [];
  mergeRequestsByIid: Record<number, MergeRequestInfo> = {};
  mergeRequestsByBranch: Record<string, MergeRequestInfo> = {};
  discussionsByIid: Record<number, MergeRequestDiscussion[]> = {};
  discussionResponsesByIid: Record<number, MergeRequestDiscussion[][]> = {};
  temporaryReplyFailures = 0;
  throwTemporary = false;

  async checkReadAccess(): Promise<void> {}

  async checkMergeRequestWriteAccess(sourceBranch: string): Promise<MergeRequestInfo> {
    return this.createMergeRequest({
      sourceBranch,
      targetBranch: "main",
      title: `[AI Preflight] ${sourceBranch}`,
    });
  }

  async findMergeRequestByBranch(sourceBranch: string): Promise<MergeRequestInfo | null> {
    this.findAllCalls.push(sourceBranch);
    if (this.throwTemporary) {
      throw new TemporaryIntegrationError("GitLab temporarily unavailable.");
    }
    return this.mergeRequestsByBranch[sourceBranch] ?? null;
  }

  async getMergeRequest(iid: number): Promise<MergeRequestInfo | null> {
    this.getCalls.push(iid);
    if (this.throwTemporary) {
      throw new TemporaryIntegrationError("GitLab temporarily unavailable.");
    }
    return this.mergeRequestsByIid[iid] ?? null;
  }

  async findOpenMergeRequestByBranch(sourceBranch: string): Promise<MergeRequestInfo | null> {
    this.findOpenCalls.push(sourceBranch);
    return null;
  }

  async getMergeRequestDiscussions(iid: number): Promise<MergeRequestDiscussion[]> {
    this.discussionCalls.push(iid);
    const queuedResponses = this.discussionResponsesByIid[iid];
    const queued = queuedResponses?.shift();
    if (queued) {
      return queued;
    }
    return this.discussionsByIid[iid] ?? [];
  }

  async replyToDiscussion(iid: number, discussionId: string, body: string): Promise<void> {
    if (this.temporaryReplyFailures > 0) {
      this.temporaryReplyFailures -= 1;
      throw new TemporaryIntegrationError("GitLab reply temporarily unavailable.");
    }
    this.replies.push({ iid, discussionId, body });
  }

  async getCurrentUser(): Promise<{ username: string }> {
    return { username: "ai-worker" };
  }

  async createMergeRequest(input: {
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description?: string;
  }): Promise<MergeRequestInfo> {
    this.createCalls.push(input.sourceBranch);
    return {
      id: 100,
      iid: 100,
      url: "https://gitlab.example.com/project/-/merge_requests/100",
      title: input.title,
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      state: "opened",
    };
  }
}

class FakeGitService implements GitService {
  currentBranch = "main";
  hasUncommittedChanges = false;
  hasCommittedDiff = false;
  checkoutError?: Error;
  commits: string[] = [];
  pushes: string[] = [];

  async assertRepositoryReady(): Promise<void> {}

  async getCurrentBranch(): Promise<string> {
    return this.currentBranch;
  }

  async hasChanges(): Promise<boolean> {
    return this.hasUncommittedChanges;
  }

  async hasDiffFromBase(): Promise<boolean> {
    return this.hasCommittedDiff;
  }

  async syncBaseBranch(): Promise<void> {
    this.currentBranch = "main";
  }

  async checkoutBranch(branch: string): Promise<string> {
    if (this.checkoutError) {
      throw this.checkoutError;
    }
    this.currentBranch = branch;
    return branch;
  }

  async checkoutTaskBranch(issueKey: string): Promise<string> {
    this.currentBranch = `feature/ai-task-${issueKey}`;
    return this.currentBranch;
  }

  async getDiffFromBase(): Promise<string> {
    return "diff";
  }

  async getChangedFilesFromBase(): Promise<string[]> {
    return ["src/example.ts"];
  }

  async getHeadSha(): Promise<string> {
    return this.commits.length > 0 ? `commit-${this.commits.length}` : "base";
  }

  async commit(message: string): Promise<void> {
    this.commits.push(message);
    this.hasUncommittedChanges = false;
    this.hasCommittedDiff = true;
  }

  async push(branch: string): Promise<void> {
    this.pushes.push(branch);
  }
}

class FakeCodexRunner implements CodexRunner {
  initialCalls = 0;
  resumeCalls = 0;
  initialPrompts: string[] = [];

  constructor(private readonly git?: FakeGitService) {}

  async runInitial(
    _prompt: string,
    _observer?: CodexRunObserver,
    _options?: CodexRunOptions,
  ): Promise<CodexExecution> {
    this.initialCalls += 1;
    this.initialPrompts.push(_prompt);
    if (_prompt.includes("Unresolved reviewer comments:")) {
      if (this.git) {
        this.git.hasUncommittedChanges = true;
      }
      return {
        process: { stdout: "", stderr: "", exitCode: 0 },
        finalMessage: "Fixed max.ru bot link handling.",
        threadId: "thread-internal-review-fix",
      };
    }
    return {
      process: { stdout: "", stderr: "", exitCode: 0 },
      finalMessage: "READY_FOR_IMPLEMENTATION",
      threadId: "thread-internal",
    };
  }

  async runFix(
    _prompt: string,
    _observer?: CodexRunObserver,
    _options?: CodexRunOptions,
  ): Promise<CodexExecution> {
    return { process: { stdout: "", stderr: "", exitCode: 0 } };
  }

  async runResume(
    _threadId: string,
    _prompt: string,
    _observer?: CodexRunObserver,
    _options?: CodexRunOptions,
  ): Promise<CodexExecution> {
    this.resumeCalls += 1;
    if (this.git) {
      this.git.hasUncommittedChanges = true;
    }
    return {
      process: { stdout: "", stderr: "", exitCode: 0 },
      finalMessage: "Implementation complete.",
      threadId: "thread-internal",
    };
  }

  async runReview(
    _prompt: string,
    _observer?: CodexRunObserver,
    _options?: CodexReviewRunOptions,
  ): Promise<CodexExecution> {
    return {
      process: { stdout: "", stderr: "", exitCode: 0 },
      finalMessage:
        'AI_SELF_REVIEW: {"status":"pass","summary":"No blocking issues.","findings":[]}',
    };
  }
}

class FakeYandexSource implements YandexBridgeExternalSource {
  readonly transitions: ExternalTransitionInput[] = [];
  readonly digests: ExportDigestInput[] = [];

  async importCandidates(_input: ImportCandidatesInput): Promise<ExternalIssueSnapshot[]> {
    return [];
  }

  async exportDigest(input: ExportDigestInput): Promise<void> {
    this.digests.push(input);
  }

  async transitionExternal(input: ExternalTransitionInput): Promise<void> {
    this.transitions.push(input);
  }

  async getComments() {
    return [];
  }
}

const createOrchestrator = (
  tracker: InMemoryTaskTrackerClient,
  gitlab: FakeGitLabService,
  codex: FakeCodexRunner = new FakeCodexRunner(),
  git: FakeGitService = new FakeGitService(),
  yandexBridges: YandexBridge[] = [],
): InternalWorkerOrchestrator =>
  new InternalWorkerOrchestrator(
    createGlobalConfig(),
    [
      {
        profile,
        config: createAppConfig(),
        git,
        gitlab,
        codex,
      },
    ],
    tracker,
    new Logger(),
    undefined,
    undefined,
    yandexBridges,
  );

describe("InternalWorkerOrchestrator validation diagnostics", () => {
  const suites = [" ✓ tests/a.test.ts (2 tests) 14ms", " ✓ tests/b.test.ts (2 tests) 11ms"].join("\n");
  const stderr = "FAIL  tests/c.test.ts > totals\nAssertionError: expected 2 to be 3";
  const stdout = [
    "RUN  v3.2.4 /work", suites, " ❯ tests/c.test.ts (1 test | 1 failed) 10ms", " Test Files  1 failed | 2 passed (3)",
  ].join("\n");
  const usage = { input: 142, cachedInput: 18, output: 37 };

  async function repair(stage: Stage, resume: boolean, mode?: "disabled" | "managed-use", failures = 1) {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput());
    const git = new FakeGitService();
    const gitlab = new FakeGitLabService();
    const branch = "feature/ai-task-" + task.id;
    const review = stage === "review_fix";
    if (review) {
      const mr: MergeRequestInfo = {
        id: 101, iid: 10, title: "Test", url: "https://gitlab.example.com/mr/10", state: "opened",
        sourceBranch: branch, targetBranch: "main",
      };
      await tracker.recordMergeRequest(task.id, { workerId: worker.id, branch, outcome: "created", mergeRequest: mr });
      await moveReadyTaskToReview(tracker, task.id);
      git.hasCommittedDiff = true;
      gitlab.mergeRequestsByIid[mr.iid] = mr;
      gitlab.discussionsByIid[mr.iid] = [{
        id: "discussion", individualNote: false, resolved: false,
        notes: [{ id: 1, body: "Check totals", authorUsername: "reviewer", system: false,
          resolvable: true, resolved: false, createdAt: "2026-05-18T15:14:12.667Z" }],
      }];
    }
    const codex = new FakeCodexRunner(git);
    const process = { exitCode: 0, stdout: "", stderr: "" };
    const threadId = resume ? "original-thread" : undefined;
    const initial = vi.spyOn(codex, "runInitial").mockImplementation(async (_prompt, _observer, options) => {
      if (!options?.outputSchema) git.hasUncommittedChanges = true;
      return { process, threadId, finalMessage: options?.outputSchema ? "READY_FOR_IMPLEMENTATION" : "Implemented." };
    });
    const fix = vi.spyOn(codex, "runFix").mockResolvedValue({ process, usage, finalMessage: "Fixed." });
    const resumed = vi.spyOn(codex, "runResume").mockImplementation(async (_thread, prompt) => {
      git.hasUncommittedChanges = true;
      return { process, threadId, finalMessage: "Applied.", usage: prompt.includes("Validation errors:") ? usage : undefined };
    });

    const registry = empty("test-project");
    registry.mode = mode ?? "disabled";
    const source = "synthetic grouping fixture";
    registry.versions.push({
      id: "selected", hash: digest(source), source, kind, contract, operation: "op", created: 1,
      scope: scopeOf({ task: task.id, revision: 1, attempt: 1, run: "", stage,
        profile: "general", taskType: "unknown", model: "test-model", budget: null }),
      state: "active", reason: "approved", criteria: limits({}).criteria, hypothesis: "", expectedBenefit: "",
      risks: [], offline: stats(), shadow: stats(), shadowTasks: [],
    });
    move(registry, registry.versions[0]!, "active", "approved", "uid:1", digest("report"));
    // The test adapter supplies only an index partition. Actual prompt rendering stays in the Worker.
    const harness = new Observations({
      project: registry.project, read: () => registry, stopped: () => false,
      update: change => change(registry), exclusive: run => run(),
    }, async (_, _hash, data) => {
      const { blocks } = data as Sample["input"];
      return {
        keep: blocks.filter(b => b.kind !== "passed").map(b => b.id),
        groups: [blocks.filter(b => b.kind === "passed").map(b => b.id)],
      };
    });
    const prepare = vi.spyOn(harness, "prepare");
    const config = createAppConfig({
      codexModel: "test-model", testCommand: "vitest run", executionIsolation: { mode: "process", timeoutMs: 1000 },
    });
    const orchestrator = new InternalWorkerOrchestrator(createGlobalConfig(), [
      { profile, config, git, gitlab, codex, harness: mode ? harness : undefined },
    ], tracker, new Logger());
    let tests = 0;
    const command = vi.spyOn(shell, "runShellCommand").mockImplementation(async cmd =>
      cmd === config.testCommand && ++tests <= failures ? { exitCode: 1, stdout, stderr } : process,
    );
    try {
      expect(await orchestrator.runOnce()).toBe("processed");
    } finally {
      command.mockRestore();
    }

    const result = await tracker.getTask(task.id);
    expect(result.status).toBe("review");
    expect(git.pushes).toEqual([branch]);
    expect(gitlab.createCalls).toEqual(review ? [] : [branch]);
    expect(gitlab.replies).toHaveLength(review ? 1 : 0);
    expect(result.qualityGateRuns.map(g => g.status)).toEqual([...Array(failures).fill("failed"), "passed"]);
    const original = result.qualityGateRuns[0]!.diagnostic;
    expect(original).toContain(suites);
    expect(original).toContain(stderr);
    expect(result.plans.flatMap(p => p.steps).find(step => step.kind === (review ? "review_fix" : "fix"))?.diagnostic)
      .toBe(original);

    expect(initial).toHaveBeenCalledTimes(review || resume ? 1 : 2);
    expect(fix).toHaveBeenCalledTimes(resume ? 0 : failures);
    expect(resumed).toHaveBeenCalledTimes(resume ? failures + Number(!review) : 0);
    for (const [thread] of resumed.mock.calls) expect(thread).toBe(threadId);
    if (mode === "managed-use") expect(prepare).toHaveBeenCalledTimes(failures);
    const prompts = resume ? resumed.mock.calls.slice(-failures).map(call => call[1]) : fix.mock.calls.map(call => call[0]);
    return { prompts, original, observations: registry.observations };
  }

  it.each([
    ["implementation", false], ["implementation", true], ["review_fix", false], ["review_fix", true],
  ] as const)("changes only the repair prompt for %s (resume %s)", async (stage, resume) => {
    const control = await repair(stage, resume);
    expect(control.prompts[0]).toContain("Validation errors:\n" + control.original);
    expect(await repair(stage, resume, "disabled")).toEqual(control);
    const enabled = await repair(stage, resume, "managed-use");
    const shortened = enabled.original.replace(suites, "[Vitest: 2 passed suites]");
    expect(enabled.prompts).toEqual([control.prompts[0]!.replace(control.original, shortened)]);
    expect(enabled.observations).toMatchObject([{
      task: "internal-1", revision: 1, attempt: 1, stage, applied: "selected", nextPassed: true, completed: true,
      original: Buffer.byteLength(control.original), sent: Buffer.byteLength(shortened), usage, modelMs: expect.any(Number),
    }]);
  });

  it("uses the full diagnostic again on the second failure in the same revision", async () => {
    const { prompts, observations, original } = await repair("implementation", true, "managed-use", 2);
    expect(prompts[0]).toContain("[Vitest: 2 passed suites]");
    expect(prompts[1]).toContain(original);
    expect(observations).toMatchObject([
      { attempt: 1, nextPassed: false, completed: false, applied: "selected" },
      { attempt: 2, nextPassed: true, completed: true, applied: "baseline", reason: "repeated_failure" },
    ]);
  });
});

describe("InternalWorkerOrchestrator polling lifecycle", () => {
  it("continues polling after a transient Yandex import failure", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const importCandidates = vi
      .fn<YandexBridge["importCandidates"]>()
      .mockRejectedValueOnce(new TemporaryIntegrationError("Tracker temporarily unavailable."))
      .mockImplementationOnce(async () => {
        process.emit("SIGTERM", "SIGTERM");
        return { created: 0, updated: 0, commentsImported: 0 };
      });
    const bridge = { importCandidates } as unknown as YandexBridge;
    const orchestrator = new InternalWorkerOrchestrator(
      {
        ...createGlobalConfig(),
        pollIntervalMinutes: 0,
        pollIntervalMs: 1,
      },
      [
        {
          profile,
          config: createAppConfig(),
          git: new FakeGitService(),
          gitlab: new FakeGitLabService(),
          codex: new FakeCodexRunner(),
        },
      ],
      tracker,
      new Logger(),
      undefined,
      undefined,
      [bridge],
    );

    await expect(orchestrator.runForever()).resolves.toBeUndefined();
    expect(importCandidates).toHaveBeenCalledTimes(2);
  });
});

describe("InternalWorkerOrchestrator Yandex bridge status sync", () => {
  it("syncs Yandex-sourced internal tasks to in_progress immediately after claim", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    await tracker.createTask(
      baseTaskInput({
        id: "yt_DEV-START",
        source: {
          kind: "external",
          provider: YANDEX_TRACKER_PROVIDER,
          externalKey: "DEV-START",
        },
        externalRefs: [
          {
            provider: YANDEX_TRACKER_PROVIDER,
            externalKey: "DEV-START",
            businessStatus: "open",
            lastSeenAt: "2026-05-19T00:00:00.000Z",
          },
        ],
      }),
    );
    const git = new FakeGitService();
    const gitlab = new FakeGitLabService();
    const codex = new FakeCodexRunner(git);
    const source = new FakeYandexSource();
    const bridge = new YandexBridge({
      taskTracker: tracker,
      source,
      store: new InMemoryYandexBridgeStore(),
      repository: {
        repositoryName: "developer",
        repoPathKey: "developer",
        baseBranch: "main",
        queues: ["DEV"],
        tags: ["ai_dev"],
      },
      workerId: "worker-1",
    });
    const orchestrator = createOrchestrator(tracker, gitlab, codex, git, [bridge]);

    const outcome = await orchestrator.runOnce();

    expect(outcome).toBe("processed");
    expect(source.transitions.map((transition) => transition.targetBusinessStatus)).toEqual([
      "in_progress",
      "review",
    ]);
    expect(source.digests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          externalKey: "DEV-START",
          digest: expect.stringContaining("AI DIGEST:"),
        }),
      ]),
    );
  });
});

describe("InternalWorkerOrchestrator review reconciliation", () => {
  it("moves review tasks to human_testing when the latest merge request is merged", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "internal-merged" }));
    await tracker.recordMergeRequest(task.id, {
      workerId: "worker-1",
      branch: "feature/ai-task-internal-merged",
      outcome: "created",
      mergeRequest: {
        id: 101,
        iid: 17,
        url: "https://gitlab.example.com/project/-/merge_requests/17",
        title: "[AI] internal-merged implementation",
        sourceBranch: "feature/ai-task-internal-merged",
        targetBranch: "main",
      },
    });
    await moveReadyTaskToReview(tracker, task.id);
    const gitlab = new FakeGitLabService();
    gitlab.mergeRequestsByIid[17] = {
      id: 101,
      iid: 17,
      url: "https://gitlab.example.com/project/-/merge_requests/17",
      title: "[AI] internal-merged implementation",
      sourceBranch: "feature/ai-task-internal-merged",
      targetBranch: "main",
      state: "merged",
      mergedAt: "2026-05-15T10:30:00.000Z",
    };
    const codex = new FakeCodexRunner();
    const orchestrator = createOrchestrator(tracker, gitlab, codex);

    const outcome = await orchestrator.runOnce();
    const updated = await tracker.getTask(task.id);

    expect(outcome).toBe("processed");
    expect(updated.status).toBe("human_testing");
    expect(updated.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "human_testing_started",
          source: "gitlab_sync",
          message: "Merge request is merged; task is waiting for human testing.",
          payload: expect.objectContaining({
            mergeRequestIid: 17,
            mergeRequestUrl: "https://gitlab.example.com/project/-/merge_requests/17",
          }),
        }),
      ]),
    );
    expect(codex.initialCalls).toBe(0);
    expect(gitlab.getCalls).toEqual([17]);
  });

  it("moves review tasks to awaiting_human when the merge request was closed without merge", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "internal-closed" }));
    await tracker.recordMergeRequest(task.id, {
      workerId: "worker-1",
      branch: "feature/ai-task-internal-closed",
      outcome: "created",
      mergeRequest: {
        id: 102,
        iid: 18,
        url: "https://gitlab.example.com/project/-/merge_requests/18",
        title: "[AI] internal-closed implementation",
        sourceBranch: "feature/ai-task-internal-closed",
        targetBranch: "main",
      },
    });
    await moveReadyTaskToReview(tracker, task.id);
    const gitlab = new FakeGitLabService();
    gitlab.mergeRequestsByIid[18] = {
      id: 102,
      iid: 18,
      url: "https://gitlab.example.com/project/-/merge_requests/18",
      title: "[AI] internal-closed implementation",
      sourceBranch: "feature/ai-task-internal-closed",
      targetBranch: "main",
      state: "closed",
      closedAt: "2026-05-15T10:30:00.000Z",
    };
    const orchestrator = createOrchestrator(tracker, gitlab);

    const outcome = await orchestrator.runOnce();
    const updated = await tracker.getTask(task.id);

    expect(outcome).toBe("processed");
    expect(updated.status).toBe("awaiting_human");
    expect(updated.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "manual_hold",
          source: "gitlab_sync",
          message: "Merge request was closed without merge; human decision required.",
        }),
      ]),
    );
  });

  it("continues normal ready task claiming when review reconciliation has no terminal MR", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const reviewTask = await tracker.createTask(baseTaskInput({ id: "internal-open" }));
    await tracker.recordMergeRequest(reviewTask.id, {
      workerId: "worker-1",
      branch: "feature/ai-task-internal-open",
      outcome: "created",
      mergeRequest: {
        id: 103,
        iid: 19,
        url: "https://gitlab.example.com/project/-/merge_requests/19",
        title: "[AI] internal-open implementation",
        sourceBranch: "feature/ai-task-internal-open",
        targetBranch: "main",
      },
    });
    await moveReadyTaskToReview(tracker, reviewTask.id);
    await tracker.createTask(baseTaskInput({ id: "internal-ready" }));

    const git = new FakeGitService();
    const gitlab = new FakeGitLabService();
    gitlab.mergeRequestsByIid[19] = {
      id: 103,
      iid: 19,
      url: "https://gitlab.example.com/project/-/merge_requests/19",
      title: "[AI] internal-open implementation",
      sourceBranch: "feature/ai-task-internal-open",
      targetBranch: "main",
      state: "opened",
    };
    gitlab.discussionsByIid[19] = [];
    const codex = new FakeCodexRunner(git);
    const orchestrator = createOrchestrator(tracker, gitlab, codex, git);

    const outcome = await orchestrator.runOnce();
    const reviewUpdated = await tracker.getTask(reviewTask.id);
    const readyUpdated = await tracker.getTask("internal-ready");

    expect(outcome).toBe("processed");
    expect(reviewUpdated.status).toBe("review");
    expect(readyUpdated.status).toBe("review");
    expect(codex.initialCalls).toBe(1);
    expect(codex.resumeCalls).toBe(1);
    expect(gitlab.discussionCalls).toEqual([19]);
  });

  it("fixes unresolved GitLab review discussions for internal review tasks", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "internal-review-fix" }));
    await tracker.recordMergeRequest(task.id, {
      workerId: "worker-1",
      branch: "feature/ai-task-internal-review-fix",
      outcome: "created",
      mergeRequest: {
        id: 104,
        iid: 20,
        url: "https://gitlab.example.com/project/-/merge_requests/20",
        title: "[AI] internal-review-fix implementation",
        sourceBranch: "feature/ai-task-internal-review-fix",
        targetBranch: "main",
        state: "opened",
      },
    });
    await moveReadyTaskToReview(tracker, task.id);

    const git = new FakeGitService();
    git.hasCommittedDiff = true;
    const gitlab = new FakeGitLabService();
    gitlab.mergeRequestsByIid[20] = {
      id: 104,
      iid: 20,
      url: "https://gitlab.example.com/project/-/merge_requests/20",
      title: "[AI] internal-review-fix implementation",
      sourceBranch: "feature/ai-task-internal-review-fix",
      targetBranch: "main",
      state: "opened",
    };
    gitlab.discussionsByIid[20] = [
      {
        id: "discussion-1",
        individualNote: false,
        resolved: false,
        notes: [
          {
            id: 24737,
            body: "Please account for max.ru bot links.",
            authorUsername: "reviewer",
            system: false,
            resolvable: true,
            resolved: false,
            createdAt: "2026-05-18T15:14:12.667Z",
            position: { newPath: "src/example.ts", newLine: 12 },
          },
        ],
      },
    ];
    const codex = new FakeCodexRunner(git);
    const orchestrator = createOrchestrator(tracker, gitlab, codex, git);

    const outcome = await orchestrator.runOnce();
    const updated = await tracker.getTask(task.id);

    expect(outcome).toBe("processed");
    expect(updated.status).toBe("review");
    expect(codex.initialPrompts.at(-1)).toContain("Please account for max.ru bot links.");
    expect(codex.initialPrompts.at(-1)).toContain("Unresolved reviewer comments:");
    expect(git.commits).toEqual(["feat: fixed max.ru bot link handling internal-review-fix"]);
    expect(git.pushes).toEqual(["feature/ai-task-internal-review-fix"]);
    expect(gitlab.discussionCalls).toEqual([20, 20]);
    expect(gitlab.replies).toHaveLength(1);
    expect(gitlab.replies[0]).toMatchObject({
      iid: 20,
      discussionId: "discussion-1",
    });
    expect(gitlab.replies[0]?.body).toContain("commit-1");
    expect(updated.reviewMetadata.at(-1)?.metadata).toMatchObject({
      mergeRequestIid: 20,
      processedDiscussionIds: ["discussion-1"],
      processedNoteIds: [24737],
      lastFixCommit: "commit-1",
    });
    expect(updated.agentRuns.some((run) => run.stage === "review_fix")).toBe(true);
  });

  it("does not run Codex when pending feedback disappears after the review claim", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "internal-review-race" }));
    await tracker.recordMergeRequest(task.id, {
      workerId: "worker-1",
      branch: "feature/ai-task-internal-review-race",
      outcome: "created",
      mergeRequest: {
        id: 107,
        iid: 23,
        url: "https://gitlab.example.com/project/-/merge_requests/23",
        title: "[AI] internal-review-race implementation",
        sourceBranch: "feature/ai-task-internal-review-race",
        targetBranch: "main",
        state: "opened",
      },
    });
    await moveReadyTaskToReview(tracker, task.id);

    const git = new FakeGitService();
    const gitlab = new FakeGitLabService();
    gitlab.mergeRequestsByIid[23] = {
      id: 107,
      iid: 23,
      url: "https://gitlab.example.com/project/-/merge_requests/23",
      title: "[AI] internal-review-race implementation",
      sourceBranch: "feature/ai-task-internal-review-race",
      targetBranch: "main",
      state: "opened",
    };
    gitlab.discussionResponsesByIid[23] = [
      [
        {
          id: "discussion-race",
          individualNote: false,
          resolved: false,
          notes: [
            {
              id: 24770,
              body: "This feedback was fixed by another worker.",
              authorUsername: "reviewer",
              system: false,
              resolvable: true,
              resolved: false,
              createdAt: "2026-05-18T15:40:00.000Z",
            },
          ],
        },
      ],
      [],
    ];
    const codex = new FakeCodexRunner(git);
    const orchestrator = createOrchestrator(tracker, gitlab, codex, git);

    const outcome = await orchestrator.runOnce();
    const updated = await tracker.getTask(task.id);

    expect(outcome).toBe("idle");
    expect(updated.status).toBe("review");
    expect(codex.initialCalls).toBe(0);
    expect(gitlab.discussionCalls).toEqual([23, 23]);
    expect(gitlab.replies).toEqual([]);
    expect(updated.reviewMetadata).toHaveLength(0);
  });

  it("requires confirmed executor stop before recovering stale fixing_review work", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "internal-stale-review-fix" }));
    await tracker.recordMergeRequest(task.id, {
      workerId: "worker-1",
      branch: "feature/ai-task-internal-stale-review-fix",
      outcome: "created",
      mergeRequest: {
        id: 105,
        iid: 21,
        url: "https://gitlab.example.com/project/-/merge_requests/21",
        title: "[AI] internal-stale-review-fix implementation",
        sourceBranch: "feature/ai-task-internal-stale-review-fix",
        targetBranch: "main",
        state: "opened",
      },
    });
    await moveReadyTaskToReview(tracker, task.id);
    await tracker.setStatus(task.id, "fixing_review", "Simulate crashed review fix.");

    const git = new FakeGitService();
    git.hasCommittedDiff = true;
    const gitlab = new FakeGitLabService();
    gitlab.mergeRequestsByIid[21] = {
      id: 105,
      iid: 21,
      url: "https://gitlab.example.com/project/-/merge_requests/21",
      title: "[AI] internal-stale-review-fix implementation",
      sourceBranch: "feature/ai-task-internal-stale-review-fix",
      targetBranch: "main",
      state: "opened",
    };
    gitlab.discussionsByIid[21] = [
      {
        id: "discussion-stale",
        individualNote: false,
        resolved: false,
        notes: [
          {
            id: 24750,
            body: "Retry stale review feedback.",
            authorUsername: "reviewer",
            system: false,
            resolvable: true,
            resolved: false,
            createdAt: "2026-05-18T15:30:00.000Z",
          },
        ],
      },
    ];
    const codex = new FakeCodexRunner(git);
    const orchestrator = createOrchestrator(tracker, gitlab, codex, git);

    expect(await orchestrator.runOnce()).toBe("idle");
    expect((await tracker.getTask(task.id)).status).toBe("fixing_review");
    expect(codex.initialCalls).toBe(0);
    expect(git.pushes).toEqual([]);
    await tracker.recoverAbandonedTask(task.id, {
      actor: human, expectedStatus: "fixing_review", previousExecutorStopped: true,
      reason: "Operator confirmed old executor stopped.",
    });
    const outcome = await orchestrator.runOnce();
    const updated = await tracker.getTask(task.id);

    expect(outcome).toBe("processed");
    expect(updated.status).toBe("review");
    expect(gitlab.replies).toHaveLength(1);
    expect(updated.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "task_status_changed",
          payload: expect.objectContaining({ from: "fixing_review", to: "review" }),
        }),
      ]),
    );
  });

  it("keeps internal review tasks retryable when replying to GitLab temporarily fails", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "internal-review-retry" }));
    await tracker.recordMergeRequest(task.id, {
      workerId: "worker-1",
      branch: "feature/ai-task-internal-review-retry",
      outcome: "created",
      mergeRequest: {
        id: 106,
        iid: 22,
        url: "https://gitlab.example.com/project/-/merge_requests/22",
        title: "[AI] internal-review-retry implementation",
        sourceBranch: "feature/ai-task-internal-review-retry",
        targetBranch: "main",
        state: "opened",
      },
    });
    await moveReadyTaskToReview(tracker, task.id);

    const git = new FakeGitService();
    git.hasCommittedDiff = true;
    const gitlab = new FakeGitLabService();
    gitlab.temporaryReplyFailures = 1;
    gitlab.mergeRequestsByIid[22] = {
      id: 106,
      iid: 22,
      url: "https://gitlab.example.com/project/-/merge_requests/22",
      title: "[AI] internal-review-retry implementation",
      sourceBranch: "feature/ai-task-internal-review-retry",
      targetBranch: "main",
      state: "opened",
    };
    gitlab.discussionsByIid[22] = [
      {
        id: "discussion-retry",
        individualNote: false,
        resolved: false,
        notes: [
          {
            id: 24760,
            body: "Retry after temporary GitLab failure.",
            authorUsername: "reviewer",
            system: false,
            resolvable: true,
            resolved: false,
            createdAt: "2026-05-18T15:35:00.000Z",
          },
        ],
      },
    ];
    const codex = new FakeCodexRunner(git);
    const orchestrator = createOrchestrator(tracker, gitlab, codex, git);

    const outcome = await orchestrator.runOnce();
    const updated = await tracker.getTask(task.id);

    expect(outcome).toBe("processed");
    expect(updated.status).toBe("review");
    expect(gitlab.replies).toEqual([]);
    expect(updated.reviewMetadata).toHaveLength(0);
    expect(updated.events).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "task_status_changed",
          payload: expect.objectContaining({ to: "failed" }),
        }),
      ]),
    );
  });

  it("keeps internal review tasks retryable when checkout is blocked by another dirty branch", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const task = await tracker.createTask(baseTaskInput({ id: "internal-review-dirty-branch" }));
    await tracker.recordMergeRequest(task.id, {
      workerId: "worker-1",
      branch: "feature/ai-task-internal-review-dirty-branch",
      outcome: "created",
      mergeRequest: {
        id: 108,
        iid: 24,
        url: "https://gitlab.example.com/project/-/merge_requests/24",
        title: "[AI] internal-review-dirty-branch implementation",
        sourceBranch: "feature/ai-task-internal-review-dirty-branch",
        targetBranch: "main",
        state: "opened",
      },
    });
    await moveReadyTaskToReview(tracker, task.id);

    const git = new FakeGitService();
    git.hasCommittedDiff = true;
    git.checkoutError = new PermanentTaskError(
      "Repository has uncommitted changes on ai/lazy-ai-agent-session; refusing to switch tasks.",
    );
    const gitlab = new FakeGitLabService();
    gitlab.mergeRequestsByIid[24] = {
      id: 108,
      iid: 24,
      url: "https://gitlab.example.com/project/-/merge_requests/24",
      title: "[AI] internal-review-dirty-branch implementation",
      sourceBranch: "feature/ai-task-internal-review-dirty-branch",
      targetBranch: "main",
      state: "opened",
    };
    gitlab.discussionsByIid[24] = [
      {
        id: "discussion-dirty-branch",
        individualNote: false,
        resolved: false,
        notes: [
          {
            id: 24780,
            body: "Retry after repository working tree is available.",
            authorUsername: "reviewer",
            system: false,
            resolvable: true,
            resolved: false,
            createdAt: "2026-05-18T15:45:00.000Z",
          },
        ],
      },
    ];
    const codex = new FakeCodexRunner(git);
    const orchestrator = createOrchestrator(tracker, gitlab, codex, git);

    const outcome = await orchestrator.runOnce();
    const updated = await tracker.getTask(task.id);

    expect(outcome).toBe("processed");
    expect(updated.status).toBe("review");
    expect(codex.initialCalls).toBe(0);
    expect(gitlab.replies).toEqual([]);
    expect(updated.reviewMetadata).toHaveLength(0);
    expect(updated.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "task_status_changed",
          payload: expect.objectContaining({ from: "fixing_review", to: "review" }),
        }),
      ]),
    );
    expect(updated.events).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "task_status_changed",
          payload: expect.objectContaining({ to: "failed" }),
        }),
      ]),
    );
  });
});

describe("InternalWorkerOrchestrator same-timestamp clarification recovery", () => {
  it.each([false, true])("uses the answered thread and falls back after failed resume (explicit question ID: %s)", async (explicitId) => {
    const tracker = new InMemoryTaskTrackerClient({ now: () => new Date("2026-11-10T00:00:00Z") });
    const task = await tracker.createTask(baseTaskInput({ id: "equal-time-answer" }));
    await tracker.setStatus(task.id, "claimed");
    await tracker.setStatus(task.id, "awaiting_human");
    await tracker.askClarification(task.id, {
      workerId: "worker-1", summary: "Need input", blockingReason: "Missing choice",
      question: "Continue?", options: [], resumeHint: "/resume", threadId: "original-thread",
    });
    const question = (await tracker.getTask(task.id)).comments.find((comment) => comment.kind === "question")!;
    await tracker.recordHumanAnswer(task.id, {
      author: human, body: "/resume", ...(explicitId ? { questionId: question.id } : {}),
    });
    const git = new FakeGitService();
    const codex = new FakeCodexRunner(git);
    const resume = vi.spyOn(codex, "runResume").mockResolvedValue({
      process: { exitCode: 1, stdout: "", stderr: "Thread unavailable" },
    });
    const fresh = vi.spyOn(codex, "runInitial").mockImplementation(async () => {
      git.hasUncommittedChanges = true;
      return { process: { exitCode: 0, stdout: "", stderr: "" }, finalMessage: "Implemented." };
    });
    const orchestrator = createOrchestrator(tracker, new FakeGitLabService(), codex, git);
    await orchestrator.runOnce();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0]?.[0]).toBe("original-thread");
    expect(fresh).toHaveBeenCalledTimes(1);
    expect((await tracker.getTask(task.id)).status).toBe("review");
  });
});

it("stops a rejected implementation before pushing or opening a GitLab MR", async () => {
  const tracker = new InMemoryTaskTrackerClient();
  const task = await tracker.createTask(baseTaskInput());
  const git = Object.assign(new FakeGitService(), { getReviewBaseSha: async () => "b".repeat(40) });
  const commit = "a".repeat(40);
  git.getHeadSha = async () => commit;
  const gitlab = new FakeGitLabService();
  const codex = new FakeCodexRunner(git);
  const initial = codex.runInitial.bind(codex);
  codex.runInitial = async (prompt, observer, options) => {
    if (!prompt.includes("independent code reviewer")) return initial(prompt, observer, options);
    expect(prompt).toContain("Task is handled.");
    expect(options?.sandbox).toBe("read-only");
    return { process: { stdout: "", stderr: "", exitCode: 0 },
      finalMessage: JSON.stringify({ commit, verdict: "request_changes", summary: "Needs work",
        checks: Object.fromEntries(["product","architecture","logic","security","qa","ui"].map(k =>
          [k, {status:k === "logic" ? "failed" : "passed",reason:"Reviewed"}])),
        blockers: ["src/example.ts:2 missing validation"], warnings: [] }) };
  };
  const orchestrator = new InternalWorkerOrchestrator(createGlobalConfig(), [
    { profile, config: createAppConfig({ independentReviewerEnabled: true }), git, gitlab, codex },
  ], tracker, new Logger());
  await orchestrator.runOnce();
  const result = await tracker.getTask(task.id);
  expect(result.status).toBe("failed");
  expect(result.events.find(e => e.kind === "independent_review")?.message).toContain("missing validation");
  expect(git.pushes).toEqual([]);
  expect(gitlab.createCalls).toEqual([]);
});

it("starts a fresh analysis and branch after the merged result was returned for rework", async () => {
  const tracker = new InMemoryTaskTrackerClient();
  const task = await tracker.createTask(baseTaskInput());
  const git = new FakeGitService();
  const gitlab = new FakeGitLabService();
  const codex = new FakeCodexRunner(git);
  const orchestrator = createOrchestrator(tracker, gitlab, codex, git);
  await orchestrator.runOnce();
  const review = await tracker.getTask(task.id);
  expect(review.status).toBe("review");
  await tracker.setStatus(task.id, "human_testing");
  const reason = "Fix empty totals on mobile";
  await tracker.requestRework(task.id, { actor: human, reason, expectedRevisionNumber:1,
    expectedUpdatedAt:(await tracker.getTask(task.id)).updatedAt });
  git.hasCommittedDiff = false;
  await orchestrator.runOnce();
  const result = await tracker.getTask(task.id);
  expect(codex.initialPrompts.at(-1)).toContain(reason);
  expect(gitlab.createCalls).toEqual(["feature/ai-task-internal-1", "feature/ai-task-internal-1-rework-1"]);
  expect(result.status).toBe("review");
  expect(result.events.filter(e => e.kind === "quality_published").map(e => e.payload?.revision)).toEqual([1,2]);
});

async function premergeFixture() {
  const tracker = new InMemoryTaskTrackerClient();
  const task = await tracker.createTask(baseTaskInput({ acceptanceCriteria: ["All tests pass", "Task is handled."] }));
  const git = Object.assign(new FakeGitService(), { getReviewBaseSha: async () => "b".repeat(40) });
  git.getHeadSha = async () => String(git.commits.length).padStart(40, "a");
  const gitlab = Object.assign(new FakeGitLabService(), {
    setMergeRequestDraft: vi.fn(async (iid: number, draft: boolean, expectedSha: string) => {
      const current = gitlab.mergeRequestsByIid[iid]!;
      expect(current.sourceSha).toBe(expectedSha);
      current.draft = draft;
      return { ...current };
    }),
  });
  const create = gitlab.createMergeRequest.bind(gitlab);
  gitlab.createMergeRequest = async input => {
    const mr = { ...await create(input), sourceSha: await git.getHeadSha(), draft: input.title.startsWith("Draft:") };
    gitlab.mergeRequestsByIid[mr.iid] = mr;
    return { ...mr };
  };
  gitlab.findOpenMergeRequestByBranch = async () => {
    const mr = gitlab.mergeRequestsByIid[100];
    return mr ? { ...mr } : null;
  };
  git.push = async branch => {
    git.pushes.push(branch);
    const mr = gitlab.mergeRequestsByIid[100];
    if (mr) mr.sourceSha = await git.getHeadSha();
  };
  const codex = new FakeCodexRunner(git);
  const initial = codex.runInitial.bind(codex);
  const process = { stdout: "", stderr: "", exitCode: 0 };
  codex.runInitial = async (prompt, observer, options) => {
    if (options?.agent === "acceptance-planner") {
      expect(options.sandbox).toBe("read-only");
      const { criteria } = JSON.parse(prompt.split("\n").at(-1)!);
      return { process, finalMessage: JSON.stringify({ criteria: criteria.map((c: { id: string; text: string }) =>
        ({ ...c, check: "Проверить ожидаемый результат.", scenario: null })) }) };
    }
    if (!prompt.includes("independent code reviewer")) return initial(prompt, observer, options);
    return { process, finalMessage: JSON.stringify({ commit: await git.getHeadSha(), verdict: "approve",
      summary: "Ready to test.", checks: Object.fromEntries(["product","architecture","logic","security","qa","ui"]
        .map(k => [k, { status: "passed", reason: "Reviewed." }])), blockers: [], warnings: [] }) };
  };
  const orchestrator = new InternalWorkerOrchestrator(createGlobalConfig(), [
    { profile, config: createAppConfig({ premergeAcceptanceEnabled: true }), git, gitlab, codex },
  ], tracker, new Logger());
  const read = () => tracker.getTask(task.id);
  await orchestrator.runOnce();
  const result = await read();
  expect(result.status).toBe("review");
  const report = qualityReport(result).premerge!;
  expect(report).toMatchObject({ approved: false, canApprove: true, canRework: true,
    criteria: [{ id: "C1", status: "passed", gate: "tests" }, { id: "C2", status: "manual" }] });
  const mr = gitlab.mergeRequestsByIid[100]!;
  expect(mr.draft).toBe(true);
  const decide = (action: "approve" | "rework", reason = "Проверено вручную.") => tracker.decidePremerge(task.id, action, {
    expectedRevisionNumber: 1, expectedUpdatedAt: result.updatedAt, expectedCommit: report.commit,
    expectedValidationId: report.validationId, expectedMergeRequestIid: report.iid,
    actor: human, reason, confirmedCriteria: action === "approve" ? ["C2"] : [],
  });
  return { orchestrator, read, mr, git, gitlab, codex, decide, report };
}

describe("приёмка до слияния в GitLab", () => {
  it("оставляет MR в Draft до решения человека и завершает задачу после слияния того же SHA", async () => {
    const { orchestrator, read, mr, decide, gitlab, report } = await premergeFixture();
    await orchestrator.runOnce();
    expect(gitlab.setMergeRequestDraft).not.toHaveBeenCalled();
    await decide("approve");
    await orchestrator.runOnce();
    expect(gitlab.setMergeRequestDraft).toHaveBeenCalledWith(mr.iid, false, report.commit);
    const ready = await read();
    expect(ready.status).toBe("review");
    expect(qualityReport(ready).premerge).toMatchObject({ approved: true, released: true });
    mr.state = "merged";
    await orchestrator.runOnce();
    const merged = await read();
    expect(merged.status).toBe("done");
    expect(merged.events.filter(e => e.kind === "premerge_merged")).toHaveLength(1);
  });

  it("возвращает в работу ту же ветку и проверяет замечание вместе с исходными критериями", async () => {
    const { orchestrator, read, decide, git, gitlab, codex, report } = await premergeFixture();
    const reason = "При сохранении должны оставаться выбранные фильтры";
    await decide("rework", reason);
    await orchestrator.runOnce();
    const next = qualityReport(await read());
    expect(next.status).toBe("review");
    expect(next.revision).toBe(2);
    expect(next.premerge?.criteria.map(c => c.text)).toEqual(["All tests pass", "Task is handled.", reason]);
    expect(next.premerge?.approved).toBe(false);
    expect(next.premerge?.commit).not.toBe(report.commit);
    expect(next.premerge?.validationId).not.toBe(report.validationId);
    expect(codex.resumeCalls).toBe(2);
    expect(gitlab.createCalls).toHaveLength(1);
    expect(git.pushes).toEqual([gitlab.createCalls[0], gitlab.createCalls[0]]);
  });

  it("возвращает одобренный MR в Draft и требует повторной приёмки после исправления по замечанию GitLab", async () => {
    const { orchestrator, read, mr, decide, gitlab, report } = await premergeFixture();
    await decide("approve");
    await orchestrator.runOnce();
    expect(mr.draft).toBe(false);
    gitlab.discussionsByIid[mr.iid] = [{
      id: "after-approval", individualNote: false, resolved: false,
      notes: [{ id: 101, body: "Исправьте поведение кнопки", authorUsername: "reviewer", system: false,
        resolvable: true, resolved: false, createdAt: "2026-05-18T15:14:12.667Z",
        position: { newPath: "src/example.ts", newLine: 12 } }],
    }];
    await orchestrator.runOnce();
    const updated = await read();
    expect(gitlab.setMergeRequestDraft).toHaveBeenLastCalledWith(mr.iid, true, report.commit);
    expect(mr.draft).toBe(true);
    expect(mr.sourceSha).not.toEqual(report.commit);
    expect(updated.events.filter(e => e.kind === "acceptance_plan")).toHaveLength(1);
    expect(qualityReport(updated).premerge).toMatchObject({
      commit: mr.sourceSha, approved: false, released: false, canApprove: true, criteria: report.criteria,
    });
  });

  it("останавливает выдачу разрешения при внешней замене коммита", async () => {
    const { orchestrator, read, mr, decide, gitlab } = await premergeFixture();
    await decide("approve");
    mr.sourceSha = "f".repeat(40);
    await orchestrator.runOnce();
    expect((await read()).status).toBe("awaiting_human");
    expect(gitlab.setMergeRequestDraft).not.toHaveBeenCalled();
  });

  it("не принимает слияние в обход черновика", async () => {
    const { orchestrator, read, mr } = await premergeFixture();
    mr.state = "merged";
    await orchestrator.runOnce();
    expect(qualityReport(await read())).toMatchObject({ status: "human_testing", canAccept: false, canRework: true });
  });
});
