import { describe, expect, it } from "vitest";
import { premergeReport } from "../src/domain/premerge.js";
import {
  InMemoryTaskTrackerClient, InvalidTaskStatusTransitionError, TaskWriteConflictError,
} from "../src/domain/taskTracker/index.js";
import { submitForAcceptance } from "./premergeTrackerFixture.js";

async function fixture(leased = false) {
  let time = Date.now();
  const tracker = new InMemoryTaskTrackerClient({ now: () => new Date(time++) });
  return { tracker, ...await submitForAcceptance(tracker, leased) };
}

describe("human decision for the published revision before merge", () => {
  it("binds approval to the exact report without merging, requeueing or changing the task revision", async () => {
    const { tracker, id, task, identity, input } = await fixture();
    await tracker.decidePremerge(id, "approve", { ...input, confirmedCriteria: ["C2", "C1"] });
    const updated = await tracker.getTask(id);
    expect(updated.status).toBe("review");
    expect(updated.updatedAt).not.toBe(task.updatedAt);
    expect(updated.revisions).toEqual(task.revisions);
    expect(updated.comments).toEqual(task.comments);
    expect(updated.mergeRequests).toEqual(task.mergeRequests);
    expect(updated.events.slice(task.events.length)).toMatchObject([{
      kind: "premerge_approved", source: "human", actor: input.actor, message: input.reason.trim(),
      payload: { ...identity, confirmedCriteria: ["C1", "C2"] },
    }]);
    expect(premergeReport(updated)).toMatchObject({ approved: true, released: false, canApprove: false, canRework: false });
    for (const decision of ["approve", "rework"] as const) {
      await expect(tracker.decidePremerge(id, decision, { ...input, expectedUpdatedAt: updated.updatedAt }))
        .rejects.toMatchObject({ field: "premerge" });
    }
    expect(await tracker.getTask(id)).toEqual(updated);
  });

  it("records the premerge return, feedback and revision once and preserves the existing MR", async () => {
    const { tracker, id, task, input, identity } = await fixture();
    const reason = "При обновлении страницы пропадает фильтр";
    await tracker.decidePremerge(id, "rework", { ...input, reason, confirmedCriteria: [] });
    const updated = await tracker.getTask(id);
    expect(updated.status).toBe("ready");
    expect(updated.mergeRequests).toEqual(task.mergeRequests);
    expect(updated.revisions).toHaveLength(2);
    expect(updated.revisions[1]).toMatchObject({
      revisionNumber: 2, requiresReanalysis: true, author: input.actor, reason, acceptanceCriteria: task.acceptanceCriteria,
    });
    expect(updated.comments).toMatchObject([{ author: input.actor, body: reason, payload: { rework: true, revisionNumber: 2 } }]);
    expect(updated.events.filter(event => event.kind === "rework_requested")).toMatchObject([{
      source: "human", actor: input.actor, message: reason, payload: {
        premerge: true, revisionNumber: 2, commentId: updated.comments[0]!.id,
        commit: identity.commit, validationId: identity.validationId, iid: identity.iid,
      },
    }]);
    expect(premergeReport(updated)).toBeUndefined();
  });

  it("keeps the dedicated premerge and post-merge transitions separate", async () => {
    const { tracker, id, input } = await fixture();
    await expect(tracker.requestRework(id, input)).rejects.toMatchObject({ field: "status" });
    await expect(tracker.setStatus(id, "ready")).rejects.toBeInstanceOf(InvalidTaskStatusTransitionError);
    await tracker.setStatus(id, "human_testing");
    const current = { ...input, expectedUpdatedAt: (await tracker.getTask(id)).updatedAt };
    for (const decision of ["approve", "rework"] as const) {
      await expect(tracker.decidePremerge(id, decision, current)).rejects.toMatchObject({ field: "status" });
    }
    await tracker.requestRework(id, current);
    const request = (await tracker.getTask(id)).events.find(event => event.kind === "rework_requested");
    expect(request?.payload).toEqual({ revisionNumber: 2, commentId: expect.any(String) });
  });

  it("only completes the accepted GitLab merge and records that identity once", async () => {
    const { tracker, id, task, input, identity } = await fixture();
    const mergedRequest = { ...task.mergeRequests[0]!.mergeRequest, state: "merged" as const, draft: false };
    await expect(tracker.setStatus(id, "done", "", { mergedRequest })).rejects.toMatchObject({ field: "premerge" });
    await tracker.decidePremerge(id, "approve", input);
    const approved = await tracker.getTask(id);
    await expect(tracker.setStatus(id, "done")).rejects.toMatchObject({ field: "premerge" });
    for (const mismatch of [
      { state: "opened" as const }, { state: "closed" as const }, { sourceSha: undefined }, { sourceSha: "b".repeat(40) },
      { iid: 99 }, { sourceBranch: "different" }, { targetBranch: "release" },
    ]) {
      await expect(tracker.setStatus(id, "done", "", { mergedRequest: { ...mergedRequest, ...mismatch } }))
        .rejects.toMatchObject({ field: "premerge" });
    }
    expect(await tracker.getTask(id)).toEqual(approved);
    await tracker.setStatus(id, "done", "", { mergedRequest, expectedStatus: "review", expectedUpdatedAt: approved.updatedAt });
    await tracker.setStatus(id, "done", "", { mergedRequest });
    expect((await tracker.getTask(id)).events.slice(approved.events.length)).toMatchObject([
      { kind: "task_status_changed", payload: { from: "review", to: "done" } },
      { kind: "premerge_merged", source: "gitlab_sync", payload: identity },
    ]);
  });

  it("preserves external completion of legacy reviews without a premerge plan", async () => {
    const tracker = new InMemoryTaskTrackerClient();
    const { id } = await tracker.createTask({
      title: "Legacy review", description: "Existing external acceptance path",
      createdBy: { owner: "external_source", id: "external" }, status: "ready",
      queue: "DEV", repositoryName: "shop", repoPathKey: "shop", baseBranch: "main",
    });
    for (const status of ["claimed", "analyzing", "validating", "review", "done"] as const) {
      await tracker.setStatus(id, status);
    }
    const task = await tracker.getTask(id);
    expect(task.status).toBe("done");
    expect(task.events.some(event => event.kind === "premerge_merged")).toBe(false);
  });

  it("protects the frozen revision and rejects a manual or external shortcut around the unapproved version", async () => {
    const { tracker, id, input } = await fixture();
    for (const status of ["review", "fixing_review", "validating", "review", "human_testing"] as const) {
      await tracker.setStatus(id, status);
      const before = await tracker.getTask(id);
      await expect(tracker.updateTaskRevision(id, {
        owner: "human", author: input.actor, acceptanceCriteria: ["Just mark this done."],
      })).rejects.toMatchObject({ field: "premerge" });
      if (status !== "fixing_review") {
        await expect(tracker.setStatus(id, "done", "External completion")).rejects.toMatchObject({ field: "premerge" });
      }
      expect(await tracker.getTask(id)).toEqual(before);
    }
  });

  it("refuses direct insertion of a trusted decision via the general event methods", async () => {
    const { tracker, id, task, input, identity } = await fixture();
    const payload = { ...identity, confirmedCriteria: input.confirmedCriteria, registrationKey: "test" };
    for (const stamp of [
      { kind: "premerge_approved", source: "human" }, { kind: "premerge_merged", source: "gitlab_sync" },
    ] as const) {
      const event = { ...stamp, actor: input.actor, payload };
      await expect(tracker.appendEvent(id, event)).rejects.toMatchObject({ field: "premerge" });
      await expect(tracker.appendEventOnce(id, event)).rejects.toMatchObject({ field: "premerge" });
    }
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("retains insertion order for summaries with tied dates and repeated event kinds", async () => {
    const tracker = new InMemoryTaskTrackerClient({ now: () => new Date("2026-01-01T00:00:00Z") });
    const { id } = await submitForAcceptance(tracker);
    await tracker.appendEvent(id, { kind: "independent_review", source: "worker_agent", message: "latest" });
    const [summary] = await tracker.qualityTasks();
    expect(summary!.events.slice(-2)).toMatchObject([
      { kind: "premerge_submission" }, { kind: "independent_review", message: "latest" },
    ]);
  });

  it.each(["approve", "rework"] as const)("rejects stale inputs, invalid actors and missing reasons for %s atomically", async decision => {
    const { tracker, id, task, input } = await fixture();
    for (const stale of [
      { expectedUpdatedAt: "old" }, { expectedRevisionNumber: 2 }, { expectedCommit: "b".repeat(40) },
      { expectedValidationId: "other-validation" }, { expectedMergeRequestIid: 41 },
    ]) {
      await expect(tracker.decidePremerge(id, decision, { ...input, ...stale })).rejects.toBeInstanceOf(TaskWriteConflictError);
    }
    for (const actor of [
      { owner: "worker_agent", id: "worker" }, { owner: "external_source", id: "system" }, { owner: "human", id: " " },
    ] as const) {
      await expect(tracker.decidePremerge(id, decision, { ...input, actor })).rejects.toThrow();
    }
    for (const reason of ["  ", "x".repeat(4001)]) {
      await expect(tracker.decidePremerge(id, decision, { ...input, reason })).rejects.toThrow();
    }
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("requires exactly the manual checks, without duplicates, automatic or unknown IDs", async () => {
    const { tracker, id, task, input } = await fixture();
    for (const confirmedCriteria of [[], ["C1"], ["C1", "C1"], ["C1", "C2", "C3"], ["C2", "C4"]]) {
      await expect(tracker.decidePremerge(id, "approve", { ...input, confirmedCriteria }))
        .rejects.toMatchObject({ field: "premerge" });
    }
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("refuses either decision while the task is leased", async () => {
    const { tracker, id, task, input } = await fixture(true);
    for (const decision of ["approve", "rework"] as const) {
      await expect(tracker.decidePremerge(id, decision, input)).rejects.toMatchObject({ field: "lease" });
    }
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("trusts only the designated event sources and refuses stale submissions even with fresh timestamps", async () => {
    const { tracker, id, input, identity } = await fixture();
    for (const kind of ["acceptance_plan", "premerge_submission", "premerge_approved", "premerge_stale", "premerge_released"]) {
      await tracker.appendEvent(id, { kind, source: "external_source", message: "ignore" });
    }
    await tracker.appendEvent(id, { kind: "premerge_stale", source: "gitlab_sync", payload: identity });
    const [summary] = await tracker.qualityTasks("shop");
    expect(summary!.events.every(event => event.source !== "external_source")).toBe(true);
    expect(summary!.events.map(event => event.kind)).toEqual(expect.arrayContaining([
      "acceptance_plan", "premerge_submission", "premerge_stale",
    ]));
    const task = await tracker.getTask(id);
    for (const decision of ["approve", "rework"] as const) {
      await expect(tracker.decidePremerge(id, decision, { ...input, expectedUpdatedAt: task.updatedAt }))
        .rejects.toMatchObject({ field: "premerge" });
    }
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("accepts only one racing decision even if the clock does not advance", async () => {
    const tracker = new InMemoryTaskTrackerClient({ now: () => new Date("2026-01-01T00:00:00Z") });
    const { id, input } = await submitForAcceptance(tracker);
    const results = await Promise.allSettled([
      tracker.decidePremerge(id, "approve", input), tracker.decidePremerge(id, "rework", input),
    ]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((await tracker.getTask(id)).comments).toHaveLength(0);
  });
});
