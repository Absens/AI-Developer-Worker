import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseQaPlan, runQaScenarios, type QaSession } from "../src/domain/qaScenarios.js";
import { proposeQaDefects } from "../src/domain/qaDefects.js";
import { InMemoryTaskTrackerClient } from "../src/domain/taskTracker/index.js";
import { validVisualQaSettings } from "../src/domain/visualQaConfig.js";

const click = { action: "click", label: "Calculate", value: "" };
const test = { title: "Cart total", steps: [click], expect: "text", label: "", value: "30" };
const plan = (cases: unknown[]) => parseQaPlan(JSON.stringify({ cases }));

it("permits bounded form actions and explicit business assertions", () => {
  const steps = [{ action: "fill", label: "Quantity", value: "3" }, click];
  expect(plan([{ ...test, steps }])[0]?.steps).toEqual(steps);
  expect(validVisualQaSettings({ qaScenariosEnabled: true })).toBe(false);
  expect(validVisualQaSettings({ qaScenariosEnabled: true, visualQaDir: "dist" })).toBe(true);
});

it.each([
  { cases: [] }, { cases: Array(4).fill(test) }, { cases: [{ ...test, steps: [] }] },
  { cases: [{ ...test, steps: Array(7).fill(click) }] },
  { cases: [{ ...test, steps: [{ ...click, action: "evaluate" }] }] },
  { cases: [{ ...test, steps: [{ ...click, selector: "#secret" }] }] },
  { cases: [{ ...test, expect: "path", value: "https://example.test" }] },
  { cases: [{ ...test, expect: "checked", label: "Accept", value: "yes" }] },
  { cases: [{ ...test, title: "TOKEN=untrusted" }] },
  { cases: [{ ...test, value: "" }] },
])("rejects unsafe or incomplete plan %#", ({ cases }) => {
  expect(() => plan(cases)).toThrow();
});

const session: QaSession = { confirmed: [
  { title: "Cart total", report: "Total 27 instead of 30", signature: "total" },
  { title: "Tax amount", report: "Tax 5 instead of 4", signature: "tax" },
] };
const taskInput = { title: "Cart", description: "Test", repositoryName: "shop", baseBranch: "main",
  createdBy: { owner: "human" as const, id: "operator" } };

it("deduplicates confirmed findings, keeps separate defects and never recursively files follow-ups", async () => {
  const tracker = new InMemoryTaskTrackerClient();
  const task = await tracker.createTask(taskInput);
  await proposeQaDefects(tracker, task, session);
  await proposeQaDefects(tracker, task, session);
  const proposals = (await tracker.listTasks()).filter(t => t.proposal);
  expect(proposals).toHaveLength(2);
  expect(proposals.every(t => t.status === "triage" && t.proposal?.autonomyLevel === "proposal_only")).toBe(true);
  expect((await tracker.getTask(task.id)).events.filter(e => e.kind === "qa_defect_proposed")).toHaveLength(2);
  const propose = vi.spyOn(tracker, "proposeTask");
  await proposeQaDefects(tracker, proposals[0]!, session);
  await proposeQaDefects(tracker, task, {});
  expect(propose).not.toHaveBeenCalled();
});

it("respects disabled proposal policy and records the failure on the source task", async () => {
  const tracker = new InMemoryTaskTrackerClient({ autonomyPolicy: { aiProposalsEnabled: false } });
  const task = await tracker.createTask(taskInput);
  await proposeQaDefects(tracker, task, session);
  expect(await tracker.listTasks()).toHaveLength(1);
  expect((await tracker.getTask(task.id)).events.at(-1)?.kind).toBe("qa_proposal_failed");
});

const chrome = [process.env.VISUAL_QA_CHROMIUM_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium"]
  .find(path => path && existsSync(path));

it.runIf(chrome)("checks form state and same-site navigation in isolated contexts", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "qa-controls-"));
  vi.stubEnv("VISUAL_QA_CHROMIUM_PATH", chrome);
  try {
    mkdirSync(join(cwd, "dist"));
    writeFileSync(join(cwd, "dist/index.html"), `<!doctype html>
      <label for="method">Delivery</label><select id="method"><option>Pick up</option><option value="ship">Ship</option></select>
      <label><input type="checkbox">Insurance</label>
      <button onclick="history.pushState({}, '', '/review')">Review</button>`);
    const cases = [
      { title: "Shipping", steps: [{ action: "select", label: "Delivery", value: "Ship" }], expect: "value", label: "Delivery", value: "ship" },
      { title: "Insurance", steps: [{ action: "check", label: "Insurance", value: "" }], expect: "checked", label: "Insurance", value: "true" },
      { title: "Review", steps: [{ ...click, label: "Review" }], expect: "path", label: "", value: "/review" },
    ];
    const result = await runQaScenarios({ visualQaDir: "dist", qaScenariosEnabled: true },
      { cwd, codex: { runInitial: async () => ({
        process: { exitCode: 0, stdout: "", stderr: "" }, finalMessage: JSON.stringify({ cases }),
      }) } }, {});
    expect(result.status, result.diagnostic).toBe("passed");
    expect(result.diagnostic.match(/Пройдено/g)).toHaveLength(3);
  } finally {
    vi.unstubAllEnvs();
    rmSync(cwd, { force: true, recursive: true });
  }
}, 30_000);
