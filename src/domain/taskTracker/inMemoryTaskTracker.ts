import {
  assertAppendableEvent, assertRevisionEditable, prepareReviewAction, prepareTaskCompletion, QUALITY_EVENT_SOURCES,
  type ReviewAction,
} from "./quality.js";
import { latestUnambiguousQuestion } from "./clarification.js";
import { randomUUID } from "node:crypto";

import { buildAgentTaskContext } from "./agentContext.js";
import {
  buildProposalDuplicateSignature,
  createPolicyEvaluationRecord,
  evaluateProposalPolicy,
  evidenceRefsToArtifactInputs,
  hasOverlappingEvidence,
  isTerminalProposalTaskStatus,
  normalizeAutonomyPolicyConfig,
  normalizeProposalTitle,
  repositoryPolicyFor,
  shouldIgnoreProjectManagerProposalEvidenceOverlap,
} from "./autonomyPolicy.js";
import {
  FIELD_OWNERSHIP_RULES,
  assertOwnerCanUpdateFieldGroup,
} from "./fieldOwnership.js";
import {
  DuplicateExternalRefError,
  DuplicateTaskProposalError,
  LeaseExpiredError,
  LeaseNotFoundError,
  LeaseOwnershipError,
  ProposalPolicyError,
  TaskProposalStateError,
  TaskNotFoundError,
  TaskReadinessError,
  TaskWriteConflictError,
} from "./errors.js";
import {
  activeBlockingDependenciesForTask,
  compareTasksForClaim,
  isLeaseActiveAt,
  repositoryLeaseKeyForTask,
  taskLeaseKeyForTask,
  taskMatchesRepositoryProfile,
  taskMatchesTarget,
} from "./queueEligibility.js";
import { assertRecoveryConfirmation, isExecutionInProgress } from "./recovery.js";
import { assertValidTaskStatusTransition } from "./status.js";
import { redactSecrets } from "../../observability/redaction.js";
import type {
  AgentTaskContext,
  AgentRun,
  AgentRunInput,
  ApproveProposalInput,
  ArtifactRef,
  ArtifactRefInput,
  ClaimedTask,
  ClarificationQuestionInput,
  ClarificationQuestionRecord,
  ClaimReviewTaskInput,
  ClaimTaskInput,
  CommentInput,
  CreateTaskInput,
  DecompositionDecisionRecord,
  ExternalTaskFieldUpdateInput,
  HumanAnswerInput,
  HumanAnswerRecord,
  LeaseHeartbeatInput,
  LinkTaskDependencyInput,
  ListTasksInput,
  RepositoryTaskSummary,
  MemoryContextRecordInput,
  MemoryContextRef,
  MergeRequestRecord,
  MergeRequestRecordInput,
  PremergeDecisionInput,
  ProposalCleanupInput,
  ProposalCleanupResult,
  ProposalPolicyDecision,
  ProposalPolicyEvaluation,
  ProposeTaskInput,
  QualityGateRun,
  QualityTask,
  RequestReworkInput,
  RejectProposalInput,
  ReleaseLeaseInput,
  RecoverAbandonedTaskInput,
  ReviewMetadataRecord,
  ReviewMetadataRecordInput,
  TaskActor,
  TaskDecision,
  TaskDecisionInput,
  TaskDependency,
  TaskDependencyInput,
  TaskEvent,
  TaskEventInput,
  TaskExternalRef,
  TaskExternalRefInput,
  TaskFieldOwner,
  TaskFieldOwnership,
  TaskPlan,
  TaskLeaseRecord,
  TaskProposalRecord,
  TaskRecord,
  TaskRevision,
  TaskRevisionInput,
  TaskStatus,
  TaskStatusChangeInput,
  TaskStep,
  TaskStepRecordInput,
  TaskTrackerClient,
  ValidationRecordInput,
} from "./types.js";
import type {
  AutonomyPolicyConfig,
  DecompositionPlan,
  SubtaskDraft,
  TaskAnalysisDecision,
} from "../../models/types.js";

export interface InMemoryTaskTrackerOptions {
  now?: () => Date;
  autonomyPolicy?: Partial<AutonomyPolicyConfig>;
  redactionEnabled?: boolean;
  redactMaxChars?: number;
}

const REQUIRED_EXECUTION_FIELDS = [
  "repositoryName",
  "repoPathKey",
  "baseBranch",
  "queue",
] as const;

type RequiredExecutionField = (typeof REQUIRED_EXECUTION_FIELDS)[number];

const clone = <T>(value: T): T => structuredClone(value);

const eventRegistrationKey = (input: TaskEventInput): string | undefined => {
  const value = input.payload?.registrationKey;
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

const normalizeStringArray = (values: readonly string[] | undefined): string[] =>
  [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))];

const externalRefKey = (provider: string, externalKey: string): string =>
  `${provider.trim().toLowerCase()}:${externalKey.trim().toLowerCase()}`;

const isApprovedForExecution = (task: TaskRecord): boolean =>
  !task.proposal ||
  task.proposal.supervisorStatus === "approved" ||
  task.proposal.supervisorStatus === "auto_approved";

const hasOwn = <T extends object, K extends PropertyKey>(
  value: T,
  key: K,
): value is T & Record<K, unknown> => Object.prototype.hasOwnProperty.call(value, key);

const requireRevisionOwner = (owner: TaskFieldOwner): "human" | "external_source" => {
  assertOwnerCanUpdateFieldGroup(owner, "human_input");
  return owner === "external_source" ? "external_source" : "human";
};

const missingExecutionFields = (
  input: Pick<
    TaskRecord | CreateTaskInput,
    "repositoryName" | "repoPathKey" | "baseBranch" | "queue"
  >,
): string[] =>
  REQUIRED_EXECUTION_FIELDS.filter((field) => {
    const value = input[field as RequiredExecutionField];
    return typeof value !== "string" || value.trim() === "";
  });

const assertReadyFields = (
  input: Pick<
    TaskRecord | CreateTaskInput,
    "repositoryName" | "repoPathKey" | "baseBranch" | "queue"
  >,
): void => {
  const missing = missingExecutionFields(input);
  if (missing.length > 0) {
    throw new TaskReadinessError(missing);
  }
};

const initialStatusFor = (input: CreateTaskInput): TaskStatus =>
  missingExecutionFields(input).length === 0 ? "new" : "triage";

const createFieldOwnership = (
  owner: "human" | "external_source",
  createdAt: string,
): TaskFieldOwnership[] =>
  FIELD_OWNERSHIP_RULES.map((rule) => ({
    group: rule.group,
    owner: rule.group === "human_input" ? owner : rule.owner,
    fields: [...rule.owns],
    updatedAt: createdAt,
  }));

const createImplicitPlan = (taskId: string, createdAt: string): TaskPlan => ({
  id: `plan_${randomUUID()}`,
  taskId,
  status: "active",
  schemaVersion: 1,
  steps: [],
  createdAt,
  updatedAt: createdAt,
});

const createExternalRefs = (
  taskId: string,
  refs: readonly TaskExternalRefInput[],
  createdAt: string,
): TaskExternalRef[] =>
  refs.map((ref) => ({
    id: `xref_${randomUUID()}`,
    taskId,
    provider: ref.provider,
    externalKey: ref.externalKey,
    ...(ref.externalUrl ? { externalUrl: ref.externalUrl } : {}),
    ...(ref.businessStatus ? { businessStatus: ref.businessStatus } : {}),
    ...(ref.lastSeenAt ? { lastSeenAt: ref.lastSeenAt } : {}),
    createdAt,
  }));

const createInitialRevision = (
  task: Pick<
    TaskRecord,
    | "id"
    | "title"
    | "description"
    | "humanSummary"
    | "acceptanceCriteria"
    | "constraints"
    | "riskFactors"
    | "missingContext"
  >,
  owner: "human" | "external_source",
  author: TaskActor,
  createdAt: string,
  input: Pick<CreateTaskInput, "externalSnapshot" | "externalRevisionId">,
): TaskRevision => ({
  id: `rev_${randomUUID()}`,
  taskId: task.id,
  revisionNumber: 1,
  owner,
  author,
  title: task.title,
  description: task.description,
  ...(task.humanSummary ? { humanSummary: task.humanSummary } : {}),
  acceptanceCriteria: [...task.acceptanceCriteria],
  constraints: [...task.constraints],
  riskFactors: [...task.riskFactors],
  missingContext: [...task.missingContext],
  ...(input.externalSnapshot ? { externalSnapshot: clone(input.externalSnapshot) } : {}),
  ...(input.externalRevisionId ? { externalRevisionId: input.externalRevisionId } : {}),
  createdAt,
});

export class InMemoryTaskTrackerClient implements TaskTrackerClient {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly externalRefIndex = new Map<string, string>();
  private readonly leases = new Map<string, TaskLeaseRecord>();
  private readonly claimIdempotency = new Map<string, ClaimedTask | null>();
  private readonly heartbeatIdempotency = new Map<string, TaskLeaseRecord>();
  private readonly releaseIdempotency = new Set<string>();
  private readonly proposalIdempotency = new Map<string, TaskRecord>();
  private readonly proposalApprovalIdempotency = new Set<string>();
  private readonly proposalRejectionIdempotency = new Set<string>();
  private readonly now: () => Date;
  private readonly autonomyPolicy: AutonomyPolicyConfig;
  private readonly redactionEnabled: boolean;
  private readonly redactMaxChars: number;

  constructor(options: InMemoryTaskTrackerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.autonomyPolicy = normalizeAutonomyPolicyConfig(options.autonomyPolicy);
    this.redactionEnabled = options.redactionEnabled ?? true;
    this.redactMaxChars = options.redactMaxChars ?? 4000;
  }

  async getRepositoryTaskSummary(repositoryName: string, waitingLimit: number, since?: Date): Promise<RepositoryTaskSummary> {
    const statusCounts: Record<string, number> = {};
    const waiting: TaskRecord[] = [];
    const activity = { created: 0, completed: 0 };
    for (const task of this.tasks.values()) {
      if (task.repositoryName !== repositoryName) continue;
      statusCounts[task.status] = (statusCounts[task.status] ?? 0) + 1;
      if (task.status === "awaiting_human") waiting.push(task);
      if (since) {
        if (Date.parse(task.createdAt) >= since.getTime()) activity.created++;
        if (task.events.some((event) => event.kind === "task_status_changed" &&
          event.payload?.to === "done" && Date.parse(event.createdAt) >= since.getTime())) {
          activity.completed++;
        }
      }
    }
    waiting.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
    return { statusCounts, ...(since ? { activity } : {}), oldestWaitingIds: waiting.slice(0, waitingLimit).map((task) => task.id) };
  }

  async listTasks(input: ListTasksInput = {}): Promise<TaskRecord[]> {
    const now = this.now();
    const activeLeases = [...this.leases.values()].filter((lease) =>
      isLeaseActiveAt(lease, now),
    );
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const statuses = input.statuses ? new Set(input.statuses) : undefined;
    const searchText = input.search?.text.toLowerCase();
    const matchedRepositories = new Set(input.search?.repositoryNames);
    const tasks = [...this.tasks.values()]
      .filter((task) => {
        if (statuses && !statuses.has(task.status)) {
          return false;
        }
        if (input.repositoryName && task.repositoryName !== input.repositoryName) {
          return false;
        }
        if (searchText && ![task.id, task.title, task.repositoryName].some(
          (value) => value?.toLowerCase().includes(searchText),
        ) && !matchedRepositories.has(task.repositoryName ?? "")) {
          return false;
        }
        if (input.proposal && (!task.proposal || (
          input.proposal.supervisorStatus && input.proposal.supervisorStatus !== task.proposal.supervisorStatus
        ))) {
          return false;
        }
        if (input.after && (task.updatedAt > input.after.updatedAt ||
          (task.updatedAt === input.after.updatedAt && task.id <= input.after.id))) {
          return false;
        }
        if (input.queue && task.queue !== input.queue) {
          return false;
        }
        if (input.priority && task.priority !== input.priority) {
          return false;
        }
        if (input.tag && !task.tags.includes(input.tag)) {
          return false;
        }
        if (
          input.workerId &&
          !activeLeases.some(
            (lease) => lease.taskId === task.id && lease.workerId === input.workerId,
          )
        ) {
          return false;
        }
        return true;
      })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) ||
        (left.id < right.id ? -1 : Number(left.id > right.id)))
      .slice(0, limit);

    return clone(tasks);
  }

  async listActiveLeases(): Promise<TaskLeaseRecord[]> {
    const now = this.now();
    return clone(
      [...this.leases.values()]
        .filter((lease) => isLeaseActiveAt(lease, now))
        .sort((left, right) => left.expiresAt.localeCompare(right.expiresAt)),
    );
  }

  async createTask(input: CreateTaskInput): Promise<TaskRecord> {
    const createdAt = input.createdAt ?? this.nowIso();
    const taskId = input.id ?? `task_${randomUUID()}`;
    const revisionOwner = requireRevisionOwner(input.createdBy.owner);
    const requestedStatus = input.status ?? initialStatusFor(input);

    if (this.tasks.has(taskId)) {
      throw new Error(`Task ${taskId} already exists.`);
    }
    if (!["new", "triage", "ready"].includes(requestedStatus)) {
      throw new Error(`Task cannot be created directly in ${requestedStatus} status.`);
    }
    if (requestedStatus === "ready") {
      assertReadyFields(input);
    }

    this.assertExternalRefsAvailable(input.externalRefs ?? []);

    const source =
      input.source ??
      (input.externalRefs?.[0]
        ? {
            kind: "external" as const,
            provider: input.externalRefs[0].provider,
            externalKey: input.externalRefs[0].externalKey,
          }
        : { kind: "native" as const });

    const task: TaskRecord = {
      id: taskId,
      title: input.title,
      description: input.description,
      ...(input.humanSummary ? { humanSummary: input.humanSummary } : {}),
      source,
      createdBy: clone(input.createdBy),
      ...(input.repositoryName ? { repositoryName: input.repositoryName } : {}),
      ...(input.repoPathKey ? { repoPathKey: input.repoPathKey } : {}),
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      ...(input.queue ? { queue: input.queue } : {}),
      tags: normalizeStringArray(input.tags),
      components: normalizeStringArray(input.components),
      ...(input.priority ? { priority: input.priority } : {}),
      ...(input.deadline ? { deadline: input.deadline } : {}),
      status: requestedStatus,
      ...(input.businessStatus ? { businessStatus: input.businessStatus } : {}),
      taskType: input.taskType ?? "unknown",
      ...(input.promptProfileId ? { promptProfileId: input.promptProfileId } : {}),
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      acceptanceCriteria: normalizeStringArray(input.acceptanceCriteria),
      constraints: normalizeStringArray(input.constraints),
      riskFactors: normalizeStringArray(input.riskFactors),
      missingContext: normalizeStringArray(input.missingContext),
      externalRefs: createExternalRefs(taskId, input.externalRefs ?? [], createdAt),
      fieldOwners: createFieldOwnership(revisionOwner, createdAt),
      revisions: [],
      events: [],
      comments: [],
      decisions: [],
      plans: [createImplicitPlan(taskId, createdAt)],
      dependencies: [],
      artifacts: [],
      agentRuns: [],
      qualityGateRuns: [],
      mergeRequests: [],
      clarificationQuestions: [],
      humanAnswers: [],
      decompositionDecisions: [],
      reviewMetadata: [],
      memoryContextRefs: [],
      createdAt,
      updatedAt: createdAt,
      ...(input.lastSyncedAt ? { lastSyncedAt: input.lastSyncedAt } : {}),
    };

    task.revisions.push(
      createInitialRevision(task, revisionOwner, input.createdBy, createdAt, input),
    );
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "task_created",
      source: input.createdBy.owner,
      actor: clone(input.createdBy),
      message: `Task created in ${requestedStatus} status.`,
      createdAt,
    });

    for (const ref of task.externalRefs) {
      this.externalRefIndex.set(externalRefKey(ref.provider, ref.externalKey), task.id);
    }
    this.tasks.set(task.id, task);

    return clone(task);
  }

  async proposeTask(input: ProposeTaskInput): Promise<TaskRecord> {
    if (input.source !== "ai_proposal") {
      throw new Error("proposeTask only accepts source=ai_proposal.");
    }
    if (input.idempotencyKey && this.proposalIdempotency.has(input.idempotencyKey)) {
      return clone(this.proposalIdempotency.get(input.idempotencyKey) as TaskRecord);
    }

    const duplicateSignature = buildProposalDuplicateSignature(input);
    const duplicate = this.findDuplicateProposal(input, duplicateSignature);
    if (duplicate) {
      throw new DuplicateTaskProposalError(duplicate.id, duplicateSignature);
    }

    const policy = evaluateProposalPolicy(
      input,
      this.autonomyPolicy,
      this.countProposalWindows(input.repositoryName, this.now()),
    );
    if (policy.decision === "blocked") {
      throw new ProposalPolicyError(policy.decision, policy.reason);
    }

    const createdAt = this.nowIso();
    const status: TaskStatus = policy.autoApproved ? "ready" : "triage";
    const task = await this.createTask({
      title: input.title,
      description: input.description,
      source: {
        kind: "ai_proposal",
        provider: "ai_proposal",
        ...(input.idempotencyKey ? { externalKey: input.idempotencyKey } : {}),
      },
      createdBy: { owner: "external_source", id: `ai:${input.proposedBy}` },
      repositoryName: input.repositoryName,
      repoPathKey: input.repoPathKey ?? input.repositoryName,
      baseBranch: input.baseBranch ?? "main",
      queue: input.queue ?? "AI_PROPOSALS",
      tags: normalizeStringArray(["ai_proposal", ...(input.tags ?? [])]),
      components: normalizeStringArray(input.components),
      ...(input.priority ? { priority: input.priority } : {}),
      status,
      taskType: input.taskType ?? "unknown",
      ...(input.promptProfileId ? { promptProfileId: input.promptProfileId } : {}),
      acceptanceCriteria: input.suggestedAcceptanceCriteria,
      riskFactors: input.riskFactors ?? [],
      externalRefs: input.idempotencyKey
        ? [{ provider: "ai_proposal", externalKey: input.idempotencyKey }]
        : [],
      createdAt,
    });

    const stored = this.requireTask(task.id);
    const artifacts = this.createArtifactRefs(
      stored,
      evidenceRefsToArtifactInputs(input.evidenceRefs),
      createdAt,
    );
    const policyEvaluation = createPolicyEvaluationRecord({
      taskId: stored.id,
      decision: policy.decision,
      policy: policy.approvalPolicy,
      allowed: policy.allowed,
      autoApproved: policy.autoApproved,
      reason: policy.reason,
      autonomyLevel: input.autonomyLevel,
      evidenceRefs: input.evidenceRefs,
      createdAt,
    });
    stored.proposal = {
      taskId: stored.id,
      source: "ai_proposal",
      proposedBy: input.proposedBy,
      proposalReason: input.proposalReason,
      evidenceRefs: input.evidenceRefs.map(clone),
      suggestedAcceptanceCriteria: normalizeStringArray(
        input.suggestedAcceptanceCriteria,
      ),
      supervisorStatus: policy.supervisorStatus,
      approvalPolicy: policy.approvalPolicy,
      autonomyLevel: input.autonomyLevel,
      duplicateSignature,
      ...(input.expectedBlastRadius
        ? { expectedBlastRadius: input.expectedBlastRadius }
        : {}),
      cleanup: this.proposalCleanupMetadata(createdAt, policy.supervisorStatus),
      policyEvaluation,
      policyEvaluations: [policyEvaluation],
      ...(policy.supervisorStatus === "auto_approved"
        ? {
            approvedBy: { owner: "policy_admin", id: "autonomy-policy" },
            approvedAt: createdAt,
          }
        : {}),
      createdAt,
      updatedAt: createdAt,
    };
    this.recordProposalPolicyAudit(
      stored,
      policyEvaluation,
      policy.supervisorStatus === "auto_approved"
        ? "Proposal auto-approved by policy."
        : "AI task proposal created.",
      createdAt,
    );
    stored.events.push({
      id: `evt_${randomUUID()}`,
      taskId: stored.id,
      kind:
        policy.supervisorStatus === "auto_approved"
          ? "task_proposal_auto_approved"
          : "task_proposal_created",
      source: "policy_admin",
      message: policy.reason,
      payload: {
        proposedBy: input.proposedBy,
        proposalReason: input.proposalReason,
        artifactIds: artifacts.map((artifact) => artifact.id),
      },
      createdAt,
    });
    stored.updatedAt = createdAt;

    const result = clone(stored);
    if (input.idempotencyKey) {
      this.proposalIdempotency.set(input.idempotencyKey, result);
    }
    return clone(result);
  }

  async approveProposal(
    taskId: string,
    input: ApproveProposalInput,
  ): Promise<void> {
    const idempotencyKey = input.idempotencyKey
      ? `${taskId}:${input.idempotencyKey}`
      : undefined;
    if (idempotencyKey && this.proposalApprovalIdempotency.has(idempotencyKey)) {
      return;
    }

    const task = this.requireTask(taskId);
    const revision = task.revisions.at(-1)?.revisionNumber ?? 0;
    if (input.expectedRevisionNumber !== undefined && input.expectedRevisionNumber !== revision) {
      throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, revision);
    }
    const proposal = this.requireProposal(task);
    if (proposal.supervisorStatus === "approved") {
      if (idempotencyKey) {
        this.proposalApprovalIdempotency.add(idempotencyKey);
      }
      return;
    }
    if (proposal.supervisorStatus !== "proposed") {
      throw new TaskProposalStateError(
        taskId,
        `expected proposed status, got ${proposal.supervisorStatus}.`,
      );
    }

    assertReadyFields(task);
    const createdAt = this.nowIso();
    const previousStatus = task.status;
    assertValidTaskStatusTransition(previousStatus, "ready");
    task.status = "ready";
    task.updatedAt = createdAt;
    proposal.supervisorStatus = "approved";
    proposal.approvedBy = clone(input.actor);
    proposal.approvedAt = createdAt;
    proposal.updatedAt = createdAt;

    const evaluation = this.appendProposalPolicyEvaluation(task, {
      decision: "approved",
      actor: input.actor,
      reason: input.reason ?? "Proposal approved by supervisor.",
      createdAt,
    });
    this.recordProposalPolicyAudit(task, evaluation, "Proposal approved.", createdAt);
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "task_proposal_approved",
      source: input.actor.owner,
      actor: clone(input.actor),
      message: input.reason ?? "Proposal approved by supervisor.",
      createdAt,
    });
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "task_status_changed",
      source: input.actor.owner,
      actor: clone(input.actor),
      message: input.reason ?? "Approved proposal moved to executable queue.",
      payload: { from: previousStatus, to: "ready" },
      createdAt,
    });

    if (idempotencyKey) {
      this.proposalApprovalIdempotency.add(idempotencyKey);
    }
  }

  async rejectProposal(
    taskId: string,
    input: RejectProposalInput,
  ): Promise<void> {
    const idempotencyKey = input.idempotencyKey
      ? `${taskId}:${input.idempotencyKey}`
      : undefined;
    if (idempotencyKey && this.proposalRejectionIdempotency.has(idempotencyKey)) {
      return;
    }

    const task = this.requireTask(taskId);
    const revision = task.revisions.at(-1)?.revisionNumber ?? 0;
    if (input.expectedRevisionNumber !== undefined && input.expectedRevisionNumber !== revision) {
      throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, revision);
    }
    const proposal = this.requireProposal(task);
    if (proposal.supervisorStatus === "rejected") {
      if (idempotencyKey) {
        this.proposalRejectionIdempotency.add(idempotencyKey);
      }
      return;
    }
    if (proposal.supervisorStatus !== "proposed") {
      throw new TaskProposalStateError(
        taskId,
        `expected proposed status, got ${proposal.supervisorStatus}.`,
      );
    }

    const createdAt = this.nowIso();
    const previousStatus = task.status;
    assertValidTaskStatusTransition(previousStatus, "cancelled");
    task.status = "cancelled";
    task.updatedAt = createdAt;
    proposal.supervisorStatus = "rejected";
    proposal.rejectedBy = clone(input.actor);
    proposal.rejectedAt = createdAt;
    proposal.rejectionReason = input.reason;
    proposal.cleanup = this.proposalCleanupMetadata(createdAt, "rejected");
    proposal.updatedAt = createdAt;

    const evaluation = this.appendProposalPolicyEvaluation(task, {
      decision: "rejected",
      actor: input.actor,
      reason: input.reason,
      createdAt,
    });
    this.recordProposalPolicyAudit(task, evaluation, "Proposal rejected.", createdAt);
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "task_proposal_rejected",
      source: input.actor.owner,
      actor: clone(input.actor),
      message: input.reason,
      createdAt,
    });
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "task_status_changed",
      source: input.actor.owner,
      actor: clone(input.actor),
      message: input.reason,
      payload: { from: previousStatus, to: "cancelled" },
      createdAt,
    });

    if (idempotencyKey) {
      this.proposalRejectionIdempotency.add(idempotencyKey);
    }
  }

  async cleanupProposals(
    input: ProposalCleanupInput = {},
  ): Promise<ProposalCleanupResult> {
    const now = Date.parse(input.now ?? this.nowIso());
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const staleRejected: string[] = [];
    const rejectedRetained: string[] = [];

    for (const task of this.tasks.values()) {
      if (staleRejected.length + rejectedRetained.length >= limit) {
        break;
      }
      const proposal = task.proposal;
      if (!proposal) {
        continue;
      }
      if (
        proposal.supervisorStatus === "proposed" &&
        proposal.cleanup.staleAfter &&
        Date.parse(proposal.cleanup.staleAfter) <= now
      ) {
        await this.rejectProposal(task.id, {
          actor: { owner: "policy_admin", id: "proposal-cleanup" },
          reason: "Stale proposal rejected by cleanup policy.",
        });
        staleRejected.push(task.id);
        continue;
      }
      if (
        proposal.supervisorStatus === "rejected" &&
        proposal.cleanup.rejectedAfter &&
        Date.parse(proposal.cleanup.rejectedAfter) <= now
      ) {
        rejectedRetained.push(task.id);
      }
    }

    return { staleRejected, rejectedRetained };
  }

  async updateTaskRevision(
    taskId: string,
    input: TaskRevisionInput,
  ): Promise<TaskRecord> {
    const task = this.requireTask(taskId);
    if (input.expectedStatus !== undefined && task.status !== input.expectedStatus) {
      throw new TaskWriteConflictError(taskId, "status", input.expectedStatus, task.status);
    }
    assertRevisionEditable(task);
    const createdAt = this.nowIso();
    const revisionOwner = requireRevisionOwner(input.owner);
    const previous = task.revisions.at(-1);

    if (!previous) {
      throw new Error(`Task ${taskId} has no previous revision.`);
    }
    if (input.expectedRevisionNumber !== undefined && previous.revisionNumber !== input.expectedRevisionNumber) {
      throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, previous.revisionNumber);
    }

    const revision: TaskRevision = {
      id: `rev_${randomUUID()}`,
      taskId,
      revisionNumber: previous.revisionNumber + 1,
      owner: revisionOwner,
      author: clone(input.author),
      title: input.title ?? task.title,
      description: input.description ?? task.description,
      ...(input.humanSummary ?? task.humanSummary
        ? { humanSummary: input.humanSummary ?? task.humanSummary }
        : {}),
      acceptanceCriteria: normalizeStringArray(
        input.acceptanceCriteria ?? task.acceptanceCriteria,
      ),
      constraints: normalizeStringArray(input.constraints ?? task.constraints),
      riskFactors: normalizeStringArray(input.riskFactors ?? task.riskFactors),
      missingContext: normalizeStringArray(input.missingContext ?? task.missingContext),
      ...(input.externalSnapshot ? { externalSnapshot: clone(input.externalSnapshot) } : {}),
      ...(input.externalRevisionId ? { externalRevisionId: input.externalRevisionId } : {}),
      ...(input.requiresReanalysis ? { requiresReanalysis: true } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      createdAt,
    };

    task.title = revision.title;
    task.description = revision.description;
    task.humanSummary = revision.humanSummary;
    task.acceptanceCriteria = [...revision.acceptanceCriteria];
    task.constraints = [...revision.constraints];
    task.riskFactors = [...revision.riskFactors];
    task.missingContext = [...revision.missingContext];
    task.revisions.push(revision);
    task.fieldOwners = task.fieldOwners.map((ownership) =>
      ownership.group === "human_input"
        ? { ...ownership, owner: revisionOwner, updatedAt: createdAt }
        : ownership,
    );
    task.updatedAt = createdAt;
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "task_revision_created",
      source: input.owner,
      actor: clone(input.author),
      message:
        input.owner === "external_source"
          ? "External source update recorded as a task revision."
          : "Task revision recorded.",
      payload: {
        revisionNumber: revision.revisionNumber,
        requiresReanalysis: revision.requiresReanalysis === true,
      },
      createdAt,
    });

    return clone(task);
  }

  async updateExternalTaskFields(
    taskId: string,
    input: ExternalTaskFieldUpdateInput,
  ): Promise<TaskRecord> {
    if (input.owner !== "external_source") {
      throw new Error("Only external_source can update external task fields.");
    }

    const task = this.requireTask(taskId);
    const updatedAt = this.nowIso();
    const changedFields: string[] = [];

    if (hasOwn(input, "queue")) {
      task.queue = typeof input.queue === "string" && input.queue.trim() ? input.queue : undefined;
      changedFields.push("queue");
    }
    if (input.tags !== undefined) {
      task.tags = normalizeStringArray(input.tags);
      changedFields.push("tags");
    }
    if (input.components !== undefined) {
      task.components = normalizeStringArray(input.components);
      changedFields.push("components");
    }
    if (hasOwn(input, "priority")) {
      task.priority =
        typeof input.priority === "string" && input.priority.trim()
          ? input.priority
          : undefined;
      changedFields.push("priority");
    }
    if (hasOwn(input, "deadline")) {
      task.deadline =
        typeof input.deadline === "string" && input.deadline.trim()
          ? input.deadline
          : undefined;
      changedFields.push("deadline");
    }
    if (hasOwn(input, "businessStatus")) {
      task.businessStatus =
        typeof input.businessStatus === "string" && input.businessStatus.trim()
          ? input.businessStatus
          : undefined;
      changedFields.push("businessStatus");
    }
    if (input.lastSyncedAt) {
      task.lastSyncedAt = input.lastSyncedAt;
    }
    if (input.externalRef) {
      const ref = task.externalRefs.find(
        (candidate) =>
          externalRefKey(candidate.provider, candidate.externalKey) ===
          externalRefKey(input.externalRef!.provider, input.externalRef!.externalKey),
      );
      if (ref) {
        if (hasOwn(input.externalRef, "businessStatus")) {
          ref.businessStatus =
            typeof input.externalRef.businessStatus === "string" &&
            input.externalRef.businessStatus.trim()
              ? input.externalRef.businessStatus
              : undefined;
        }
        if (input.externalRef.lastSeenAt) {
          ref.lastSeenAt = input.externalRef.lastSeenAt;
        }
      }
    }

    task.updatedAt = updatedAt;
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "external_fields_updated",
      source: input.owner,
      actor: clone(input.author),
      ...(input.reason ? { message: input.reason } : {}),
      payload: { changedFields },
      createdAt: updatedAt,
    });

    return clone(task);
  }

  async attachExternalRef(
    taskId: string,
    input: TaskExternalRefInput,
  ): Promise<TaskRecord> {
    const task = this.requireTask(taskId);
    this.assertExternalRefsAvailable([input]);
    const createdAt = this.nowIso();
    const ref = createExternalRefs(taskId, [input], createdAt)[0];
    if (!ref) {
      throw new Error("External ref was not created.");
    }

    task.externalRefs.push(ref);
    this.externalRefIndex.set(externalRefKey(ref.provider, ref.externalKey), task.id);
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "external_ref_attached",
      source: "external_source",
      payload: {
        provider: ref.provider,
        externalKey: ref.externalKey,
      },
      createdAt,
    });
    task.updatedAt = createdAt;

    return clone(task);
  }

  async recoverAbandonedTask(taskId: string, input: RecoverAbandonedTaskInput): Promise<TaskRecord> {
    assertRecoveryConfirmation(input);
    const task = this.requireTask(taskId);
    if (task.status !== input.expectedStatus) throw new Error("Task state changed; refresh before recovery.");
    const key = repositoryLeaseKeyForTask(task);
    const now = this.now();
    if ([...this.leases.values()].some((lease) => isLeaseActiveAt(lease, now) &&
      (lease.taskId === taskId || (lease.kind === "repository" && lease.leaseKey === key)))) {
      throw new Error("Cannot recover a task while its checkout has active leases.");
    }
    const from = task.status;
    task.status = from === "fixing_review" ? "review" : "ready";
    task.updatedAt = now.toISOString();
    task.events.push({
      id: `evt_${randomUUID()}`, taskId, kind: "task_status_changed", source: input.actor.owner,
      actor: clone(input.actor), message: input.reason,
      payload: { from, to: task.status, previousExecutorStopped: true, recovery: "operator_confirmed" },
      createdAt: task.updatedAt,
    });
    return clone(task);
  }

  async markReady(taskId: string, reason?: string, input?: TaskStatusChangeInput): Promise<void> {
    const task = this.requireTask(taskId);
    assertReadyFields(task);
    await this.setStatus(taskId, "ready", reason ?? "Task marked ready.", input);
  }

  async getTask(taskId: string): Promise<TaskRecord> {
    return clone(this.requireTask(taskId));
  }

  async findTaskByExternalRef(
    provider: string,
    externalKey: string,
  ): Promise<TaskRecord | null> {
    const taskId = this.externalRefIndex.get(externalRefKey(provider, externalKey));
    return taskId ? clone(this.requireTask(taskId)) : null;
  }

  async getAgentTaskContext(taskId: string): Promise<AgentTaskContext> {
    return buildAgentTaskContext(this.requireTask(taskId));
  }

  async qualityTasks(repository?: string): Promise<QualityTask[]> {
    return [...this.tasks.values()]
      .filter(task => repository === undefined || task.repositoryName === repository)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .slice(0, 101)
      .map(task => {
        const { id, title, status, repositoryName, updatedAt, riskFactors } = task;
        const latest = new Map<string, TaskEvent>();
        for (const event of task.events) {
          const source = QUALITY_EVENT_SOURCES.get(event.kind);
          if (source === undefined || (source && source !== event.source)) continue;
          if ((latest.get(event.kind)?.createdAt ?? "") > event.createdAt) continue;
          // Map.set alone keeps the first occurrence's position for equal timestamps.
          latest.delete(event.kind);
          latest.set(event.kind, event);
        }
        const events = [...latest.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        return clone({ id, title, status, repositoryName, updatedAt, riskFactors, events,
          revisions: task.revisions.slice(-1), qualityGateRuns: task.qualityGateRuns.slice(-1) });
      });
  }

  async requestRework(taskId: string, input: RequestReworkInput): Promise<void> {
    this.applyReviewAction(taskId, { stage: "postmerge", input });
  }

  async decidePremerge(taskId: string, decision: "approve" | "rework", input: PremergeDecisionInput): Promise<void> {
    this.applyReviewAction(taskId, { stage: "premerge", decision, input });
  }

  // Keep the check and writes synchronous so no competing decision can interleave.
  private applyReviewAction(taskId: string, action: ReviewAction): void {
    const task = this.requireTask(taskId);
    const now = this.now();
    const leased = [...this.leases.values()].some(lease => lease.taskId === taskId && isLeaseActiveAt(lease, now));
    const change = prepareReviewAction(task, action, now.toISOString(), leased, text => this.redact(text));
    if ("approval" in change) {
      task.events.push(this.redact(change.approval));
      task.updatedAt = change.approval.createdAt;
      return;
    }
    assertReadyFields(task);
    const { revision, comment, events } = change;
    task.revisions.push(revision);
    task.comments.push(comment);
    task.events.push(...events);
    task.status = "ready";
    task.updatedAt = revision.createdAt;
  }

  async prioritize(id: string, priority: string, actor: TaskRecord["createdBy"]): Promise<void> {
    const task = this.requireTask(id);
    if (task.status !== "ready") throw new TaskWriteConflictError(id, "status", "ready", task.status);
    task.priority = priority;
    await this.appendEvent(id, { kind: "priority_changed", source: "human", actor, message: priority });
  }

  async appendEvent(taskId: string, input: TaskEventInput): Promise<void> {
    assertAppendableEvent(taskId, input);
    const task = this.requireTask(taskId);
    const createdAt = input.createdAt ?? this.nowIso();
    const event: TaskEvent = this.redact({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: input.kind,
      source: input.source,
      ...(input.actor ? { actor: clone(input.actor) } : {}),
      ...(input.message ? { message: input.message } : {}),
      ...(input.payload ? { payload: clone(input.payload) } : {}),
      createdAt,
    });

    task.events.push(event);
    task.updatedAt = createdAt;
  }

  async appendEventOnce(taskId: string, input: TaskEventInput): Promise<boolean> {
    const registrationKey = eventRegistrationKey(input);
    if (!registrationKey) {
      await this.appendEvent(taskId, input);
      return true;
    }

    const task = this.requireTask(taskId);
    if (task.events.some((event) => (
      event.kind === input.kind &&
      event.payload?.registrationKey === registrationKey
    ))) {
      return false;
    }

    await this.appendEvent(taskId, input);
    return true;
  }

  async appendComment(taskId: string, input: CommentInput): Promise<void> {
    const task = this.requireTask(taskId);
    const createdAt = input.createdAt ?? this.nowIso();
    task.comments.push(this.redact({
      id: `comment_${randomUUID()}`,
      taskId,
      kind: input.kind,
      author: clone(input.author),
      ...(input.body ? { body: input.body } : {}),
      ...(input.payload ? { payload: clone(input.payload) } : {}),
      ...(input.externalRef ? { externalRef: clone(input.externalRef) } : {}),
      createdAt,
    }));
    task.events.push(this.redact({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "task_comment_created",
      source: input.author.owner,
      actor: clone(input.author),
      payload: { messageKind: input.kind },
      createdAt,
    }));
    task.updatedAt = createdAt;
  }

  async setStatus(taskId: string, status: TaskStatus, reason?: string, input: TaskStatusChangeInput = {}): Promise<void> {
    const task = this.requireTask(taskId);
    if (input.expectedStatus !== undefined && task.status !== input.expectedStatus) {
      throw new TaskWriteConflictError(taskId, "status", input.expectedStatus, task.status);
    }
    if (input.expectedUpdatedAt !== undefined && task.updatedAt !== input.expectedUpdatedAt) {
      throw new TaskWriteConflictError(taskId, "updatedAt", input.expectedUpdatedAt, task.updatedAt);
    }
    if (input.expectedRevisionNumber !== undefined) {
      const currentRevision = task.revisions.at(-1)?.revisionNumber ?? 0;
      if (currentRevision !== input.expectedRevisionNumber) {
        throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, currentRevision);
      }
    }
    if (task.status === status) {
      return;
    }

    assertValidTaskStatusTransition(task.status, status);
    const previousStatus = task.status;
    const createdAt = this.nowIso();
    const merged = status === "done" ? prepareTaskCompletion(task, input, createdAt) : undefined;
    task.status = status;
    task.updatedAt = createdAt;
    task.events.push(this.redact({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "task_status_changed",
      source: input.actor?.owner ?? "worker_agent",
      ...(input.actor ? { actor: clone(input.actor) } : {}),
      message: reason ?? `Task status changed from ${previousStatus} to ${status}.`,
      payload: { from: previousStatus, to: status },
      createdAt,
    }));
    if (merged) task.events.push(this.redact(merged));
  }

  async recordDecision(
    taskId: string,
    input: TaskDecisionInput,
  ): Promise<TaskDecision> {
    const task = this.requireTask(taskId);
    const createdAt = input.createdAt ?? this.nowIso();
    const decision: TaskDecision = this.redact({
      id: `decision_${randomUUID()}`,
      taskId,
      kind: input.kind,
      schemaVersion: input.schemaVersion,
      source: input.source,
      ...(input.authorId ? { authorId: input.authorId } : {}),
      ...(input.workerId ? { workerId: input.workerId } : {}),
      payload: clone(input.payload),
      createdAt,
    });

    task.decisions.push(decision);
    task.updatedAt = createdAt;
    return clone(decision);
  }

  async recordAnalysis(taskId: string, decision: TaskAnalysisDecision): Promise<void> {
    await this.recordDecision(taskId, {
      kind: "analysis",
      schemaVersion: 1,
      source: "worker_agent",
      payload: clone(decision) as unknown as Record<string, unknown>,
    });
    await this.appendEvent(taskId, {
      kind: "analysis_recorded",
      source: "worker_agent",
      message: decision.reasoning,
      payload: {
        confidence: decision.confidence,
        recommendedMode: decision.recommendedMode,
        promptProfileId: decision.promptProfileId,
      },
    });
  }

  async recordTaskStep(taskId: string, input: TaskStepRecordInput): Promise<void> {
    const task = this.requireTask(taskId);
    const updatedAt = this.nowIso();
    const planId = input.planId ?? this.requireActivePlan(task).id;
    const attempt = input.attempt ?? 1;
    const artifacts = this.createArtifactRefs(task, input.artifacts ?? [], updatedAt);
    const existing = task.plans
      .flatMap((plan) => plan.steps)
      .find(
        (step) =>
          step.planId === planId &&
          step.kind === input.kind &&
          step.attempt === attempt,
      );

    if (existing) {
      existing.status = input.status;
      existing.artifacts = [...existing.artifacts, ...artifacts];
      existing.updatedAt = updatedAt;
      existing.inputContextHash = input.inputContextHash ?? existing.inputContextHash;
      existing.outputSummary = this.redact(input.outputSummary ?? existing.outputSummary);
      existing.failureKind = input.failureKind ?? existing.failureKind;
      existing.diagnostic = this.redact(input.diagnostic ?? existing.diagnostic);
    } else {
      const step: TaskStep = {
        id: `step_${randomUUID()}`,
        taskId,
        planId,
        kind: input.kind,
        attempt,
        status: input.status,
        ...(input.inputContextHash ? { inputContextHash: input.inputContextHash } : {}),
        ...(input.outputSummary ? { outputSummary: this.redact(input.outputSummary) } : {}),
        artifacts,
        ...(input.failureKind ? { failureKind: input.failureKind } : {}),
        ...(input.diagnostic ? { diagnostic: this.redact(input.diagnostic) } : {}),
        createdAt: updatedAt,
        updatedAt,
      };
      this.requirePlan(task, planId).steps.push(step);
    }

    this.requirePlan(task, planId).updatedAt = updatedAt;
    task.updatedAt = updatedAt;
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "task_step_recorded",
      source: "worker_agent",
      payload: {
        planId,
        kind: input.kind,
        attempt,
        status: input.status,
      },
      createdAt: updatedAt,
    });
  }

  async askClarification(
    taskId: string,
    question: ClarificationQuestionInput,
  ): Promise<void> {
    const task = this.requireTask(taskId);
    const createdAt = this.nowIso();
    const workerId = question.workerId ?? "worker";
    const record: ClarificationQuestionRecord = {
      id: `question_${randomUUID()}`,
      taskId,
      workerId,
      question: {
        summary: question.summary,
        blockingReason: question.blockingReason,
        question: question.question,
        options: [...question.options],
        resumeHint: question.resumeHint,
      },
      ...(question.threadId ? { threadId: question.threadId } : {}),
      status: "open",
      createdAt,
    };
    task.clarificationQuestions.push(record);
    task.comments.push(this.redact({
      id: record.id,
      taskId,
      kind: "question",
      author: { owner: "worker_agent", id: workerId },
      body: question.question,
      payload: clone(record) as unknown as Record<string, unknown>,
      createdAt,
    }));
    task.events.push(this.redact({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "clarification_requested",
      source: "worker_agent",
      actor: { owner: "worker_agent", id: workerId },
      message: question.summary,
      payload: {
        questionId: record.id,
        blockingReason: question.blockingReason,
      },
      createdAt,
    }));
    task.updatedAt = createdAt;
  }

  async recordHumanAnswer(taskId: string, input: HumanAnswerInput): Promise<void> {
    const task = this.requireTask(taskId);
    const questionId = input.questionId ?? latestUnambiguousQuestion(task.comments)?.id;
    const createdAt = this.nowIso();
    const record: HumanAnswerRecord = this.redact({
      id: `answer_${randomUUID()}`,
      taskId,
      ...(questionId ? { questionId: questionId } : {}),
      author: clone(input.author),
      body: input.body,
      ...(input.command ? { command: clone(input.command) } : {}),
      createdAt,
    });
    task.humanAnswers.push(record);
    task.comments.push(this.redact({
      id: record.id,
      taskId,
      kind: "answer",
      author: clone(input.author),
      body: input.body,
      payload: clone(record) as unknown as Record<string, unknown>,
      createdAt,
    }));
    if (questionId) {
      const question = task.clarificationQuestions.find(
        (candidate) => candidate.id === questionId,
      );
      if (question) {
        question.status = "answered";
      }
    }
    task.events.push(this.redact({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "human_answer_recorded",
      source: input.author.owner,
      actor: clone(input.author),
      payload: { questionId: questionId },
      createdAt,
    }));
    task.updatedAt = createdAt;
    if (
      task.status === "awaiting_human" ||
      task.status === "blocked" ||
      task.status === "failed"
    ) {
      await this.setStatus(taskId, "ready", "Human answer recorded; task is ready to resume.");
    }
  }

  async recordAgentRun(taskId: string, input: AgentRunInput): Promise<void> {
    const task = this.requireTask(taskId);
    const createdAt = input.completedAt ?? input.startedAt ?? this.nowIso();
    const run: AgentRun = this.redact({
      id: `run_${randomUUID()}`,
      taskId,
      workerId: input.workerId,
      stage: input.stage,
      status: input.status,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(input.timedOut !== undefined ? { timedOut: input.timedOut } : {}),
      ...(input.finalMessage ? { finalMessage: input.finalMessage } : {}),
      ...(input.diagnostic ? { diagnostic: input.diagnostic } : {}),
      startedAt: input.startedAt ?? createdAt,
      ...(input.completedAt ? { completedAt: input.completedAt } : {}),
    });
    task.agentRuns.push(run);
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "agent_run_recorded",
      source: "worker_agent",
      actor: { owner: "worker_agent", id: input.workerId },
      payload: {
        runId: run.id,
        stage: run.stage,
        status: run.status,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
      },
      createdAt,
    });
    task.updatedAt = createdAt;
  }

  async recordValidation(taskId: string, input: ValidationRecordInput): Promise<void> {
    const task = this.requireTask(taskId);
    const createdAt = this.nowIso();
    const gateArtifacts = input.validation.gates
      .filter((gate) => gate.artifactPath)
      .map((gate): ArtifactRefInput => ({
        kind: "validation_artifact",
        path: gate.artifactPath,
        summary: `${gate.label} ${gate.status}`,
        retentionClass: "task_lifetime",
      }));
    const artifactRefs = this.createArtifactRefs(
      task,
      [...gateArtifacts, ...(input.artifacts ?? [])],
      createdAt,
    );
    const run: QualityGateRun = this.redact({
      id: `validation_${randomUUID()}`,
      taskId,
      workerId: input.workerId,
      status: input.status,
      changed: input.validation.changed,
      testsPassed: input.validation.testsPassed,
      lintPassed: input.validation.lintPassed,
      gates: clone(input.validation.gates),
      diagnostic: input.validation.diagnostic,
      ...(input.summary ? { summary: input.summary } : {}),
      artifactRefs,
      createdAt,
    });
    task.qualityGateRuns.push(run);
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "validation_recorded",
      source: "worker_agent",
      actor: { owner: "worker_agent", id: input.workerId },
      payload: {
        validationId: run.id,
        status: run.status,
        changed: run.changed,
        gateCount: run.gates.length,
      },
      createdAt,
    });
    task.updatedAt = createdAt;
  }

  async recordMergeRequest(
    taskId: string,
    input: MergeRequestRecordInput,
  ): Promise<void> {
    const task = this.requireTask(taskId);
    const createdAt = this.nowIso();
    const record: MergeRequestRecord = {
      id: `mr_${randomUUID()}`,
      taskId,
      workerId: input.workerId,
      mergeRequest: clone(input.mergeRequest),
      branch: input.branch,
      outcome: input.outcome,
      ...(input.validationSummary ? { validationSummary: input.validationSummary } : {}),
      createdAt,
    };
    task.mergeRequests.push(record);
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "merge_request_recorded",
      source: "worker_agent",
      actor: { owner: "worker_agent", id: input.workerId },
      message: input.mergeRequest.url,
      payload: {
        mergeRequestIid: input.mergeRequest.iid,
        branch: input.branch,
        outcome: input.outcome,
      },
      createdAt,
    });
    task.updatedAt = createdAt;
  }

  async recordReviewMetadata(
    taskId: string,
    input: ReviewMetadataRecordInput,
  ): Promise<void> {
    const task = this.requireTask(taskId);
    const createdAt = this.nowIso();
    const record: ReviewMetadataRecord = {
      id: `review_${randomUUID()}`,
      taskId,
      metadata: clone(input.metadata),
      createdAt,
    };
    task.reviewMetadata.push(record);
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "review_metadata_recorded",
      source: "gitlab_sync",
      payload: {
        mergeRequestIid: input.metadata.mergeRequestIid,
        processedDiscussionCount: input.metadata.processedDiscussionIds.length,
      },
      createdAt,
    });
    task.updatedAt = createdAt;
  }

  async recordDecomposition(taskId: string, plan: DecompositionPlan): Promise<void> {
    const task = this.requireTask(taskId);
    const decision = await this.recordDecision(taskId, {
      kind: "decomposition",
      schemaVersion: 1,
      source: "worker_agent",
      payload: clone(plan) as unknown as Record<string, unknown>,
    });
    task.decompositionDecisions.push({
      id: decision.id,
      taskId,
      plan: clone(plan),
      createdAt: decision.createdAt,
    });
  }

  async createChildTasks(
    taskId: string,
    subtasks: SubtaskDraft[],
  ): Promise<TaskRecord[]> {
    const parent = this.requireTask(taskId);
    const created: TaskRecord[] = [];
    for (const subtask of subtasks) {
      created.push(
        await this.createTask({
          title: subtask.title,
          description: [
            subtask.description,
            "",
            `Parent task: ${parent.id}`,
          ].join("\n"),
          source: { kind: "native" },
          createdBy: {
            owner: "worker_agent",
            id: "decomposition",
          },
          repositoryName: parent.repositoryName,
          repoPathKey: parent.repoPathKey,
          baseBranch: parent.baseBranch,
          queue: subtask.queue ?? parent.queue,
          tags: [...new Set([...parent.tags, ...subtask.tags])],
          components: [...parent.components],
          status: "ready",
          taskType: "unknown",
          promptProfileId: subtask.recommendedPromptProfileId,
          acceptanceCriteria: subtask.acceptanceCriteria,
          constraints: [...parent.constraints],
        }),
      );
    }
    return created;
  }

  async linkDependency(input: LinkTaskDependencyInput): Promise<void> {
    await this.addDependency(input);
  }

  async recordMemoryContext(
    taskId: string,
    input: MemoryContextRecordInput,
  ): Promise<void> {
    const task = this.requireTask(taskId);
    const createdAt = this.nowIso();
    const ref: MemoryContextRef = {
      id: `memory_${randomUUID()}`,
      taskId,
      workerId: input.workerId,
      promptProfileId: input.promptProfileId,
      taskType: input.taskType,
      knowledgeSectionIds: [...input.knowledgeSectionIds],
      promptRuleIds: [...input.promptRuleIds],
      similarFailureCount: input.similarFailureCount,
      createdAt,
    };
    task.memoryContextRefs.push(ref);
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId,
      kind: "memory_context_recorded",
      source: "worker_agent",
      actor: { owner: "worker_agent", id: input.workerId },
      payload: {
        memoryContextId: ref.id,
        knowledgeSectionIds: ref.knowledgeSectionIds,
        promptRuleIds: ref.promptRuleIds,
        similarFailureCount: ref.similarFailureCount,
      },
      createdAt,
    });
    task.updatedAt = createdAt;
  }

  async addDependency(input: TaskDependencyInput): Promise<TaskDependency> {
    const fromTask = this.requireTask(input.fromTaskId);
    const toTask = this.requireTask(input.toTaskId);
    const createdAt = input.createdAt ?? this.nowIso();
    const dependency: TaskDependency = {
      id: `dep_${randomUUID()}`,
      fromTaskId: input.fromTaskId,
      toTaskId: input.toTaskId,
      kind: input.kind,
      ...(input.reason ? { reason: input.reason } : {}),
      status: input.status ?? "active",
      createdAt,
      ...(input.resolvedAt ? { resolvedAt: input.resolvedAt } : {}),
    };

    fromTask.dependencies.push(dependency);
    if (toTask.id !== fromTask.id) {
      toTask.dependencies.push(dependency);
    }
    fromTask.updatedAt = createdAt;
    toTask.updatedAt = createdAt;

    return clone(dependency);
  }

  async claimNextTask(input: ClaimTaskInput): Promise<ClaimedTask | null> {
    this.assertClaimInput(input);
    if (input.idempotencyKey && this.claimIdempotency.has(input.idempotencyKey)) {
      return clone(this.claimIdempotency.get(input.idempotencyKey) ?? null);
    }

    const now = this.now();
    const candidates = [...this.tasks.values()]
      .filter((task) => this.isEligibleClaimCandidate(task, input, now))
      .sort(compareTasksForClaim(now));
    const task = candidates[0];

    if (!task) {
      if (input.idempotencyKey) {
        this.claimIdempotency.set(input.idempotencyKey, null);
      }
      return null;
    }

    const timestamp = now.toISOString();
    const repositoryName = task.repositoryName;
    if (!repositoryName) {
      throw new Error(`Task ${task.id} has no repositoryName.`);
    }

    const taskLease = this.createLeaseRecord("task", taskLeaseKeyForTask(task.id), task, input, now);
    const repositoryLease = this.createLeaseRecord(
      "repository",
      repositoryLeaseKeyForTask(task),
      task,
      input,
      now,
    );

    this.leases.set(taskLease.leaseId, taskLease);
    this.leases.set(repositoryLease.leaseId, repositoryLease);
    task.status = "claimed";
    task.updatedAt = timestamp;
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId: task.id,
      kind: "task_claimed",
      source: "worker_agent",
      actor: {
        owner: "worker_agent",
        id: input.workerId,
      },
      payload: {
        taskLeaseId: taskLease.leaseId,
        repositoryLeaseId: repositoryLease.leaseId,
        repositoryLeaseKey: repositoryLease.leaseKey,
      },
      createdAt: timestamp,
    });

    const claimed: ClaimedTask = {
      task: clone(task),
      agentContext: buildAgentTaskContext(task),
      taskLease: clone(taskLease),
      repositoryLease: clone(repositoryLease),
    };

    if (input.idempotencyKey) {
      this.claimIdempotency.set(input.idempotencyKey, clone(claimed));
    }

    return clone(claimed);
  }

  async claimReviewTask(input: ClaimReviewTaskInput): Promise<ClaimedTask | null> {
    this.assertClaimInput(input);
    if (!input.taskId.trim()) {
      throw new Error("taskId is required to claim a review task.");
    }

    const now = this.now();
    const task = this.tasks.get(input.taskId);
    if (!task || task.status !== "review") {
      return null;
    }
    if (!this.isEligibleReviewClaimCandidate(task, input, now)) {
      return null;
    }

    const timestamp = now.toISOString();
    const taskLease = this.createLeaseRecord("task", taskLeaseKeyForTask(task.id), task, input, now);
    const repositoryLease = this.createLeaseRecord(
      "repository",
      repositoryLeaseKeyForTask(task),
      task,
      input,
      now,
    );

    this.leases.set(taskLease.leaseId, taskLease);
    this.leases.set(repositoryLease.leaseId, repositoryLease);
    task.status = "fixing_review";
    task.updatedAt = timestamp;
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId: task.id,
      kind: "task_claimed",
      source: "worker_agent",
      actor: { owner: "worker_agent", id: input.workerId },
      payload: {
        fromStatus: "review",
        toStatus: "fixing_review",
        taskLeaseId: taskLease.leaseId,
        repositoryLeaseId: repositoryLease.leaseId,
        repositoryLeaseKey: repositoryLease.leaseKey,
      },
      createdAt: timestamp,
    });

    return {
      task: clone(task),
      agentContext: buildAgentTaskContext(task),
      taskLease: clone(taskLease),
      repositoryLease: clone(repositoryLease),
    };
  }

  async heartbeatLease(
    leaseId: string,
    input: LeaseHeartbeatInput,
  ): Promise<TaskLeaseRecord> {
    this.assertPositiveTtl(input.leaseTtlSeconds);
    const idempotencyKey = input.idempotencyKey
      ? `${leaseId}:${input.idempotencyKey}`
      : undefined;
    if (idempotencyKey && this.heartbeatIdempotency.has(idempotencyKey)) {
      return clone(this.heartbeatIdempotency.get(idempotencyKey) as TaskLeaseRecord);
    }

    const lease = this.requireLease(leaseId);
    this.assertLeaseOwner(lease, input.workerId, input.token);
    const now = this.now();
    if (!isLeaseActiveAt(lease, now)) {
      throw new LeaseExpiredError(leaseId);
    }

    lease.heartbeatAt = now.toISOString();
    lease.expiresAt = this.expiresAt(now, input.leaseTtlSeconds);
    const result = clone(lease);

    if (idempotencyKey) {
      this.heartbeatIdempotency.set(idempotencyKey, result);
    }

    return clone(result);
  }

  async releaseLease(leaseId: string, input: ReleaseLeaseInput): Promise<void> {
    const idempotencyKey = input.idempotencyKey
      ? `${leaseId}:${input.idempotencyKey}`
      : undefined;
    if (idempotencyKey && this.releaseIdempotency.has(idempotencyKey)) {
      return;
    }

    const lease = this.requireLease(leaseId);
    this.assertLeaseOwner(lease, input.workerId, input.token);

    if (!lease.releasedAt) {
      const now = this.now().toISOString();
      lease.releasedAt = now;
      lease.heartbeatAt = now;
      lease.expiresAt = now;
    }

    if (idempotencyKey) {
      this.releaseIdempotency.add(idempotencyKey);
    }
  }

  private findDuplicateProposal(
    input: ProposeTaskInput,
    duplicateSignature: string,
  ): TaskRecord | undefined {
    const normalizedTitle = normalizeProposalTitle(input.title);
    return [...this.tasks.values()].find((task) => {
      if (task.repositoryName !== input.repositoryName) {
        return false;
      }
      if (isTerminalProposalTaskStatus(task.status)) {
        return false;
      }
      if (task.proposal?.supervisorStatus === "rejected") {
        return false;
      }
      if (task.proposal?.duplicateSignature === duplicateSignature) {
        return true;
      }
      if (normalizeProposalTitle(task.title) === normalizedTitle) {
        return true;
      }
      const existingIdempotencyKey =
        task.source.kind === "ai_proposal" ? task.source.externalKey : undefined;
      return Boolean(
        task.proposal &&
          !shouldIgnoreProjectManagerProposalEvidenceOverlap(
            input.idempotencyKey,
            existingIdempotencyKey,
          ) &&
          hasOverlappingEvidence(task.proposal.evidenceRefs, input.evidenceRefs),
      );
    });
  }

  private countProposalWindows(
    repositoryName: string,
    now: Date,
  ): { daily: number; window: number } {
    const repositoryPolicy = repositoryPolicyFor(this.autonomyPolicy, repositoryName);
    const windowSeconds =
      repositoryPolicy.windowSeconds ?? this.autonomyPolicy.defaultWindowSeconds;
    const dayStart = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
    );
    const windowStart = now.getTime() - windowSeconds * 1000;
    let daily = 0;
    let window = 0;

    for (const task of this.tasks.values()) {
      if (!task.proposal || task.repositoryName !== repositoryName) {
        continue;
      }
      const created = Date.parse(task.proposal.createdAt);
      if (created >= dayStart) {
        daily += 1;
      }
      if (created >= windowStart) {
        window += 1;
      }
    }

    return { daily, window };
  }

  private proposalCleanupMetadata(
    createdAt: string,
    supervisorStatus: TaskProposalRecord["supervisorStatus"],
  ): TaskProposalRecord["cleanup"] {
    const createdTime = Date.parse(createdAt);
    const cleanup: TaskProposalRecord["cleanup"] = {
      owner: "policy_admin",
      staleAfter: new Date(createdTime + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    if (supervisorStatus === "rejected") {
      cleanup.rejectedAfter = new Date(
        createdTime + 90 * 24 * 60 * 60 * 1000,
      ).toISOString();
    }
    return cleanup;
  }

  private redact<T>(value: T): T {
    return this.redactionEnabled ? redactSecrets(value, this.redactMaxChars) : value;
  }

  private requireProposal(task: TaskRecord): TaskProposalRecord {
    if (!task.proposal) {
      throw new TaskProposalStateError(task.id, "task has no proposal metadata.");
    }
    return task.proposal;
  }

  private appendProposalPolicyEvaluation(
    task: TaskRecord,
    input: {
      decision: ProposalPolicyDecision;
      actor: TaskActor;
      reason: string;
      createdAt: string;
    },
  ): ProposalPolicyEvaluation {
    const proposal = this.requireProposal(task);
    const evaluation = createPolicyEvaluationRecord({
      taskId: task.id,
      decision: input.decision,
      policy: proposal.approvalPolicy,
      allowed: input.decision === "approved",
      autoApproved: false,
      reason: input.reason,
      autonomyLevel: proposal.autonomyLevel,
      evidenceRefs: proposal.evidenceRefs,
      createdAt: input.createdAt,
    });
    proposal.policyEvaluation = evaluation;
    proposal.policyEvaluations.push(evaluation);
    return evaluation;
  }

  private recordProposalPolicyAudit(
    task: TaskRecord,
    evaluation: ProposalPolicyEvaluation,
    message: string,
    createdAt: string,
  ): void {
    task.decisions.push({
      id: `decision_${randomUUID()}`,
      taskId: task.id,
      kind: "policy",
      schemaVersion: 1,
      source: "policy_admin",
      payload: clone({
        proposal: {
          decision: evaluation.decision,
          policy: evaluation.policy,
          allowed: evaluation.allowed,
          autoApproved: evaluation.autoApproved,
          reason: evaluation.reason,
          autonomyLevel: evaluation.autonomyLevel,
          evidenceRefs: evaluation.evidenceRefs,
        },
      }),
      createdAt,
    });
    task.events.push({
      id: `evt_${randomUUID()}`,
      taskId: task.id,
      kind: "proposal_policy_decision",
      source: "policy_admin",
      message,
      payload: {
        decision: evaluation.decision,
        policy: evaluation.policy,
        allowed: evaluation.allowed,
        autoApproved: evaluation.autoApproved,
        reason: evaluation.reason,
        evidenceRefs: evaluation.evidenceRefs,
      },
      createdAt,
    });
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private requireActivePlan(task: TaskRecord): TaskPlan {
    const plan = task.plans.find((candidate) => candidate.status === "active") ?? task.plans[0];
    if (!plan) {
      throw new Error(`Task ${task.id} has no active plan.`);
    }
    return plan;
  }

  private requirePlan(task: TaskRecord, planId: string): TaskPlan {
    const plan = task.plans.find((candidate) => candidate.id === planId);
    if (!plan) {
      throw new Error(`Task ${task.id} has no plan ${planId}.`);
    }
    return plan;
  }

  private createArtifactRefs(
    task: TaskRecord,
    inputs: readonly ArtifactRefInput[],
    createdAt: string,
  ): ArtifactRef[] {
    const artifacts = inputs.map((input) => {
      if (!input.path && !input.uri) {
        throw new Error("Artifact ref requires path or uri.");
      }
      return {
        id: `artifact_${randomUUID()}`,
        taskId: task.id,
        kind: input.kind,
        ...(input.path ? { path: input.path } : {}),
        ...(input.uri ? { uri: input.uri } : {}),
        ...(input.summary ? { summary: input.summary } : {}),
        retentionClass: input.retentionClass ?? "task_lifetime",
        createdAt,
      } satisfies ArtifactRef;
    });
    task.artifacts.push(...artifacts);
    return artifacts.map(clone);
  }

  private requireTask(taskId: string): TaskRecord {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new TaskNotFoundError(taskId);
    }

    return task;
  }

  private assertExternalRefsAvailable(refs: readonly TaskExternalRefInput[]): void {
    const seen = new Set<string>();
    for (const ref of refs) {
      const key = externalRefKey(ref.provider, ref.externalKey);
      if (seen.has(key) || this.externalRefIndex.has(key)) {
        throw new DuplicateExternalRefError(ref.provider, ref.externalKey);
      }
      seen.add(key);
    }
  }

  private isEligibleClaimCandidate(
    task: TaskRecord,
    input: ClaimTaskInput,
    now: Date,
  ): boolean {
    if (task.status !== "ready" && task.status !== "claimed") {
      return false;
    }
    if (!isApprovedForExecution(task)) {
      return false;
    }
    if (!task.repositoryName || !task.repoPathKey) {
      return false;
    }
    if (!taskMatchesRepositoryProfile(task, input.repositoryProfiles)) {
      return false;
    }
    if (!taskMatchesTarget(task, input.targetExternalKey)) {
      return false;
    }

    const dependencies = this.allDependencies();
    if (activeBlockingDependenciesForTask(task.id, dependencies).length > 0) {
      return false;
    }

    const activeLeases = [...this.leases.values()].filter((lease) =>
      isLeaseActiveAt(lease, now),
    );
    const taskLeaseKey = taskLeaseKeyForTask(task.id);
    if (
      activeLeases.some(
        (lease) => lease.kind === "task" && lease.leaseKey === taskLeaseKey,
      )
    ) {
      return false;
    }

    const repositoryLeaseKey = repositoryLeaseKeyForTask(task);
    if ([...this.tasks.values()].some((other) => other.id !== task.id &&
      other.repositoryName && other.repoPathKey && isExecutionInProgress(other.status) &&
      repositoryLeaseKeyForTask(other) === repositoryLeaseKey)) {
      return false;
    }
    return !activeLeases.some(
      (lease) => lease.kind === "repository" && lease.leaseKey === repositoryLeaseKey,
    );
  }

  private isEligibleReviewClaimCandidate(
    task: TaskRecord,
    input: ClaimReviewTaskInput,
    now: Date,
  ): boolean {
    if (task.status !== "review") {
      return false;
    }
    if (!isApprovedForExecution(task)) {
      return false;
    }
    if (!task.repositoryName || !task.repoPathKey) {
      return false;
    }
    if (!taskMatchesRepositoryProfile(task, input.repositoryProfiles)) {
      return false;
    }
    if (activeBlockingDependenciesForTask(task.id, this.allDependencies()).length > 0) {
      return false;
    }

    const activeLeases = [...this.leases.values()].filter((lease) =>
      isLeaseActiveAt(lease, now),
    );
    const taskLeaseKey = taskLeaseKeyForTask(task.id);
    if (
      activeLeases.some(
        (lease) => lease.kind === "task" && lease.leaseKey === taskLeaseKey,
      )
    ) {
      return false;
    }

    const repositoryLeaseKey = repositoryLeaseKeyForTask(task);
    if ([...this.tasks.values()].some((other) => other.id !== task.id &&
      other.repositoryName && other.repoPathKey && isExecutionInProgress(other.status) &&
      repositoryLeaseKeyForTask(other) === repositoryLeaseKey)) {
      return false;
    }
    return !activeLeases.some(
      (lease) => lease.kind === "repository" && lease.leaseKey === repositoryLeaseKey,
    );
  }

  private allDependencies(): TaskDependency[] {
    const dependencies = new Map<string, TaskDependency>();
    for (const task of this.tasks.values()) {
      for (const dependency of task.dependencies) {
        dependencies.set(dependency.id, dependency);
      }
    }

    return [...dependencies.values()];
  }

  private createLeaseRecord(
    kind: "task" | "repository",
    leaseKey: string,
    task: TaskRecord,
    input: ClaimTaskInput,
    now: Date,
  ): TaskLeaseRecord {
    if (!task.repositoryName) {
      throw new Error(`Task ${task.id} has no repositoryName.`);
    }

    const timestamp = now.toISOString();
    return {
      leaseId: `lease_${randomUUID()}`,
      kind,
      leaseKey,
      taskId: task.id,
      repositoryName: task.repositoryName,
      workerId: input.workerId,
      token: `lease-token-${randomUUID()}`,
      expiresAt: this.expiresAt(now, input.leaseTtlSeconds),
      heartbeatAt: timestamp,
    };
  }

  private expiresAt(now: Date, leaseTtlSeconds: number): string {
    return new Date(now.getTime() + leaseTtlSeconds * 1000).toISOString();
  }

  private requireLease(leaseId: string): TaskLeaseRecord {
    const lease = this.leases.get(leaseId);
    if (!lease) {
      throw new LeaseNotFoundError(leaseId);
    }

    return lease;
  }

  private assertLeaseOwner(
    lease: TaskLeaseRecord,
    workerId: string,
    token: string,
  ): void {
    if (lease.workerId !== workerId || lease.token !== token) {
      throw new LeaseOwnershipError(lease.leaseId);
    }
  }

  private assertClaimInput(input: ClaimTaskInput): void {
    if (!input.workerId.trim()) {
      throw new Error("workerId is required to claim a task.");
    }
    if (input.repositoryProfiles.length === 0) {
      throw new Error("At least one repository profile is required to claim a task.");
    }
    this.assertPositiveTtl(input.leaseTtlSeconds);
  }

  private assertPositiveTtl(leaseTtlSeconds: number): void {
    if (!Number.isFinite(leaseTtlSeconds) || leaseTtlSeconds <= 0) {
      throw new Error("leaseTtlSeconds must be a positive number.");
    }
  }
}
