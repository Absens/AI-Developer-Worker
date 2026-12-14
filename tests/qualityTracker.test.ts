import { describe, expect, it } from "vitest";

import {
  InMemoryTaskTrackerClient,
  InvalidTaskStatusTransitionError,
  TaskWriteConflictError,
  type TaskActor,
} from "../src/domain/taskTracker/index.js";

const actor: TaskActor = { owner: "human", id: "quality-admin" };
const input = {
  title: "Приёмка", description: "Проверить фильтры", createdBy: actor,
  repositoryName: "shop", repoPathKey: "shop", queue: "DEV", baseBranch: "main", status: "ready" as const,
};

async function prepare(leased = false) {
  let now = Date.now();
  const client = new InMemoryTaskTrackerClient({ now: () => new Date(now++) });
  const { id } = await client.createTask(input);
  if (leased) {
    await client.claimNextTask({ workerId: "dev", leaseTtlSeconds: 100, repositoryProfiles: [{ name: "shop" }] });
  } else {
    await client.setStatus(id, "claimed");
  }
  for (const status of ["analyzing", "validating", "review", "human_testing"] as const) {
    await client.setStatus(id, status);
  }
  const task = await client.getTask(id);
  const review = { actor, reason: "  Фильтр сбрасывается  ", expectedRevisionNumber: 1, expectedUpdatedAt: task.updatedAt };
  return { client, id, task, review };
}

describe("quality tracker", () => {
  it("atomically invalidates prior acceptance, appends the requested change and requeues only once", async () => {
    const { client, id, task, review } = await prepare();
    await expect(client.setStatus(id, "ready")).rejects.toBeInstanceOf(InvalidTaskStatusTransitionError);
    await expect(client.requestRework(id, { ...review, reason: " " })).rejects.toThrow();
    await expect(client.requestRework(id, { ...review, expectedRevisionNumber: 5 })).rejects.toBeInstanceOf(TaskWriteConflictError);
    await expect(client.requestRework(id, { ...review, expectedUpdatedAt: "old" })).rejects.toBeInstanceOf(TaskWriteConflictError);
    await expect(client.setStatus(id, "done", "stale", { expectedUpdatedAt: "old" })).rejects.toBeInstanceOf(TaskWriteConflictError);
    expect(await client.getTask(id)).toEqual(task);
    const race = await Promise.allSettled([client.requestRework(id, review), client.requestRework(id, review)]);
    expect(race.filter(v => v.status === "fulfilled")).toHaveLength(1);
    const updated = await client.getTask(id);
    expect(updated.status).toBe("ready");
    expect(updated.revisions).toHaveLength(2);
    expect(updated.revisions.at(-1)).toMatchObject({ requiresReanalysis: true, reason: review.reason.trim(), author: actor });
    expect(updated.comments).toMatchObject([{ body: review.reason.trim(), author: actor }]);
    expect(updated.events.find(e => e.kind === "rework_requested")).toMatchObject({
      actor, payload: { commentId: updated.comments[0]!.id, revisionNumber: 2 },
    });
    for (const status of ["claimed", "analyzing", "validating", "review", "human_testing"] as const) {
      await client.setStatus(id, status);
    }
    await expect(client.setStatus(id, "done", "stale", { expectedRevisionNumber: 1 })).rejects.toBeInstanceOf(TaskWriteConflictError);
  });

  it("refuses active executions without writing comments", async () => {
    const { client, id, task, review } = await prepare(true);
    await expect(client.requestRework(id, review)).rejects.toMatchObject({ field: "lease" });
    expect(await client.getTask(id)).toEqual(task);
  });

  it("returns bounded project evidence and trusts only designated sources", async () => {
    const { client, id } = await prepare();
    for (let i = 0; i < 101; i++) await client.createTask({ ...input, repositoryName: "other" });
    await client.appendEvent(id, { kind: "independent_review", source: "worker_agent", message: "old" });
    await client.appendEvent(id, { kind: "independent_review", source: "worker_agent", message: "trusted" });
    await client.appendEvent(id, { kind: "independent_review", source: "human", message: "ignore" });
    await client.appendEvent(id, { kind: "human_testing_started", source: "gitlab_sync", payload: { sha: "abc" } });
    expect(await client.qualityTasks()).toHaveLength(101);
    expect(await client.qualityTasks("shop")).toMatchObject([{ id, events: [
      { message: "trusted" }, { payload: { sha: "abc" } },
    ] }]);
  });
});
