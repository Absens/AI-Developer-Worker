import { randomUUID } from "node:crypto";

import { matchesSubmission, premergeReport, submissionIdentity } from "../premerge.js";
import { TaskWriteConflictError } from "./errors.js";
import { isExecutionInProgress } from "./recovery.js";
import type {
  PremergeDecisionInput, RequestReworkInput, TaskComment, TaskEvent, TaskEventInput, TaskRecord, TaskRevision,
  TaskStatusChangeInput,
} from "./types.js";

export const QUALITY_EVENT_SOURCES = new Map([
  ["acceptance_plan", "worker_agent"],
  ["independent_review", "worker_agent"],
  ["quality_published", "worker_agent"],
  ["quality_review_failed", "worker_agent"],
  ["premerge_submission", "worker_agent"],
  ["premerge_approved", "human"],
  ["premerge_released", "gitlab_sync"],
  ["premerge_stale", "gitlab_sync"],
  ["premerge_merged", "gitlab_sync"],
  ["human_testing_started", "gitlab_sync"],
  ["rework_requested", null],
]);

export type ReviewAction =
  | { stage: "postmerge"; input: RequestReworkInput }
  | { stage: "premerge"; decision: "approve" | "rework"; input: PremergeDecisionInput };

// A later revision must never turn a protected task into a legacy one.
export const requiresPremerge = (task: TaskRecord): boolean => task.events.some(event =>
  event.source === "worker_agent" && (event.kind === "acceptance_plan" || event.kind === "premerge_submission"));

export const isRevisionLocked = (task: TaskRecord): boolean =>
  (isExecutionInProgress(task.status) || task.status === "review" || task.status === "human_testing" || task.status === "done") &&
  requiresPremerge(task);

export function assertRevisionEditable(task: TaskRecord): void {
  if (isRevisionLocked(task)) throw new TaskWriteConflictError(task.id, "premerge", "editable revision", task.status);
}

// These trusted events may only be produced by the atomic decision and completion paths.
export function assertAppendableEvent(taskId: string, input: TaskEventInput): void {
  if ((input.kind === "premerge_approved" && input.source === "human") ||
      (input.kind === "premerge_merged" && input.source === "gitlab_sync")) {
    throw new TaskWriteConflictError(taskId, "premerge", "atomic decision", input.kind);
  }
}

export function prepareTaskCompletion(task: TaskRecord, input: TaskStatusChangeInput, createdAt: string): TaskEvent | undefined {
  if (!requiresPremerge(task)) return;
  const report = premergeReport(task);
  const mr = input.mergedRequest;
  if (!report?.approved || !mr || !(mr.state === "merged" || (!mr.state && mr.mergedAt)) ||
      !matchesSubmission(task, mr)) {
    throw new TaskWriteConflictError(task.id, "premerge", "approved GitLab merge", "unverified");
  }
  return {
    id: `evt_${randomUUID()}`, taskId: task.id, kind: "premerge_merged", source: "gitlab_sync", createdAt,
    message: "Подтверждено слияние принятой версии.",
    payload: submissionIdentity(report, task.revisions.at(-1)!.revisionNumber),
  };
}

// Evaluate the complete snapshot under the task lock, before writing any event or revision.
export function prepareReviewAction(
  task: TaskRecord,
  action: ReviewAction,
  createdAt: string,
  leased: boolean,
  redact: (text: string) => string,
): { approval: TaskEvent } | { revision: TaskRevision; comment: TaskComment; events: TaskEvent[] } {
  const taskId = task.id;
  const { input } = action;
  const requiredStatus = action.stage === "premerge" ? "review" : "human_testing";
  const previous = task.revisions.at(-1);
  if (task.status !== requiredStatus) {
    throw new TaskWriteConflictError(taskId, "status", requiredStatus, task.status);
  }
  if (!previous || previous.revisionNumber !== input.expectedRevisionNumber) {
    throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, previous?.revisionNumber ?? 0);
  }
  if (task.updatedAt !== input.expectedUpdatedAt) {
    throw new TaskWriteConflictError(taskId, "updatedAt", input.expectedUpdatedAt, task.updatedAt);
  }
  if (leased) throw new TaskWriteConflictError(taskId, "lease", "inactive", "active");
  const text = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!text || text.length > 4000) throw new Error("Укажите причину решения до 4000 символов.");

  const reason = redact(text);
  const actor = structuredClone(input.actor);
  let premerge: { premerge: true; commit: string; validationId: string; iid: number } | undefined;
  if (action.stage === "premerge") {
    const { decision, input: expected } = action;
    if (actor?.owner !== "human" || !actor.id?.trim()) throw new Error("Решение должен принять человек.");
    if (decision !== "approve" && decision !== "rework") throw new Error("Неизвестное решение по приёмке.");
    const report = premergeReport(task);
    if (!report || report.commit !== expected.expectedCommit || report.validationId !== expected.expectedValidationId ||
        report.iid !== expected.expectedMergeRequestIid || !(decision === "approve" ? report.canApprove : report.canRework)) {
      throw new TaskWriteConflictError(taskId, "premerge", "current submission", "unavailable or changed");
    }
    const { commit, validationId, iid } = report;
    if (decision === "approve") {
      const manual = report.criteria.filter(criterion => criterion.status === "manual").map(criterion => criterion.id);
      const confirmed = expected.confirmedCriteria;
      if (!Array.isArray(confirmed) || confirmed.length !== manual.length || !manual.every(id => confirmed.includes(id))) {
        throw new TaskWriteConflictError(taskId, "premerge", "all manual criteria", "confirmation mismatch");
      }
      return { approval: {
        id: `evt_${randomUUID()}`, taskId, kind: "premerge_approved", source: "human", actor, message: reason,
        payload: { revision: previous.revisionNumber, commit, validationId, iid, confirmedCriteria: manual }, createdAt,
      } };
    }
    premerge = { premerge: true, commit, validationId, iid };
  }

  // Both return paths require a new revision and human feedback before moving to ready.
  const revisionNumber = previous.revisionNumber + 1;
  const revision: TaskRevision = {
    id: `rev_${randomUUID()}`, taskId, revisionNumber, owner: "human", author: actor,
    title: task.title, description: task.description, humanSummary: task.humanSummary,
    acceptanceCriteria: [...task.acceptanceCriteria], constraints: [...task.constraints],
    riskFactors: [...task.riskFactors], missingContext: [...task.missingContext],
    requiresReanalysis: true, reason, createdAt,
  };
  const comment: TaskComment = {
    id: `comment_${randomUUID()}`, taskId, kind: "comment", author: { ...actor, owner: "human" },
    body: reason, payload: { rework: true, revisionNumber }, createdAt,
  };
  const event = (kind: string, payload: TaskEvent["payload"], message?: string): TaskEvent => ({
    id: `evt_${randomUUID()}`, taskId, kind, source: actor.owner, actor, payload, message, createdAt,
  });
  const events = [
    event("task_revision_created", { revisionNumber, requiresReanalysis: true }),
    event("task_comment_created", { messageKind: comment.kind, commentId: comment.id }),
    event("rework_requested", { revisionNumber, commentId: comment.id, ...premerge }, reason),
    event("task_status_changed", { from: task.status, to: "ready" }, "Задача возвращена на доработку."),
  ];
  return { revision, comment, events };
}
