import { randomUUID } from "node:crypto";

import { TaskWriteConflictError } from "./errors.js";
import type { RequestReworkInput, TaskComment, TaskEvent, TaskRecord, TaskRevision } from "./types.js";

export const QUALITY_EVENT_SOURCES = new Map([
  ["independent_review", "worker_agent"],
  ["quality_published", "worker_agent"],
  ["quality_review_failed", "worker_agent"],
  ["human_testing_started", "gitlab_sync"],
  ["rework_requested", null],
]);

// Returning to ready is a dedicated operation. Generic status changes must not bypass
// the review snapshot, feedback, lease check or revision bump.
export function prepareRework(
  task: TaskRecord,
  input: RequestReworkInput,
  createdAt: string,
  leased: boolean,
  redact: (text: string) => string,
): { revision: TaskRevision; comment: TaskComment; events: TaskEvent[] } {
  const taskId = task.id;
  const previous = task.revisions.at(-1);
  if (task.status !== "human_testing") {
    throw new TaskWriteConflictError(taskId, "status", "human_testing", task.status);
  }
  if (!previous || previous.revisionNumber !== input.expectedRevisionNumber) {
    throw new TaskWriteConflictError(taskId, "revision", input.expectedRevisionNumber, previous?.revisionNumber ?? 0);
  }
  if (task.updatedAt !== input.expectedUpdatedAt) {
    throw new TaskWriteConflictError(taskId, "updatedAt", input.expectedUpdatedAt, task.updatedAt);
  }
  if (leased) throw new TaskWriteConflictError(taskId, "lease", "inactive", "active");
  const text = input.reason.trim();
  if (!text || text.length > 4000) throw new Error("Укажите причину доработки до 4000 символов.");

  const reason = redact(text);
  const actor = structuredClone(input.actor);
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
    event("rework_requested", { revisionNumber, commentId: comment.id }, reason),
    event("task_status_changed", { from: task.status, to: "ready" }, "Задача возвращена на доработку."),
  ];
  return { revision, comment, events };
}
