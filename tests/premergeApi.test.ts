import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as previewService from "../src/integrations/acceptancePreview.js";
import type { MergeRequestInfo } from "../src/models/types.js";
import { defaultObservabilityConfig } from "../src/observability/config.js";
import { InMemoryMetricsRegistry } from "../src/observability/metrics.js";
import { ObservabilityHttpServer } from "../src/observability/server.js";
import { InMemoryWorkerStateRegistry } from "../src/observability/state.js";
import { InMemoryTaskTrackerClient } from "../src/domain/taskTracker/index.js";
import { submitForAcceptance } from "./premergeTrackerFixture.js";

const servers: ObservabilityHttpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.stop()));
  vi.restoreAllMocks();
});

const developer = { "x-task-tracker-user": "user-1", "x-task-tracker-role": "developer" };
const viewer = { ...developer, "x-task-tracker-role": "viewer" };
const system = { authorization: "Bearer mock-admin" };
const agent = { ...developer, authorization: "Bearer mock-agent" };

async function setup(systemToken = "mock-admin") {
  let now = Date.now();
  const tracker = new InMemoryTaskTrackerClient({ now: () => new Date(now++) });
  const { id, task, input } = await submitForAcceptance(tracker);
  const remote: MergeRequestInfo = {
    ...task.mergeRequests.at(-1)!.mergeRequest, sourceSha: input.expectedCommit, state: "opened", draft: true,
  };
  const lookup = vi.fn(async (_repository: string, _iid: number): Promise<MergeRequestInfo | null> => remote);
  const config = defaultObservabilityConfig();
  config.host = "127.0.0.1";
  config.port = 0;
  config.taskTrackerUi = { ...config.taskTrackerUi, enabled: true, authMode: "trusted_proxy",
    agentToken: "mock-agent", systemToken };
  const server = new ObservabilityHttpServer({
    config, metrics: new InMemoryMetricsRegistry(), state: new InMemoryWorkerStateRegistry(),
    readiness: () => ({ ready: true, reason: "ready" }), repositories: () => [task.repositoryName!],
    taskTracker: tracker, qualityMergeRequest: lookup,
  });
  servers.push(server);
  await server.start();
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = origin + "/api/quality/" + id;
  const identity = {
    expectedUpdatedAt: task.updatedAt, expectedRevisionNumber: input.expectedRevisionNumber,
    expectedCommit: input.expectedCommit, expectedValidationId: input.expectedValidationId,
    expectedMergeRequestIid: input.expectedMergeRequestIid,
  };
  const decision = { ...identity, reason: "Проверено", confirmedCriteria: input.confirmedCriteria };
  const preview = { ...identity, action: "open", viewport: "mobile" };
  const get = async (url = path) => {
    const response = await fetch(url, { headers: viewer });
    expect(response.status).toBe(200);
    return response.json();
  };
  const post = async (action: string, body: object = decision, headers: Record<string, string> = developer) => {
    const url = action === "accept-result" ? origin + "/api/tasks/" + id + "/commands/accept-result" : path + "/" + action;
    const response = await fetch(url, {
      method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { tracker, task, id, remote, lookup, identity, decision, preview, get, post, origin };
}

describe("Pre-merge acceptance HTTP API", () => {
  it("does not grant a human decision through an agent token also configured as the system token", async () => {
    const { post, decision, lookup } = await setup("mock-agent");
    expect((await post("approve", decision, agent)).status).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([developer, system])("records a human approval from %j without changing the task to done", async headers => {
    const { id, get, post, decision, tracker, origin, task, lookup } = await setup();
    expect((await get(origin + "/api/quality")).tasks).toMatchObject([{ id, status: "review", premergePending: true }]);
    const report = await get();
    expect(report).toMatchObject({
      status: "review", canAccept: false, premerge: {
        commit: decision.expectedCommit, validationId: decision.expectedValidationId, iid: decision.expectedMergeRequestIid,
        canApprove: true, canRework: true, approved: false, released: false,
      },
    });
    expect(report.premerge.criteria).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: decision.confirmedCriteria[0], status: "manual" }),
    ]));
    expect((await post("approve", decision, headers)).status).toBe(200);
    expect(lookup).toHaveBeenCalledWith(task.repositoryName, decision.expectedMergeRequestIid);
    const updated = await tracker.getTask(id);
    expect(updated.status).toBe("review");
    expect(updated.events.at(-1)).toMatchObject({
      kind: "premerge_approved", source: "human", actor: { owner: "human" },
      payload: { commit: decision.expectedCommit, confirmedCriteria: decision.confirmedCriteria },
    });
    expect((await get()).premerge).toMatchObject({ approved: true, canApprove: false, canRework: false, released: false });
    expect((await post("approve")).status).toBe(409);
    expect((await post("rework", { ...decision, expectedUpdatedAt: updated.updatedAt })).status).toBe(409);
  });

  it("requeues rework for the same draft and invalidates the report", async () => {
    const { id, get, post, decision, tracker } = await setup();
    const reason = "На экране заказа не видна новая сумма";
    expect((await post("rework", { ...decision, confirmedCriteria: [], reason })).status).toBe(200);
    const updated = await tracker.getTask(id);
    expect(updated.status).toBe("ready");
    expect(updated.comments.at(-1)?.body).toBe(reason);
    expect(updated.events.find(e => e.kind === "rework_requested")?.payload).toMatchObject({
      premerge: true, commit: decision.expectedCommit, iid: decision.expectedMergeRequestIid,
    });
    expect((await get()).premerge).toBeUndefined();
    expect((await post("approve")).status).toBe(409);
  });

  it("does not grant access to agents, anonymous or read-only users or through cross-site requests", async () => {
    const { id, task, post, preview, tracker, decision, lookup } = await setup();
    for (const action of ["approve", "rework", "preview"]) {
      const body = action === "preview" ? preview : decision;
      expect((await post(action, body, agent)).status).toBe(403);
      expect([401, 403]).toContain((await post(action, body, {})).status);
      if (action !== "preview") expect((await post(action, body, viewer)).status).toBe(403);
      const rejectedHeaders: Record<string, string>[] = [
        { origin: "https://other.invalid" }, { "sec-fetch-site": "cross-site" }, { "content-type": "text/plain" },
      ];
      for (const headers of rejectedHeaders) {
        expect((await post(action, body, { ...developer, ...headers })).status).toBe(403);
      }
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("rejects legacy acceptance routes and missing or forged approval fields", async () => {
    const { decision, id, task, tracker, post } = await setup();
    const legacy = { reason: decision.reason, expectedRevisionNumber: 1, expectedUpdatedAt: task.updatedAt };
    expect((await post("accept", legacy)).status).toBe(409);
    expect((await post("accept-result", { ...legacy, expectedStatus: "human_testing" })).status).toBe(409);
    for (const change of [
      { reason: " " },
      { confirmedCriteria: undefined }, { confirmedCriteria: "C1" }, { actor: { owner: "human", id: "other" } },
      { criteria: [{ id: "C1", status: "passed" }] },
    ]) {
      expect((await post("approve", { ...decision, ...change })).status).toBe(400);
    }
    for (const confirmedCriteria of [[], ["unknown"], [...decision.confirmedCriteria, ...decision.confirmedCriteria]]) {
      expect([400, 409]).toContain((await post("approve", { ...decision, confirmedCriteria })).status);
    }
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("rejects any mismatch with the bound local report", async () => {
    const { id, post, decision, tracker, task } = await setup();
    for (const change of [
      { expectedCommit: undefined }, { expectedValidationId: undefined }, { expectedMergeRequestIid: 0 },
      { expectedCommit: "f".repeat(40) }, { expectedMergeRequestIid: decision.expectedMergeRequestIid + 1 },
      { expectedUpdatedAt: new Date(0).toISOString() }, { expectedValidationId: "another" },
      { expectedRevisionNumber: decision.expectedRevisionNumber + 1 },
    ]) {
      expect((await post("approve", { ...decision, ...change })).status).toBe(409);
    }
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("refuses unseen GitLab commits and changed or closed merge requests", async () => {
    const { id, post, remote, lookup, tracker, task } = await setup();
    for (const change of [
      { sourceSha: "f".repeat(40) }, { sourceSha: undefined }, { state: "merged" }, { state: "closed" },
      { url: "https://gitlab.test/another/project/-/merge_requests/42" }, { id: remote.id + 1 },
      { targetBranch: "other" }, { sourceBranch: "other" }, { iid: remote.iid + 1 },
      { draft: false }, { draft: undefined }, { mergedAt: new Date().toISOString() },
    ]) {
      lookup.mockResolvedValueOnce({ ...remote, ...change });
      expect((await post("approve")).status).toBe(409);
    }
    lookup.mockResolvedValueOnce({ ...remote, sourceSha: "f".repeat(40) });
    expect((await post("rework")).status).toBe(409);
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("checks freshness again when a task changes during the GitLab lookup", async () => {
    const { id, post, tracker, remote, lookup } = await setup();
    lookup.mockImplementationOnce(async () => {
      await tracker.appendComment(id, { kind: "comment", author: { owner: "human", id: "tester" }, body: "Изменение" });
      return remote;
    });
    expect((await post("approve")).status).toBe(409);
    expect((await tracker.getTask(id)).events.some(event => event.kind === "premerge_approved")).toBe(false);
  });

  it("blocks both legacy accept routes after an external merge of the unapproved commit", async () => {
    const { id, get, post, tracker, identity } = await setup();
    await tracker.setStatus(id, "human_testing");
    await tracker.appendEvent(id, { source: "gitlab_sync", kind: "human_testing_started", payload: {
      sourceSha: identity.expectedCommit, mergeRequestIid: identity.expectedMergeRequestIid,
    } });
    const merged = await tracker.getTask(id);
    const legacy = { reason: "Данные актуальны", expectedRevisionNumber: 1, expectedUpdatedAt: merged.updatedAt };
    const report = await get();
    expect(report).toMatchObject({ status: "human_testing", state: "blocked", canAccept: false, canRework: true });
    expect(report.premerge).toBeUndefined();
    expect((await post("accept", legacy)).status).toBe(409);
    expect((await post("accept-result", { ...legacy, expectedStatus: "human_testing" })).status).toBe(409);
    expect(await tracker.getTask(id)).toEqual(merged);
    expect((await post("rework", legacy)).status).toBe(200);
    expect((await tracker.getTask(id)).status).toBe("ready");
  });

  it("fails closed when the GitLab lookup fails without reflecting the exception", async () => {
    const { id, tracker, task, post, lookup } = await setup();
    lookup.mockRejectedValueOnce(new Error("secret gitlab error"));
    const response = await post("approve");
    expect(response.status).toBe(503);
    expect(JSON.stringify(response.body)).not.toContain("secret gitlab error");
    expect(await tracker.getTask(id)).toEqual(task);
  });

  it("serves full-size frames to the authenticated viewer without exposing the private artifact ID", async () => {
    const { id, tracker, task, origin, preview, get, post, lookup, remote } = await setup();
    const artifact = { id: "worker-artifact", path: "/", expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const data = task.events.find(e => e.kind === "premerge_submission")!.payload!;
    await tracker.appendEvent(id, { kind: "premerge_submission", source: "worker_agent", payload: { ...data, preview: artifact } });
    const request = { ...preview, expectedUpdatedAt: (await tracker.getTask(id)).updatedAt };
    const frame = {
      sessionId: "session", width: 390, height: 844, image: "data:image/jpeg;base64," + "A".repeat(9000),
    };
    vi.spyOn(previewService, "previewAvailable").mockResolvedValue(true);
    const open = vi.spyOn(previewService, "previewAction").mockResolvedValue(frame);
    expect(JSON.stringify(await get())).not.toContain(artifact.id);
    expect(JSON.stringify(await get(origin + "/api/tasks/" + id))).not.toContain(artifact.id);
    lookup.mockResolvedValueOnce({ ...remote, sourceSha: "b".repeat(40) });
    expect((await post("preview", request, viewer)).status).toBe(409);
    expect(open).not.toHaveBeenCalled();
    const response = await post("preview", request, viewer);
    expect(response).toEqual({ status: 200, body: frame });
    expect(open).toHaveBeenCalledWith(artifact, expect.any(String), { action: "open", viewport: "mobile" });
  });

  it("allows a viewer to request a preview but fails closed when there is no snapshot", async () => {
    const { id, task, tracker, post, preview } = await setup();
    expect((await post("preview", preview, viewer)).status).toBe(409);
    expect(await tracker.getTask(id)).toEqual(task);
  });
});
