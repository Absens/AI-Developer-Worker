import { executionPolicy, withAgentBudget, withAgentStage } from "./agentBudget.js";
import { engineeringMemory, type EngineeringMemory } from "./engineeringMemory.js";
import { runTeamImplementation } from "./teamOrchestrator.js";
import type { QaSession } from "./qaScenarios.js";
import { reviewAndPush } from "./independentReviewer.js";
import type {
  AppConfig,
  ClarificationQuestion,
  CodexExecution,
  CodexRunOptions,
  CodexRunner,
  CommentWithMetadata,
  CoordinationConfig,
  GitLabService,
  GitService,
  HumanTaskCommand,
  LockBackend,
  LogicalStatus,
  FailureMemoryEntry,
  MergeRequestDiscussion,
  MergeRequestInfo,
  PromptProfile,
  SubtaskDraft,
  TaskAnalysisDecision,
  TaskAnalysisResult,
  TaskIntakeReviewDecision,
  TaskLease,
  TrackerClient,
  TrackerImageContextConfig,
  TrackerIssue,
  ValidationResult,
} from "../models/types.js";
import {
  findHumanCommentsAfter,
  findLatestAnalysisDecision,
  findLatestDecompositionMetadata,
  findLatestHumanTaskCommandAfter,
  findLatestQuestionComment,
  findLatestReviewMetadata,
  findLatestStatusComment,
  findLatestTaskIntakeReview,
  formatAnalysisComment,
  formatDecompositionComment,
  formatReviewMetadataComment,
  formatMergeRequestComment,
  formatQuestionCommentWithThreadId,
  formatStatusComment,
  formatTaskIntakeReviewComment,
} from "../integrations/tracker/commentProtocol.js";
import {
  buildAnalysisPrompt,
  buildDecompositionPrompt,
  buildFixPrompt,
  buildImplementationPrompt,
  buildReviewFixPrompt,
  buildResumePrompt,
  buildTaskIntakeReviewPrompt,
} from "./promptBuilder.js";
import { buildCommitMessage } from "./commitMessage.js";
import { buildMergeRequestDescription } from "./mergeRequestDescription.js";
import {
  PermanentTaskError,
  TemporaryIntegrationError,
} from "../utils/errors.js";
import { Logger } from "../utils/logger.js";
import {
  collectQualityGateNotes,
  formatQualityGateDiagnostics,
  formatQualityGateSummary,
  qualityGatesPassed,
  qualityGateStatus,
  runQualityGates,
} from "./qualityGates.js";
import { withLeaseHeartbeat } from "./lockBackend.js";
import {
  DEFAULT_CONFIDENCE_HUMAN_THRESHOLD,
  DEFAULT_CONFIDENCE_IMPLEMENT_THRESHOLD,
  TASK_ANALYSIS_OUTPUT_SCHEMA,
  createClarificationFromAnalysis,
  createManualHoldAnalysisDecision,
  createReadyAnalysisDecision,
  parseTaskAnalysisDecision,
} from "./analysisDecision.js";
import {
  createTaskIntakeFingerprint,
  TASK_INTAKE_REVIEW_OUTPUT_SCHEMA,
  limitTaskIntakeReviewQuestions,
  parseTaskIntakeReviewDecision,
} from "./taskIntakeReview.js";
import {
  formatSubtaskDescription,
  parseDecompositionPlan,
} from "./decomposition.js";
import { selectPromptProfile } from "./promptProfiles.js";
import { checkIssueDependencies } from "./dependencies.js";
import {
  buildPromptContextBundle,
  type PromptContextBundle,
} from "./promptContext.js";
import { FileMemoryStore, type MemoryStore } from "./memoryStore.js";
import {
  prepareTrackerImageContext,
  type PreparedTrackerImageContext,
} from "./trackerImageContext.js";
import {
  buildSelfReviewPrompt,
  SELF_REVIEW_OUTPUT_SCHEMA,
  formatSelfReviewDiagnostic,
  parseSelfReviewResult,
} from "./selfReview.js";
import {
  findPendingReviewDiscussions,
  formatReviewReplyBody,
  mergeReviewMetadata,
} from "./reviewFeedback.js";
import {
  noopObservability,
  type ObservabilityTelemetry,
  type TaskTelemetryContext,
} from "../observability/service.js";
import type { TaskEventType } from "../observability/events.js";

export type CycleOutcome = "processed" | "idle" | "waiting";

interface ResumeContext {
  questionComment: CommentWithMetadata & { metadata: NonNullable<CommentWithMetadata["metadata"]> };
  command: HumanTaskCommand;
}

type SelfReviewGateOutcome =
  | {
      outcome: "ready";
      validation: ValidationResult;
      implementationSummary?: string;
      activeThreadId?: string;
    }
  | { outcome: "waiting" };

type ReviewMergeRequestResolution =
  | { outcome: "opened"; branch: string; mergeRequest: MergeRequestInfo }
  | { outcome: "merged"; branch: string; mergeRequest: MergeRequestInfo }
  | { outcome: "closed"; branch: string; mergeRequest: MergeRequestInfo }
  | { outcome: "missing"; branch: string };

const ACTIVE_STATES: LogicalStatus[] = ["in_progress", "waiting_for_answer"];
const OWNED_TASK_STATES: LogicalStatus[] = [...ACTIVE_STATES, "review"];
const ANALYSIS_READY_MARKER = "READY_FOR_IMPLEMENTATION";
const DEFAULT_TASK_MODE = "auto";
const DEFAULT_DECOMPOSITION_MAX_SUBTASKS = 8;
const DEFAULT_DECOMPOSITION_SUBTASK_TAG = "ai_dev";
const DEFAULT_DECOMPOSITION_TITLE_PREFIX = "[AI split]";
const DEFAULT_TRACKER_IMAGE_CONTEXT_CONFIG: TrackerImageContextConfig = {
  enabled: true,
  maxCount: 5,
  maxBytes: 10 * 1024 * 1024,
};
const DEFAULT_TRACKER_PARENT_LINK_TYPE = "relates";
const DEFAULT_TRACKER_BLOCKED_BY_LINK_TYPE = "is blocked by";
const TARGET_PROCESSABLE_STATES: LogicalStatus[] = [
  "open",
  "in_progress",
  "waiting_for_answer",
  "review",
];

const branchNameForIssue = (issueKey: string): string => `feature/ai-task-${issueKey}`;

const isValidationSuccessful = (validation: ValidationResult): boolean =>
  validation.changed && qualityGatesPassed(validation.gates);

const isResumableStatus = (
  latestStatus: ReturnType<typeof findLatestStatusComment>,
): boolean =>
  latestStatus !== undefined &&
  latestStatus.state !== undefined &&
  ACTIVE_STATES.includes(latestStatus.state) &&
  latestStatus.waitingReason !== "failure_recovery" &&
  latestStatus.waitingReason !== "manual_hold";

const hasRepositoryPromptProfileOverrides = (
  config: AppConfig,
): AppConfig["promptProfiles"] | undefined => config.promptProfiles;

const subtaskDependencyNotes = (
  subtask: SubtaskDraft,
  temporaryIdToIssueKey: Map<string, string>,
  dependencyReasons: Array<{
    blockedTaskTemporaryId: string;
    blockingTaskTemporaryId: string;
    reason: string;
  }>,
): string[] =>
  dependencyReasons
    .filter((dependency) => dependency.blockedTaskTemporaryId === subtask.temporaryId)
    .map((dependency) => {
      const blockingIssueKey =
        temporaryIdToIssueKey.get(dependency.blockingTaskTemporaryId) ??
        dependency.blockingTaskTemporaryId;
      return `Blocked by ${blockingIssueKey}: ${dependency.reason}`;
    });

export class WorkerOrchestrator {
  private shuttingDown = false;
  private wakeSleep: (() => void) | undefined;
  private readonly terminalOutcomes = new Map<
    string,
    {
      outcome: "success" | "failed" | "waiting" | "processed";
      message: string;
      branch?: string;
      mergeRequestUrl?: string;
      mergeRequestIid?: number;
    }
  >();

  constructor(
    private readonly config: AppConfig,
    private readonly tracker: TrackerClient,
    private readonly git: GitService,
    private readonly gitlab: GitLabService,
    private readonly codex: CodexRunner,
    private readonly logger: Logger,
    private readonly lockBackend?: LockBackend,
    private readonly coordination?: CoordinationConfig,
    memoryStore?: MemoryStore,
    private readonly telemetry: ObservabilityTelemetry = noopObservability,
  ) {
    const memoryConfig = this.config.memory;
    this.memoryStore = memoryStore ?? (
      memoryConfig?.enabled ? new FileMemoryStore(memoryConfig, this.logger) : undefined
    );
  }

  private readonly memoryStore?: MemoryStore;

  async runForever(): Promise<void> {
    this.shuttingDown = false;
    const shutdown = (signal: NodeJS.Signals): void => {
      if (this.shuttingDown) {
        return;
      }

      this.logger.info("Shutdown signal received, finishing current cycle.", { signal });
      this.shuttingDown = true;
      this.wakeSleep?.();
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    try {
      while (!this.shuttingDown) {
        try {
          const outcome = await this.runOnce();
          if (outcome !== "processed" && !this.shuttingDown) {
            this.logger.info("Worker is sleeping.", {
              pollIntervalMinutes: this.config.pollIntervalMinutes,
            });
            await this.interruptibleSleep(this.config.pollIntervalMs);
          }
        } catch (error) {
          this.logger.error("Worker cycle failed.", {
            error: error instanceof Error ? error.message : String(error),
          });
          if (!this.shuttingDown) {
            await this.interruptibleSleep(this.config.pollIntervalMs);
          }
        }
      }

      this.logger.info("Worker shut down gracefully.");
    } finally {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      this.wakeSleep?.();
      this.wakeSleep = undefined;
    }
  }

  private async interruptibleSleep(milliseconds: number): Promise<void> {
    if (this.shuttingDown) {
      return;
    }

    await new Promise<void>((resolve) => {
      let timeout: NodeJS.Timeout;
      const wake = (): void => {
        clearTimeout(timeout);
        if (this.wakeSleep === wake) {
          this.wakeSleep = undefined;
        }
        resolve();
      };
      timeout = setTimeout(wake, milliseconds);
      this.wakeSleep = wake;
    });
  }

  async runOnce(): Promise<CycleOutcome> {
    this.telemetry.setWorkerState({
      workerId: this.config.workerId,
      state: "polling",
      repositoryName: this.repositoryName(),
      stage: "polling",
    });

    if (this.config.targetIssueKey) {
      return this.runTargetIssueCycle(this.config.targetIssueKey);
    }

    const ownedTask = await this.resumeOwnedTask();
    if (ownedTask) {
      const leases = await this.acquireProcessingLeases(ownedTask.issue);
      if (!leases) {
        return "waiting";
      }
      const outcome = await this.processSelectedIssue(
        ownedTask.issue,
        ownedTask.comments,
        leases,
      );
      if (outcome !== "idle" || ownedTask.issue.logicalStatus !== "review") {
        return outcome;
      }
    }

    if (this.config.taskIntakeReview?.enabled) {
      const intakeOutcome = await this.runTaskIntakeReviewOnce();
      if (intakeOutcome !== "idle") {
        return intakeOutcome;
      }
    }

    const nextTask = await this.pickNextTask();
    if (!nextTask) {
      this.logger.info("No suitable tasks found.");
      return "idle";
    }

    const leases = await this.acquireProcessingLeases(nextTask.issue);
    if (!leases) {
      return "waiting";
    }

    return this.processSelectedIssue(nextTask.issue, nextTask.comments, leases);
  }

  private async runTargetIssueCycle(issueKey: string): Promise<CycleOutcome> {
    this.logger.info("Target issue mode enabled.", { issueKey });
    const issue = await this.loadTargetIssue(issueKey);
    const comments = await this.tracker.getComments(issue.key);

    this.logger.info("Loaded target issue.", {
      issueKey: issue.key,
      logicalStatus: issue.logicalStatus,
    });

    if (this.isBusyByAnotherWorker(comments)) {
      this.logger.info("Target issue is locked by another worker.", { issueKey: issue.key });
      return "waiting";
    }

    if (!issue.logicalStatus || !TARGET_PROCESSABLE_STATES.includes(issue.logicalStatus)) {
      throw new PermanentTaskError(
        `Target issue ${issue.key} has unsupported logical status: ${issue.logicalStatus ?? "unknown"}.`,
      );
    }

    const leases = await this.acquireProcessingLeases(issue);
    if (!leases) {
      return "waiting";
    }

    return this.processSelectedIssue(issue, comments, leases);
  }

  async processSelectedIssue(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
    leases: TaskLease[] = [],
  ): Promise<CycleOutcome> {
    const startedAt = Date.now();
    this.terminalOutcomes.delete(issue.key);
    this.markStage(issue, "picked");
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      type: "task_picked",
      status: "info",
      message: "Task picked for processing.",
    });

    const run = async (): Promise<CycleOutcome> => {
      if (this.lockBackend && leases.length > 0) {
        return withLeaseHeartbeat(
          this.lockBackend,
          leases,
          this.coordination?.lockHeartbeatMs ?? 60 * 1000,
          () => this.handleIssue(issue, comments),
        );
      }

      return this.handleIssue(issue, comments);
    };

    const outcome = await run();
    const terminal = this.terminalOutcomes.get(issue.key);
    if (terminal) {
      this.telemetry.recordTaskFinished(
        {
          ...this.taskContext(issue),
          ...(terminal.branch ? { branch: terminal.branch } : {}),
          ...(terminal.mergeRequestUrl ? { mergeRequestUrl: terminal.mergeRequestUrl } : {}),
          ...(terminal.mergeRequestIid !== undefined
            ? { mergeRequestIid: terminal.mergeRequestIid }
            : {}),
        },
        terminal.outcome,
        Date.now() - startedAt,
        terminal.message,
      );
      this.terminalOutcomes.delete(issue.key);
    } else if (outcome === "waiting") {
      this.telemetry.recordTaskFinished(
        this.taskContext(issue),
        "waiting",
        Date.now() - startedAt,
        "Task is waiting.",
      );
    } else if (outcome === "processed") {
      this.telemetry.recordTaskFinished(
        this.taskContext(issue),
        "processed",
        Date.now() - startedAt,
        "Task processed.",
      );
    }

    this.telemetry.setWorkerState({
      workerId: this.config.workerId,
      state: outcome === "waiting" ? "waiting" : "idle",
      repositoryName: this.repositoryName(),
      ...(outcome === "waiting" ? { issueKey: issue.key, stage: "waiting" } : {}),
    });
    return outcome;
  }

  private async acquireProcessingLeases(issue: TrackerIssue): Promise<TaskLease[] | null> {
    if (!this.lockBackend || !this.coordination) {
      return [];
    }

    const repositoryName = "repositoryName" in this.config
      ? String(this.config.repositoryName)
      : "default";
    const taskLease = await this.lockBackend.acquireTaskLease({
      issueKey: issue.key,
      workerId: this.config.workerId,
      repositoryName,
      repoPath: this.config.repoPath,
      ttlMs: this.coordination.lockTtlMs,
    });
    if (!taskLease) {
      this.logger.info("Issue is already leased by another worker.", { issueKey: issue.key });
      this.telemetry.incrementCounter("ai_developer_lease_acquire_failures_total", {
        repository: repositoryName,
        kind: "task",
      });
      this.telemetry.recordEvent({
        workerId: this.config.workerId,
        repositoryName,
        issueKey: issue.key,
        type: "task_lease_blocked",
        status: "warning",
        message: "Task lease is held by another worker.",
      });
      return null;
    }

    const repositoryLease = await this.lockBackend.acquireRepositoryLease({
      issueKey: issue.key,
      workerId: this.config.workerId,
      repositoryName,
      repoPath: this.config.repoPath,
      ttlMs: this.coordination.lockTtlMs,
    });
    if (!repositoryLease) {
      await this.lockBackend.releaseTaskLease(taskLease);
      this.logger.info("Repository is already leased by another worker.", {
        issueKey: issue.key,
        repoPath: this.config.repoPath,
      });
      this.telemetry.incrementCounter("ai_developer_lease_acquire_failures_total", {
        repository: repositoryName,
        kind: "repository",
      });
      this.telemetry.recordEvent({
        workerId: this.config.workerId,
        repositoryName,
        issueKey: issue.key,
        type: "task_lease_blocked",
        status: "warning",
        message: "Repository lease is held by another worker.",
      });
      return null;
    }

    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName,
      issueKey: issue.key,
      type: "task_lease_acquired",
      status: "info",
      message: "Task and repository leases acquired.",
    });
    return [taskLease, repositoryLease];
  }

  private async pickTaskIntakeReviewCandidate(): Promise<{
    issue: TrackerIssue;
    comments: CommentWithMetadata[];
    fingerprint: string;
  } | null> {
    const reviewConfig = this.config.taskIntakeReview;
    if (!reviewConfig?.enabled) {
      return null;
    }

    const issues = await this.tracker.findCandidateIssues({
      queue: this.config.trackerDefaultQueue,
      tag: reviewConfig.tag,
    });
    const openIssues = issues.filter((issue) => issue.logicalStatus === "open");

    for (const issue of openIssues) {
      const comments = await this.tracker.getComments(issue.key);
      const fingerprint = createTaskIntakeFingerprint(issue, comments);
      const latestReview = findLatestTaskIntakeReview(comments, issue.key);
      if (latestReview?.sourceFingerprint === fingerprint) {
        this.logger.info("Skipping task intake review because source is unchanged.", {
          issueKey: issue.key,
          sourceFingerprint: fingerprint,
        });
        continue;
      }

      return { issue, comments, fingerprint };
    }

    return null;
  }

  private async acquireTaskIntakeReviewLease(
    issue: TrackerIssue,
  ): Promise<TaskLease[] | null> {
    if (!this.lockBackend || !this.coordination) {
      return [];
    }

    const repositoryName = this.repositoryName();
    const taskLease = await this.lockBackend.acquireTaskLease({
      issueKey: issue.key,
      workerId: this.config.workerId,
      repositoryName,
      repoPath: this.config.repoPath,
      ttlMs: this.coordination.lockTtlMs,
    });
    if (!taskLease) {
      this.logger.info("Task intake review candidate is already leased by another worker.", {
        issueKey: issue.key,
      });
      return null;
    }

    return [taskLease];
  }

  private async runTaskIntakeReviewOnce(): Promise<CycleOutcome> {
    const selected = await this.pickTaskIntakeReviewCandidate();
    if (!selected) {
      return "idle";
    }

    const startedAt = Date.now();
    const finish = (outcome: CycleOutcome, message?: string): CycleOutcome => {
      if (outcome === "processed") {
        this.telemetry.recordTaskFinished(
          this.taskContext(selected.issue),
          "processed",
          Date.now() - startedAt,
          message ?? "Task intake review processed.",
        );
      } else if (outcome === "waiting") {
        this.telemetry.recordTaskFinished(
          this.taskContext(selected.issue),
          "waiting",
          Date.now() - startedAt,
          message ?? "Task intake review is waiting.",
        );
      }

      this.telemetry.setWorkerState({
        workerId: this.config.workerId,
        state: outcome === "waiting" ? "waiting" : "idle",
        repositoryName: this.repositoryName(),
        ...(outcome === "waiting"
          ? { issueKey: selected.issue.key, stage: "waiting" }
          : {}),
      });
      return outcome;
    };

    const leases = await this.acquireTaskIntakeReviewLease(selected.issue);
    if (!leases) {
      return finish("waiting", "Task intake review is waiting for a lease.");
    }

    const run = async (): Promise<CycleOutcome> => {
      const promptIssue = await this.tracker.getIssue(selected.issue.key);
      const promptComments = await this.tracker.getComments(promptIssue.key);
      const promptFingerprint = createTaskIntakeFingerprint(
        promptIssue,
        promptComments,
      );
      const latestReview = findLatestTaskIntakeReview(promptComments, promptIssue.key);
      if (latestReview?.sourceFingerprint === promptFingerprint) {
        this.logger.info("Skipping task intake review because source is unchanged.", {
          issueKey: promptIssue.key,
          sourceFingerprint: promptFingerprint,
        });
        return "idle";
      }

      const imageContext = await prepareTrackerImageContext({
        issueKey: promptIssue.key,
        tracker: this.tracker,
        config: this.config.trackerImageContext ?? DEFAULT_TRACKER_IMAGE_CONTEXT_CONFIG,
        logger: this.logger,
      });

      try {
        this.markStage(promptIssue, "task_intake_review");
        const memoryContext = await this.buildMemoryContext({
          issue: promptIssue,
          taskType: "unknown",
          promptProfileId: "general",
          expectedFiles: [],
        });
        const maxQuestions = this.config.taskIntakeReview?.maxQuestions ?? 5;
        const execution = await this.runCodexStage(
          promptIssue,
          "task_intake_review",
          () =>
            this.codex.runInitial(
              buildTaskIntakeReviewPrompt(
                promptIssue,
                promptComments,
                memoryContext,
                imageContext,
                maxQuestions,
              ),
              undefined,
              {
                imagePaths: imageContext.imagePaths,
                sandbox: "read-only",
                outputSchema: TASK_INTAKE_REVIEW_OUTPUT_SCHEMA,
              },
            ),
        );

        let decision = parseTaskIntakeReviewDecision(execution.finalMessage?.trim());
        if (!decision) {
          this.logger.warn("Task intake review returned invalid structured output.", {
            issueKey: promptIssue.key,
            exitCode: execution.process.exitCode,
          });
          decision = {
            status: "needs_clarification",
            readinessScore: 0,
            summary: "Task intake review did not return valid structured output.",
            acceptanceCriteria: [],
            clarificationQuestions: [
              "Please clarify the task scope and expected outcome before implementation.",
            ],
            decompositionHints: [],
            riskFactors: ["Invalid AI_TASK_REVIEW output."],
            reasoning: "Codex returned invalid task intake review output.",
          };
        }

        const limitedDecision: TaskIntakeReviewDecision = limitTaskIntakeReviewQuestions(
          decision,
          maxQuestions,
        );
        const currentIssue = await this.tracker.getIssue(promptIssue.key);
        const currentComments = await this.tracker.getComments(currentIssue.key);
        const reviewConfig = this.config.taskIntakeReview;
        if (
          currentIssue.logicalStatus !== "open" ||
          currentIssue.queue !== this.config.trackerDefaultQueue ||
          !reviewConfig?.enabled ||
          !currentIssue.tags?.includes(reviewConfig.tag)
        ) {
          this.logger.info("Skipping task intake review because task is no longer eligible.", {
            issueKey: currentIssue.key,
            logicalStatus: currentIssue.logicalStatus,
            queue: currentIssue.queue,
          });
          return "idle";
        }
        const currentFingerprint = createTaskIntakeFingerprint(
          currentIssue,
          currentComments,
        );
        const currentReview = findLatestTaskIntakeReview(
          currentComments,
          currentIssue.key,
        );
        if (currentReview?.sourceFingerprint === currentFingerprint) {
          this.logger.info("Skipping task intake review because source is unchanged.", {
            issueKey: currentIssue.key,
            sourceFingerprint: currentFingerprint,
          });
          return "idle";
        }
        if (currentFingerprint !== promptFingerprint) {
          this.logger.info("Skipping stale task intake review because source changed.", {
            issueKey: currentIssue.key,
            promptFingerprint,
            currentFingerprint,
          });
          return "idle";
        }

        await this.tracker.addComment(
          currentIssue.key,
          formatTaskIntakeReviewComment(
            this.config.workerId,
            currentIssue.key,
            limitedDecision,
            currentFingerprint,
          ),
        );
        return "processed";
      } finally {
        await imageContext.cleanup();
      }
    };

    try {
      if (this.lockBackend && leases.length > 0) {
        const outcome = await withLeaseHeartbeat(
          this.lockBackend,
          leases,
          this.coordination?.lockHeartbeatMs ?? 60 * 1000,
          run,
        );
        return finish(outcome);
      }

      return finish(await run());
    } catch (error) {
      this.telemetry.setWorkerState({
        workerId: this.config.workerId,
        state: "idle",
        repositoryName: this.repositoryName(),
      });
      throw error;
    }
  }

  private async loadTargetIssue(issueKey: string): Promise<TrackerIssue> {
    let issue: TrackerIssue;
    try {
      issue = await this.tracker.getIssue(issueKey);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new PermanentTaskError(`Unable to load target issue ${issueKey}: ${message}`);
    }

    const logicalStatus = this.tracker.determineLogicalStatus(issue);
    return {
      ...issue,
      logicalStatus,
    };
  }

  private async resumeOwnedTask(): Promise<{
    issue: TrackerIssue;
    comments: CommentWithMetadata[];
  } | null> {
    const issues = await this.tracker.findOwnedIssues(OWNED_TASK_STATES);
    for (const issue of issues) {
      const comments = await this.tracker.getComments(issue.key);
      const latestStatus = findLatestStatusComment(comments);
      if (
        latestStatus?.worker === this.config.workerId &&
        isResumableStatus(latestStatus)
      ) {
        return { issue, comments };
      }

      if (issue.logicalStatus === "review" && this.isReviewOwnedByThisWorker(comments)) {
        return { issue, comments };
      }
    }

    return null;
  }

  private isReviewOwnedByThisWorker(comments: CommentWithMetadata[]): boolean {
    return comments.some(
      (comment) =>
        comment.metadata?.worker === this.config.workerId &&
        (comment.metadata.kind === "AI MR" ||
          (comment.metadata.kind === "AI STATUS" && comment.metadata.state === "review") ||
          comment.metadata.kind === "AI REVIEW"),
    );
  }

  private async pickNextTask(): Promise<{
    issue: TrackerIssue;
    comments: CommentWithMetadata[];
  } | null> {
    const issues = await this.tracker.findCandidateIssues();
    const openIssues = issues.filter((issue) => issue.logicalStatus === "open");
    this.telemetry.setQueueDepth(
      this.repositoryName(),
      this.config.trackerDefaultQueue,
      openIssues.length,
    );

    for (const issue of openIssues) {
      const dependencyCheck = await checkIssueDependencies(this.tracker, issue, {
        enforcement: this.config.dependencyEnforcement ?? true,
        unknownStatusPolicy: this.config.dependencyUnknownStatusPolicy ?? "block",
        blockedByLinkType:
          this.config.trackerBlockedByLinkType ?? DEFAULT_TRACKER_BLOCKED_BY_LINK_TYPE,
      });
      if (!dependencyCheck.eligible) {
        this.logger.info("Skipping issue because dependencies are not done.", {
          issueKey: issue.key,
          blockers: dependencyCheck.blockers,
        });
        continue;
      }

      const comments = await this.tracker.getComments(issue.key);
      if (!this.isBusyByAnotherWorker(comments)) {
        return { issue, comments };
      }
    }

    return null;
  }

  private isBusyByAnotherWorker(comments: CommentWithMetadata[]): boolean {
    const latestStatus = findLatestStatusComment(comments);
    if (!latestStatus) {
      return false;
    }

    return latestStatus.worker !== this.config.workerId && isResumableStatus(latestStatus);
  }

  private async handleIssue(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
  ): Promise<CycleOutcome> {
    try {
      return await withAgentBudget(this.config.tokenBudget, async entry => {
        this.logger.info("Codex agent usage.", { issueKey: issue.key, ...entry });
      }, () => this.processIssue(issue, comments));
    } catch (error) {
      if (error instanceof TemporaryIntegrationError) {
        this.logger.error("Temporary integration error while processing issue.", {
          issueKey: issue.key,
          error: error.message,
        });
        this.telemetry.incrementCounter("ai_developer_integration_errors_total", {
          integration: "unknown",
          kind: "temporary",
        });
        this.markStage(issue, "temporary_error", "waiting");
        this.terminalOutcomes.set(issue.key, {
          outcome: "waiting",
          message: error.message,
        });
        return "waiting";
      }

      const message = error instanceof Error ? error.message : String(error);
      this.logger.error("Permanent issue processing failure.", {
        issueKey: issue.key,
        error: message,
      });
      this.markStage(issue, "failed", "error");
      await this.finalizeFailure(issue, message);
      return "processed";
    }
  }

  private async processIssue(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
  ): Promise<CycleOutcome> {
    const imageContext = await prepareTrackerImageContext({
      issueKey: issue.key,
      tracker: this.tracker,
      config: this.config.trackerImageContext ?? DEFAULT_TRACKER_IMAGE_CONTEXT_CONFIG,
      logger: this.logger,
    });

    try {
      return await this.processIssueWithContext(issue, comments, imageContext);
    } finally {
      await imageContext.cleanup();
    }
  }

  private async processIssueWithContext(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
    imageContext: PreparedTrackerImageContext,
  ): Promise<CycleOutcome> {
    let resumeContext: ResumeContext | undefined;
    let activeThreadId: string | undefined;
    let implementationSummary: string | undefined;
    let analysisDecision = findLatestAnalysisDecision(comments, issue.key);
    const codexOptions: CodexRunOptions = { imagePaths: imageContext.imagePaths };

    if (issue.logicalStatus === "review") {
      this.markStage(issue, "review_fix");
      return this.handleReviewFeedback(issue, comments, imageContext);
    }

    if (issue.logicalStatus === "open") {
      this.markStage(issue, "starting");
      await this.tracker.transition(issue.key, "in_progress");
      await this.tracker.addComment(
        issue.key,
        formatStatusComment(this.config.workerId, "in_progress", "Started processing task."),
      );
      issue.logicalStatus = "in_progress";
    }

    if (issue.logicalStatus === "waiting_for_answer") {
      resumeContext = this.resolveResumeContext(issue, comments);
      if (!resumeContext) {
        this.markStage(issue, "waiting_for_answer", "waiting");
        this.terminalOutcomes.set(issue.key, {
          outcome: "waiting",
          message: "Task is waiting for an explicit resume command.",
        });
        return "waiting";
      }

      this.markStage(issue, "resume");
      activeThreadId = resumeContext.questionComment.metadata.threadId;
      await this.tracker.transition(issue.key, "in_progress");
      await this.tracker.addComment(
        issue.key,
        formatStatusComment(
          this.config.workerId,
          "in_progress",
          "Explicit resume command received. Resuming task processing.",
        ),
      );
      issue.logicalStatus = "in_progress";
      comments = await this.tracker.getComments(issue.key);
    } else {
      const analysis = await this.runAnalysis(issue, comments, imageContext);
      activeThreadId = analysis.threadId;
      analysisDecision = analysis.decision;
      if (!analysisDecision) {
        analysisDecision = createManualHoldAnalysisDecision(
          "Analysis did not produce a structured routing decision.",
        );
      }

      const taskMode = this.resolveTaskMode(analysisDecision);
      if (taskMode === "analyze_only") {
        this.markStage(issue, "manual_hold", "waiting");
        await this.tracker.transition(issue.key, "waiting_for_answer");
        await this.tracker.addComment(
          issue.key,
          formatStatusComment(
            this.config.workerId,
            "waiting_for_answer",
            "Analysis completed; TASK_MODE=analyze_only stopped before implementation.",
            "manual_hold",
          ),
        );
        this.terminalOutcomes.set(issue.key, {
          outcome: "waiting",
          message: "Analysis completed and task is on manual hold.",
        });
        return "processed";
      }

      if (taskMode === "ask_clarification") {
        await this.pauseForClarification(
          issue,
          analysis.clarification ?? createClarificationFromAnalysis(analysisDecision),
          activeThreadId,
        );
        this.terminalOutcomes.set(issue.key, {
          outcome: "waiting",
          message: "Task is waiting for clarification.",
        });
        return "waiting";
      }

      if (taskMode === "human") {
        await this.pauseForManualHold(issue, analysisDecision);
        this.terminalOutcomes.set(issue.key, {
          outcome: "waiting",
          message: "Task is waiting on manual hold.",
        });
        return "waiting";
      }

      if (taskMode === "decompose") {
        return this.runDecomposition(
          issue,
          comments,
          analysisDecision,
          activeThreadId,
          imageContext,
        );
      }

      if (analysis.status === "clarification_required" && analysis.clarification) {
        await this.pauseForClarification(issue, analysis.clarification, activeThreadId);
        this.terminalOutcomes.set(issue.key, {
          outcome: "waiting",
          message: "Task is waiting for clarification.",
        });
        return "waiting";
      }
    }

    this.markStage(issue, "implementation");
    const promptProfile = this.selectProfile(issue, analysisDecision);
    const branch = await this.git.checkoutTaskBranch(issue.key);
    const existingMr = await this.gitlab.findOpenMergeRequestByBranch(branch);
    const hasUncommittedChanges = await this.git.hasChanges();
    const hasCommittedDiff = await this.git.hasDiffFromBase();

    if (existingMr && !hasUncommittedChanges && hasCommittedDiff) {
      await this.finalizeSuccess(issue, branch, existingMr);
      return "processed";
    }

    if (!hasUncommittedChanges && !hasCommittedDiff) {
      const memoryContext = await this.buildMemoryContext({
        issue,
        taskType: analysisDecision?.taskType ?? promptProfile.taskType,
        promptProfileId: promptProfile.id,
        expectedFiles: analysisDecision?.expectedFiles ?? [],
        extraTags: analysisDecision?.expectedSubsystems ?? [],
      });
      const implementationPrompt = buildImplementationPrompt(
        issue,
        comments,
        promptProfile,
        analysisDecision,
        memoryContext,
        imageContext,
      );
      const policy = executionPolicy(this.config, analysisDecision);
      const teamMode = this.config.teamModeEnabled && (!resumeContext || !!this.config.agentProfiles?.length);
      const execution = await this.runCodexStage(issue, "implementation", () => {
        if (teamMode) {
          return runTeamImplementation({
            profiles: this.config.agentProfiles,
            policy,
            repoPath: this.config.repoPath,
            codex: this.codex,
            prompt: implementationPrompt,
            options: codexOptions,
            report: async (kind, message, agents) => {
              this.logger.info(message, { kind, agents, issueKey: issue.key });
            },
          });
        }
        if (policy.model && !resumeContext) {
          return this.codex.runInitial(implementationPrompt, undefined, { ...codexOptions, model: policy.model });
        }
        return resumeContext
          ? this.runResumeOrInitial(
              issue,
              activeThreadId,
              buildResumePrompt(issue, comments, resumeContext.command, imageContext),
              implementationPrompt,
              codexOptions,
            )
          : activeThreadId
            ? this.runResumeOrInitial(
                issue,
                activeThreadId,
                implementationPrompt,
                implementationPrompt,
                codexOptions,
              )
            : this.codex.runInitial(implementationPrompt, undefined, codexOptions);
      });

      activeThreadId = teamMode ? undefined : execution.threadId ?? activeThreadId;
      if (execution.clarification) {
        await this.pauseForClarification(issue, execution.clarification, activeThreadId);
        this.terminalOutcomes.set(issue.key, {
          outcome: "waiting",
          message: "Task is waiting for clarification.",
        });
        return "waiting";
      }
      implementationSummary = execution.finalMessage?.trim();

      if (execution.process.exitCode !== 0) {
        this.logger.warn("Codex implementation run exited with non-zero code.", {
          issueKey: issue.key,
          exitCode: execution.process.exitCode,
        });
      }
    } else {
      this.logger.info("Reusing existing repository state for task validation.", {
        issueKey: issue.key,
        branch,
        hasUncommittedChanges,
        hasCommittedDiff,
      });
    }

    this.markStage(issue, "validation");
    const qaSession: QaSession = {};
    const memory = this.config.memory?.enabled
      ? engineeringMemory(this.memoryStore, this.logger, {
          repositoryName: this.repositoryName(), issueKey: issue.key,
          taskType: analysisDecision?.taskType ?? promptProfile.taskType, promptProfileId: promptProfile.id,
        })
      : undefined;
    let validation = await this.validateRepositoryState(issue, qaSession);
    memory?.observe(validation);
    if (!validation.changed) {
      await this.recordFailureMemory({
        issue,
        failureKind: "no_repository_changes",
        diagnostic: "Codex completed without producing repository changes.",
        promptProfile,
        analysisDecision,
      });
      throw new PermanentTaskError("Codex completed without producing repository changes.");
    }

    let attempt = 0;
    while (!isValidationSuccessful(validation) && attempt < this.config.maxFixAttempts) {
      attempt += 1;
      this.telemetry.incrementCounter("ai_developer_fix_attempts_total", {
        repository: this.repositoryName(),
        stage: "implementation",
        outcome: "started",
      });
      this.logger.warn("Validation failed, asking Codex to apply a fix.", {
        issueKey: issue.key,
        attempt,
        threadId: activeThreadId,
      });

      const execution = await this.runCodexStage(issue, "implementation", () =>
        activeThreadId
          ? this.codex.runResume(
              activeThreadId,
              buildFixPrompt(
                issue,
                validation.diagnostic,
                promptProfile,
                analysisDecision,
                imageContext,
              ),
              undefined,
              codexOptions,
            )
          : this.codex.runFix(
              buildFixPrompt(
                issue,
                validation.diagnostic,
                promptProfile,
                analysisDecision,
                imageContext,
              ),
              undefined,
              codexOptions,
            ),
      );
      activeThreadId = execution.threadId ?? activeThreadId;
      if (execution.clarification) {
        await this.pauseForClarification(issue, execution.clarification, activeThreadId);
        return "waiting";
      }
      implementationSummary = execution.finalMessage?.trim() ?? implementationSummary;

      if (execution.process.exitCode !== 0) {
        this.logger.warn("Codex fix run exited with non-zero code.", {
          issueKey: issue.key,
          attempt,
          exitCode: execution.process.exitCode,
        });
      }

      validation = await this.validateRepositoryState(issue, qaSession);
      memory?.observe(validation);
    }

    if (!isValidationSuccessful(validation)) {
      await this.recordFailureMemory({
        issue,
        failureKind: "validation_exhausted",
        diagnostic: validation.diagnostic,
        promptProfile,
        analysisDecision,
      });
      throw new PermanentTaskError(validation.diagnostic);
    }

    const selfReview = await this.runSelfReviewGate({
      qaSession, issue,
      validation,
      implementationSummary,
      activeThreadId,
      promptProfile,
      analysisDecision,
      imageContext,
      codexOptions,
    });
    if (selfReview.outcome === "waiting") {
      return "waiting";
    }
    validation = selfReview.validation;
    implementationSummary = selfReview.implementationSummary;
    activeThreadId = selfReview.activeThreadId ?? activeThreadId;

    this.markStage(issue, "publish");
    await this.publish(issue, branch, existingMr, validation, implementationSummary, memory);
    return "processed";
  }

  private async handleReviewFeedback(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
    imageContext: PreparedTrackerImageContext,
  ): Promise<CycleOutcome> {
    const codexOptions: CodexRunOptions = { imagePaths: imageContext.imagePaths };
    const resolution = await this.resolveReviewMergeRequest(issue, comments);
    if (resolution.outcome === "merged") {
      return this.finalizeMergedReview(
        issue,
        resolution.branch,
        resolution.mergeRequest,
        comments,
      );
    }
    if (resolution.outcome === "closed" || resolution.outcome === "missing") {
      await this.pauseReviewForHuman(issue, resolution);
      return "waiting";
    }

    const { branch, mergeRequest } = resolution;
    const pendingDiscussions = await this.findPendingReviewDiscussions(
      issue,
      comments,
      mergeRequest,
    );

    if (pendingDiscussions.length === 0) {
      this.logger.info("Review issue has no pending unresolved reviewer comments.", {
        issueKey: issue.key,
        mergeRequestIid: mergeRequest.iid,
      });
      return "idle";
    }

    await this.tracker.transition(issue.key, "in_progress");
    await this.tracker.addComment(
      issue.key,
      formatStatusComment(
        this.config.workerId,
        "in_progress",
        "Fixing unresolved review discussions.",
      ),
    );

    const checkedOutBranch = await this.git.checkoutBranch(branch);
    const headBefore = await this.git.getHeadSha();
    const diffFromBase = await this.git.getDiffFromBase();
    const changedFiles = await this.git.getChangedFilesFromBase();
    const analysisDecision = findLatestAnalysisDecision(comments, issue.key);
    const promptProfile = this.selectProfile(issue, analysisDecision);
    const prompt = buildReviewFixPrompt(
      issue,
      comments,
      {
        mergeRequest,
        discussions: pendingDiscussions,
        changedFiles,
        diffFromBase,
      },
      promptProfile,
      analysisDecision,
      imageContext,
    );

    let execution = await this.runCodexStage(issue, "review_fix", () =>
      this.codex.runInitial(prompt, undefined, codexOptions),
    );
    let reviewThreadId = execution.threadId;
    let reviewFixSummary = execution.finalMessage?.trim();
    if (execution.clarification) {
      await this.pauseForClarification(issue, execution.clarification, execution.threadId);
      this.terminalOutcomes.set(issue.key, {
        outcome: "waiting",
        message: "Review fix is waiting for clarification.",
      });
      return "waiting";
    }

    if (execution.process.exitCode !== 0) {
      this.logger.warn("Codex review fix run exited with non-zero code.", {
        issueKey: issue.key,
        exitCode: execution.process.exitCode,
      });
    }

    this.markStage(issue, "validation");
    const qaSession: QaSession = {};
    const memory = this.config.memory?.enabled
      ? engineeringMemory(this.memoryStore, this.logger, {
          repositoryName: this.repositoryName(), issueKey: issue.key,
          taskType: analysisDecision?.taskType ?? promptProfile.taskType, promptProfileId: promptProfile.id,
          discussions: pendingDiscussions,
        })
      : undefined;
    let validation = await this.validateRepositoryState(issue, qaSession);
    memory?.observe(validation);
    let attempt = 0;
    while (!isValidationSuccessful(validation) && attempt < this.config.maxReviewFixAttempts) {
      attempt += 1;
      this.telemetry.incrementCounter("ai_developer_review_fix_cycles_total", {
        repository: this.repositoryName(),
        outcome: "started",
      });
      this.logger.warn("Review fix validation failed, asking Codex to apply a fix.", {
        issueKey: issue.key,
        attempt,
        threadId: reviewThreadId,
      });

      execution = await this.runCodexStage(issue, "review_fix", () =>
        reviewThreadId
          ? this.codex.runResume(
              reviewThreadId,
              buildFixPrompt(
                issue,
                validation.diagnostic,
                promptProfile,
                analysisDecision,
                imageContext,
              ),
              undefined,
              codexOptions,
            )
          : this.codex.runFix(
              buildFixPrompt(
                issue,
                validation.diagnostic,
                promptProfile,
                analysisDecision,
                imageContext,
              ),
              undefined,
              codexOptions,
            ),
      );
      reviewThreadId = execution.threadId ?? reviewThreadId;
      reviewFixSummary = execution.finalMessage?.trim() ?? reviewFixSummary;
      if (execution.clarification) {
        await this.pauseForClarification(issue, execution.clarification, execution.threadId);
        this.terminalOutcomes.set(issue.key, {
          outcome: "waiting",
          message: "Review fix is waiting for clarification.",
        });
        return "waiting";
      }

      if (execution.process.exitCode !== 0) {
        this.logger.warn("Codex review validation fix run exited with non-zero code.", {
          issueKey: issue.key,
          attempt,
          exitCode: execution.process.exitCode,
        });
      }

      validation = await this.validateRepositoryState(issue, qaSession);
      memory?.observe(validation);
    }

    if (!isValidationSuccessful(validation)) {
      this.telemetry.incrementCounter("ai_developer_review_fix_cycles_total", {
        repository: this.repositoryName(),
        outcome: "failed",
      });
      throw new PermanentTaskError(validation.diagnostic);
    }
    this.telemetry.incrementCounter("ai_developer_review_fix_cycles_total", {
      repository: this.repositoryName(),
      outcome: "success",
    });

    if (await this.git.hasChanges()) {
      const commitChangedFiles = await this.git.getChangedFilesFromBase();
      await this.git.commit(
        buildCommitMessage({
          issue,
          changedFiles: commitChangedFiles,
          summary: reviewFixSummary,
        }),
      );
    }

    const headAfter = await this.git.getHeadSha();
    if (headAfter === headBefore) {
      throw new PermanentTaskError(
        "Codex completed the review fix without producing a new commit.",
      );
    }

    await this.pushReviewed(issue, checkedOutBranch, memory);

    const validationSummary = this.formatValidationSummary(validation);
    const replyBody = formatReviewReplyBody(headAfter, validationSummary);
    for (const discussion of pendingDiscussions) {
      await this.gitlab.replyToDiscussion(mergeRequest.iid, discussion.id, replyBody);
    }

    const previousMetadata = findLatestReviewMetadata(
      comments,
      issue.key,
      mergeRequest.iid,
    );
    await this.tracker.addComment(
      issue.key,
      formatReviewMetadataComment(
        mergeReviewMetadata({
          worker: this.config.workerId,
          issueKey: issue.key,
          mergeRequestIid: mergeRequest.iid,
          previousMetadata,
          discussions: pendingDiscussions,
          lastFixCommit: headAfter,
        }),
      ),
    );

    await this.tracker.transition(issue.key, "review");
    await this.tracker.addComment(
      issue.key,
      formatStatusComment(
        this.config.workerId,
        "review",
        `Review feedback addressed and pushed: ${mergeRequest.url}`,
      ),
    );
    this.terminalOutcomes.set(issue.key, {
      outcome: "success",
      message: "Review feedback addressed.",
      branch: checkedOutBranch,
      mergeRequestUrl: mergeRequest.url,
      mergeRequestIid: mergeRequest.iid,
    });

    return "processed";
  }

  private async resolveReviewMergeRequest(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
  ): Promise<ReviewMergeRequestResolution> {
    const metadata = this.findLatestMergeRequestMetadata(comments);
    if (metadata?.mergeRequestIid !== undefined) {
      const mergeRequest = await this.gitlab.getMergeRequest(metadata.mergeRequestIid);
      if (mergeRequest) {
        return this.classifyReviewMergeRequest(metadata.branch, mergeRequest);
      }
    }

    if (metadata?.branch) {
      const mergeRequest = await this.gitlab.findMergeRequestByBranch(metadata.branch);
      return mergeRequest
        ? this.classifyReviewMergeRequest(metadata.branch, mergeRequest)
        : { outcome: "missing", branch: metadata.branch };
    }

    const branch = branchNameForIssue(issue.key);
    const mergeRequest = await this.gitlab.findMergeRequestByBranch(branch);
    return mergeRequest
      ? this.classifyReviewMergeRequest(branch, mergeRequest)
      : { outcome: "missing", branch };
  }

  private findLatestMergeRequestBranch(comments: CommentWithMetadata[]): string | undefined {
    return this.findLatestMergeRequestMetadata(comments)?.branch;
  }

  private findLatestMergeRequestMetadata(
    comments: CommentWithMetadata[],
  ): { branch: string; mergeRequestIid?: number } | undefined {
    const metadata = comments
      .filter(
        (comment) =>
          comment.metadata?.kind === "AI MR" &&
          comment.metadata.worker === this.config.workerId &&
          comment.metadata.branch,
      )
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .at(-1)?.metadata;

    if (!metadata?.branch) {
      return undefined;
    }

    return {
      branch: metadata.branch,
      ...(metadata.mergeRequestIid !== undefined
        ? { mergeRequestIid: metadata.mergeRequestIid }
        : {}),
    };
  }

  private classifyReviewMergeRequest(
    fallbackBranch: string,
    mergeRequest: MergeRequestInfo,
  ): ReviewMergeRequestResolution {
    const branch = mergeRequest.sourceBranch || fallbackBranch;
    if (mergeRequest.state === "merged" || mergeRequest.mergedAt) {
      return { outcome: "merged", branch, mergeRequest };
    }
    if (mergeRequest.state === "closed") {
      return { outcome: "closed", branch, mergeRequest };
    }

    return { outcome: "opened", branch, mergeRequest };
  }

  private async finalizeMergedReview(
    issue: TrackerIssue,
    branch: string,
    mergeRequest: MergeRequestInfo,
    comments: CommentWithMetadata[],
  ): Promise<"processed" | "idle"> {
    if (this.hasMergedReviewAwaitingHumanTestingComment(comments, mergeRequest)) {
      return "idle";
    }

    await this.tracker.addComment(
      issue.key,
      formatStatusComment(
        this.config.workerId,
        "review",
        `Merge Request merged; awaiting human testing in Yandex: ${mergeRequest.url}`,
      ),
    );
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      branch,
      mergeRequestUrl: mergeRequest.url,
      mergeRequestIid: mergeRequest.iid,
      type: "task_waiting",
      status: "info",
      message: "Merge request is merged; task is waiting for human testing.",
      details: {
        mergeRequestState: mergeRequest.state,
        mergedAt: mergeRequest.mergedAt,
      },
    });
    this.terminalOutcomes.set(issue.key, {
      outcome: "waiting",
      message: "Merge request is merged; task is waiting for human testing.",
      branch,
      mergeRequestUrl: mergeRequest.url,
      mergeRequestIid: mergeRequest.iid,
    });
    return "processed";
  }

  private hasMergedReviewAwaitingHumanTestingComment(
    comments: CommentWithMetadata[],
    mergeRequest: MergeRequestInfo,
  ): boolean {
    return comments.some((comment) => {
      const metadata = comment.metadata;
      return (
        metadata?.kind === "AI STATUS" &&
        metadata.worker === this.config.workerId &&
        metadata.state === "review" &&
        typeof metadata.details === "string" &&
        metadata.details.includes("awaiting human testing") &&
        metadata.details.includes(mergeRequest.url)
      );
    });
  }

  private async pauseReviewForHuman(
    issue: TrackerIssue,
    resolution: Extract<
      ReviewMergeRequestResolution,
      { outcome: "closed" | "missing" }
    >,
  ): Promise<void> {
    const details =
      resolution.outcome === "closed"
        ? `Merge Request was closed without merge: ${resolution.mergeRequest.url}`
        : `No GitLab merge request was found for review branch: ${resolution.branch}`;
    await this.tracker.transition(issue.key, "waiting_for_answer");
    await this.tracker.addComment(
      issue.key,
      formatStatusComment(
        this.config.workerId,
        "waiting_for_answer",
        details,
        "manual_hold",
      ),
    );
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      branch: resolution.branch,
      ...(resolution.outcome === "closed"
        ? {
            mergeRequestUrl: resolution.mergeRequest.url,
            mergeRequestIid: resolution.mergeRequest.iid,
          }
        : {}),
      type: "manual_hold",
      status: "warning",
      message:
        resolution.outcome === "closed"
          ? "Merge request was closed without merge; human decision required."
          : "Review task has no associated GitLab merge request; human decision required.",
      ...(resolution.outcome === "closed"
        ? {
            details: {
              mergeRequestState: resolution.mergeRequest.state,
              closedAt: resolution.mergeRequest.closedAt,
            },
          }
        : {}),
    });
    this.terminalOutcomes.set(issue.key, {
      outcome: "waiting",
      message: details,
      branch: resolution.branch,
      ...(resolution.outcome === "closed"
        ? {
            mergeRequestUrl: resolution.mergeRequest.url,
            mergeRequestIid: resolution.mergeRequest.iid,
          }
        : {}),
    });
  }

  private async findPendingReviewDiscussions(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
    mergeRequest: MergeRequestInfo,
  ): Promise<MergeRequestDiscussion[]> {
    return findPendingReviewDiscussions({
      gitlab: this.gitlab,
      mergeRequestIid: mergeRequest.iid,
      previousMetadata: findLatestReviewMetadata(
        comments,
        issue.key,
        mergeRequest.iid,
      ),
    });
  }

  private resolveResumeContext(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
  ): ResumeContext | undefined {
    const latestQuestion = findLatestQuestionComment(comments);
    if (!latestQuestion || latestQuestion.metadata.worker !== this.config.workerId) {
      this.logger.warn("Task is waiting for answer, but no matching AI question was found.", {
        issueKey: issue.key,
      });
      return undefined;
    }

    const humanComments = findHumanCommentsAfter(comments, latestQuestion.createdAt);
    if (humanComments.length === 0) {
      this.logger.info("Task is still waiting for a human answer.", {
        issueKey: issue.key,
        latestQuestionCreatedAt: latestQuestion.createdAt,
        commentsAfterQuestion: comments.filter(
          (comment) => comment.createdAt > latestQuestion.createdAt,
        ).length,
      });
      return undefined;
    }

    const command = findLatestHumanTaskCommandAfter(comments, latestQuestion.createdAt);
    if (!command) {
      this.logger.info("Human comments received, but no explicit /resume command was found.", {
        issueKey: issue.key,
        latestQuestionCreatedAt: latestQuestion.createdAt,
        humanCommentCount: humanComments.length,
        slashCommandCandidates: humanComments.filter((comment) =>
          /(^|\n)\s*\/(?:resume|skip|cancel)\b/i.test(comment.text),
        ).length,
      });
      return undefined;
    }

    if (command.type !== "resume") {
      this.logger.info("Latest human command does not resume task execution.", {
        issueKey: issue.key,
        command: command.type,
      });
      return undefined;
    }

    return {
      questionComment: latestQuestion,
      command,
    };
  }

  private async runAnalysis(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
    imageContext: PreparedTrackerImageContext,
  ): Promise<TaskAnalysisResult> {
    this.markStage(issue, "analysis");
    const storedDecision = findLatestAnalysisDecision(comments, issue.key);
    if (storedDecision) {
      this.logger.info("Reusing stored task analysis decision.", {
        issueKey: issue.key,
        confidence: storedDecision.confidence,
        recommendedMode: storedDecision.recommendedMode,
      });
      return {
        status:
          storedDecision.recommendedMode === "ask_clarification"
            ? "clarification_required"
            : "ready",
        decision: storedDecision,
      };
    }

    const memoryContext = await this.buildMemoryContext({
      issue,
      taskType: "unknown",
      promptProfileId: "general",
      expectedFiles: [],
    });
    const execution = await this.runCodexStage(
      issue,
      "analysis",
      () =>
        this.codex.runInitial(
          buildAnalysisPrompt(issue, comments, memoryContext, imageContext),
          undefined,
          {
            imagePaths: imageContext.imagePaths,
            outputSchema: TASK_ANALYSIS_OUTPUT_SCHEMA,
          },
        ),
    );
    let decision: TaskAnalysisDecision | undefined;
    if (execution.clarification) {
      decision = {
        confidence: Math.max(
          0,
          Math.min(
            this.config.confidenceHumanThreshold ??
              DEFAULT_CONFIDENCE_HUMAN_THRESHOLD,
            30,
          ),
        ),
        taskType: "unknown",
        recommendedMode: "ask_clarification",
        promptProfileId: "general",
        expectedFiles: [],
        expectedSubsystems: [],
        riskFactors: [execution.clarification.blockingReason],
        missingContext: [execution.clarification.question],
        reasoning: "Codex analysis requested human clarification.",
      };
      await this.tracker.addComment(
        issue.key,
        formatAnalysisComment(this.config.workerId, issue.key, decision),
      );
      return {
        status: "clarification_required",
        clarification: execution.clarification,
        threadId: execution.threadId,
        decision,
      };
    }

    const finalMessage = execution.finalMessage?.trim();
    if (finalMessage === ANALYSIS_READY_MARKER) {
      decision = createReadyAnalysisDecision();
    } else {
      decision = parseTaskAnalysisDecision(finalMessage, {
        implementThreshold:
          this.config.confidenceImplementThreshold ??
          DEFAULT_CONFIDENCE_IMPLEMENT_THRESHOLD,
        humanThreshold:
          this.config.confidenceHumanThreshold ?? DEFAULT_CONFIDENCE_HUMAN_THRESHOLD,
      });
    }

    if (!decision) {
      const reason =
        execution.process.exitCode !== 0
          ? execution.process.stderr.trim() || "Codex analysis stage failed."
          : `Codex analysis did not return valid AI_ANALYSIS output: ${
              finalMessage || "empty response"
            }`;
      decision = createManualHoldAnalysisDecision(reason);
      this.logger.warn("Analysis stage failed safely into manual hold.", {
        issueKey: issue.key,
        reason,
      });
    }

    await this.tracker.addComment(
      issue.key,
      formatAnalysisComment(this.config.workerId, issue.key, decision),
    );

    return {
      status:
        decision.recommendedMode === "ask_clarification"
          ? "clarification_required"
          : "ready",
      threadId: execution.threadId,
      decision,
    };
  }

  private resolveTaskMode(
    decision: TaskAnalysisDecision,
  ): "implement" | "ask_clarification" | "decompose" | "human" | "analyze_only" {
    const configuredMode = this.config.taskMode ?? DEFAULT_TASK_MODE;
    if (configuredMode === "analyze_only") {
      return "analyze_only";
    }
    if (configuredMode === "implement") {
      return "implement";
    }
    if (configuredMode === "decompose") {
      return "decompose";
    }
    if (configuredMode === "human") {
      return "human";
    }

    const implementThreshold =
      this.config.confidenceImplementThreshold ??
      DEFAULT_CONFIDENCE_IMPLEMENT_THRESHOLD;
    const humanThreshold =
      this.config.confidenceHumanThreshold ?? DEFAULT_CONFIDENCE_HUMAN_THRESHOLD;
    if (decision.recommendedMode === "implement" && decision.confidence < humanThreshold) {
      return "human";
    }
    if (decision.recommendedMode === "implement" && decision.confidence < implementThreshold) {
      return decision.missingContext.length > 0 ? "ask_clarification" : "human";
    }

    return decision.recommendedMode;
  }

  private selectProfile(
    issue: TrackerIssue,
    decision: TaskAnalysisDecision | undefined,
  ): PromptProfile {
    const profile = selectPromptProfile(
      issue,
      decision,
      hasRepositoryPromptProfileOverrides(this.config),
    );
    if (decision?.promptProfileId && profile.id !== decision.promptProfileId) {
      this.logger.warn("Unknown prompt profile from analysis; using fallback profile.", {
        issueKey: issue.key,
        requestedProfile: decision.promptProfileId,
        selectedProfile: profile.id,
      });
    }
    return profile;
  }

  private repositoryName(): string {
    return "repositoryName" in this.config
      ? String(this.config.repositoryName)
      : "default";
  }

  private taskContext(issue: TrackerIssue): TaskTelemetryContext {
    return {
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
    };
  }

  private markStage(
    issue: TrackerIssue,
    stage: string,
    state: "processing" | "waiting" | "error" = "processing",
  ): void {
    this.telemetry.setWorkerState({
      workerId: this.config.workerId,
      state,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      stage,
    });
  }

  private async runCodexStage(
    issue: TrackerIssue,
    stage:
      | "analysis"
      | "implementation"
      | "decomposition"
      | "review_fix"
      | "self_review"
      | "task_intake_review",
    run: () => Promise<CodexExecution>,
  ): Promise<CodexExecution> {
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      type: `${stage}_started` as TaskEventType,
      status: "info",
      message: `Codex ${stage} started.`,
    });
    const startedAt = Date.now();
    const execution = await withAgentStage(stage, run);
    this.telemetry.recordCodexRun({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      stage,
      durationMs: Date.now() - startedAt,
      exitCode: execution.process.exitCode,
      timedOut: execution.process.timedOut,
    });
    return execution;
  }

  private recordValidationResults(issue: TrackerIssue, validation: ValidationResult): void {
    for (const gate of validation.gates) {
      this.telemetry.recordValidationGate({
        workerId: this.config.workerId,
        repositoryName: this.repositoryName(),
        issueKey: issue.key,
        gate: gate.id,
        status: gate.status,
        ...(gate.durationMs !== undefined ? { durationMs: gate.durationMs } : {}),
        ...(gate.status === "failed" ? { diagnostic: gate.diagnostic } : {}),
      });
    }
  }

  private async buildMemoryContext(input: {
    issue: TrackerIssue;
    taskType: TaskAnalysisDecision["taskType"];
    promptProfileId: string;
    expectedFiles: string[];
    extraTags?: string[];
  }): Promise<PromptContextBundle | undefined> {
    const memoryConfig = this.config.memory;
    if (!memoryConfig?.enabled || !this.memoryStore) {
      return undefined;
    }

    const repositoryName = this.repositoryName();
    const bundle = await buildPromptContextBundle({
      store: this.memoryStore,
      repositoryName,
      taskType: input.taskType,
      promptProfileId: input.promptProfileId,
      expectedFiles: input.expectedFiles,
      tags: [
        ...(input.issue.tags ?? []),
        ...(input.issue.components ?? []),
        ...(input.extraTags ?? []),
      ],
      contextBudgetChars: memoryConfig.maxContextChars,
      includeDraftRules: memoryConfig.includeDraftRules,
      similarFailureLimit: memoryConfig.similarFailureLimit,
    });

    this.logger.info("Memory prompt context prepared.", {
      issueKey: input.issue.key,
      repositoryName,
      knowledgeSectionIds: bundle.knowledgeSections.map((section) => section.id),
      promptRuleIds: bundle.promptRules.map((rule) => rule.id),
      similarFailureCount: bundle.similarFailures.length,
    });
    this.telemetry.incrementCounter("ai_developer_memory_operations_total", {
      repository: repositoryName,
      operation: "build_context",
      outcome: "success",
    });
    return bundle;
  }

  private async recordFailureMemory(input: {
    issue: TrackerIssue;
    failureKind: string;
    diagnostic: string;
    promptProfile?: PromptProfile;
    analysisDecision?: TaskAnalysisDecision;
  }): Promise<void> {
    if (!this.config.memory?.enabled || !this.memoryStore) {
      return;
    }

    let affectedFiles: string[] = [];
    try {
      affectedFiles = await this.git.getChangedFilesFromBase();
    } catch (error) {
      this.logger.warn("Unable to collect changed files for failure memory.", {
        issueKey: input.issue.key,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const entry: FailureMemoryEntry = {
      repositoryName: this.repositoryName(),
      issueKey: input.issue.key,
      taskType:
        input.analysisDecision?.taskType ??
        input.promptProfile?.taskType ??
        "unknown",
      promptProfileId:
        input.analysisDecision?.promptProfileId ??
        input.promptProfile?.id ??
        "general",
      failureKind: input.failureKind,
      diagnosticSummary:
        input.diagnostic.length > 4000
          ? `${input.diagnostic.slice(0, 4000)}\n[diagnostic truncated]`
          : input.diagnostic,
      affectedFiles,
      tags: [
        ...(input.issue.tags ?? []),
        ...(input.issue.components ?? []),
        ...(input.analysisDecision?.expectedSubsystems ?? []),
      ],
      createdAt: new Date().toISOString(),
    };

    try {
      await this.memoryStore.appendFailure(entry);
      this.telemetry.incrementCounter("ai_developer_memory_operations_total", {
        repository: entry.repositoryName,
        operation: "append_failure",
        outcome: "success",
      });
      this.logger.info("Failure memory appended.", {
        issueKey: input.issue.key,
        repositoryName: entry.repositoryName,
        failureKind: entry.failureKind,
      });
    } catch (error) {
      this.telemetry.incrementCounter("ai_developer_memory_operations_total", {
        repository: entry.repositoryName,
        operation: "append_failure",
        outcome: "failed",
      });
      this.logger.warn("Unable to append failure memory.", {
        issueKey: input.issue.key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runResumeOrInitial(
    issue: TrackerIssue,
    threadId: string | undefined,
    resumePrompt: string,
    fallbackPrompt: string,
    options: CodexRunOptions,
  ): Promise<CodexExecution> {
    if (!threadId) {
      return this.codex.runInitial(fallbackPrompt, undefined, options);
    }

    const execution = await this.codex.runResume(threadId, resumePrompt, undefined, options);
    if (execution.process.exitCode === 0 || execution.clarification) {
      return execution;
    }

    this.logger.warn("Codex resume failed, falling back to a fresh session.", {
      issueKey: issue.key,
      threadId,
      exitCode: execution.process.exitCode,
      stderr: execution.process.stderr,
    });
    return this.codex.runInitial(fallbackPrompt, undefined, options);
  }

  private async pauseForClarification(
    issue: TrackerIssue,
    clarification: ClarificationQuestion,
    threadId?: string,
  ): Promise<void> {
    this.markStage(issue, "clarification", "waiting");
    this.telemetry.incrementCounter("ai_developer_clarifications_total", {
      repository: this.repositoryName(),
      reason: "clarification",
    });
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      type: "clarification_requested",
      status: "warning",
      message: clarification.summary,
      details: {
        blockingReason: clarification.blockingReason,
        question: clarification.question,
      },
    });
    await this.tracker.addComment(
      issue.key,
      formatQuestionCommentWithThreadId(this.config.workerId, clarification, threadId),
    );
    await this.tracker.transition(issue.key, "waiting_for_answer");
    await this.tracker.addComment(
      issue.key,
      formatStatusComment(
        this.config.workerId,
        "waiting_for_answer",
        "Waiting for explicit /resume command after clarification.",
        "clarification",
      ),
    );
  }

  private async pauseForManualHold(
    issue: TrackerIssue,
    decision: TaskAnalysisDecision,
  ): Promise<void> {
    this.markStage(issue, "manual_hold", "waiting");
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      type: "manual_hold",
      status: "warning",
      message: decision.reasoning,
      details: {
        confidence: decision.confidence,
        taskType: decision.taskType,
        promptProfileId: decision.promptProfileId,
      },
    });
    await this.tracker.transition(issue.key, "waiting_for_answer");
    await this.tracker.addComment(
      issue.key,
      formatStatusComment(
        this.config.workerId,
        "waiting_for_answer",
        `Manual hold after analysis: ${decision.reasoning}`,
        "manual_hold",
      ),
    );
  }

  private async runDecomposition(
    issue: TrackerIssue,
    comments: CommentWithMetadata[],
    analysisDecision: TaskAnalysisDecision,
    threadId?: string,
    imageContext?: PreparedTrackerImageContext,
  ): Promise<CycleOutcome> {
    const codexOptions: CodexRunOptions = { imagePaths: imageContext?.imagePaths ?? [] };
    this.markStage(issue, "decomposition");
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      type: "decomposition_started",
      status: "info",
      message: "Task decomposition started.",
    });
    const existing = findLatestDecompositionMetadata(comments, issue.key);
    if (existing?.createdIssueKeys && existing.createdIssueKeys.length > 0) {
      this.logger.info("Skipping decomposition because created sub-issues already exist.", {
        issueKey: issue.key,
        createdIssueKeys: existing.createdIssueKeys,
      });
      await this.pauseForManualHold(issue, analysisDecision);
      return "processed";
    }

    const maxSubtasks =
      this.config.decompositionMaxSubtasks ?? DEFAULT_DECOMPOSITION_MAX_SUBTASKS;
    const defaultSubtaskTag =
      this.config.decompositionDefaultSubtaskTag ?? DEFAULT_DECOMPOSITION_SUBTASK_TAG;
    const titlePrefix =
      this.config.decompositionSubtaskTitlePrefix ??
      DEFAULT_DECOMPOSITION_TITLE_PREFIX;
    const prompt = buildDecompositionPrompt(
      issue,
      comments,
      {
        maxSubtasks,
        defaultSubtaskTag,
        titlePrefix,
      },
      analysisDecision,
      imageContext,
    );
    const execution = await this.runCodexStage(issue, "decomposition", () =>
      threadId
        ? this.codex.runResume(threadId, prompt, undefined, codexOptions)
        : this.codex.runInitial(prompt, undefined, codexOptions),
    );
    const plan = parseDecompositionPlan(execution.finalMessage, {
      parentIssueKey: issue.key,
      maxSubtasks,
    });
    if (!plan) {
      await this.tracker.addComment(
        issue.key,
        formatDecompositionComment(this.config.workerId, {
          parentIssueKey: issue.key,
          dryRun: true,
          summary: "Decomposition failed because Codex did not return a valid plan.",
          warnings: [execution.process.stderr.trim() || "Invalid AI_DECOMPOSITION output."],
        }),
      );
      await this.pauseForManualHold(issue, analysisDecision);
      this.terminalOutcomes.set(issue.key, {
        outcome: "waiting",
        message: "Decomposition failed and task is on manual hold.",
      });
      return "waiting";
    }

    const createIssues =
      this.config.decompositionCreateIssues ?? true;
    const dryRun = this.config.decompositionDryRun ?? false;
    if (dryRun || !createIssues) {
      await this.tracker.addComment(
        issue.key,
        formatDecompositionComment(this.config.workerId, {
          parentIssueKey: issue.key,
          dryRun: true,
          summary: plan.summary,
          plan,
        }),
      );
      await this.pauseForManualHold(issue, analysisDecision);
      this.telemetry.recordEvent({
        workerId: this.config.workerId,
        repositoryName: this.repositoryName(),
        issueKey: issue.key,
        type: "decomposition_completed",
        status: "info",
        message: "Decomposition dry run completed.",
      });
      return "processed";
    }

    if (!this.tracker.createIssue) {
      await this.tracker.addComment(
        issue.key,
        formatDecompositionComment(this.config.workerId, {
          parentIssueKey: issue.key,
          dryRun: true,
          summary:
            "Decomposition create mode is enabled, but the Tracker client does not support issue creation.",
          plan,
          warnings: ["Tracker createIssue API is unavailable."],
        }),
      );
      await this.pauseForManualHold(issue, analysisDecision);
      this.terminalOutcomes.set(issue.key, {
        outcome: "waiting",
        message: "Decomposition create API is unavailable.",
      });
      return "waiting";
    }

    const parentQueue = issue.queue ?? issue.key.split("-")[0];
    if (!parentQueue) {
      throw new PermanentTaskError(
        `Cannot decompose ${issue.key}: parent queue is missing.`,
      );
    }

    const temporaryIdToIssueKey = new Map<string, string>();
    const warnings: string[] = [];
    for (const subtask of plan.subtasks) {
      const queue = subtask.queue ?? parentQueue;
      const dependencyNotes = subtaskDependencyNotes(
        subtask,
        temporaryIdToIssueKey,
        plan.dependencies,
      );
      const created = await this.tracker.createIssue({
        queue,
        title: `${titlePrefix} ${subtask.title}`,
        description: formatSubtaskDescription(issue.key, subtask, {
          dependencyNotes,
        }),
        tags: [...new Set([...subtask.tags, defaultSubtaskTag])],
      });
      temporaryIdToIssueKey.set(subtask.temporaryId, created.key);

      if (this.tracker.linkIssue) {
        await this.tracker
          .linkIssue({
            sourceIssueKey: issue.key,
            targetIssueKey: created.key,
            linkType: this.config.trackerParentLinkType ?? DEFAULT_TRACKER_PARENT_LINK_TYPE,
          })
          .catch((error) => {
            warnings.push(
              `Unable to link ${created.key} to parent ${issue.key}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
      } else {
        warnings.push(`Parent link for ${created.key} was not created.`);
      }
    }

    for (const dependency of plan.dependencies) {
      const blockedIssueKey = temporaryIdToIssueKey.get(dependency.blockedTaskTemporaryId);
      const blockingIssueKey = temporaryIdToIssueKey.get(dependency.blockingTaskTemporaryId);
      if (!blockedIssueKey || !blockingIssueKey) {
        continue;
      }

      if (!this.tracker.linkIssue) {
        warnings.push(
          `Dependency link not created: ${blockedIssueKey} is blocked by ${blockingIssueKey}.`,
        );
        continue;
      }

      await this.tracker
        .linkIssue({
          sourceIssueKey: blockedIssueKey,
          targetIssueKey: blockingIssueKey,
          linkType:
            this.config.trackerBlockedByLinkType ?? DEFAULT_TRACKER_BLOCKED_BY_LINK_TYPE,
        })
        .catch((error) => {
          warnings.push(
            `Unable to link dependency ${blockedIssueKey} -> ${blockingIssueKey}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    }

    const createdIssueKeys = [...temporaryIdToIssueKey.values()];
    await this.tracker.addComment(
      issue.key,
      formatDecompositionComment(this.config.workerId, {
        parentIssueKey: issue.key,
        createdIssueKeys,
        dryRun: false,
        summary: plan.summary,
        plan,
        warnings,
      }),
    );
    await this.pauseForManualHold(issue, analysisDecision);
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      type: "decomposition_completed",
      status: warnings.length > 0 ? "warning" : "info",
      message: `Created ${createdIssueKeys.length} decomposed issues.`,
      details: { createdIssueKeys, warnings },
    });
    return "processed";
  }

  private async runSelfReviewGate(input: {
    qaSession: QaSession;
    issue: TrackerIssue;
    validation: ValidationResult;
    implementationSummary?: string;
    activeThreadId?: string;
    promptProfile: PromptProfile;
    analysisDecision?: TaskAnalysisDecision;
    imageContext: PreparedTrackerImageContext;
    codexOptions: CodexRunOptions;
  }): Promise<SelfReviewGateOutcome> {
    if (!this.config.codexSelfReviewEnabled) {
      return {
        outcome: "ready",
        validation: input.validation,
        implementationSummary: input.implementationSummary,
        activeThreadId: input.activeThreadId,
      };
    }

    let validation = input.validation;
    let implementationSummary = input.implementationSummary;
    let activeThreadId = input.activeThreadId;
    let attempt = 0;

    while (true) {
      this.markStage(input.issue, "self_review");
      const reviewExecution = await this.runCodexStage(input.issue, "self_review", () =>
        this.codex.runReview(
          buildSelfReviewPrompt({
            issue: input.issue,
            baseBranch: this.config.baseBranch,
            validation,
            implementationSummary,
          }),
          undefined,
          {
            baseBranch: this.config.baseBranch,
            title: `[AI] ${input.issue.key} implementation`,
            outputSchema: SELF_REVIEW_OUTPUT_SCHEMA,
          },
        ),
      );

      const review = parseSelfReviewResult(reviewExecution.finalMessage);
      if (!review) {
        throw new PermanentTaskError(
          [
            "Codex self-review did not return a valid AI_SELF_REVIEW result.",
            reviewExecution.finalMessage?.trim()
              ? `Final message:\n${reviewExecution.finalMessage.trim()}`
              : "Final message was empty.",
          ].join("\n\n"),
        );
      }

      this.telemetry.recordEvent({
        workerId: this.config.workerId,
        repositoryName: this.repositoryName(),
        issueKey: input.issue.key,
        type: "self_review_completed",
        status: review.passed ? "info" : "warning",
        message: review.summary,
        details: {
          passed: review.passed,
          findings: review.findings,
        },
      });

      if (review.passed) {
        return { outcome: "ready", validation, implementationSummary, activeThreadId };
      }

      const diagnostic = formatSelfReviewDiagnostic(review);
      if (attempt >= this.config.codexSelfReviewMaxFixAttempts) {
        await this.recordFailureMemory({
          issue: input.issue,
          failureKind: "self_review_exhausted",
          diagnostic,
          promptProfile: input.promptProfile,
          analysisDecision: input.analysisDecision,
        });
        throw new PermanentTaskError(diagnostic);
      }

      attempt += 1;
      this.logger.warn("Codex self-review failed, asking Codex to apply a fix.", {
        issueKey: input.issue.key,
        attempt,
        maxAttempts: this.config.codexSelfReviewMaxFixAttempts,
      });

      const fixExecution = await this.runCodexStage(input.issue, "implementation", () =>
        activeThreadId
          ? this.codex.runResume(
              activeThreadId,
              buildFixPrompt(
                input.issue,
                diagnostic,
                input.promptProfile,
                input.analysisDecision,
                input.imageContext,
              ),
              undefined,
              input.codexOptions,
            )
          : this.codex.runFix(
              buildFixPrompt(
                input.issue,
                diagnostic,
                input.promptProfile,
                input.analysisDecision,
                input.imageContext,
              ),
              undefined,
              input.codexOptions,
            ),
      );

      activeThreadId = fixExecution.threadId ?? activeThreadId;
      implementationSummary = fixExecution.finalMessage?.trim() ?? implementationSummary;
      if (fixExecution.clarification) {
        await this.pauseForClarification(
          input.issue,
          fixExecution.clarification,
          activeThreadId,
        );
        this.terminalOutcomes.set(input.issue.key, {
          outcome: "waiting",
          message: "Codex self-review fix is waiting for clarification.",
        });
        return { outcome: "waiting" };
      }

      this.markStage(input.issue, "validation");
      validation = await this.validateRepositoryState(input.issue, input.qaSession);
      if (!isValidationSuccessful(validation)) {
        await this.recordFailureMemory({
          issue: input.issue,
          failureKind: "self_review_fix_validation_failed",
          diagnostic: validation.diagnostic,
          promptProfile: input.promptProfile,
          analysisDecision: input.analysisDecision,
        });
        throw new PermanentTaskError(validation.diagnostic);
      }
    }
  }

  private async validateRepositoryState(issue: TrackerIssue, qaSession: QaSession): Promise<ValidationResult> {
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      type: "validation_started",
      status: "info",
      message: "Validation started.",
    });
    const changed = (await this.git.hasChanges()) || (await this.git.hasDiffFromBase());
    if (!changed) {
      return {
        changed: false,
        testsPassed: false,
        lintPassed: false,
        gates: [],
        diagnostic: "No repository changes detected.",
      };
    }

    const gates = await runQualityGates(this.config, {
      codex: this.codex, task: issue, qaSession,
      cwd: this.config.repoPath,
      logger: this.logger,
    });
    this.recordValidationResults(issue, {
      changed: true,
      testsPassed: qualityGateStatus(gates, "tests") === "passed",
      lintPassed: qualityGateStatus(gates, "lint") === "passed",
      gates,
      diagnostic: formatQualityGateDiagnostics(gates),
    });

    return {
      changed: true,
      testsPassed: qualityGateStatus(gates, "tests") === "passed",
      lintPassed: qualityGateStatus(gates, "lint") === "passed",
      gates,
      diagnostic: formatQualityGateDiagnostics(gates),
    };
  }

  private formatValidationSummary(validation: ValidationResult): string {
    return [
      validation.changed ? "- Repository changes: detected" : "- Repository changes: none",
      formatQualityGateSummary(validation.gates),
      validation.diagnostic ? `\nDiagnostic:\n${validation.diagnostic}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private async pushReviewed(issue: TrackerIssue, branch: string, memory?: EngineeringMemory) {
    await reviewAndPush({
      memory,
      config: this.config, git: this.git, codex: this.codex, issue, branch,
      record: (_report, message) => this.tracker.addComment(issue.key, message),
    });
  }

  private async publish(
    issue: TrackerIssue,
    branch: string,
    existingMr: MergeRequestInfo | null,
    validation: ValidationResult,
    implementationSummary?: string,
    memory?: EngineeringMemory,
  ): Promise<void> {
    this.telemetry.recordEvent({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      branch,
      type: "publish_started",
      status: "info",
      message: "Publishing task result.",
    });
    if (await this.git.hasChanges()) {
      const changedFiles = await this.git.getChangedFilesFromBase();
      await this.git.commit(
        buildCommitMessage({
          issue,
          changedFiles,
          summary: implementationSummary,
        }),
      );
    }

    await this.pushReviewed(issue, branch, memory);
    const changedFiles = await this.git.getChangedFilesFromBase();

    let mergeRequest = existingMr ?? (await this.gitlab.findOpenMergeRequestByBranch(branch));
    let mergeRequestOutcome: "created" | "reused" = mergeRequest ? "reused" : "created";
    if (!mergeRequest) {
      mergeRequest = await this.gitlab.createMergeRequest({
        sourceBranch: branch,
        targetBranch: this.config.baseBranch,
        title: `[AI] ${issue.key} implementation`,
        description: buildMergeRequestDescription({
          issue,
          sourceBranch: branch,
          targetBranch: this.config.baseBranch,
          changedFiles,
          validationSummary: this.formatValidationSummary(validation),
          validationNotes: collectQualityGateNotes(validation.gates),
          workerId: this.config.workerId,
          codexSummary: implementationSummary,
        }),
      });
    }

    await this.finalizeSuccess(issue, branch, mergeRequest, mergeRequestOutcome);
  }

  private async finalizeSuccess(
    issue: TrackerIssue,
    branch: string,
    mergeRequest: MergeRequestInfo,
    mergeRequestOutcome: "created" | "reused" = "reused",
  ): Promise<void> {
    await this.tracker.addComment(
      issue.key,
      formatMergeRequestComment(
        this.config.workerId,
        mergeRequest.url,
        branch,
        mergeRequest.iid,
      ),
    );
    await this.tracker.transition(issue.key, "review");
    await this.tracker.addComment(
      issue.key,
      formatStatusComment(
        this.config.workerId,
        "review",
        `Merge Request ready: ${mergeRequest.url}`,
      ),
    );
    this.telemetry.recordMergeRequest({
      workerId: this.config.workerId,
      repositoryName: this.repositoryName(),
      issueKey: issue.key,
      branch,
      mergeRequestUrl: mergeRequest.url,
      mergeRequestIid: mergeRequest.iid,
      outcome: mergeRequestOutcome,
    });
    this.terminalOutcomes.set(issue.key, {
      outcome: "success",
      message: "Merge request is ready.",
      branch,
      mergeRequestUrl: mergeRequest.url,
      mergeRequestIid: mergeRequest.iid,
    });
  }

  private async finalizeFailure(issue: TrackerIssue, diagnostic: string): Promise<void> {
    await this.tracker.addComment(
      issue.key,
      `Automation failed for ${issue.key}.\n\n${diagnostic}`,
    );
    try {
      await this.tracker.transition(issue.key, "failed");
      await this.tracker.addComment(
        issue.key,
        formatStatusComment(this.config.workerId, "failed", diagnostic),
      );
      this.terminalOutcomes.set(issue.key, {
        outcome: "failed",
        message: diagnostic,
      });
    } catch (error) {
      this.logger.warn("Failed to move issue into failed state. Falling back to waiting state.", {
        issueKey: issue.key,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.tracker.transition(issue.key, "waiting_for_answer");
      await this.tracker.addComment(
        issue.key,
        formatStatusComment(
          this.config.workerId,
          "waiting_for_answer",
          "Waiting for manual intervention after automation failure.",
          "failure_recovery",
        ),
      );
      this.terminalOutcomes.set(issue.key, {
        outcome: "waiting",
        message: "Task is waiting for manual intervention after automation failure.",
      });
    }
  }
}
