import {
  assertAppendableEvent, assertRevisionEditable, prepareReviewAction, prepareTaskCompletion, QUALITY_EVENT_SOURCES,
  type ReviewAction,
} from "../../domain/taskTracker/quality.js";
import { acquireConnection } from "./connection.js";
import { latestUnambiguousQuestion } from "../../domain/taskTracker/clarification.js";
import { randomUUID } from "node:crypto";

import type { QueryResult, QueryResultRow } from "pg";

import { buildAgentTaskContext } from "../../domain/taskTracker/agentContext.js";
import {
  buildProposalDuplicateSignature,
  createPolicyEvaluationRecord,
  evaluateProposalPolicy,
  evidenceRefsToArtifactInputs,
  isTerminalProposalTaskStatus,
  normalizeAutonomyPolicyConfig,
  normalizeProposalTitle,
  repositoryPolicyFor,
  shouldIgnoreProjectManagerProposalEvidenceOverlap,
} from "../../domain/taskTracker/autonomyPolicy.js";
import {
  FIELD_OWNERSHIP_RULES,
  assertOwnerCanUpdateFieldGroup,
} from "../../domain/taskTracker/fieldOwnership.js";
import {
  activeBlockingDependenciesForTask,
  isLeaseActiveAt,
  repositoryLeaseKeyForTask,
  taskLeaseKeyForTask,
} from "../../domain/taskTracker/queueEligibility.js";
import { assertRecoveryConfirmation, EXECUTION_TASK_STATUSES } from "../../domain/taskTracker/recovery.js";
import { assertValidTaskStatusTransition } from "../../domain/taskTracker/status.js";
import { redactSecrets } from "../../observability/redaction.js";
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
} from "../../domain/taskTracker/errors.js";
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
  ClaimRepositoryProfile,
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
  EvidenceRef,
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
  TaskComment,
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
  TaskRecord,
  TaskProposalRecord,
  TaskRevision,
  TaskRevisionInput,
  TaskStatus,
  TaskStatusChangeInput,
  TaskStep,
  TaskStepRecordInput,
  TaskTrackerClient,
  TaskLeaseRecord,
  ValidationRecordInput,
} from "../../domain/taskTracker/types.js";
import type {
  AutonomyPolicyConfig,
  DecompositionPlan,
  MergeRequestInfo,
  QualityGateResult,
  ReviewMetadata,
  SubtaskDraft,
  TaskAnalysisDecision,
} from "../../models/types.js";

export interface PostgresQueryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

export interface PostgresPoolLike extends PostgresQueryable {
  connect(): Promise<PostgresQueryable & { release(): void }>;
}

export interface PostgresTaskTrackerOptions {
  now?: () => Date;
  autonomyPolicy?: Partial<AutonomyPolicyConfig>;
  redactionEnabled?: boolean;
  redactMaxChars?: number;
}

type TaskRow = QueryResultRow & {
  id: string;
  title: string;
  description: string;
  human_summary: string | null;
  source: unknown;
  created_by: unknown;
  repository_name: string | null;
  repo_path_key: string | null;
  base_branch: string | null;
  queue: string | null;
  tags: string[];
  components: string[];
  priority: string | null;
  deadline: Date | string | null;
  status: TaskStatus;
  business_status: string | null;
  task_type: TaskRecord["taskType"];
  prompt_profile_id: string | null;
  confidence: number | null;
  acceptance_criteria: string[];
  constraints: string[];
  risk_factors: string[];
  missing_context: string[];
  field_owners: unknown;
  created_at: Date | string;
  updated_at: Date | string;
  last_synced_at: Date | string | null;
};

type TaskLeaseRow = QueryResultRow & {
  lease_id: string;
  kind: "task" | "repository";
  lease_key: string;
  task_id: string;
  repository_name: string;
  worker_id: string;
  token: string;
  expires_at: Date | string;
  heartbeat_at: Date | string;
  released_at: Date | string | null;
};

type AgentRunRow = QueryResultRow & {
  id: string;
  task_id: string;
  worker_id: string;
  stage: AgentRun["stage"];
  status: AgentRun["status"];
  thread_id: string | null;
  exit_code: number | null;
  timed_out: boolean | null;
  final_message: string | null;
  diagnostic: string | null;
  started_at: Date | string;
  completed_at: Date | string | null;
};

type QualityGateRunRow = QueryResultRow & {
  id: string;
  task_id: string;
  worker_id: string;
  status: QualityGateRun["status"];
  changed: boolean;
  tests_passed: boolean;
  lint_passed: boolean;
  gates: unknown;
  diagnostic: string;
  summary: string | null;
  created_at: Date | string;
};

type MergeRequestRecordRow = QueryResultRow & {
  id: string;
  task_id: string;
  worker_id: string;
  merge_request: unknown;
  branch: string;
  outcome: MergeRequestRecord["outcome"];
  validation_summary: string | null;
  created_at: Date | string;
};

type ReviewMetadataRecordRow = QueryResultRow & {
  id: string;
  task_id: string;
  metadata: unknown;
  created_at: Date | string;
};

type MemoryContextRefRow = QueryResultRow & {
  id: string;
  task_id: string;
  worker_id: string;
  prompt_profile_id: string;
  task_type: string;
  knowledge_section_ids: string[];
  prompt_rule_ids: string[];
  similar_failure_count: number;
  created_at: Date | string;
};

type TaskProposalRow = QueryResultRow & {
  task_id: string;
  source: "ai_proposal";
  proposed_by: string;
  proposal_reason: string;
  suggested_acceptance_criteria: string[];
  supervisor_status: TaskProposalRecord["supervisorStatus"];
  approval_policy: string;
  autonomy_level: TaskProposalRecord["autonomyLevel"];
  duplicate_signature: string;
  expected_blast_radius: string | null;
  cleanup_owner: "policy_admin";
  stale_after: Date | string | null;
  rejected_after: Date | string | null;
  approved_by: unknown | null;
  approved_at: Date | string | null;
  rejected_by: unknown | null;
  rejected_at: Date | string | null;
  rejection_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

type ProposalDuplicateCandidateRow = QueryResultRow & {
  task_id: string;
  title: string;
  status: string;
  source: unknown;
  duplicate_signature: string | null;
  evidence_overlap: boolean;
};

type ProposalEvidenceRow = QueryResultRow & {
  id: string;
  task_id: string;
  kind: EvidenceRef["kind"];
  ref: string;
  summary: string | null;
  created_at: Date | string;
};

type ProposalPolicyEvaluationRow = QueryResultRow & {
  id: string;
  task_id: string;
  decision: ProposalPolicyDecision;
  policy: string;
  allowed: boolean;
  auto_approved: boolean;
  reason: string;
  autonomy_level: TaskProposalRecord["autonomyLevel"];
  evidence_refs: unknown;
  created_at: Date | string;
};

const clone = <T>(value: T): T => structuredClone(value);

const eventRegistrationKey = (input: TaskEventInput): string | undefined => {
  const value = input.payload?.registrationKey;
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : value;

const optionalIso = (value: Date | string | null | undefined): string | undefined =>
  value === null || value === undefined ? undefined : toIso(value);

const normalizeStringArray = (values: readonly string[] | undefined): string[] =>
  [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))];

const externalRefKey = (provider: string, externalKey: string): string =>
  `${provider.trim().toLowerCase()}:${externalKey.trim().toLowerCase()}`;

const hasOwn = <T extends object, K extends PropertyKey>(
  value: T,
  key: K,
): value is T & Record<K, unknown> => Object.prototype.hasOwnProperty.call(value, key);

const REQUIRED_EXECUTION_FIELDS = [
  "repositoryName",
  "repoPathKey",
  "baseBranch",
  "queue",
] as const;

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
    const value = input[field];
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
  author: clone(author),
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

const taskSourceExternalKey = (source: unknown): string | undefined => {
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    return undefined;
  }
  const value = (source as { externalKey?: unknown }).externalKey;
  return typeof value === "string" ? value : undefined;
};

const mapLeaseRow = (row: TaskLeaseRow): TaskLeaseRecord => ({
  leaseId: row.lease_id,
  kind: row.kind,
  leaseKey: row.lease_key,
  taskId: row.task_id,
  repositoryName: row.repository_name,
  workerId: row.worker_id,
  token: row.token,
  expiresAt: toIso(row.expires_at),
  heartbeatAt: toIso(row.heartbeat_at),
  ...(row.released_at ? { releasedAt: toIso(row.released_at) } : {}),
});

const buildRepositoryProfileWhere = (
  profiles: readonly ClaimRepositoryProfile[],
  addParam: (value: unknown) => string,
): string => {
  const clauses = profiles.map((profile) => {
    const parts = [`t.repository_name = ${addParam(profile.name)}`];
    if (profile.repoPathKey) {
      parts.push(`t.repo_path_key = ${addParam(profile.repoPathKey)}`);
    }
    if (profile.queues && profile.queues.length > 0) {
      parts.push(`t.queue = ANY(${addParam(profile.queues)}::text[])`);
    }
    if (profile.tags && profile.tags.length > 0) {
      parts.push(`t.tags && ${addParam(profile.tags)}::text[]`);
    }

    return `(${parts.join(" AND ")})`;
  });

  return clauses.join(" OR ");
};

export class PostgresTaskTrackerClient implements TaskTrackerClient {
  private readonly now: () => Date;
  private readonly autonomyPolicy: AutonomyPolicyConfig;
  private readonly redactionEnabled: boolean;
  private readonly redactMaxChars: number;

  constructor(
    private readonly db: PostgresQueryable,
    options: PostgresTaskTrackerOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.autonomyPolicy = normalizeAutonomyPolicyConfig(options.autonomyPolicy);
    this.redactionEnabled = options.redactionEnabled ?? true;
    this.redactMaxChars = options.redactMaxChars ?? 4000;
  }

  async getRepositoryTaskSummary(repositoryName: string, waitingLimit: number, since?: Date): Promise<RepositoryTaskSummary> {
    const counts = await this.db.query<{ status: string; count: number }>(
      "SELECT status, count(*)::int AS count FROM tasks WHERE repository_name = $1 GROUP BY status",
      [repositoryName],
    );
    const waiting = await this.db.query<{ id: string }>(
      `SELECT id FROM tasks WHERE repository_name = $1 AND status = 'awaiting_human'
       ORDER BY updated_at ASC, id ASC LIMIT $2`,
      [repositoryName, waitingLimit],
    );
    const activity = since ? await this.db.query<{ created: number; completed: number }>(
      `SELECT
         (SELECT count(*)::int FROM tasks WHERE repository_name = $1 AND created_at >= $2) AS created,
         (SELECT count(DISTINCT e.task_id)::int FROM task_events e JOIN tasks t ON t.id = e.task_id
          WHERE t.repository_name = $1 AND e.created_at >= $2
            AND e.kind = 'task_status_changed' AND e.payload->>'to' = 'done') AS completed`,
      [repositoryName, since.toISOString()],
    ) : undefined;
    return {
      ...(activity?.rows[0] ? { activity: activity.rows[0] } : {}),
      statusCounts: Object.fromEntries(counts.rows.map(({ status, count }) => [status, count])),
      oldestWaitingIds: waiting.rows.map(({ id }) => id),
    };
  }

  async listTasks(input: ListTasksInput = {}): Promise<TaskRecord[]> {
    const params: unknown[] = [];
    const addParam = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    const clauses: string[] = [];

    if (input.statuses && input.statuses.length > 0) {
      clauses.push(`t.status = ANY(${addParam(input.statuses)}::text[])`);
    }
    if (input.repositoryName) {
      clauses.push(`t.repository_name = ${addParam(input.repositoryName)}`);
    }
    if (input.search) {
      const term = addParam(input.search.text);
      const repositories = addParam(input.search.repositoryNames);
      clauses.push(`(
        strpos(lower(t.id), lower(${term})) > 0
        OR strpos(lower(t.title), lower(${term})) > 0
        OR strpos(lower(t.repository_name), lower(${term})) > 0
        OR t.repository_name = ANY(${repositories}::text[])
      )`);
    }
    if (input.proposal) {
      const statusClause = input.proposal.supervisorStatus
        ? `AND proposal.supervisor_status = ${addParam(input.proposal.supervisorStatus)}`
        : "";
      clauses.push(`EXISTS (
        SELECT 1 FROM task_proposals proposal WHERE proposal.task_id = t.id ${statusClause}
      )`);
    }
    if (input.after) {
      const updatedAt = addParam(input.after.updatedAt);
      const id = addParam(input.after.id);
      clauses.push(`(t.updated_at < ${updatedAt} OR (t.updated_at = ${updatedAt} AND t.id > ${id}))`);
    }
    if (input.queue) {
      clauses.push(`t.queue = ${addParam(input.queue)}`);
    }
    if (input.priority) {
      clauses.push(`t.priority = ${addParam(input.priority)}`);
    }
    if (input.tag) {
      clauses.push(`${addParam(input.tag)} = ANY(t.tags)`);
    }
    if (input.workerId) {
      const nowRef = addParam(this.nowIso());
      const workerRef = addParam(input.workerId);
      clauses.push(`
        EXISTS (
          SELECT 1
          FROM task_leases lease
          WHERE lease.task_id = t.id
            AND lease.worker_id = ${workerRef}
            AND lease.released_at IS NULL
            AND lease.expires_at > ${nowRef}
        )
      `);
    }

    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const limitRef = addParam(limit);
    const result = await this.db.query<{ id: string }>(
      `
        SELECT t.id
        FROM tasks t
        ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
        ORDER BY t.updated_at DESC, t.id ASC
        LIMIT ${limitRef}
      `,
      params,
    );

    return Promise.all(result.rows.map((row) => this.getTask(row.id)));
  }

  async listActiveLeases(): Promise<TaskLeaseRecord[]> {
    const result = await this.db.query<TaskLeaseRow>(
      `
        SELECT *
        FROM task_leases
        WHERE released_at IS NULL AND expires_at > $1
        ORDER BY expires_at, lease_id
      `,
      [this.nowIso()],
    );

    return result.rows.map(mapLeaseRow);
  }

  async createTask(input: CreateTaskInput): Promise<TaskRecord> {
    const task = this.createTaskRecord(input);
    await this.withTransaction(async (client) => {
      await this.assertExternalRefsAvailable(client, task.externalRefs);
      await this.insertTaskRecord(client, task);
    });

    return clone(task);
  }

  async proposeTask(input: ProposeTaskInput): Promise<TaskRecord> {
    if (input.source !== "ai_proposal") {
      throw new Error("proposeTask only accepts source=ai_proposal.");
    }

    return this.withTransaction(async (client) => {
      if (input.idempotencyKey) {
        const existing = await this.findIdempotency<TaskRecord>(
          client,
          "proposeTask",
          input.idempotencyKey,
        );
        if (existing.found) {
          return clone(existing.response);
        }
      }

      const duplicateSignature = buildProposalDuplicateSignature(input);
      const duplicateTaskId = await this.findDuplicateProposalTaskId(
        client,
        input,
        duplicateSignature,
      );
      if (duplicateTaskId) {
        throw new DuplicateTaskProposalError(duplicateTaskId, duplicateSignature);
      }

      const policy = evaluateProposalPolicy(
        input,
        this.autonomyPolicy,
        await this.countProposalWindows(client, input.repositoryName, this.now()),
      );
      if (policy.decision === "blocked") {
        throw new ProposalPolicyError(policy.decision, policy.reason);
      }

      const createdAt = this.nowIso();
      const task = this.createTaskRecord({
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
        status: policy.autoApproved ? "ready" : "triage",
        taskType: input.taskType ?? "unknown",
        ...(input.promptProfileId ? { promptProfileId: input.promptProfileId } : {}),
        acceptanceCriteria: input.suggestedAcceptanceCriteria,
        riskFactors: input.riskFactors ?? [],
        externalRefs: input.idempotencyKey
          ? [{ provider: "ai_proposal", externalKey: input.idempotencyKey }]
          : [],
        createdAt,
      });
      const policyEvaluation = createPolicyEvaluationRecord({
        taskId: task.id,
        decision: policy.decision,
        policy: policy.approvalPolicy,
        allowed: policy.allowed,
        autoApproved: policy.autoApproved,
        reason: policy.reason,
        autonomyLevel: input.autonomyLevel,
        evidenceRefs: input.evidenceRefs,
        createdAt,
      });
      task.proposal = {
        taskId: task.id,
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

      await this.assertExternalRefsAvailable(client, task.externalRefs);
      await this.insertTaskRecord(client, task);
      await this.insertArtifacts(
        client,
        task.id,
        evidenceRefsToArtifactInputs(input.evidenceRefs),
        createdAt,
      );
      await this.insertProposalRecord(client, task.proposal);
      await this.insertProposalEvidence(client, task.id, input.evidenceRefs, createdAt);
      await this.insertProposalPolicyEvaluation(client, policyEvaluation);
      await this.insertProposalPolicyAudit(
        client,
        task.id,
        policyEvaluation,
        policy.supervisorStatus === "auto_approved"
          ? "Proposal auto-approved by policy."
          : "AI task proposal created.",
        createdAt,
      );
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId: task.id,
        kind:
          policy.supervisorStatus === "auto_approved"
            ? "task_proposal_auto_approved"
            : "task_proposal_created",
        source: "policy_admin",
        message: policy.reason,
        payload: {
          proposedBy: input.proposedBy,
          proposalReason: input.proposalReason,
        },
        createdAt,
      });
      await this.recordProposalRateWindow(client, input.repositoryName, this.now());

      const result = await this.getTaskUsing(client, task.id);
      if (input.idempotencyKey) {
        await this.storeIdempotency(client, "proposeTask", input.idempotencyKey, result);
      }
      return result;
    });
  }

  async approveProposal(
    taskId: string,
    input: ApproveProposalInput,
  ): Promise<void> {
    const operation = `approveProposal:${taskId}`;
    await this.withTransaction(async (client) => {
      if (input.idempotencyKey) {
        const existing = await this.findIdempotency<null>(
          client,
          operation,
          input.idempotencyKey,
        );
        if (existing.found) {
          return;
        }
      }

      await client.query("SELECT status FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
      const task = await this.getTaskUsing(client, taskId);
      const revision = task.revisions.at(-1)?.revisionNumber ?? 0;
      if (input.expectedRevisionNumber !== undefined && input.expectedRevisionNumber !== revision) {
        throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, revision);
      }
      const proposal = this.requireProposal(task);
      if (proposal.supervisorStatus === "approved") {
        if (input.idempotencyKey) {
          await this.storeIdempotency(client, operation, input.idempotencyKey, null);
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
      assertValidTaskStatusTransition(task.status, "ready");
      const createdAt = this.nowIso();
      await client.query(
        `
          UPDATE task_proposals
          SET supervisor_status = 'approved',
              approved_by = $2::jsonb,
              approved_at = $3,
              updated_at = $3
          WHERE task_id = $1
        `,
        [taskId, JSON.stringify(input.actor), createdAt],
      );
      await client.query(
        "UPDATE tasks SET status = 'ready', updated_at = $2 WHERE id = $1",
        [taskId, createdAt],
      );
      await this.updateDuplicateSignatureStatus(client, taskId, "approved", null);

      const evaluation = createPolicyEvaluationRecord({
        taskId,
        decision: "approved",
        policy: proposal.approvalPolicy,
        allowed: true,
        autoApproved: false,
        reason: input.reason ?? "Proposal approved by supervisor.",
        autonomyLevel: proposal.autonomyLevel,
        evidenceRefs: proposal.evidenceRefs,
        createdAt,
      });
      await this.insertProposalPolicyEvaluation(client, evaluation);
      await this.insertProposalPolicyAudit(
        client,
        taskId,
        evaluation,
        "Proposal approved.",
        createdAt,
      );
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: "task_proposal_approved",
        source: input.actor.owner,
        actor: clone(input.actor),
        message: input.reason ?? "Proposal approved by supervisor.",
        createdAt,
      });
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: "task_status_changed",
        source: input.actor.owner,
        actor: clone(input.actor),
        message: input.reason ?? "Approved proposal moved to executable queue.",
        payload: { from: task.status, to: "ready" },
        createdAt,
      });

      if (input.idempotencyKey) {
        await this.storeIdempotency(client, operation, input.idempotencyKey, null);
      }
    });
  }

  async rejectProposal(
    taskId: string,
    input: RejectProposalInput,
  ): Promise<void> {
    const operation = `rejectProposal:${taskId}`;
    await this.withTransaction(async (client) => {
      if (input.idempotencyKey) {
        const existing = await this.findIdempotency<null>(
          client,
          operation,
          input.idempotencyKey,
        );
        if (existing.found) {
          return;
        }
      }

      await client.query("SELECT status FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
      const task = await this.getTaskUsing(client, taskId);
      const revision = task.revisions.at(-1)?.revisionNumber ?? 0;
      if (input.expectedRevisionNumber !== undefined && input.expectedRevisionNumber !== revision) {
        throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, revision);
      }
      const proposal = this.requireProposal(task);
      if (proposal.supervisorStatus === "rejected") {
        if (input.idempotencyKey) {
          await this.storeIdempotency(client, operation, input.idempotencyKey, null);
        }
        return;
      }
      if (proposal.supervisorStatus !== "proposed") {
        throw new TaskProposalStateError(
          taskId,
          `expected proposed status, got ${proposal.supervisorStatus}.`,
        );
      }

      assertValidTaskStatusTransition(task.status, "cancelled");
      const createdAt = this.nowIso();
      const cleanup = this.proposalCleanupMetadata(createdAt, "rejected");
      await client.query(
        `
          UPDATE task_proposals
          SET supervisor_status = 'rejected',
              rejected_by = $2::jsonb,
              rejected_at = $3,
              rejection_reason = $4,
              rejected_after = $5,
              updated_at = $3
          WHERE task_id = $1
        `,
        [
          taskId,
          JSON.stringify(input.actor),
          createdAt,
          input.reason,
          cleanup.rejectedAfter ?? null,
        ],
      );
      await client.query(
        `
          UPDATE proposal_cleanup_metadata
          SET rejected_after = $2,
              last_evaluated_at = $3
          WHERE task_id = $1
        `,
        [taskId, cleanup.rejectedAfter ?? null, createdAt],
      );
      await client.query(
        "UPDATE tasks SET status = 'cancelled', updated_at = $2 WHERE id = $1",
        [taskId, createdAt],
      );
      await this.updateDuplicateSignatureStatus(client, taskId, "rejected", createdAt);

      const evaluation = createPolicyEvaluationRecord({
        taskId,
        decision: "rejected",
        policy: proposal.approvalPolicy,
        allowed: false,
        autoApproved: false,
        reason: input.reason,
        autonomyLevel: proposal.autonomyLevel,
        evidenceRefs: proposal.evidenceRefs,
        createdAt,
      });
      await this.insertProposalPolicyEvaluation(client, evaluation);
      await this.insertProposalPolicyAudit(
        client,
        taskId,
        evaluation,
        "Proposal rejected.",
        createdAt,
      );
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: "task_proposal_rejected",
        source: input.actor.owner,
        actor: clone(input.actor),
        message: input.reason,
        createdAt,
      });
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: "task_status_changed",
        source: input.actor.owner,
        actor: clone(input.actor),
        message: input.reason,
        payload: { from: task.status, to: "cancelled" },
        createdAt,
      });

      if (input.idempotencyKey) {
        await this.storeIdempotency(client, operation, input.idempotencyKey, null);
      }
    });
  }

  async cleanupProposals(
    input: ProposalCleanupInput = {},
  ): Promise<ProposalCleanupResult> {
    const nowIso = input.now ?? this.nowIso();
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const stale = await this.db.query<{ task_id: string }>(
      `
        SELECT task_id
        FROM task_proposals
        WHERE supervisor_status = 'proposed'
          AND stale_after IS NOT NULL
          AND stale_after <= $1
        ORDER BY stale_after, task_id
        LIMIT $2
      `,
      [nowIso, limit],
    );
    const staleRejected: string[] = [];
    for (const row of stale.rows) {
      await this.rejectProposal(row.task_id, {
        actor: { owner: "policy_admin", id: "proposal-cleanup" },
        reason: "Stale proposal rejected by cleanup policy.",
      });
      staleRejected.push(row.task_id);
    }

    const rejectedRetained: string[] = [];
    await this.withTransaction(async (client) => {
      const retained = await client.query<{ task_id: string }>(
        `
          SELECT task_id
          FROM task_proposals
          WHERE supervisor_status = 'rejected'
            AND rejected_after IS NOT NULL
            AND rejected_after <= $1
          ORDER BY rejected_after, task_id
          LIMIT $2
        `,
        [nowIso, Math.max(limit - staleRejected.length, 0)],
      );
      for (const row of retained.rows) {
        await client.query(
          `
            UPDATE proposal_cleanup_metadata
            SET last_evaluated_at = $2
            WHERE task_id = $1
          `,
          [row.task_id, nowIso],
        );
        rejectedRetained.push(row.task_id);
      }
    });

    return { staleRejected, rejectedRetained };
  }

  async updateTaskRevision(
    taskId: string,
    input: TaskRevisionInput,
  ): Promise<TaskRecord> {
    return this.withTransaction(async (client) => {
      const locked = await client.query<{ status: TaskStatus }>(
        "SELECT status FROM tasks WHERE id = $1 FOR UPDATE",
        [taskId],
      );
      const status = locked.rows[0]?.status;
      if (!status) {
        throw new TaskNotFoundError(taskId);
      }
      if (input.expectedStatus !== undefined && status !== input.expectedStatus) {
        throw new TaskWriteConflictError(taskId, "status", input.expectedStatus, status);
      }
      const task = await this.getTaskUsing(client, taskId);
      assertRevisionEditable(task);
      const previous = task.revisions.at(-1);
      if (!previous) {
        throw new Error(`Task ${taskId} has no previous revision.`);
      }
      if (input.expectedRevisionNumber !== undefined && previous.revisionNumber !== input.expectedRevisionNumber) {
        throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, previous.revisionNumber);
      }

      const createdAt = this.nowIso();
      const revisionOwner = requireRevisionOwner(input.owner);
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
        ...(input.externalSnapshot
          ? { externalSnapshot: clone(input.externalSnapshot) }
          : {}),
        ...(input.externalRevisionId
          ? { externalRevisionId: input.externalRevisionId }
          : {}),
        ...(input.requiresReanalysis ? { requiresReanalysis: true } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        createdAt,
      };

      const fieldOwners = task.fieldOwners.map((ownership) =>
        ownership.group === "human_input"
          ? { ...ownership, owner: revisionOwner, updatedAt: createdAt }
          : ownership,
      );

      await client.query(
        `
          UPDATE tasks
          SET title = $2,
              description = $3,
              human_summary = $4,
              acceptance_criteria = $5,
              constraints = $6,
              risk_factors = $7,
              missing_context = $8,
              field_owners = $9::jsonb,
              updated_at = $10
          WHERE id = $1
        `,
        [
          taskId,
          revision.title,
          revision.description,
          revision.humanSummary ?? null,
          revision.acceptanceCriteria,
          revision.constraints,
          revision.riskFactors,
          revision.missingContext,
          JSON.stringify(fieldOwners),
          createdAt,
        ],
      );
      await this.insertRevision(client, revision);
      await this.insertEvent(client, {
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

      return this.getTaskUsing(client, taskId);
    });
  }

  async updateExternalTaskFields(
    taskId: string,
    input: ExternalTaskFieldUpdateInput,
  ): Promise<TaskRecord> {
    if (input.owner !== "external_source") {
      throw new Error("Only external_source can update external task fields.");
    }

    return this.withTransaction(async (client) => {
      await this.ensureTaskExists(client, taskId);
      const updatedAt = this.nowIso();
      const changedFields: string[] = [];
      const values: unknown[] = [taskId];
      const assignments: string[] = [];
      const setField = (column: string, value: unknown): void => {
        values.push(value);
        assignments.push(`${column} = $${values.length}`);
      };

      if (hasOwn(input, "queue")) {
        setField("queue", typeof input.queue === "string" && input.queue.trim() ? input.queue : null);
        changedFields.push("queue");
      }
      if (input.tags !== undefined) {
        setField("tags", normalizeStringArray(input.tags));
        changedFields.push("tags");
      }
      if (input.components !== undefined) {
        setField("components", normalizeStringArray(input.components));
        changedFields.push("components");
      }
      if (hasOwn(input, "priority")) {
        setField(
          "priority",
          typeof input.priority === "string" && input.priority.trim()
            ? input.priority
            : null,
        );
        changedFields.push("priority");
      }
      if (hasOwn(input, "deadline")) {
        setField(
          "deadline",
          typeof input.deadline === "string" && input.deadline.trim()
            ? input.deadline
            : null,
        );
        changedFields.push("deadline");
      }
      if (hasOwn(input, "businessStatus")) {
        setField(
          "business_status",
          typeof input.businessStatus === "string" && input.businessStatus.trim()
            ? input.businessStatus
            : null,
        );
        changedFields.push("businessStatus");
      }
      if (input.lastSyncedAt) {
        setField("last_synced_at", input.lastSyncedAt);
      }
      setField("updated_at", updatedAt);

      await client.query(
        `
          UPDATE tasks
          SET ${assignments.join(", ")}
          WHERE id = $1
        `,
        values,
      );

      if (input.externalRef) {
        const refValues: unknown[] = [taskId, input.externalRef.provider, input.externalRef.externalKey];
        const refAssignments: string[] = [];
        const setRefField = (column: string, value: unknown): void => {
          refValues.push(value);
          refAssignments.push(`${column} = $${refValues.length}`);
        };
        if (hasOwn(input.externalRef, "businessStatus")) {
          setRefField(
            "business_status",
            typeof input.externalRef.businessStatus === "string" &&
              input.externalRef.businessStatus.trim()
              ? input.externalRef.businessStatus
              : null,
          );
        }
        if (input.externalRef.lastSeenAt) {
          setRefField("last_seen_at", input.externalRef.lastSeenAt);
        }
        if (refAssignments.length > 0) {
          await client.query(
            `
              UPDATE task_external_refs
              SET ${refAssignments.join(", ")}
              WHERE task_id = $1
                AND lower(provider) = lower($2)
                AND lower(external_key) = lower($3)
            `,
            refValues,
          );
        }
      }

      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: "external_fields_updated",
        source: input.owner,
        actor: clone(input.author),
        ...(input.reason ? { message: input.reason } : {}),
        payload: { changedFields },
        createdAt: updatedAt,
      });

      return this.getTaskUsing(client, taskId);
    });
  }

  async attachExternalRef(
    taskId: string,
    input: TaskExternalRefInput,
  ): Promise<TaskRecord> {
    return this.withTransaction(async (client) => {
      await this.ensureTaskExists(client, taskId);
      const createdAt = this.nowIso();
      const ref = createExternalRefs(taskId, [input], createdAt)[0];
      if (!ref) {
        throw new Error("External ref was not created.");
      }
      await this.assertExternalRefsAvailable(client, [ref]);
      await this.insertExternalRef(client, ref);
      await this.insertEvent(client, {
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
      await this.touchTask(client, taskId, createdAt);

      return this.getTaskUsing(client, taskId);
    });
  }

  async recoverAbandonedTask(taskId: string, input: RecoverAbandonedTaskInput): Promise<TaskRecord> {
    assertRecoveryConfirmation(input);
    return this.withTransaction(async (client) => {
      const locked = await client.query<{ status: TaskStatus }>(
        "SELECT status FROM tasks WHERE id = $1 FOR UPDATE", [taskId],
      );
      const from = locked.rows[0]?.status;
      if (!from) throw new TaskNotFoundError(taskId);
      if (from !== input.expectedStatus) throw new Error("Task state changed; refresh before recovery.");
      const task = await this.getTaskUsing(client, taskId);
      const now = this.nowIso();
      const active = await client.query(
        `SELECT 1 FROM task_leases
         WHERE released_at IS NULL AND expires_at > $3
           AND (task_id = $1 OR (kind = 'repository' AND lease_key = $2)) LIMIT 1`,
        [taskId, repositoryLeaseKeyForTask(task), now],
      );
      if (active.rows.length) throw new Error("Cannot recover a task while its checkout has active leases.");
      const to: TaskStatus = from === "fixing_review" ? "review" : "ready";
      await client.query("UPDATE tasks SET status = $2, updated_at = $3 WHERE id = $1", [taskId, to, now]);
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`, taskId, kind: "task_status_changed", source: input.actor.owner,
        actor: clone(input.actor), message: input.reason,
        payload: { from, to, previousExecutorStopped: true, recovery: "operator_confirmed" },
        createdAt: now,
      });
      return this.getTaskUsing(client, taskId);
    });
  }

  async markReady(taskId: string, reason?: string, input?: TaskStatusChangeInput): Promise<void> {
    const task = await this.getTask(taskId);
    assertReadyFields(task);
    await this.setStatus(taskId, "ready", reason ?? "Task marked ready.", input);
  }

  async getTask(taskId: string): Promise<TaskRecord> {
    return this.getTaskUsing(this.db, taskId);
  }

  async findTaskByExternalRef(
    provider: string,
    externalKey: string,
  ): Promise<TaskRecord | null> {
    const result = await this.db.query<{ task_id: string }>(
      `
        SELECT task_id
        FROM task_external_refs
        WHERE lower(provider) = lower($1) AND lower(external_key) = lower($2)
        LIMIT 1
      `,
      [provider, externalKey],
    );
    const taskId = result.rows[0]?.task_id;
    return taskId ? this.getTask(taskId) : null;
  }

  async getAgentTaskContext(taskId: string): Promise<AgentTaskContext> {
    return buildAgentTaskContext(await this.getTask(taskId));
  }

  async qualityTasks(repository?: string): Promise<QualityTask[]> {
    // Limit tasks first. Each row contributes at most one gate run, one revision
    // and one event per trusted kind, without loading comments or raw snapshots.
    const { rows } = await this.db.query<TaskRow & {
      events: QueryResultRow[]; revision: QueryResultRow | null; gate: QualityGateRunRow | null;
    }>(`
      WITH selected AS (
        SELECT id, title, status, repository_name, risk_factors, updated_at FROM tasks
        WHERE ($1::text IS NULL OR repository_name = $1)
        ORDER BY updated_at DESC, id LIMIT 101
      )
      SELECT t.*,
        ARRAY(SELECT row_to_json(latest) FROM (
          SELECT DISTINCT ON (e.kind) e.* FROM task_events e
          WHERE e.task_id = t.id AND e.kind = ANY($2::text[])
            AND (($3::jsonb ->> e.kind) IS NULL OR e.source = ($3::jsonb ->> e.kind))
          ORDER BY e.kind, e.created_at DESC, e.insertion_order DESC NULLS LAST, e.id DESC
        ) latest ORDER BY latest.created_at, latest.insertion_order NULLS FIRST, latest.id) AS events,
        (SELECT to_jsonb(r) - 'external_snapshot' FROM task_revisions r WHERE r.task_id = t.id
           ORDER BY r.revision_number DESC LIMIT 1) AS revision,
        (SELECT row_to_json(g) FROM quality_gate_runs g WHERE g.task_id = t.id
           ORDER BY g.created_at DESC, g.insertion_order DESC NULLS LAST, g.id DESC LIMIT 1) AS gate
      FROM selected t ORDER BY t.updated_at DESC, t.id`,
      [repository ?? null, [...QUALITY_EVENT_SOURCES.keys()], JSON.stringify(Object.fromEntries(QUALITY_EVENT_SOURCES))]);
    return rows.map(t => ({
      id: t.id, title: t.title, status: t.status, repositoryName: t.repository_name ?? undefined,
      riskFactors: t.risk_factors ?? [], updatedAt: toIso(t.updated_at), events: t.events.map(e => this.mapEvent(e)),
      revisions: t.revision ? [this.mapRevision(t.revision)] : [],
      qualityGateRuns: t.gate ? [this.mapQualityGateRun(t.gate, [])] : [],
    }));
  }

  async requestRework(taskId: string, input: RequestReworkInput): Promise<void> {
    await this.applyReviewAction(taskId, { stage: "postmerge", input });
  }

  async decidePremerge(taskId: string, decision: "approve" | "rework", input: PremergeDecisionInput): Promise<void> {
    await this.applyReviewAction(taskId, { stage: "premerge", decision, input });
  }

  private async applyReviewAction(taskId: string, action: ReviewAction): Promise<void> {
    await this.withTransaction(async client => {
      await this.lockTask(client, taskId);
      const task = await this.getTaskUsing(client, taskId);
      const now = this.nowIso();
      const active = await client.query(
        "SELECT 1 FROM task_leases WHERE task_id = $1 AND released_at IS NULL AND expires_at > $2 LIMIT 1",
        [taskId, now],
      );
      const change = prepareReviewAction(task, action, now, active.rows.length > 0, text => this.redact(text));
      if ("approval" in change) {
        await this.insertEvent(client, change.approval);
        await this.touchTask(client, taskId, now);
        return;
      }
      assertReadyFields(task);
      const { revision, comment, events } = change;
      await this.insertRevision(client, revision);
      await client.query(
        `INSERT INTO task_comments (id, task_id, kind, author, body, payload, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7)`,
        [comment.id, taskId, comment.kind, JSON.stringify(comment.author), comment.body, JSON.stringify(comment.payload), now],
      );
      for (const event of events) await this.insertEvent(client, event);
      await client.query("UPDATE tasks SET status = 'ready', updated_at = $2 WHERE id = $1", [taskId, now]);
    });
  }

  async prioritize(id: string, priority: string, actor: TaskActor): Promise<void> {
    await this.withTransaction(async client => {
      const now = this.nowIso();
      const { rows } = await client.query<{ status: TaskStatus }>("SELECT status FROM tasks WHERE id=$1 FOR UPDATE", [id]);
      if (!rows[0]) throw new TaskNotFoundError(id);
      if (rows[0].status !== "ready") throw new TaskWriteConflictError(id, "status", "ready", rows[0].status);
      await client.query("UPDATE tasks SET priority=$2, updated_at=$3 WHERE id=$1", [id, priority, now]);
      await this.insertEvent(client, { id: `evt_${randomUUID()}`, taskId: id, kind: "priority_changed",
        source: "human", actor, message: priority, createdAt: now });
    });
  }

  async consoleTasks(since: string, repository?: string) {
    // One snapshot, without hydrating attachments, comments and revisions for each task.
    const { rows } = await this.db.query<TaskRow & { events: QueryResultRow[]; decisions: QueryResultRow[] }>(`
      WITH selected AS (
        SELECT id, title, status, priority, repository_name, updated_at FROM tasks
        WHERE ($1::text IS NULL OR repository_name=$1)
        ORDER BY updated_at DESC, id LIMIT 500
      )
      SELECT t.*,
        ARRAY(SELECT row_to_json(e) FROM task_events e WHERE e.task_id=t.id AND e.created_at >= $2
          ORDER BY e.created_at, e.insertion_order NULLS FIRST, e.id) AS events,
        ARRAY(SELECT row_to_json(d) FROM task_decisions d WHERE d.task_id=t.id AND d.created_at >= $2
          ORDER BY d.created_at DESC LIMIT 10) AS decisions
      FROM selected t ORDER BY t.updated_at DESC, t.id`, [repository ?? null, since]);
    return rows.map(t => ({
      id: t.id, title: t.title, status: t.status, priority: t.priority ?? undefined,
      repositoryName: t.repository_name ?? undefined, updatedAt: toIso(t.updated_at),
      events: t.events.map(e => this.mapEvent(e)), decisions: t.decisions.map(d => this.mapDecision(d)),
    }));
  }

  async appendEvent(taskId: string, input: TaskEventInput): Promise<void> {
    assertAppendableEvent(taskId, input);
    await this.withTransaction(async (client) => {
      await this.lockTask(client, taskId);
      const createdAt = input.createdAt ?? this.nowIso();
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: input.kind,
        source: input.source,
        ...(input.actor ? { actor: clone(input.actor) } : {}),
        ...(input.message ? { message: input.message } : {}),
        ...(input.payload ? { payload: clone(input.payload) } : {}),
        createdAt,
      });
      await this.touchTask(client, taskId, createdAt);
    });
  }

  async appendEventOnce(taskId: string, input: TaskEventInput): Promise<boolean> {
    assertAppendableEvent(taskId, input);
    const registrationKey = eventRegistrationKey(input);
    if (!registrationKey) {
      await this.appendEvent(taskId, input);
      return true;
    }

    return this.withTransaction(async (client) => {
      await this.lockTask(client, taskId);
      const createdAt = input.createdAt ?? this.nowIso();
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1))",
        [`${taskId}:${input.kind}:${registrationKey}`],
      );
      const existing = await client.query<{ exists: number }>(
        `
          SELECT 1 AS exists
          FROM task_events
          WHERE task_id = $1
            AND kind = $2
            AND payload->>'registrationKey' = $3
          LIMIT 1
        `,
        [taskId, input.kind, registrationKey],
      );
      if (existing.rows.length > 0) {
        return false;
      }

      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: input.kind,
        source: input.source,
        ...(input.actor ? { actor: clone(input.actor) } : {}),
        ...(input.message ? { message: input.message } : {}),
        ...(input.payload ? { payload: clone(input.payload) } : {}),
        createdAt,
      });
      await this.touchTask(client, taskId, createdAt);
      return true;
    });
  }

  async appendComment(taskId: string, input: CommentInput): Promise<void> {
    const createdAt = input.createdAt ?? this.nowIso();
    const comment = this.redact({
      body: input.body ?? null,
      payload: input.payload ? clone(input.payload) : null,
      externalRef: input.externalRef ? clone(input.externalRef) : null,
    });
    await this.withTransaction(async (client) => {
      await this.ensureTaskExists(client, taskId);
      await client.query(
        `
          INSERT INTO task_comments (
            id, task_id, kind, author, body, payload, external_ref, created_at
          )
          VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7::jsonb, $8)
        `,
        [
          `comment_${randomUUID()}`,
          taskId,
          input.kind,
          JSON.stringify(input.author),
          comment.body,
          comment.payload ? JSON.stringify(comment.payload) : null,
          comment.externalRef ? JSON.stringify(comment.externalRef) : null,
          createdAt,
        ],
      );
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: "task_comment_created",
        source: input.author.owner,
        actor: clone(input.author),
        payload: { messageKind: input.kind },
        createdAt,
      });
      await this.touchTask(client, taskId, createdAt);
    });
  }

  async setStatus(taskId: string, status: TaskStatus, reason?: string, input: TaskStatusChangeInput = {}): Promise<void> {
    await this.withTransaction(async (client) => {
      const result = await client.query<{ status: TaskStatus; updated_at: Date | string }>(
        "SELECT status, updated_at FROM tasks WHERE id = $1 FOR UPDATE",
        [taskId],
      );
      const current = result.rows[0]?.status;
      if (!current) {
        throw new TaskNotFoundError(taskId);
      }
      if (input.expectedStatus !== undefined && current !== input.expectedStatus) {
        throw new TaskWriteConflictError(taskId, "status", input.expectedStatus, current);
      }
      if (input.expectedUpdatedAt !== undefined) {
        const updatedAt = toIso(result.rows[0]!.updated_at);
        if (input.expectedUpdatedAt !== updatedAt) {
          throw new TaskWriteConflictError(taskId, "updatedAt", input.expectedUpdatedAt, updatedAt);
        }
      }
      if (input.expectedRevisionNumber !== undefined) {
        const latest = await client.query<{ revision_number: number }>(
          "SELECT revision_number FROM task_revisions WHERE task_id = $1 ORDER BY revision_number DESC LIMIT 1",
          [taskId],
        );
        const currentRevision = latest.rows[0]?.revision_number ?? 0;
        if (currentRevision !== input.expectedRevisionNumber) {
          throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, currentRevision);
        }
      }
      if (current === status) {
        return;
      }

      assertValidTaskStatusTransition(current, status);
      const createdAt = this.nowIso();
      const merged = status === "done" ? prepareTaskCompletion(await this.getTaskUsing(client, taskId), input, createdAt) : undefined;
      await client.query("UPDATE tasks SET status = $2, updated_at = $3 WHERE id = $1", [
        taskId,
        status,
        createdAt,
      ]);
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: "task_status_changed",
        source: input.actor?.owner ?? "worker_agent",
        ...(input.actor ? { actor: clone(input.actor) } : {}),
        message: reason ?? `Task status changed from ${current} to ${status}.`,
        payload: { from: current, to: status },
        createdAt,
      });
      if (merged) await this.insertEvent(client, merged);
    });
  }

  async recordDecision(
    taskId: string,
    input: TaskDecisionInput,
  ): Promise<TaskDecision> {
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

    await this.withTransaction(async (client) => {
      await this.ensureTaskExists(client, taskId);
      await client.query(
        `
          INSERT INTO task_decisions (
            id, task_id, kind, schema_version, source, author_id, worker_id,
            payload, created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
        `,
        [
          decision.id,
          decision.taskId,
          decision.kind,
          decision.schemaVersion,
          decision.source,
          decision.authorId ?? null,
          decision.workerId ?? null,
          JSON.stringify(decision.payload),
          decision.createdAt,
        ],
      );
      await this.touchTask(client, taskId, createdAt);
    });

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
    const updatedAt = this.nowIso();
    await this.withTransaction(async (client) => {
      await this.ensureTaskExists(client, taskId);
      const planId = input.planId ?? (await this.findActivePlanId(client, taskId));
      const attempt = input.attempt ?? 1;
      const artifacts = await this.insertArtifacts(client, taskId, input.artifacts ?? [], updatedAt);
      const existing = await client.query<{ id: string }>(
        `
          SELECT id
          FROM task_steps
          WHERE task_id = $1 AND plan_id = $2 AND kind = $3 AND attempt = $4
          ORDER BY created_at, id
          LIMIT 1
        `,
        [taskId, planId, input.kind, attempt],
      );
      const stepId = existing.rows[0]?.id ?? `step_${randomUUID()}`;

      if (existing.rowCount && existing.rowCount > 0) {
        await client.query(
          `
            UPDATE task_steps
            SET status = $5,
                input_context_hash = COALESCE($6, input_context_hash),
                output_summary = COALESCE($7, output_summary),
                failure_kind = COALESCE($8, failure_kind),
                diagnostic = COALESCE($9, diagnostic),
                updated_at = $10
            WHERE id = $1 AND task_id = $2 AND plan_id = $3 AND kind = $4
          `,
          [
            stepId,
            taskId,
            planId,
            input.kind,
            input.status,
            input.inputContextHash ?? null,
            input.outputSummary ? this.redact(input.outputSummary) : null,
            input.failureKind ?? null,
            input.diagnostic ? this.redact(input.diagnostic) : null,
            updatedAt,
          ],
        );
      } else {
        await client.query(
          `
            INSERT INTO task_steps (
              id, task_id, plan_id, kind, attempt, status, input_context_hash,
              output_summary, failure_kind, diagnostic, created_at, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
          `,
          [
            stepId,
            taskId,
            planId,
            input.kind,
            attempt,
            input.status,
            input.inputContextHash ?? null,
            input.outputSummary ? this.redact(input.outputSummary) : null,
            input.failureKind ?? null,
            input.diagnostic ? this.redact(input.diagnostic) : null,
            updatedAt,
          ],
        );
      }

      for (const artifact of artifacts) {
        await client.query(
          `
            INSERT INTO task_step_artifacts (step_id, artifact_id)
            VALUES ($1, $2)
            ON CONFLICT DO NOTHING
          `,
          [stepId, artifact.id],
        );
      }
      await client.query("UPDATE task_plans SET updated_at = $2 WHERE id = $1", [
        planId,
        updatedAt,
      ]);
      await this.insertEvent(client, {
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
      await this.touchTask(client, taskId, updatedAt);
    });
  }

  async askClarification(
    taskId: string,
    question: ClarificationQuestionInput,
  ): Promise<void> {
    const workerId = question.workerId ?? "worker";
    await this.appendComment(taskId, {
      kind: "question",
      author: { owner: "worker_agent", id: workerId },
      body: question.question,
      payload: {
        workerId,
        summary: question.summary,
        blockingReason: question.blockingReason,
        question: question.question,
        options: question.options,
        resumeHint: question.resumeHint,
        ...(question.threadId ? { threadId: question.threadId } : {}),
      },
    });
    await this.appendEvent(taskId, {
      kind: "clarification_requested",
      source: "worker_agent",
      actor: { owner: "worker_agent", id: workerId },
      message: question.summary,
      payload: { blockingReason: question.blockingReason },
    });
  }

  async recordHumanAnswer(taskId: string, input: HumanAnswerInput): Promise<void> {
    const current = await this.getTask(taskId);
    const questionId = input.questionId ?? latestUnambiguousQuestion(current.comments)?.id;
    await this.appendComment(taskId, {
      kind: "answer",
      author: clone(input.author),
      body: input.body,
      payload: {
        ...(questionId ? { questionId: questionId } : {}),
        ...(input.command ? { command: input.command } : {}),
      },
    });
    await this.appendEvent(taskId, {
      kind: "human_answer_recorded",
      source: input.author.owner,
      actor: clone(input.author),
      payload: { questionId: questionId },
    });
    const task = await this.getTask(taskId);
    if (
      task.status === "awaiting_human" ||
      task.status === "blocked" ||
      task.status === "failed"
    ) {
      await this.setStatus(taskId, "ready", "Human answer recorded; task is ready to resume.");
    }
  }

  async recordAgentRun(taskId: string, input: AgentRunInput): Promise<void> {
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

    await this.withTransaction(async (client) => {
      await this.ensureTaskExists(client, taskId);
      await client.query(
        `
          INSERT INTO agent_runs (
            id, task_id, worker_id, stage, status, thread_id, exit_code,
            timed_out, final_message, diagnostic, started_at, completed_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        `,
        [
          run.id,
          run.taskId,
          run.workerId,
          run.stage,
          run.status,
          run.threadId ?? null,
          run.exitCode ?? null,
          run.timedOut ?? null,
          run.finalMessage ?? null,
          run.diagnostic ?? null,
          run.startedAt,
          run.completedAt ?? null,
        ],
      );
      await this.insertEvent(client, {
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
      await this.touchTask(client, taskId, createdAt);
    });
  }

  async recordValidation(taskId: string, input: ValidationRecordInput): Promise<void> {
    await this.withTransaction(async (client) => {
      await this.lockTask(client, taskId);
      const createdAt = this.nowIso();
      const gateArtifacts = input.validation.gates
        .filter((gate) => gate.artifactPath)
        .map((gate): ArtifactRefInput => ({
          kind: "validation_artifact",
          path: gate.artifactPath,
          summary: `${gate.label} ${gate.status}`,
          retentionClass: "task_lifetime",
        }));
      const artifacts = await this.insertArtifacts(
        client,
        taskId,
        [...gateArtifacts, ...(input.artifacts ?? [])],
        createdAt,
      );
      const validationId = `validation_${randomUUID()}`;
      await client.query(
        `
          INSERT INTO quality_gate_runs (
            id, task_id, worker_id, status, changed, tests_passed, lint_passed,
            gates, diagnostic, summary, created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
        `,
        [
          validationId,
          taskId,
          input.workerId,
          input.status,
          input.validation.changed,
          input.validation.testsPassed,
          input.validation.lintPassed,
          JSON.stringify(this.redact(input.validation.gates)),
          this.redact(input.validation.diagnostic),
          input.summary ? this.redact(input.summary) : null,
          createdAt,
        ],
      );
      for (const artifact of artifacts) {
        await client.query(
          `
            INSERT INTO quality_gate_run_artifacts (validation_id, artifact_id)
            VALUES ($1, $2)
            ON CONFLICT DO NOTHING
          `,
          [validationId, artifact.id],
        );
      }
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: "validation_recorded",
        source: "worker_agent",
        actor: { owner: "worker_agent", id: input.workerId },
        payload: {
          validationId,
          status: input.status,
          changed: input.validation.changed,
          gateCount: input.validation.gates.length,
        },
        createdAt,
      });
      await this.touchTask(client, taskId, createdAt);
    });
  }

  async recordMergeRequest(
    taskId: string,
    input: MergeRequestRecordInput,
  ): Promise<void> {
    await this.withTransaction(async (client) => {
      await this.lockTask(client, taskId);
      const createdAt = this.nowIso();
      const recordId = `mr_${randomUUID()}`;
      await client.query(
        `
          INSERT INTO merge_request_records (
            id, task_id, worker_id, merge_request, branch, outcome,
            validation_summary, created_at
          )
          VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
        `,
        [
          recordId,
          taskId,
          input.workerId,
          JSON.stringify(input.mergeRequest),
          input.branch,
          input.outcome,
          input.validationSummary ?? null,
          createdAt,
        ],
      );
      await this.insertEvent(client, {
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
      await this.touchTask(client, taskId, createdAt);
    });
  }

  async recordReviewMetadata(
    taskId: string,
    input: ReviewMetadataRecordInput,
  ): Promise<void> {
    const createdAt = this.nowIso();
    await this.withTransaction(async (client) => {
      await this.ensureTaskExists(client, taskId);
      await client.query(
        `
          INSERT INTO review_metadata_records (id, task_id, metadata, created_at)
          VALUES ($1, $2, $3::jsonb, $4)
        `,
        [`review_${randomUUID()}`, taskId, JSON.stringify(input.metadata), createdAt],
      );
      await this.insertEvent(client, {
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
      await this.touchTask(client, taskId, createdAt);
    });
  }

  async recordDecomposition(taskId: string, plan: DecompositionPlan): Promise<void> {
    await this.recordDecision(taskId, {
      kind: "decomposition",
      schemaVersion: 1,
      source: "worker_agent",
      payload: clone(plan) as unknown as Record<string, unknown>,
    });
  }

  async createChildTasks(
    taskId: string,
    subtasks: SubtaskDraft[],
  ): Promise<TaskRecord[]> {
    const parent = await this.getTask(taskId);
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
    const createdAt = this.nowIso();
    await this.withTransaction(async (client) => {
      await this.ensureTaskExists(client, taskId);
      await client.query(
        `
          INSERT INTO memory_context_refs (
            id, task_id, worker_id, prompt_profile_id, task_type,
            knowledge_section_ids, prompt_rule_ids, similar_failure_count, created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `,
        [
          `memory_${randomUUID()}`,
          taskId,
          input.workerId,
          input.promptProfileId,
          input.taskType,
          input.knowledgeSectionIds,
          input.promptRuleIds,
          input.similarFailureCount,
          createdAt,
        ],
      );
      await this.insertEvent(client, {
        id: `evt_${randomUUID()}`,
        taskId,
        kind: "memory_context_recorded",
        source: "worker_agent",
        actor: { owner: "worker_agent", id: input.workerId },
        payload: {
          knowledgeSectionIds: input.knowledgeSectionIds,
          promptRuleIds: input.promptRuleIds,
          similarFailureCount: input.similarFailureCount,
        },
        createdAt,
      });
      await this.touchTask(client, taskId, createdAt);
    });
  }

  async addDependency(input: TaskDependencyInput): Promise<TaskDependency> {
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

    await this.withTransaction(async (client) => {
      await client.query(
        `
          INSERT INTO task_dependencies (
            id, from_task_id, to_task_id, kind, reason, status, created_at, resolved_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `,
        [
          dependency.id,
          dependency.fromTaskId,
          dependency.toTaskId,
          dependency.kind,
          dependency.reason ?? null,
          dependency.status,
          dependency.createdAt,
          dependency.resolvedAt ?? null,
        ],
      );
      await this.touchTask(client, input.fromTaskId, createdAt);
      await this.touchTask(client, input.toTaskId, createdAt);
    });

    return clone(dependency);
  }

  async claimReviewTask(input: ClaimReviewTaskInput): Promise<ClaimedTask | null> {
    this.assertClaimInput(input);
    if (!input.taskId.trim()) {
      throw new Error("taskId is required to claim a review task.");
    }
    const now = this.now();
    const nowIso = now.toISOString();

    return this.withTransaction(async (client) => {
      await client.query(
        `
          UPDATE task_leases
          SET released_at = $1
          WHERE released_at IS NULL AND expires_at <= $1
        `,
        [nowIso],
      );

      const taskId = await this.selectReviewClaimCandidate(client, input, nowIso);
      if (!taskId) {
        return null;
      }

      const task = await this.getTaskUsing(client, taskId);
      if (activeBlockingDependenciesForTask(task.id, task.dependencies).length > 0) {
        return null;
      }

      const taskLease = this.createLeaseRecord(
        "task",
        taskLeaseKeyForTask(task.id),
        task,
        input.workerId,
        now,
        input.leaseTtlSeconds,
      );
      const repositoryLease = this.createLeaseRecord(
        "repository",
        repositoryLeaseKeyForTask(task),
        task,
        input.workerId,
        now,
        input.leaseTtlSeconds,
      );

      const repositoryInserted = await this.insertLeaseIfAvailable(client, repositoryLease);
      if (!repositoryInserted) {
        return null;
      }

      const taskInserted = await this.insertLeaseIfAvailable(client, taskLease);
      if (!taskInserted) {
        await client.query("DELETE FROM task_leases WHERE lease_id = $1", [
          repositoryLease.leaseId,
        ]);
        return null;
      }

      await client.query(
        "UPDATE tasks SET status = 'fixing_review', updated_at = $2 WHERE id = $1",
        [task.id, nowIso],
      );
      await this.insertEvent(client, {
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
        createdAt: nowIso,
      });

      const claimedTask = await this.getTaskUsing(client, task.id);
      return {
        task: claimedTask,
        agentContext: buildAgentTaskContext(claimedTask),
        taskLease,
        repositoryLease,
      };
    });
  }

  async claimNextTask(input: ClaimTaskInput): Promise<ClaimedTask | null> {
    this.assertClaimInput(input);
    const now = this.now();
    const nowIso = now.toISOString();

    return this.withTransaction(async (client) => {
      if (input.idempotencyKey) {
        const existing = await this.findIdempotency<ClaimedTask | null>(
          client,
          "claimNextTask",
          input.idempotencyKey,
        );
        if (existing.found) {
          return clone(existing.response);
        }
      }

      await client.query(
        `
          UPDATE task_leases
          SET released_at = $1
          WHERE released_at IS NULL AND expires_at <= $1
        `,
        [nowIso],
      );

      const candidateId = await this.selectClaimCandidate(client, input, nowIso);
      if (!candidateId) {
        if (input.idempotencyKey) {
          await this.storeIdempotency(
            client,
            "claimNextTask",
            input.idempotencyKey,
            null,
          );
        }
        return null;
      }

      const task = await this.getTaskUsing(client, candidateId);
      if (activeBlockingDependenciesForTask(task.id, task.dependencies).length > 0) {
        if (input.idempotencyKey) {
          await this.storeIdempotency(
            client,
            "claimNextTask",
            input.idempotencyKey,
            null,
          );
        }
        return null;
      }

      const taskLease = this.createLeaseRecord(
        "task",
        taskLeaseKeyForTask(task.id),
        task,
        input.workerId,
        now,
        input.leaseTtlSeconds,
      );
      const repositoryLease = this.createLeaseRecord(
        "repository",
        repositoryLeaseKeyForTask(task),
        task,
        input.workerId,
        now,
        input.leaseTtlSeconds,
      );

      const repositoryInserted = await this.insertLeaseIfAvailable(
        client,
        repositoryLease,
      );
      if (!repositoryInserted) {
        if (input.idempotencyKey) {
          await this.storeIdempotency(
            client,
            "claimNextTask",
            input.idempotencyKey,
            null,
          );
        }
        return null;
      }

      const taskInserted = await this.insertLeaseIfAvailable(client, taskLease);
      if (!taskInserted) {
        await client.query("DELETE FROM task_leases WHERE lease_id = $1", [
          repositoryLease.leaseId,
        ]);
        if (input.idempotencyKey) {
          await this.storeIdempotency(
            client,
            "claimNextTask",
            input.idempotencyKey,
            null,
          );
        }
        return null;
      }

      await client.query("UPDATE tasks SET status = 'claimed', updated_at = $2 WHERE id = $1", [
        task.id,
        nowIso,
      ]);
      await this.insertEvent(client, {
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
        createdAt: nowIso,
      });

      const claimedTask = await this.getTaskUsing(client, task.id);
      const claimed: ClaimedTask = {
        task: claimedTask,
        agentContext: buildAgentTaskContext(claimedTask),
        taskLease,
        repositoryLease,
      };

      if (input.idempotencyKey) {
        await this.storeIdempotency(
          client,
          "claimNextTask",
          input.idempotencyKey,
          claimed,
        );
      }

      return clone(claimed);
    });
  }

  async heartbeatLease(
    leaseId: string,
    input: LeaseHeartbeatInput,
  ): Promise<TaskLeaseRecord> {
    this.assertPositiveTtl(input.leaseTtlSeconds);
    const operation = `heartbeatLease:${leaseId}`;

    return this.withTransaction(async (client) => {
      if (input.idempotencyKey) {
        const existing = await this.findIdempotency<TaskLeaseRecord>(
          client,
          operation,
          input.idempotencyKey,
        );
        if (existing.found) {
          return clone(existing.response as TaskLeaseRecord);
        }
      }

      const lease = await this.requireLeaseForUpdate(client, leaseId);
      this.assertLeaseOwner(lease, input.workerId, input.token);
      const now = this.now();
      if (!isLeaseActiveAt(lease, now)) {
        throw new LeaseExpiredError(leaseId);
      }

      const updated = await client.query<TaskLeaseRow>(
        `
          UPDATE task_leases
          SET heartbeat_at = $2,
              expires_at = $3
          WHERE lease_id = $1
          RETURNING *
        `,
        [
          leaseId,
          now.toISOString(),
          new Date(now.getTime() + input.leaseTtlSeconds * 1000).toISOString(),
        ],
      );
      const result = mapLeaseRow(updated.rows[0] as TaskLeaseRow);

      if (input.idempotencyKey) {
        await this.storeIdempotency(client, operation, input.idempotencyKey, result);
      }

      return clone(result);
    });
  }

  async releaseLease(leaseId: string, input: ReleaseLeaseInput): Promise<void> {
    const operation = `releaseLease:${leaseId}`;
    await this.withTransaction(async (client) => {
      if (input.idempotencyKey) {
        const existing = await this.findIdempotency<null>(
          client,
          operation,
          input.idempotencyKey,
        );
        if (existing.found) {
          return;
        }
      }

      const lease = await this.requireLeaseForUpdate(client, leaseId);
      this.assertLeaseOwner(lease, input.workerId, input.token);

      if (!lease.releasedAt) {
        const now = this.nowIso();
        await client.query(
          `
            UPDATE task_leases
            SET released_at = $2,
                heartbeat_at = $2,
                expires_at = $2
            WHERE lease_id = $1
          `,
          [leaseId, now],
        );
      }

      if (input.idempotencyKey) {
        await this.storeIdempotency(client, operation, input.idempotencyKey, null);
      }
    });
  }

  private async withTransaction<T>(
    callback: (client: PostgresQueryable) => Promise<T>,
  ): Promise<T> {
    const client = await acquireConnection(this.db);
    try {
      await client.query("BEGIN");
      const result = await callback(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release?.();
    }
  }

  private createTaskRecord(input: CreateTaskInput): TaskRecord {
    const createdAt = input.createdAt ?? this.nowIso();
    const taskId = input.id ?? `task_${randomUUID()}`;
    const revisionOwner = requireRevisionOwner(input.createdBy.owner);
    const requestedStatus = input.status ?? initialStatusFor(input);

    if (!["new", "triage", "ready"].includes(requestedStatus)) {
      throw new Error(`Task cannot be created directly in ${requestedStatus} status.`);
    }
    if (requestedStatus === "ready") {
      assertReadyFields(input);
    }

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

    return task;
  }

  private async insertTaskRecord(
    client: PostgresQueryable,
    task: TaskRecord,
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO tasks (
          id, title, description, human_summary, source, created_by,
          repository_name, repo_path_key, base_branch, queue, tags, components,
          priority, deadline, status, business_status, task_type,
          prompt_profile_id, confidence, acceptance_criteria, constraints,
          risk_factors, missing_context, field_owners, created_at, updated_at,
          last_synced_at
        )
        VALUES (
          $1, $2, $3, $4, $5::jsonb, $6::jsonb,
          $7, $8, $9, $10, $11, $12,
          $13, $14, $15, $16, $17,
          $18, $19, $20, $21,
          $22, $23, $24::jsonb, $25, $26,
          $27
        )
      `,
      [
        task.id,
        task.title,
        task.description,
        task.humanSummary ?? null,
        JSON.stringify(task.source),
        JSON.stringify(task.createdBy),
        task.repositoryName ?? null,
        task.repoPathKey ?? null,
        task.baseBranch ?? null,
        task.queue ?? null,
        task.tags,
        task.components,
        task.priority ?? null,
        task.deadline ?? null,
        task.status,
        task.businessStatus ?? null,
        task.taskType,
        task.promptProfileId ?? null,
        task.confidence ?? null,
        task.acceptanceCriteria,
        task.constraints,
        task.riskFactors,
        task.missingContext,
        JSON.stringify(task.fieldOwners),
        task.createdAt,
        task.updatedAt,
        task.lastSyncedAt ?? null,
      ],
    );

    for (const ref of task.externalRefs) {
      await this.insertExternalRef(client, ref);
    }
    for (const revision of task.revisions) {
      await this.insertRevision(client, revision);
    }
    for (const plan of task.plans) {
      await client.query(
        `
          INSERT INTO task_plans (
            id, task_id, status, schema_version, created_at, updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6)
        `,
        [
          plan.id,
          plan.taskId,
          plan.status,
          plan.schemaVersion,
          plan.createdAt,
          plan.updatedAt,
        ],
      );
    }
    for (const event of task.events) {
      await this.insertEvent(client, event);
    }
  }

  private async insertExternalRef(
    client: PostgresQueryable,
    ref: TaskExternalRef,
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO task_external_refs (
          id, task_id, provider, external_key, external_url, business_status,
          last_seen_at, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `,
      [
        ref.id,
        ref.taskId,
        ref.provider,
        ref.externalKey,
        ref.externalUrl ?? null,
        ref.businessStatus ?? null,
        ref.lastSeenAt ?? null,
        ref.createdAt,
      ],
    );
  }

  private async insertRevision(
    client: PostgresQueryable,
    revision: TaskRevision,
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO task_revisions (
          id, task_id, revision_number, owner, author, title, description,
          human_summary, acceptance_criteria, constraints, risk_factors,
          missing_context, external_snapshot, external_revision_id,
          requires_reanalysis, reason, created_at
        )
        VALUES (
          $1, $2, $3, $4, $5::jsonb, $6, $7,
          $8, $9, $10, $11,
          $12, $13::jsonb, $14,
          $15, $16, $17
        )
      `,
      [
        revision.id,
        revision.taskId,
        revision.revisionNumber,
        revision.owner,
        JSON.stringify(revision.author),
        revision.title,
        revision.description,
        revision.humanSummary ?? null,
        revision.acceptanceCriteria,
        revision.constraints,
        revision.riskFactors,
        revision.missingContext,
        revision.externalSnapshot ? JSON.stringify(revision.externalSnapshot) : null,
        revision.externalRevisionId ?? null,
        revision.requiresReanalysis === true,
        revision.reason ?? null,
        revision.createdAt,
      ],
    );
  }

  private async insertEvent(client: PostgresQueryable, event: TaskEvent): Promise<void> {
    const redacted = this.redact(event);
    await client.query(
      `
        INSERT INTO task_events (
          id, task_id, kind, source, actor, message, payload, created_at
        )
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8)
      `,
      [
        redacted.id,
        redacted.taskId,
        redacted.kind,
        redacted.source,
        redacted.actor ? JSON.stringify(redacted.actor) : null,
        redacted.message ?? null,
        redacted.payload ? JSON.stringify(redacted.payload) : null,
        redacted.createdAt,
      ],
    );
  }

  private async findActivePlanId(
    client: PostgresQueryable,
    taskId: string,
  ): Promise<string> {
    const result = await client.query<{ id: string }>(
      `
        SELECT id
        FROM task_plans
        WHERE task_id = $1
        ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at, id
        LIMIT 1
      `,
      [taskId],
    );
    const id = result.rows[0]?.id;
    if (!id) {
      throw new Error(`Task ${taskId} has no active plan.`);
    }
    return id;
  }

  private async insertArtifacts(
    client: PostgresQueryable,
    taskId: string,
    inputs: readonly ArtifactRefInput[],
    createdAt: string,
  ): Promise<ArtifactRef[]> {
    const artifacts: ArtifactRef[] = [];
    for (const input of inputs) {
      if (!input.path && !input.uri) {
        throw new Error("Artifact ref requires path or uri.");
      }
      const artifact: ArtifactRef = {
        id: `artifact_${randomUUID()}`,
        taskId,
        kind: input.kind,
        ...(input.path ? { path: input.path } : {}),
        ...(input.uri ? { uri: input.uri } : {}),
        ...(input.summary ? { summary: this.redact(input.summary) } : {}),
        retentionClass: input.retentionClass ?? "task_lifetime",
        createdAt,
      };
      await client.query(
        `
          INSERT INTO artifacts (
            id, task_id, kind, path, uri, summary, retention_class, created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `,
        [
          artifact.id,
          artifact.taskId,
          artifact.kind,
          artifact.path ?? null,
          artifact.uri ?? null,
          artifact.summary ?? null,
          artifact.retentionClass,
          artifact.createdAt,
        ],
      );
      artifacts.push(artifact);
    }
    return artifacts;
  }

  private async insertProposalRecord(
    client: PostgresQueryable,
    proposal: TaskProposalRecord,
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO task_proposals (
          task_id, source, proposed_by, proposal_reason,
          suggested_acceptance_criteria, supervisor_status, approval_policy,
          autonomy_level, duplicate_signature, expected_blast_radius,
          cleanup_owner, stale_after, rejected_after, approved_by, approved_at,
          rejected_by, rejected_at, rejection_reason, created_at, updated_at
        )
        VALUES (
          $1, $2, $3, $4,
          $5, $6, $7,
          $8, $9, $10,
          $11, $12, $13, $14::jsonb, $15,
          $16::jsonb, $17, $18, $19, $20
        )
      `,
      [
        proposal.taskId,
        proposal.source,
        proposal.proposedBy,
        proposal.proposalReason,
        proposal.suggestedAcceptanceCriteria,
        proposal.supervisorStatus,
        proposal.approvalPolicy,
        proposal.autonomyLevel,
        proposal.duplicateSignature,
        proposal.expectedBlastRadius ?? null,
        proposal.cleanup.owner,
        proposal.cleanup.staleAfter ?? null,
        proposal.cleanup.rejectedAfter ?? null,
        proposal.approvedBy ? JSON.stringify(proposal.approvedBy) : null,
        proposal.approvedAt ?? null,
        proposal.rejectedBy ? JSON.stringify(proposal.rejectedBy) : null,
        proposal.rejectedAt ?? null,
        proposal.rejectionReason ?? null,
        proposal.createdAt,
        proposal.updatedAt,
      ],
    );
    await client.query(
      `
        INSERT INTO task_proposal_duplicate_signatures (
          duplicate_signature, task_id, repository_name, supervisor_status,
          created_at, terminal_at
        )
        SELECT $1, $2, repository_name, $3, $4, $5
        FROM tasks
        WHERE id = $2
        ON CONFLICT (duplicate_signature)
        DO UPDATE SET
          task_id = EXCLUDED.task_id,
          repository_name = EXCLUDED.repository_name,
          supervisor_status = EXCLUDED.supervisor_status,
          created_at = EXCLUDED.created_at,
          terminal_at = EXCLUDED.terminal_at
      `,
      [
        proposal.duplicateSignature,
        proposal.taskId,
        proposal.supervisorStatus,
        proposal.createdAt,
        proposal.supervisorStatus === "rejected" ? proposal.updatedAt : null,
      ],
    );
    await client.query(
      `
        INSERT INTO proposal_cleanup_metadata (
          task_id, cleanup_owner, stale_after, rejected_after, last_evaluated_at
        )
        VALUES ($1, $2, $3, $4, $5)
      `,
      [
        proposal.taskId,
        proposal.cleanup.owner,
        proposal.cleanup.staleAfter ?? null,
        proposal.cleanup.rejectedAfter ?? null,
        proposal.createdAt,
      ],
    );
  }

  private async insertProposalEvidence(
    client: PostgresQueryable,
    taskId: string,
    evidenceRefs: readonly EvidenceRef[],
    createdAt: string,
  ): Promise<void> {
    for (const evidence of evidenceRefs) {
      await client.query(
        `
          INSERT INTO task_proposal_evidence (
            id, task_id, kind, ref, summary, created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6)
        `,
        [
          `proposal_evidence_${randomUUID()}`,
          taskId,
          evidence.kind,
          evidence.ref,
          evidence.summary ?? null,
          createdAt,
        ],
      );
    }
  }

  private async insertProposalPolicyEvaluation(
    client: PostgresQueryable,
    evaluation: ProposalPolicyEvaluation,
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO autonomy_policy_evaluations (
          id, task_id, decision, policy, allowed, auto_approved, reason,
          autonomy_level, evidence_refs, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
      `,
      [
        evaluation.id,
        evaluation.taskId,
        evaluation.decision,
        evaluation.policy,
        evaluation.allowed,
        evaluation.autoApproved,
        evaluation.reason,
        evaluation.autonomyLevel,
        JSON.stringify(evaluation.evidenceRefs),
        evaluation.createdAt,
      ],
    );
  }

  private async insertProposalPolicyAudit(
    client: PostgresQueryable,
    taskId: string,
    evaluation: ProposalPolicyEvaluation,
    message: string,
    createdAt: string,
  ): Promise<void> {
    const payload = this.redact({
      proposal: {
        decision: evaluation.decision,
        policy: evaluation.policy,
        allowed: evaluation.allowed,
        autoApproved: evaluation.autoApproved,
        reason: evaluation.reason,
        autonomyLevel: evaluation.autonomyLevel,
        evidenceRefs: evaluation.evidenceRefs,
      },
    });
    await client.query(
      `
        INSERT INTO task_decisions (
          id, task_id, kind, schema_version, source, author_id, worker_id,
          payload, created_at
        )
        VALUES ($1, $2, 'policy', 1, 'policy_admin', NULL, NULL, $3::jsonb, $4)
      `,
      [
        `decision_${randomUUID()}`,
        taskId,
        JSON.stringify(payload),
        createdAt,
      ],
    );
    await this.insertEvent(client, {
      id: `evt_${randomUUID()}`,
      taskId,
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

  private async getTaskUsing(
    client: PostgresQueryable,
    taskId: string,
  ): Promise<TaskRecord> {
    const taskResult = await client.query<TaskRow>("SELECT * FROM tasks WHERE id = $1", [
      taskId,
    ]);
    const row = taskResult.rows[0];
    if (!row) {
      throw new TaskNotFoundError(taskId);
    }

    const [
      refs,
      revisions,
      events,
      comments,
      decisions,
      plans,
      steps,
      dependencies,
      artifacts,
      stepArtifacts,
      agentRuns,
      qualityGateRuns,
      qualityGateRunArtifacts,
      mergeRequests,
      reviewMetadata,
      memoryContextRefs,
      proposalRows,
      proposalEvidenceRows,
      proposalPolicyEvaluationRows,
    ] = await Promise.all([
      client.query("SELECT * FROM task_external_refs WHERE task_id = $1 ORDER BY created_at, id", [
        taskId,
      ]),
      client.query("SELECT * FROM task_revisions WHERE task_id = $1 ORDER BY revision_number", [
        taskId,
      ]),
      client.query("SELECT * FROM task_events WHERE task_id = $1 ORDER BY created_at, insertion_order NULLS FIRST, id", [
        taskId,
      ]),
      client.query("SELECT * FROM task_comments WHERE task_id = $1 ORDER BY created_at, id", [
        taskId,
      ]),
      client.query("SELECT * FROM task_decisions WHERE task_id = $1 ORDER BY created_at, id", [
        taskId,
      ]),
      client.query("SELECT * FROM task_plans WHERE task_id = $1 ORDER BY created_at, id", [
        taskId,
      ]),
      client.query("SELECT * FROM task_steps WHERE task_id = $1 ORDER BY created_at, id", [
        taskId,
      ]),
      client.query(
        `
          SELECT *
          FROM task_dependencies
          WHERE from_task_id = $1 OR to_task_id = $1
          ORDER BY created_at, id
        `,
        [taskId],
      ),
      client.query("SELECT * FROM artifacts WHERE task_id = $1 ORDER BY created_at, id", [
        taskId,
      ]),
      client.query(
        `
          SELECT step_id, artifact_id
          FROM task_step_artifacts
          WHERE artifact_id IN (SELECT id FROM artifacts WHERE task_id = $1)
        `,
        [taskId],
      ),
      client.query("SELECT * FROM agent_runs WHERE task_id = $1 ORDER BY started_at, id", [
        taskId,
      ]),
      client.query("SELECT * FROM quality_gate_runs WHERE task_id = $1 ORDER BY created_at, insertion_order NULLS FIRST, id", [
        taskId,
      ]),
      client.query(
        `
          SELECT validation_id, artifact_id
          FROM quality_gate_run_artifacts
          WHERE artifact_id IN (SELECT id FROM artifacts WHERE task_id = $1)
        `,
        [taskId],
      ),
      client.query("SELECT * FROM merge_request_records WHERE task_id = $1 ORDER BY created_at, insertion_order NULLS FIRST, id", [
        taskId,
      ]),
      client.query("SELECT * FROM review_metadata_records WHERE task_id = $1 ORDER BY created_at, id", [
        taskId,
      ]),
      client.query("SELECT * FROM memory_context_refs WHERE task_id = $1 ORDER BY created_at, id", [
        taskId,
      ]),
      client.query("SELECT * FROM task_proposals WHERE task_id = $1", [taskId]),
      client.query(
        "SELECT * FROM task_proposal_evidence WHERE task_id = $1 ORDER BY created_at, id",
        [taskId],
      ),
      client.query(
        "SELECT * FROM autonomy_policy_evaluations WHERE task_id = $1 ORDER BY created_at, id",
        [taskId],
      ),
    ]);

    const artifactRecords = artifacts.rows.map((artifact) =>
      this.mapArtifact(artifact),
    );
    const artifactById = new Map(artifactRecords.map((artifact) => [artifact.id, artifact]));
    const artifactsByStepId = new Map<string, ArtifactRef[]>();
    for (const link of stepArtifacts.rows) {
      const artifact = artifactById.get(String(link.artifact_id));
      if (!artifact) {
        continue;
      }
      const bucket = artifactsByStepId.get(String(link.step_id)) ?? [];
      bucket.push(artifact);
      artifactsByStepId.set(String(link.step_id), bucket);
    }
    const artifactsByValidationId = new Map<string, ArtifactRef[]>();
    for (const link of qualityGateRunArtifacts.rows) {
      const artifact = artifactById.get(String(link.artifact_id));
      if (!artifact) {
        continue;
      }
      const bucket = artifactsByValidationId.get(String(link.validation_id)) ?? [];
      bucket.push(artifact);
      artifactsByValidationId.set(String(link.validation_id), bucket);
    }

    const stepsByPlanId = new Map<string, TaskStep[]>();
    for (const step of steps.rows) {
      const mapped = this.mapStep(step, artifactsByStepId.get(String(step.id)) ?? []);
      const bucket = stepsByPlanId.get(mapped.planId) ?? [];
      bucket.push(mapped);
      stepsByPlanId.set(mapped.planId, bucket);
    }

    return {
      id: row.id,
      title: row.title,
      description: row.description,
      ...(row.human_summary ? { humanSummary: row.human_summary } : {}),
      source: row.source as TaskRecord["source"],
      createdBy: row.created_by as TaskActor,
      ...(row.repository_name ? { repositoryName: row.repository_name } : {}),
      ...(row.repo_path_key ? { repoPathKey: row.repo_path_key } : {}),
      ...(row.base_branch ? { baseBranch: row.base_branch } : {}),
      ...(row.queue ? { queue: row.queue } : {}),
      tags: row.tags ?? [],
      components: row.components ?? [],
      ...(row.priority ? { priority: row.priority } : {}),
      ...(optionalIso(row.deadline) ? { deadline: optionalIso(row.deadline) } : {}),
      status: row.status,
      ...(row.business_status ? { businessStatus: row.business_status } : {}),
      taskType: row.task_type,
      ...(row.prompt_profile_id ? { promptProfileId: row.prompt_profile_id } : {}),
      ...(row.confidence !== null ? { confidence: row.confidence } : {}),
      acceptanceCriteria: row.acceptance_criteria ?? [],
      constraints: row.constraints ?? [],
      riskFactors: row.risk_factors ?? [],
      missingContext: row.missing_context ?? [],
      externalRefs: refs.rows.map((ref) => this.mapExternalRef(ref)),
      fieldOwners: row.field_owners as TaskFieldOwnership[],
      revisions: revisions.rows.map((revision) => this.mapRevision(revision)),
      events: events.rows.map((event) => this.mapEvent(event)),
      comments: comments.rows.map((comment) => this.mapComment(comment)),
      decisions: decisions.rows.map((decision) => this.mapDecision(decision)),
      plans: plans.rows.map((plan) => this.mapPlan(plan, stepsByPlanId)),
      dependencies: dependencies.rows.map((dependency) =>
        this.mapDependency(dependency),
      ),
      artifacts: artifactRecords,
      agentRuns: agentRuns.rows.map((run) => this.mapAgentRun(run as AgentRunRow)),
      qualityGateRuns: qualityGateRuns.rows.map((run) =>
        this.mapQualityGateRun(
          run as QualityGateRunRow,
          artifactsByValidationId.get(String(run.id)) ?? [],
        ),
      ),
      mergeRequests: mergeRequests.rows.map((record) =>
        this.mapMergeRequestRecord(record as MergeRequestRecordRow),
      ),
      clarificationQuestions: this.mapClarificationQuestions(
        comments.rows.map((comment) => this.mapComment(comment)),
      ),
      humanAnswers: this.mapHumanAnswers(
        comments.rows.map((comment) => this.mapComment(comment)),
      ),
      decompositionDecisions: decisions.rows
        .map((decision) => this.mapDecision(decision))
        .filter((decision) => decision.kind === "decomposition")
        .map((decision) => this.mapDecompositionDecision(decision)),
      reviewMetadata: reviewMetadata.rows.map((record) =>
        this.mapReviewMetadataRecord(record as ReviewMetadataRecordRow),
      ),
      memoryContextRefs: memoryContextRefs.rows.map((ref) =>
        this.mapMemoryContextRef(ref as MemoryContextRefRow),
      ),
      ...(proposalRows.rows[0]
        ? {
            proposal: this.mapProposalRecord(
              proposalRows.rows[0] as TaskProposalRow,
              proposalEvidenceRows.rows.map(
                (evidence) => this.mapProposalEvidence(evidence as ProposalEvidenceRow),
              ),
              proposalPolicyEvaluationRows.rows.map((evaluation) =>
                this.mapProposalPolicyEvaluation(
                  evaluation as ProposalPolicyEvaluationRow,
                ),
              ),
            ),
          }
        : {}),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
      ...(optionalIso(row.last_synced_at)
        ? { lastSyncedAt: optionalIso(row.last_synced_at) }
        : {}),
    };
  }

  private mapExternalRef(row: QueryResultRow): TaskExternalRef {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      provider: String(row.provider),
      externalKey: String(row.external_key),
      ...(row.external_url ? { externalUrl: String(row.external_url) } : {}),
      ...(row.business_status ? { businessStatus: String(row.business_status) } : {}),
      ...(row.last_seen_at ? { lastSeenAt: toIso(row.last_seen_at) } : {}),
      createdAt: toIso(row.created_at),
    };
  }

  private mapRevision(row: QueryResultRow): TaskRevision {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      revisionNumber: Number(row.revision_number),
      owner: row.owner as "human" | "external_source",
      author: row.author as TaskActor,
      title: String(row.title),
      description: String(row.description),
      ...(row.human_summary ? { humanSummary: String(row.human_summary) } : {}),
      acceptanceCriteria: (row.acceptance_criteria as string[]) ?? [],
      constraints: (row.constraints as string[]) ?? [],
      riskFactors: (row.risk_factors as string[]) ?? [],
      missingContext: (row.missing_context as string[]) ?? [],
      ...(row.external_snapshot
        ? { externalSnapshot: row.external_snapshot as Record<string, unknown> }
        : {}),
      ...(row.external_revision_id
        ? { externalRevisionId: String(row.external_revision_id) }
        : {}),
      ...(row.requires_reanalysis ? { requiresReanalysis: true } : {}),
      ...(row.reason ? { reason: String(row.reason) } : {}),
      createdAt: toIso(row.created_at),
    };
  }

  private mapEvent(row: QueryResultRow): TaskEvent {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      kind: String(row.kind),
      source: row.source as TaskFieldOwner,
      ...(row.actor ? { actor: row.actor as TaskActor } : {}),
      ...(row.message ? { message: String(row.message) } : {}),
      ...(row.payload ? { payload: row.payload as Record<string, unknown> } : {}),
      createdAt: toIso(row.created_at),
    };
  }

  private mapComment(row: QueryResultRow): TaskComment {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      kind: row.kind as TaskComment["kind"],
      author: row.author as TaskActor,
      ...(row.body ? { body: String(row.body) } : {}),
      ...(row.payload ? { payload: row.payload as Record<string, unknown> } : {}),
      ...(row.external_ref
        ? { externalRef: row.external_ref as TaskComment["externalRef"] }
        : {}),
      createdAt: toIso(row.created_at),
    };
  }

  private mapDecision(row: QueryResultRow): TaskDecision {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      kind: row.kind as TaskDecision["kind"],
      schemaVersion: Number(row.schema_version),
      source: row.source as TaskFieldOwner,
      ...(row.author_id ? { authorId: String(row.author_id) } : {}),
      ...(row.worker_id ? { workerId: String(row.worker_id) } : {}),
      payload: row.payload as Record<string, unknown>,
      createdAt: toIso(row.created_at),
    };
  }

  private mapPlan(
    row: QueryResultRow,
    stepsByPlanId: Map<string, TaskStep[]>,
  ): TaskPlan {
    const id = String(row.id);
    return {
      id,
      taskId: String(row.task_id),
      status: row.status as TaskPlan["status"],
      schemaVersion: Number(row.schema_version),
      steps: stepsByPlanId.get(id) ?? [],
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapStep(row: QueryResultRow, artifacts: ArtifactRef[]): TaskStep {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      planId: String(row.plan_id),
      kind: row.kind as TaskStep["kind"],
      attempt: Number(row.attempt),
      status: row.status as TaskStep["status"],
      ...(row.input_context_hash
        ? { inputContextHash: String(row.input_context_hash) }
        : {}),
      ...(row.output_summary ? { outputSummary: String(row.output_summary) } : {}),
      artifacts,
      ...(row.failure_kind ? { failureKind: String(row.failure_kind) } : {}),
      ...(row.diagnostic ? { diagnostic: String(row.diagnostic) } : {}),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapDependency(row: QueryResultRow): TaskDependency {
    return {
      id: String(row.id),
      fromTaskId: String(row.from_task_id),
      toTaskId: String(row.to_task_id),
      kind: row.kind as TaskDependency["kind"],
      ...(row.reason ? { reason: String(row.reason) } : {}),
      status: row.status as TaskDependency["status"],
      createdAt: toIso(row.created_at),
      ...(row.resolved_at ? { resolvedAt: toIso(row.resolved_at) } : {}),
    };
  }

  private mapArtifact(row: QueryResultRow): ArtifactRef {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      kind: String(row.kind),
      ...(row.path ? { path: String(row.path) } : {}),
      ...(row.uri ? { uri: String(row.uri) } : {}),
      ...(row.summary ? { summary: String(row.summary) } : {}),
      retentionClass: row.retention_class as ArtifactRef["retentionClass"],
      createdAt: toIso(row.created_at),
    };
  }

  private mapAgentRun(row: AgentRunRow): AgentRun {
    return {
      id: row.id,
      taskId: row.task_id,
      workerId: row.worker_id,
      stage: row.stage,
      status: row.status,
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
      ...(row.exit_code !== null ? { exitCode: Number(row.exit_code) } : {}),
      ...(row.timed_out !== null ? { timedOut: Boolean(row.timed_out) } : {}),
      ...(row.final_message ? { finalMessage: row.final_message } : {}),
      ...(row.diagnostic ? { diagnostic: row.diagnostic } : {}),
      startedAt: toIso(row.started_at),
      ...(row.completed_at ? { completedAt: toIso(row.completed_at) } : {}),
    };
  }

  private mapQualityGateRun(
    row: QualityGateRunRow,
    artifactRefs: ArtifactRef[],
  ): QualityGateRun {
    return {
      id: row.id,
      taskId: row.task_id,
      workerId: row.worker_id,
      status: row.status,
      changed: row.changed,
      testsPassed: row.tests_passed,
      lintPassed: row.lint_passed,
      gates: row.gates as QualityGateResult[],
      diagnostic: row.diagnostic,
      ...(row.summary ? { summary: row.summary } : {}),
      artifactRefs,
      createdAt: toIso(row.created_at),
    };
  }

  private mapMergeRequestRecord(row: MergeRequestRecordRow): MergeRequestRecord {
    return {
      id: row.id,
      taskId: row.task_id,
      workerId: row.worker_id,
      mergeRequest: row.merge_request as MergeRequestInfo,
      branch: row.branch,
      outcome: row.outcome,
      ...(row.validation_summary ? { validationSummary: row.validation_summary } : {}),
      createdAt: toIso(row.created_at),
    };
  }

  private mapClarificationQuestions(
    comments: TaskComment[],
  ): ClarificationQuestionRecord[] {
    const answeredQuestionIds = new Set(
      comments
        .filter((comment) => comment.kind === "answer")
        .map((comment) => {
          const payload = (comment.payload ?? {}) as Record<string, unknown>;
          return typeof payload.questionId === "string" ? payload.questionId : undefined;
        })
        .filter((questionId): questionId is string => Boolean(questionId)),
    );

    return comments
      .filter((comment) => comment.kind === "question")
      .map((comment) => {
        const payload = (comment.payload ?? {}) as Record<string, unknown>;
        return {
          id: comment.id,
          taskId: comment.taskId,
          workerId:
            typeof payload.workerId === "string"
              ? payload.workerId
              : comment.author.id,
          question: {
            summary:
              typeof payload.summary === "string"
                ? payload.summary
                : comment.body ?? "Clarification requested.",
            blockingReason:
              typeof payload.blockingReason === "string"
                ? payload.blockingReason
                : "Not recorded.",
            question:
              typeof payload.question === "string"
                ? payload.question
                : comment.body ?? "",
            options: Array.isArray(payload.options)
              ? payload.options.filter((value): value is string => typeof value === "string")
              : [],
            resumeHint:
              typeof payload.resumeHint === "string"
                ? payload.resumeHint
                : "Reply with /resume.",
          },
          ...(typeof payload.threadId === "string" ? { threadId: payload.threadId } : {}),
          status: answeredQuestionIds.has(comment.id) ? "answered" : "open",
          createdAt: comment.createdAt,
        };
      });
  }

  private mapHumanAnswers(comments: TaskComment[]): HumanAnswerRecord[] {
    return comments
      .filter((comment) => comment.kind === "answer")
      .map((comment) => {
        const payload = (comment.payload ?? {}) as Record<string, unknown>;
        return {
          id: comment.id,
          taskId: comment.taskId,
          ...(typeof payload.questionId === "string" ? { questionId: payload.questionId } : {}),
          author: comment.author,
          body: comment.body ?? "",
          ...(payload.command && typeof payload.command === "object"
            ? { command: payload.command as HumanAnswerRecord["command"] }
            : {}),
          createdAt: comment.createdAt,
        };
      });
  }

  private mapDecompositionDecision(
    decision: TaskDecision,
  ): DecompositionDecisionRecord {
    return {
      id: decision.id,
      taskId: decision.taskId,
      plan: decision.payload as unknown as DecompositionPlan,
      createdAt: decision.createdAt,
    };
  }

  private mapReviewMetadataRecord(
    row: ReviewMetadataRecordRow,
  ): ReviewMetadataRecord {
    return {
      id: row.id,
      taskId: row.task_id,
      metadata: row.metadata as ReviewMetadata,
      createdAt: toIso(row.created_at),
    };
  }

  private mapMemoryContextRef(row: MemoryContextRefRow): MemoryContextRef {
    return {
      id: row.id,
      taskId: row.task_id,
      workerId: row.worker_id,
      promptProfileId: row.prompt_profile_id,
      taskType: row.task_type as MemoryContextRef["taskType"],
      knowledgeSectionIds: row.knowledge_section_ids ?? [],
      promptRuleIds: row.prompt_rule_ids ?? [],
      similarFailureCount: Number(row.similar_failure_count),
      createdAt: toIso(row.created_at),
    };
  }

  private mapProposalRecord(
    row: TaskProposalRow,
    evidenceRefs: EvidenceRef[],
    policyEvaluations: ProposalPolicyEvaluation[],
  ): TaskProposalRecord {
    const fallbackEvaluation =
      policyEvaluations.at(-1) ??
      createPolicyEvaluationRecord({
        taskId: row.task_id,
        decision:
          row.supervisor_status === "auto_approved"
            ? "auto_approved"
            : "requires_approval",
        policy: row.approval_policy,
        allowed: row.supervisor_status !== "rejected",
        autoApproved: row.supervisor_status === "auto_approved",
        reason: "Policy evaluation was not recorded.",
        autonomyLevel: row.autonomy_level,
        evidenceRefs,
        createdAt: toIso(row.created_at),
      });

    return {
      taskId: row.task_id,
      source: row.source,
      proposedBy: row.proposed_by,
      proposalReason: row.proposal_reason,
      evidenceRefs,
      suggestedAcceptanceCriteria: row.suggested_acceptance_criteria ?? [],
      supervisorStatus: row.supervisor_status,
      approvalPolicy: row.approval_policy,
      autonomyLevel: row.autonomy_level,
      duplicateSignature: row.duplicate_signature,
      ...(row.expected_blast_radius
        ? { expectedBlastRadius: row.expected_blast_radius }
        : {}),
      cleanup: {
        owner: row.cleanup_owner,
        ...(row.stale_after ? { staleAfter: toIso(row.stale_after) } : {}),
        ...(row.rejected_after ? { rejectedAfter: toIso(row.rejected_after) } : {}),
      },
      policyEvaluation: fallbackEvaluation,
      policyEvaluations:
        policyEvaluations.length > 0 ? policyEvaluations : [fallbackEvaluation],
      ...(row.approved_by ? { approvedBy: row.approved_by as TaskActor } : {}),
      ...(row.approved_at ? { approvedAt: toIso(row.approved_at) } : {}),
      ...(row.rejected_by ? { rejectedBy: row.rejected_by as TaskActor } : {}),
      ...(row.rejected_at ? { rejectedAt: toIso(row.rejected_at) } : {}),
      ...(row.rejection_reason ? { rejectionReason: row.rejection_reason } : {}),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapProposalEvidence(row: ProposalEvidenceRow): EvidenceRef {
    return {
      kind: row.kind,
      ref: row.ref,
      ...(row.summary ? { summary: row.summary } : {}),
    };
  }

  private mapProposalPolicyEvaluation(
    row: ProposalPolicyEvaluationRow,
  ): ProposalPolicyEvaluation {
    return {
      id: row.id,
      taskId: row.task_id,
      decision: row.decision,
      policy: row.policy,
      allowed: row.allowed,
      autoApproved: row.auto_approved,
      reason: row.reason,
      autonomyLevel: row.autonomy_level,
      evidenceRefs: Array.isArray(row.evidence_refs)
        ? (row.evidence_refs as EvidenceRef[])
        : [],
      createdAt: toIso(row.created_at),
    };
  }

  // Serialize publication evidence with review decisions before assigning insertion order.
  private async lockTask(client: PostgresQueryable, taskId: string): Promise<void> {
    const locked = await client.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
    if (!locked.rows.length) throw new TaskNotFoundError(taskId);
  }

  private async ensureTaskExists(
    client: PostgresQueryable,
    taskId: string,
  ): Promise<void> {
    const result = await client.query("SELECT 1 FROM tasks WHERE id = $1", [taskId]);
    if (result.rowCount === 0) {
      throw new TaskNotFoundError(taskId);
    }
  }

  private async touchTask(
    client: PostgresQueryable,
    taskId: string,
    updatedAt: string,
  ): Promise<void> {
    await client.query("UPDATE tasks SET updated_at = $2 WHERE id = $1", [
      taskId,
      updatedAt,
    ]);
  }

  private async assertExternalRefsAvailable(
    client: PostgresQueryable,
    refs: readonly TaskExternalRef[],
  ): Promise<void> {
    const seen = new Set<string>();
    for (const ref of refs) {
      const key = externalRefKey(ref.provider, ref.externalKey);
      if (seen.has(key)) {
        throw new DuplicateExternalRefError(ref.provider, ref.externalKey);
      }
      seen.add(key);

      const result = await client.query(
        `
          SELECT 1
          FROM task_external_refs
          WHERE lower(provider) = lower($1) AND lower(external_key) = lower($2)
          LIMIT 1
        `,
        [ref.provider, ref.externalKey],
      );
      if (result.rowCount && result.rowCount > 0) {
        throw new DuplicateExternalRefError(ref.provider, ref.externalKey);
      }
    }
  }

  private async findDuplicateProposalTaskId(
    client: PostgresQueryable,
    input: ProposeTaskInput,
    duplicateSignature: string,
  ): Promise<string | null> {
    const evidenceRefs = input.evidenceRefs.map((ref) => ref.ref.toLowerCase());
    const evidenceKinds = input.evidenceRefs.map((ref) => ref.kind);
    const result = await client.query<ProposalDuplicateCandidateRow>(
      `
        SELECT
          t.id AS task_id,
          t.title,
          t.status,
          t.source,
          p.duplicate_signature,
          EXISTS (
            SELECT 1
            FROM task_proposal_evidence evidence
            WHERE evidence.task_id = t.id
              AND evidence.kind = ANY($3::text[])
              AND lower(evidence.ref) = ANY($4::text[])
          ) AS evidence_overlap
        FROM tasks t
        LEFT JOIN task_proposals p ON p.task_id = t.id
        WHERE t.repository_name = $1
          AND t.status NOT IN ('done', 'failed', 'cancelled')
          AND coalesce(p.supervisor_status, 'active') <> 'rejected'
          AND (
            p.duplicate_signature = $2
            OR EXISTS (
              SELECT 1
              FROM task_proposal_evidence evidence
              WHERE evidence.task_id = t.id
                AND evidence.kind = ANY($3::text[])
                AND lower(evidence.ref) = ANY($4::text[])
            )
          )
        ORDER BY t.created_at, t.id
        LIMIT 50
      `,
      [input.repositoryName, duplicateSignature, evidenceKinds, evidenceRefs],
    );
    for (const row of result.rows) {
      if (row.duplicate_signature === duplicateSignature) {
        return row.task_id;
      }
      if (
        row.evidence_overlap &&
        !shouldIgnoreProjectManagerProposalEvidenceOverlap(
          input.idempotencyKey,
          taskSourceExternalKey(row.source),
        )
      ) {
        return row.task_id;
      }
    }

    const normalizedTitle = normalizeProposalTitle(input.title);
    const titleResult = await client.query<{ id: string; title: string; status: string }>(
      `
        SELECT id, title, status
        FROM tasks
        WHERE repository_name = $1
          AND status NOT IN ('done', 'failed', 'cancelled')
        ORDER BY created_at, id
      `,
      [input.repositoryName],
    );
    const titleDuplicate = titleResult.rows.find(
      (row) =>
        !isTerminalProposalTaskStatus(row.status) &&
        normalizeProposalTitle(row.title) === normalizedTitle,
    );
    return titleDuplicate?.id ?? null;
  }

  private async countProposalWindows(
    client: PostgresQueryable,
    repositoryName: string,
    now: Date,
  ): Promise<{ daily: number; window: number }> {
    const repositoryPolicy = repositoryPolicyFor(this.autonomyPolicy, repositoryName);
    const windowSeconds =
      repositoryPolicy.windowSeconds ?? this.autonomyPolicy.defaultWindowSeconds;
    const dayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    ).toISOString();
    const windowStart = new Date(now.getTime() - windowSeconds * 1000).toISOString();
    const result = await client.query<{ daily: string; window: string }>(
      `
        SELECT
          count(*) FILTER (WHERE p.created_at >= $2) AS daily,
          count(*) FILTER (WHERE p.created_at >= $3) AS window
        FROM task_proposals p
        JOIN tasks t ON t.id = p.task_id
        WHERE t.repository_name = $1
      `,
      [repositoryName, dayStart, windowStart],
    );
    return {
      daily: Number(result.rows[0]?.daily ?? 0),
      window: Number(result.rows[0]?.window ?? 0),
    };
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

  private requireProposal(task: TaskRecord): TaskProposalRecord {
    if (!task.proposal) {
      throw new TaskProposalStateError(task.id, "task has no proposal metadata.");
    }
    return task.proposal;
  }

  private async updateDuplicateSignatureStatus(
    client: PostgresQueryable,
    taskId: string,
    supervisorStatus: TaskProposalRecord["supervisorStatus"],
    terminalAt: string | null,
  ): Promise<void> {
    await client.query(
      `
        UPDATE task_proposal_duplicate_signatures
        SET supervisor_status = $2,
            terminal_at = $3
        WHERE task_id = $1
      `,
      [taskId, supervisorStatus, terminalAt],
    );
  }

  private async recordProposalRateWindow(
    client: PostgresQueryable,
    repositoryName: string,
    now: Date,
  ): Promise<void> {
    const repositoryPolicy = repositoryPolicyFor(this.autonomyPolicy, repositoryName);
    const windowSeconds =
      repositoryPolicy.windowSeconds ?? this.autonomyPolicy.defaultWindowSeconds;
    const windowStartMs =
      Math.floor(now.getTime() / (windowSeconds * 1000)) * windowSeconds * 1000;
    const windowStart = new Date(windowStartMs).toISOString();
    await client.query(
      `
        INSERT INTO proposal_rate_limit_windows (
          repository_name, window_start, window_seconds, proposal_count, updated_at
        )
        VALUES ($1, $2, $3, 1, $4)
        ON CONFLICT (repository_name, window_start, window_seconds)
        DO UPDATE SET
          proposal_count = proposal_rate_limit_windows.proposal_count + 1,
          updated_at = EXCLUDED.updated_at
      `,
      [repositoryName, windowStart, windowSeconds, now.toISOString()],
    );
  }

  private async selectClaimCandidate(
    client: PostgresQueryable,
    input: ClaimTaskInput,
    nowIso: string,
  ): Promise<string | null> {
    const params: unknown[] = [];
    const addParam = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    const repositoryWhere = buildRepositoryProfileWhere(
      input.repositoryProfiles,
      addParam,
    );
    const nowRef = addParam(nowIso);
    const targetRef = addParam(input.targetExternalKey ?? null);

    const result = await client.query<{ id: string }>(
      `
        WITH candidate AS (
          SELECT
            t.id,
            (
              CASE lower(coalesce(t.priority, ''))
                WHEN 'blocker' THEN 1000
                WHEN 'critical' THEN 700
                WHEN 'high' THEN 400
                WHEN 'normal' THEN 100
                ELSE 0
              END
              + CASE
                  WHEN t.deadline IS NULL THEN 0
                  WHEN t.deadline < date_trunc('day', ${nowRef}::timestamptz) THEN 600
                  WHEN t.deadline < date_trunc('day', ${nowRef}::timestamptz) + interval '1 day' THEN 300
                  ELSE 0
                END
              + CASE
                  WHEN EXISTS (
                    SELECT 1 FROM unnest(t.tags) tag WHERE lower(tag) = 'ai_priority'
                  ) THEN 10000
                  ELSE 0
                END
              + coalesce(t.confidence, 0) * 2
            ) AS claim_score
          FROM tasks t
          WHERE (${repositoryWhere})
            AND t.status IN ('ready', 'claimed')
            AND t.repository_name IS NOT NULL
            AND t.repo_path_key IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM tasks running
            WHERE running.id <> t.id
              AND running.status IN (${EXECUTION_TASK_STATUSES.map((status) => `'${status}'`).join(", ")})
              AND lower(replace(trim(coalesce(running.repo_path_key, running.repository_name)), chr(92), '/'))
                = lower(replace(trim(coalesce(t.repo_path_key, t.repository_name)), chr(92), '/'))
          )
            AND NOT EXISTS (
              SELECT 1
              FROM task_proposals proposal
              WHERE proposal.task_id = t.id
                AND proposal.supervisor_status NOT IN ('approved', 'auto_approved')
            )
            AND (
              ${targetRef}::text IS NULL
              OR t.id = ${targetRef}
              OR EXISTS (
                SELECT 1
                FROM task_external_refs xref
                WHERE xref.task_id = t.id AND xref.external_key = ${targetRef}
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM task_dependencies dep
              WHERE dep.status = 'active'
                AND (
                  (dep.kind = 'blocks' AND dep.to_task_id = t.id)
                  OR (
                    dep.kind IN (
                      'blocked_by',
                      'requires_human_input',
                      'requires_external_change'
                    )
                    AND dep.from_task_id = t.id
                  )
                )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM task_leases lease
              WHERE lease.kind = 'task'
                AND lease.task_id = t.id
                AND lease.released_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1
              FROM task_leases lease
              WHERE lease.kind = 'repository'
                AND lease.lease_key = 'repo:' || lower(replace(coalesce(t.repo_path_key, t.repository_name), chr(92), '/'))
                AND lease.released_at IS NULL
            )
          ORDER BY claim_score DESC, t.deadline ASC NULLS LAST, t.created_at ASC, t.id ASC
          FOR UPDATE OF t SKIP LOCKED
          LIMIT 1
        )
        SELECT id FROM candidate
      `,
      params,
    );

    return result.rows[0]?.id ?? null;
  }

  private async selectReviewClaimCandidate(
    client: PostgresQueryable,
    input: ClaimReviewTaskInput,
    nowIso: string,
  ): Promise<string | null> {
    const params: unknown[] = [];
    const addParam = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    const repositoryWhere = buildRepositoryProfileWhere(input.repositoryProfiles, addParam);
    const taskRef = addParam(input.taskId);
    const nowRef = addParam(nowIso);

    const result = await client.query<{ id: string }>(
      `
        SELECT t.id
        FROM tasks t
        WHERE t.id = ${taskRef}
          AND (${repositoryWhere})
          AND t.status = 'review'
          AND t.repository_name IS NOT NULL
          AND t.repo_path_key IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM tasks running
            WHERE running.id <> t.id
              AND running.status IN (${EXECUTION_TASK_STATUSES.map((status) => `'${status}'`).join(", ")})
              AND lower(replace(trim(coalesce(running.repo_path_key, running.repository_name)), chr(92), '/'))
                = lower(replace(trim(coalesce(t.repo_path_key, t.repository_name)), chr(92), '/'))
          )
          AND NOT EXISTS (
            SELECT 1
            FROM task_proposals proposal
            WHERE proposal.task_id = t.id
              AND proposal.supervisor_status NOT IN ('approved', 'auto_approved')
          )
          AND NOT EXISTS (
            SELECT 1
            FROM task_dependencies dep
            WHERE dep.status = 'active'
              AND (
                (dep.kind = 'blocks' AND dep.to_task_id = t.id)
                OR (
                  dep.kind IN (
                    'blocked_by',
                    'requires_human_input',
                    'requires_external_change'
                  )
                  AND dep.from_task_id = t.id
                )
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM task_leases lease
            WHERE lease.kind = 'task'
              AND lease.task_id = t.id
              AND lease.released_at IS NULL
              AND lease.expires_at > ${nowRef}::timestamptz
          )
          AND NOT EXISTS (
            SELECT 1
            FROM task_leases lease
            WHERE lease.kind = 'repository'
              AND lease.lease_key = 'repo:' || lower(replace(coalesce(t.repo_path_key, t.repository_name), chr(92), '/'))
              AND lease.released_at IS NULL
              AND lease.expires_at > ${nowRef}::timestamptz
          )
        FOR UPDATE OF t SKIP LOCKED
        LIMIT 1
      `,
      params,
    );

    return result.rows[0]?.id ?? null;
  }

  private createLeaseRecord(
    kind: "task" | "repository",
    leaseKey: string,
    task: TaskRecord,
    workerId: string,
    now: Date,
    leaseTtlSeconds: number,
  ): TaskLeaseRecord {
    if (!task.repositoryName) {
      throw new Error(`Task ${task.id} has no repositoryName.`);
    }

    return {
      leaseId: `lease_${randomUUID()}`,
      kind,
      leaseKey,
      taskId: task.id,
      repositoryName: task.repositoryName,
      workerId,
      token: `lease-token-${randomUUID()}`,
      expiresAt: new Date(now.getTime() + leaseTtlSeconds * 1000).toISOString(),
      heartbeatAt: now.toISOString(),
    };
  }

  private async insertLeaseIfAvailable(
    client: PostgresQueryable,
    lease: TaskLeaseRecord,
  ): Promise<boolean> {
    const result = await client.query(
      `
        INSERT INTO task_leases (
          lease_id, kind, lease_key, task_id, repository_name, worker_id,
          token, expires_at, heartbeat_at, released_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT DO NOTHING
        RETURNING lease_id
      `,
      [
        lease.leaseId,
        lease.kind,
        lease.leaseKey,
        lease.taskId,
        lease.repositoryName,
        lease.workerId,
        lease.token,
        lease.expiresAt,
        lease.heartbeatAt,
        lease.releasedAt ?? null,
      ],
    );

    return result.rowCount === 1;
  }

  private async requireLeaseForUpdate(
    client: PostgresQueryable,
    leaseId: string,
  ): Promise<TaskLeaseRecord> {
    const result = await client.query<TaskLeaseRow>(
      "SELECT * FROM task_leases WHERE lease_id = $1 FOR UPDATE",
      [leaseId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new LeaseNotFoundError(leaseId);
    }

    return mapLeaseRow(row);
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

  private async findIdempotency<T>(
    client: PostgresQueryable,
    operation: string,
    idempotencyKey: string,
  ): Promise<{ found: true; response: T } | { found: false }> {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [
      `${operation}:${idempotencyKey}`,
    ]);
    const result = await client.query<{ response: unknown }>(
      `
        SELECT response
        FROM idempotency_keys
        WHERE operation = $1 AND idempotency_key = $2
        FOR UPDATE
      `,
      [operation, idempotencyKey],
    );
    if (result.rowCount === 0) {
      return { found: false };
    }

    return { found: true, response: result.rows[0]?.response as T };
  }

  private async storeIdempotency(
    client: PostgresQueryable,
    operation: string,
    idempotencyKey: string,
    response: unknown,
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO idempotency_keys (
          operation, idempotency_key, response, created_at
        )
        VALUES ($1, $2, $3::jsonb, $4)
        ON CONFLICT (operation, idempotency_key)
        DO UPDATE SET response = EXCLUDED.response
      `,
      [
        operation,
        idempotencyKey,
        JSON.stringify(response),
        this.nowIso(),
      ],
    );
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

  private redact<T>(value: T): T {
    return this.redactionEnabled ? redactSecrets(value, this.redactMaxChars) : value;
  }

  private nowIso(): string {
    return this.now().toISOString();
  }
}
