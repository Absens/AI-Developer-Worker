import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  planCriteria, validateCriteriaPlan, validateCriteriaResults, verifyCriteria, type CriterionPlan,
} from "../src/domain/acceptanceCriteria.js";
import type { QaScenario } from "../src/domain/qaScenarios.js";
import { InMemoryTaskTrackerClient } from "../src/domain/taskTracker/index.js";
import type { CodexExecution, CodexRunner, QualityGateResult } from "../src/models/types.js";
import { PermanentTaskError } from "../src/utils/errors.js";

const taskInput = {
  title: "Корзина", description: "Показать итог заказа", repositoryName: "shop", baseBranch: "main",
  createdBy: { owner: "human" as const, id: "operator" },
};
const total = "Сумма заказа пересчитывается";
const feedback = "Учесть бесплатную доставку";
const rows = (...texts: string[]) => texts.map((text, i) => ({
  id: "C" + (i + 1), text, check: "Проверить итог для трёх товаров.",
}));
const response = (...texts: string[]) => rows(...texts).map(row => ({ ...row, scenario: null }));
const script = (criteria: unknown[], options?: Partial<CodexExecution>) => ({
  runInitial: vi.fn<CodexRunner["runInitial"]>().mockResolvedValue({
    process: { exitCode: 0, stdout: "", stderr: "" }, finalMessage: JSON.stringify({ criteria }), ...options,
  }),
  runResume: vi.fn(), runReview: vi.fn(), runFix: vi.fn(),
});
const gate = (id: string, status: QualityGateResult["status"] = "passed"): QualityGateResult => ({
  id, status, label: id, command: "private command", diagnostic: "private error", stdout: "private logs",
});
const scenario: QaScenario = {
  title: "Расчёт суммы", steps: [{ action: "click", label: "Calculate", value: "" }],
  expect: "text", label: "", value: "30",
};

it("freezes human requirements and feedback in an independent read-only session, redacted like persisted events", async () => {
  const tracker = new InMemoryTaskTrackerClient();
  const { id } = await tracker.createTask({
    ...taskInput, description: "TOKEN=private-value", acceptanceCriteria: [total, "Скрыть API_KEY=private-key"],
  });
  await tracker.appendEvent(id, { kind: "rework_requested", source: "human", message: feedback, payload: { revisionNumber: 2 } });
  const task = await tracker.getTask(id);
  const texts = [total, "Скрыть API_KEY=[redacted]", feedback];
  const codex = script(response(...texts));
  const plan = await planCriteria(task, codex, false);
  expect(plan).toEqual(rows(...texts));
  expect(codex.runInitial).toHaveBeenCalledOnce();
  const [prompt, observer, options] = codex.runInitial.mock.calls[0]!;
  expect(prompt).not.toContain("private-");
  expect(prompt).toContain(feedback);
  expect(observer).toBeUndefined();
  expect(options).toMatchObject({
    sandbox: "read-only", agent: "acceptance-planner",
    outputSchema: { additionalProperties: false, required: ["criteria"], properties: { criteria: {
      minItems: 3, maxItems: 3, items: { additionalProperties: false, required: ["id", "text", "check", "scenario"] },
    } } },
  });
  await tracker.appendEvent(id, { kind: "acceptance_plan", source: "worker_agent", payload: { revision: 2, criteria: plan } });
  const saved = await tracker.getTask(id);
  expect(validateCriteriaPlan(saved.events.at(-1)?.payload?.criteria, saved)).toEqual(plan);
  await expect(planCriteria(task, script(response(...texts.slice(0, 2))), false)).rejects.toThrow(PermanentTaskError);
  await expect(planCriteria(task, script(response(...texts.reverse())), false)).rejects.toThrow(PermanentTaskError);
});

it("keeps the original generated criteria and adds every revision in order even for identical timestamps", async () => {
  const tracker = new InMemoryTaskTrackerClient();
  const task = await tracker.createTask(taskInput);
  const initial = await planCriteria(task, script(response(total)), false);
  const more = "Показывать стоимость в рублях";
  const event = { taskId: task.id, createdAt: task.createdAt };
  task.events = [
    { ...event, id: "a", source: "worker_agent", kind: "acceptance_plan", payload: { revision: 2, criteria: rows("Подмена") } },
    { ...event, id: "b", source: "human", kind: "rework_requested", payload: { revisionNumber: 3 }, message: more },
    { ...event, id: "c", source: "human", kind: "acceptance_plan", payload: { revision: 1, criteria: rows("Подмена") } },
    { ...event, id: "d", source: "worker_agent", kind: "acceptance_plan", payload: { revision: 1, criteria: initial } },
    { ...event, id: "e", source: "human", kind: "rework_requested", payload: { revisionNumber: 2 }, message: feedback },
  ];
  const result = await planCriteria(task, script(response(total, feedback, more)), false);
  expect(validateCriteriaPlan(result, task)).toEqual(rows(total, feedback, more));
  expect(() => validateCriteriaPlan(rows("Подмена", feedback, more), task)).toThrow(PermanentTaskError);
  task.events[3]!.payload!.criteria = [];
  await expect(planCriteria(task, script(response(total)), false)).rejects.toThrow(PermanentTaskError);
});

it("rejects oversized human requirements without silently dropping any or calling the model", async () => {
  const task = await new InMemoryTaskTrackerClient().createTask(taskInput);
  const codex = script(response(total));
  for (const acceptanceCriteria of [Array(33).fill("a"), ["a".repeat(4001)], Array(7).fill("a".repeat(4000))]) {
    await expect(planCriteria({ ...task, acceptanceCriteria }, codex, false)).rejects.toThrow(PermanentTaskError);
  }
  expect(codex.runInitial).not.toHaveBeenCalled();
});

it("requires a complete and valid planner response and never accepts arbitrary commands", async () => {
  const task = await new InMemoryTaskTrackerClient().createTask(taskInput);
  const entry = response(total)[0]!;
  for (const candidate of [
    [], rows(total), response(total, total), response(...Array.from({ length: 9 }, (_, i) => String(i))),
    [{ ...entry, id: "C2" }], [{ ...entry, check: "TOKEN=private" }], [{ ...entry, command: "echo hello" }],
    [{ ...entry, text: "Сборка проходит", scenario }],
    [{ ...entry, scenario: { ...scenario, steps: [{ action: "evaluate", label: "x", value: "" }] } }],
    [{ ...entry, scenario: { ...scenario, steps: [{ ...scenario.steps[0], selector: "button" }] } }],
    response(total, feedback).map(row => ({ ...row, scenario })),
    response("a", "b", "c", "d").map(row => ({ ...row, scenario: { ...scenario, value: row.id } })),
  ]) await expect(planCriteria(task, script(candidate), true)).rejects.toThrow(PermanentTaskError);
  for (const options of [
    { process: { exitCode: 1, stdout: "", stderr: "private logs" } },
    { process: { exitCode: 0, timedOut: true, stdout: "", stderr: "" } },
    { finalMessage: "not JSON" }, { question: "Can I change this?" },
  ]) await expect(planCriteria(task, script([entry], options), true)).rejects.toThrow(PermanentTaskError);
  const browser = script([{ ...entry, scenario }]);
  await expect(planCriteria(task, browser, false)).rejects.toThrow(PermanentTaskError);
  const plan = await planCriteria(task, browser, true);
  expect(plan).toEqual([{ ...entry, scenario }]);
  expect(() => validateCriteriaPlan([{ ...entry, scenario: { ...scenario, expect: "evaluate" } }])).toThrow();
  expect(() => validateCriteriaPlan([{ ...plan[0], status: "passed" }])).toThrow();
  expect((await verifyCriteria(plan, [gate("tests")]))[0]).toMatchObject({ status: "manual", gate: "browser" });
});

it("matches only explicit whole technical requirements to their gate, ignoring model hints and command output", async () => {
  const plan = rows("Сборка проходит.", "Линтер без ошибок", "Typecheck passes", "Все тесты проходят",
    "Сборка проходит и обновляется список", "Тесты проверяют пересчёт суммы", total);
  plan.at(-1)!.check = "Build passes";
  const results = await verifyCriteria(plan, [gate("build"), gate("lint", "failed"), gate("typecheck", "skipped"), gate("tests")]);
  expect(results.map(r => [r.status, r.gate])).toEqual([
    ["passed", "build"], ["failed", "lint"], ["manual", "typecheck"], ["passed", "tests"],
    ["manual", undefined], ["manual", undefined], ["manual", undefined],
  ]);
  expect(JSON.stringify(results)).not.toContain("private");
  expect(validateCriteriaResults(results, plan)).toEqual(results);
  for (const gates of [[], [gate("build"), gate("build")], [{ ...gate("build"), exitCode: 1 }]]) {
    expect((await verifyCriteria(plan, gates))[0]?.status).toBe("manual");
  }
});

it("rejects forged, incomplete or reordered evidence on reload", async () => {
  const plan = rows(total, "Build passes");
  const report = await verifyCriteria(plan, [gate("tests"), gate("build")]);
  const [manual, passed] = report;
  for (const candidate of [
    [], [manual], [passed, manual], [{ ...manual, status: "passed", gate: "tests" }, passed],
    [manual, { ...passed, gate: "browser" }], [manual, { ...passed, gate: undefined }],
    [manual, { ...passed, evidence: "" }], [manual, { ...passed, evidence: "API_KEY=private" }],
    [manual, { ...passed, check: total }], [manual, { ...passed, extra: true }],
  ]) expect(() => validateCriteriaResults(candidate, plan)).toThrow(PermanentTaskError);
});

const chrome = [process.env.VISUAL_QA_CHROMIUM_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium"]
  .find(path => path && existsSync(path));

it.runIf(chrome)("executes the frozen steps in Chromium, repeats a mismatch and leaves unproven outcomes manual", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "acceptance-checks-"));
  const preview = { cwd, dir: "dist", path: "/" };
  vi.stubEnv("VISUAL_QA_CHROMIUM_PATH", chrome);
  try {
    mkdirSync(join(cwd, preview.dir));
    writeFileSync(join(cwd, preview.dir, "index.html"), `<!doctype html>
      <label>Quantity<input value="3"></label><p>Existing</p>
      <button onclick="document.querySelector('output').textContent='30'">Calculate</button>
      <button onclick="throw new Error('private logs')">Crash</button><output>10</output>`);
    const plan = (...cases: QaScenario[]): CriterionPlan[] => cases.map((entry, i) => ({
      id: "C" + (i + 1), text: entry.title, check: "Выполнить расчёт.", scenario: entry,
    }));
    const checks = plan(scenario, { ...scenario, value: "40" }, { ...scenario, value: "Existing" });
    const results = await verifyCriteria(checks, [gate("tests")], preview);
    expect(results.map(r => r.status)).toEqual(["passed", "failed", "manual"]);
    expect(results[0]!.evidence).toContain("30");
    expect(results[1]!.evidence).toContain("двух");
    expect(validateCriteriaResults(results, checks)).toEqual(results);
    const inconclusive = plan(
      { ...scenario, expect: "value", label: "Quantity", value: "3" },
      { ...scenario, expect: "path", value: "/" },
      { ...scenario, steps: [{ action: "click", label: "Crash", value: "" }, ...scenario.steps] },
    );
    const manual = await verifyCriteria(inconclusive, [], preview);
    expect(manual.map(r => r.status)).toEqual(["manual", "manual", "manual"]);
    expect(JSON.stringify(manual)).not.toContain("private");
    for (const dir of ["../dist", "unavailable"]) {
      const missing = await verifyCriteria(checks, [gate("tests")], { ...preview, dir });
      expect(missing.every(r => r.status === "manual")).toBe(true);
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(cwd, { force: true, recursive: true });
  }
}, 40_000);
