import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { InMemoryTaskTrackerClient } from "../src/domain/taskTracker/index.js";
import { captureAcceptancePreview, removePreview } from "../src/integrations/acceptancePreview.js";
import { defaultObservabilityConfig } from "../src/observability/config.js";
import { InMemoryMetricsRegistry } from "../src/observability/metrics.js";
import { ObservabilityHttpServer } from "../src/observability/server.js";
import { InMemoryWorkerStateRegistry } from "../src/observability/state.js";
import { submitForAcceptance } from "./premergeTrackerFixture.js";

const viewer = { "x-task-tracker-user": "viewer-one", "x-task-tracker-role": "viewer" };

it.skipIf(!process.env.VISUAL_QA_CHROMIUM_PATH)(
  "delivers complete JPEG frames over HTTP, navigates locally and rejects stale or unauthorised controls",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "worker-preview-http-"));
    const cwd = join(root, "checkout");
    const dist = join(cwd, "dist");
    mkdirSync(dist, { recursive: true });
    vi.stubEnv("WORKER_PREVIEW_ROOT", join(root, "archive"));
    // A noisy canvas produces a JPEG much larger than the diagnostic text limit.
    // The local link replaces it with a small, almost solid frame.
    writeFileSync(join(dist, "index.html"), [
      '<style>body{margin:0}a{display:block;width:160px;height:60px}</style>',
      '<a href="/detail.html">Open</a><canvas width="1000" height="700"></canvas><script src="/demo.js"></script>',
    ].join(""));
    writeFileSync(join(dist, "demo.js"), [
      'const serverOnlyMarker = document.querySelector("canvas").getContext("2d");',
      'const image = serverOnlyMarker.createImageData(1000,700);',
      'for(let i=0;i<image.data.length;i+=4){image.data[i]=Math.random()*255;image.data[i+3]=255}',
      'serverOnlyMarker.putImageData(image,0,0);',
    ].join(""));
    writeFileSync(join(dist, "detail.html"), "<body style='background:navy'>Details</body>");
    const artifact = await captureAcceptancePreview(cwd, "dist", "/");
    rmSync(cwd, { recursive: true });
    let server: ObservabilityHttpServer | undefined;
    try {
      let now = Date.now();
      const tracker = new InMemoryTaskTrackerClient({ now: () => new Date(now++) });
      const { id, task, input } = await submitForAcceptance(tracker);
      const event = task.events.find(e => e.kind === "premerge_submission")!;
      await tracker.appendEvent(id, { kind: event.kind, source: "worker_agent", payload: { ...event.payload, preview: artifact } });
      const version = {
        expectedUpdatedAt: (await tracker.getTask(id)).updatedAt, expectedRevisionNumber: input.expectedRevisionNumber,
        expectedCommit: input.expectedCommit, expectedValidationId: input.expectedValidationId,
        expectedMergeRequestIid: input.expectedMergeRequestIid,
      };
      const mr = { ...task.mergeRequests.at(-1)!.mergeRequest, sourceSha: version.expectedCommit, draft: true };
      const config = defaultObservabilityConfig();
      config.host = "127.0.0.1";
      config.port = 0;
      config.taskTrackerUi = { ...config.taskTrackerUi, enabled: true, authMode: "trusted_proxy", agentToken: "mock-agent" };
      server = new ObservabilityHttpServer({
        config, metrics: new InMemoryMetricsRegistry(), state: new InMemoryWorkerStateRegistry(),
        readiness: () => ({ ready: true, reason: "ready" }), repositories: () => [task.repositoryName!],
        taskTracker: tracker, qualityMergeRequest: async () => mr,
      });
      await server.start();
      const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const path = "/api/quality/" + id;
      const request = async (url: string, command?: object, headers: Record<string, string> = viewer) => {
        const response = await fetch(origin + url, {
          method: command ? "POST" : "GET",
          headers: { origin, "content-type": "application/json", ...headers },
          body: command ? JSON.stringify({ ...version, ...command }) : undefined,
        });
        expect(response.headers.get("cache-control")).toBe("no-store");
        const raw = await response.text();
        expect(raw.includes(artifact.id) || raw.includes(root) || raw.includes("serverOnlyMarker") || raw.includes("<script")).toBe(false);
        return { status: response.status, body: JSON.parse(raw) };
      };
      const send = (command: object, headers?: Record<string, string>) => request(path + "/preview", command, headers);
      const frame = async (command: object) => {
        const { status, body } = await send(command);
        expect(status).toBe(200);
        expect(Object.keys(body).sort()).toEqual(["height", "image", "sessionId", "width"]);
        expect(body.width).toBe(1440);
        expect(body.height).toBe(900);
        expect(body.image.startsWith("data:image/jpeg;base64,")).toBe(true);
        const bytes = Buffer.from(body.image.split(",")[1], "base64");
        expect(bytes.readUInt16BE()).toBe(0xffd8);
        expect(bytes.readUInt16BE(bytes.length - 2)).toBe(0xffd9);
        return { sessionId: body.sessionId, size: bytes.length };
      };
      expect((await request(path)).body.premerge.preview).toEqual({ available: true, expiresAt: artifact.expiresAt, path: "/" });
      for (const suffix of ["", "/events"]) expect((await request("/api/tasks/" + id + suffix)).status).toBe(200);
      const first = await frame({ action: "open", viewport: "desktop" });
      expect(first.size).toBeGreaterThan(100_000);
      const refresh = { sessionId: first.sessionId, action: "refresh" };
      expect((await send(refresh, { ...viewer, "x-task-tracker-user": "viewer-two" })).status).toBe(409);
      expect([401, 403]).toContain((await send(refresh, {})).status);
      expect((await send(refresh, { ...viewer, authorization: "Bearer mock-agent" })).status).toBe(403);
      const next = await frame({ sessionId: first.sessionId, action: "click", x: 30, y: 15 });
      expect(next.sessionId).toBe(first.sessionId);
      expect(next.size).toBeLessThan(first.size / 4);
      expect((await frame(refresh)).size).toBe(next.size);
      expect((await send({ ...refresh, expectedCommit: "b".repeat(40) })).status).toBe(409);
      mr.sourceSha = "c".repeat(40);
      expect((await send({ action: "open" })).status).toBe(409);
      mr.sourceSha = version.expectedCommit;
      const second = await frame({ action: "open" });
      expect(second.sessionId).not.toBe(first.sessionId);
      expect((await send(refresh)).status).toBe(409);
      await tracker.appendComment(id, { author: input.actor, body: "Изменилась версия", kind: "comment" });
      expect((await send({ ...refresh, sessionId: second.sessionId })).status).toBe(409);
    } finally {
      await server?.stop();
      await removePreview(artifact);
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  }, 50_000,
);
