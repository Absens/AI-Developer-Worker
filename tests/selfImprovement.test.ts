import { describe, expect, it, vi } from "vitest";
import { InMemoryTaskTrackerClient } from "../src/domain/taskTracker/index.js";
import { SelfImprovement } from "../src/domain/telegramAssistant/selfImprovement.js";
import { buildCtoReport } from "../src/domain/telegramAssistant/ctoReport.js";

const profile = { name: "dev", baseBranch: "main", repoPath: ".", queues: ["DEV"], tags: ["worker"] };
const path = "src/domain/projectManager/promptBuilder.ts";
const fixture = () => {
  const tracker = new InMemoryTaskTrackerClient({
    autonomyPolicy: { autoExecuteLowRiskEnabled: true, repositories: { dev: { autoExecuteLowRiskEnabled: true } } },
  });
  const files = new Map([[path, "function truncate() {\nreturn snapshotJson.slice(0, maxChars);\n}"]]);
  const snapshot = vi.fn(async () => ({ commit: "a".repeat(40), files }));
  const improvement = new SelfImprovement(tracker, profile, snapshot);
  return { tracker, files, improvement, snapshot };
};

describe("Developer improvement proposals", () => {
  it("reports evidence once, omits commands from Codex and requires a human even for tests", async () => {
    const { tracker, improvement, files } = fixture();
    files.set("tests/new.test.ts", "it.skip('private test contents')");
    const codex = { answerProjectQuestion: vi.fn().mockResolvedValue({ answer: "ok" }) };
    const report = await buildCtoReport({ tracker, repositories: ["dev"], improvement, codex }, new Date(), "UTC");
    expect(report).toContain("tests/new.test.ts#L1");
    expect(report).not.toContain("private test contents");
    expect(JSON.stringify(codex.answerProjectQuestion.mock.calls)).not.toContain("/improve_approve");
    await improvement.scan();
    const tasks = await tracker.listTasks();
    expect(tasks).toHaveLength(1);
    const task = tasks[0]!;
    expect(task).toMatchObject({
      status: "triage", queue: "DEV", taskType: "tests_only",
      proposal: { supervisorStatus: "proposed", autonomyLevel: "proposal_only" },
    });
    expect(report).toContain("/improve_reject " + task.id);
    await improvement.command("/improve_reject " + task.id, 12);
    expect(await improvement.command("/improve_approve " + task.id, 12)).toContain("cancelled");
    expect(await improvement.scan()).toContain(path + "#L2");
  });

  it("does not execute stale, revised, or unrelated tasks", async () => {
    const { tracker, improvement, files, snapshot } = fixture();
    await improvement.scan();
    const task = (await tracker.listTasks())[0]!;
    const approve = "/improve_approve " + task.id;
    const foreign = new SelfImprovement(tracker, { ...profile, name: "other" }, snapshot);
    expect(await foreign.command(approve, 12)).toContain("не найдено");
    files.clear();
    expect(await improvement.command(approve, 12)).toContain("больше не обнаружена");
    files.set(path, "snapshotJson.slice(0, maxChars)");
    await tracker.updateTaskRevision(task.id, {
      owner: "human", author: { owner: "human", id: "operator" }, title: "New scope",
    });
    expect(await improvement.command(approve, 12)).toContain("изменена");
    expect((await tracker.getTask(task.id)).status).toBe("triage");
  });

  it("honours disabled AI proposals", async () => {
    const { snapshot } = fixture();
    const tracker = new InMemoryTaskTrackerClient({ autonomyPolicy: { aiProposalsEnabled: false } });
    const improvement = new SelfImprovement(tracker, profile, snapshot);
    expect(await improvement.scan()).toContain("политикой");
    expect(await tracker.listTasks()).toEqual([]);
  });
});
