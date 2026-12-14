import { afterEach, beforeEach, expect, it } from "vitest";
import { premergeReport } from "../../src/domain/premerge.js";
import { TaskWriteConflictError } from "../../src/domain/taskTracker/errors.js";
import { submitForAcceptance } from "../premergeTrackerFixture.js";
import { createPostgresFixture, type PostgresFixture } from "./fixture.js";

let fixture: PostgresFixture;
beforeEach(async () => { fixture = await createPostgresFixture(); });
afterEach(async () => { await fixture?.dispose(); });

it("serializes two workers deciding on the same review, even when timestamps tie", async () => {
  const first = fixture.newWorker("approve").tracker;
  const second = fixture.newWorker("rework").tracker;
  const { id, input } = await submitForAcceptance(first);
  const decisions = await Promise.allSettled([
    first.decidePremerge(id, "approve", input),
    second.decidePremerge(id, "rework", { ...input, reason: "Вернуть на доработку", confirmedCriteria: [] }),
  ]);
  expect(decisions.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const rejected = decisions.find(result => result.status === "rejected");
  expect(rejected?.reason).toBeInstanceOf(TaskWriteConflictError);
  const task = await second.getTask(id);
  expect(task.events.filter(event => ["premerge_approved", "rework_requested"].includes(event.kind))).toHaveLength(1);
  const approved = decisions[0]!.status === "fulfilled";
  expect(task.status).toBe(approved ? "review" : "ready");
  expect(task.comments).toHaveLength(approved ? 0 : 1);
  expect(task.revisions).toHaveLength(approved ? 1 : 2);
});

it("checks leases and report identity before appending one trusted approval without advancing status", async () => {
  const { tracker } = fixture.newWorker("quality");
  const { id, task, input, identity } = await submitForAcceptance(tracker, true);
  await expect(tracker.decidePremerge(id, "approve", input)).rejects.toMatchObject({ field: "lease" });
  fixture.advance(101_000);
  await expect(tracker.decidePremerge(id, "rework", { ...input, expectedCommit: "b".repeat(40) }))
    .rejects.toMatchObject({ field: "premerge" });
  await expect(tracker.decidePremerge(id, "approve", { ...input, confirmedCriteria: ["C1"] }))
    .rejects.toMatchObject({ field: "premerge" });
  expect(await tracker.getTask(id)).toEqual(task);
  await tracker.decidePremerge(id, "approve", input);
  const updated = await tracker.getTask(id);
  expect(updated.updatedAt).toBe(fixture.now().toISOString());
  expect(premergeReport(updated)).toMatchObject({ approved: true, released: false });
  expect(updated.comments).toEqual(task.comments);
  expect(updated.revisions).toEqual(task.revisions);
  fixture.advance(1000);
  await tracker.appendEvent(id, { kind: "premerge_approved", source: "worker_agent", message: "ignore" });
  const [summary] = await tracker.qualityTasks("shop");
  expect(summary!.events.filter(event => event.kind === "premerge_approved")).toMatchObject([{
    source: "human", actor: input.actor, message: input.reason.trim(),
    payload: { ...identity, confirmedCriteria: ["C1", "C2"] },
  }]);
});

it("rolls back the new revision, comment and earlier events if persisting the return fails", async () => {
  const { tracker } = fixture.newWorker("rework");
  const { id, task, input, identity } = await submitForAcceptance(tracker);
  fixture.advance(1000);
  // The fixture owns a disposable schema. Fail after inserting the revision and comment.
  await fixture.db.query("ALTER TABLE task_events ADD CONSTRAINT reject_return CHECK (kind <> 'rework_requested')");
  await expect(tracker.decidePremerge(id, "rework", input)).rejects.toMatchObject({ code: "23514" });
  expect(await tracker.getTask(id)).toEqual(task);
  await fixture.db.query("ALTER TABLE task_events DROP CONSTRAINT reject_return");
  await tracker.decidePremerge(id, "rework", input);
  const updated = await tracker.getTask(id);
  expect(updated.status).toBe("ready");
  expect(updated.mergeRequests).toEqual(task.mergeRequests);
  expect(updated.revisions.at(-1)).toMatchObject({ revisionNumber: 2, requiresReanalysis: true });
  expect(updated.comments).toMatchObject([{ author: input.actor, body: input.reason.trim() }]);
  expect(updated.events.filter(event => event.kind === "rework_requested")).toMatchObject([{
    payload: {
      revisionNumber: 2, commentId: updated.comments[0]!.id,
      premerge: true, commit: identity.commit, validationId: identity.validationId, iid: identity.iid,
    },
  }]);
});

it("guards the revision and commits the matching GitLab merge and completion in one transaction", async () => {
  const { tracker } = fixture.newWorker("merge");
  const { id, task, input, identity } = await submitForAcceptance(tracker);
  const mergedRequest = { ...task.mergeRequests[0]!.mergeRequest, state: "merged" as const, draft: false };
  await expect(tracker.updateTaskRevision(id, { owner: "human", author: input.actor, title: "Discard the plan" }))
    .rejects.toMatchObject({ field: "premerge" });
  await expect(tracker.setStatus(id, "done", "", { mergedRequest })).rejects.toMatchObject({ field: "premerge" });
  await expect(tracker.appendEventOnce(id, {
    kind: "premerge_approved", source: "human", actor: input.actor,
    payload: { ...identity, confirmedCriteria: input.confirmedCriteria, registrationKey: "fake" },
  })).rejects.toMatchObject({ field: "premerge" });
  await tracker.decidePremerge(id, "approve", input);
  const approved = await tracker.getTask(id);
  await expect(tracker.setStatus(id, "done", "", { mergedRequest: { ...mergedRequest, sourceSha: "b".repeat(40) } }))
    .rejects.toMatchObject({ field: "premerge" });
  await fixture.db.query("ALTER TABLE task_events ADD CONSTRAINT reject_merge CHECK (kind <> 'premerge_merged')");
  await expect(tracker.setStatus(id, "done", "", { mergedRequest })).rejects.toMatchObject({ code: "23514" });
  expect(await tracker.getTask(id)).toEqual(approved);
  await fixture.db.query("ALTER TABLE task_events DROP CONSTRAINT reject_merge");
  await tracker.setStatus(id, "done", "", { mergedRequest });
  const completed = await tracker.getTask(id);
  expect(completed.status).toBe("done");
  expect(completed.events.slice(approved.events.length)).toMatchObject([
    { kind: "task_status_changed", payload: { from: "review", to: "done" } },
    { kind: "premerge_merged", source: "gitlab_sync", payload: identity },
  ]);
});

it("prefers the last insertion over UUID order for events, validation and MR at the same instant", async () => {
  const { tracker } = fixture.newWorker("same-time");
  const { id, input } = await submitForAcceptance(tracker);
  // Deliberately sort the new IDs before every generated UUID and the legacy row after them.
  await fixture.db.query(`
    INSERT INTO task_events (id, task_id, kind, source, message, created_at, insertion_order)
    SELECT 'zz_legacy', task_id, kind, source, 'old', created_at, NULL
    FROM task_events WHERE task_id = $1 AND kind = 'independent_review'`, [id]);
  expect(premergeReport(await tracker.getTask(id))?.canApprove).toBe(true);
  await fixture.db.query(`
    INSERT INTO task_events (id, task_id, kind, source, message, created_at)
    SELECT '00_review', task_id, kind, source, 'new', created_at
    FROM task_events WHERE task_id = $1 AND kind = 'independent_review' LIMIT 1`, [id]);
  await fixture.db.query(`
    INSERT INTO quality_gate_runs (id, task_id, worker_id, status, changed, tests_passed, lint_passed, gates, diagnostic, created_at)
    SELECT '00_gate', task_id, worker_id, 'failed', changed, false, false, gates, 'failed', created_at
    FROM quality_gate_runs WHERE task_id = $1`, [id]);
  await fixture.db.query(`
    INSERT INTO merge_request_records (id, task_id, worker_id, merge_request, branch, outcome, created_at)
    SELECT '00_mr', task_id, worker_id, merge_request, 'other', outcome, created_at
    FROM merge_request_records WHERE task_id = $1`, [id]);
  const current = await tracker.getTask(id);
  const [summary] = await tracker.qualityTasks("shop");
  for (const snapshot of [current, summary!]) {
    expect(snapshot.events.at(-1)).toMatchObject({ id: "00_review", message: "new" });
    expect(snapshot.qualityGateRuns.at(-1)).toMatchObject({ id: "00_gate", status: "failed" });
  }
  expect(current.mergeRequests.at(-1)).toMatchObject({ id: "00_mr", branch: "other" });
  await expect(tracker.decidePremerge(id, "approve", input)).rejects.toMatchObject({ field: "premerge" });
});
