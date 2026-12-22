import { describe, expect, it } from "vitest";
import { totals, trial } from "../src/domain/harness/metrics.js";
import { stats } from "../src/domain/harness/policy.js";
import { empty, type Observation, type Version } from "../src/domain/harness/registry.js";
import { limits } from "../src/domain/harness/settings.js";

function call(task: string, patch: Partial<Observation> = {}): Observation {
  return {
    task, revision: 1, attempt: 1, run: "r", stage: "implementation", model: "test", profile: "ts",
    taskType: "code", budget: 1000, schema: 1, key: task, scope: "s", at: 100, gate: "tests",
    status: "failed", mode: "managed-use", original: 300, sent: 300, blocks: 12, repeats: 8,
    removableBytes: 120, truncated: false, shape: "a", failure: "f", eligible: true, executed: false, applied: "baseline",
    assignment: task, version: "v", arm: "control", nextPassed: true, completed: true, finished: 250,
    usage: { input: 100, cachedInput: 30, output: 10 }, modelMs: 120, ...patch,
  };
}

function fixture() {
  const criteria = { ...limits({}).criteria, trialTasks: 2 };
  const v: Version = {
    id: "v", scope: "s", kind: "diagnostic", contract: 1, operation: "op", created: 1,
    hypothesis: "", expectedBenefit: "", risks: [], criteria, state: "canary", reason: "",
    hash: "", source: "", offline: stats(), shadow: stats(), shadowTasks: [], trialAt: 50, trialEnd: 500,
  };
  const r = empty("p");
  r.operations.push({
    id: "op", scope: "s", at: 1, evidence: "", tasks: 3, bytes: 1000, repeats: 3, train: [], test: [],
    trainHash: "", testHash: "", shapes: [], criteria, evaluator: 1, generator: 1, model: "gen",
    reservation: 50, status: "candidate", usage: { input: 20, cachedInput: 10, output: 10 }, durationMs: 400,
  });
  r.evaluations.push({ version: v.id, durationMs: 5, at: 1 }, { version: "other", durationMs: 50, at: 1 });
  const probe = (task: string) => call(task, {
    arm: "trial", applied: "v", executed: true, sent: 100, usage: { input: 40, cachedInput: 30, output: 10 },
  });
  r.observations.push(call("a"), call("b"), probe("c"), probe("d"));
  return { r, v };
}

describe("Harness metrics", () => {
  it("counts unique tasks, keeps every failed attempt in cost and separates cached input", () => {
    const start = call("a", { nextPassed: false, completed: false });
    const retry = call("a", {
      key: "retry", attempt: 2, at: 260, stage: "review_fix", acceptance: "approved", finished: 500,
    });
    const failed = call("b", { nextPassed: false, acceptance: "failed" });
    const open = call("c", { manual: true, nextPassed: undefined, completed: false, finished: undefined });
    const report = totals([retry, failed, start, start, open]);
    expect(report).toMatchObject({
      tasks: 3, fixes: 4, completed: 2, incomplete: 1, successes: 1, firstPassed: 0,
      repeatFixes: 1, reviewFixes: 1, manual: 1, acceptance: { approved: 1, failed: 1, unknown: 1 },
      successRate: 0.5, firstRate: 0, input: 400, cachedInput: 120, output: 40, modelMs: 480,
      meanTimeToResultMs: 275, tokensPerSuccess: 440,
    });
    expect(report.success95?.[0]).toBeCloseTo(0.09453);
    expect(report.success95?.[1]).toBeCloseTo(0.90547);
    expect(totals([failed]).tokensPerSuccess).toBeNull();
    expect(totals([call("a", { usage: undefined })])).toMatchObject({ tokensPerSuccess: null, unknownUsage: 1 });
  });

  it("compares eligible assignments only, charging creation once and tracking evaluation time separately", () => {
    const { r, v } = fixture();
    r.observations.push(call("x", { scope: "other" }), call("y", { arm: "shadow" }),
      call("z", { version: "old" }), call("late", { at: 501 }));
    expect(trial(r, v)).toMatchObject({
      enough: true, ready: true, regression: false,
      control: { tasks: 2, tokensPerSuccess: 110 }, probe: { tasks: 2, applied: 2, tokensPerSuccess: 50 },
      probeTokensPerSuccessWithGeneration: 65, evaluationMs: 5, generationMs: 400,
    });
    r.operations[0]!.usage!.input = 500;
    expect(trial(r, v).ready).toBe(false);
    r.operations[0]!.usage = undefined;
    expect(trial(r, v).ready).toBe(false);
  });

  it("does not pad the trial with unrelated or unsupported checks", () => {
    const { r, v } = fixture();
    r.observations[0]!.eligible = false;
    r.observations[0]!.gate = "lint";
    r.observations[3]!.eligible = false;
    expect(trial(r, v)).toMatchObject({ enough: false, ready: false, control: { tasks: 1 }, probe: { tasks: 1 } });
  });

  it("stops a worse version only after independent completed samples in both arms", () => {
    const { r, v } = fixture();
    const last = r.observations.pop()!;
    r.observations.at(-1)!.nextPassed = false;
    r.observations.push({ ...last, task: "c", attempt: 2, nextPassed: false });
    expect(trial(r, v)).toMatchObject({ enough: false, regression: false, ready: false });
    r.observations.pop();
    r.observations.push(last);
    expect(trial(r, v)).toMatchObject({ enough: true, regression: true, ready: false });
    v.criteria.tolerance = 50;
    expect(trial(r, v)).toMatchObject({ regression: false, ready: false });
  });

  it("does not promote missing usage, unknown or mixed models, or trials without actual use", () => {
    for (const patch of [{ usage: undefined }, { model: null }, { model: "other" }, { profile: "other" },
      { budget: 1 }, { completed: false }, { applied: "baseline" }]) {
      const { r, v } = fixture();
      for (const row of r.observations.filter(o => o.arm === "trial")) Object.assign(row, patch);
      expect(trial(r, v).ready).toBe(false);
    }
  });
});
