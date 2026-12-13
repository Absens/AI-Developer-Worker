import { expect, it, vi } from "vitest";
import { executionPolicy, meterAgent, withAgentBudget, withAgentStage, type AgentRun } from "../src/domain/agentBudget.js";
import { createReadyAnalysisDecision } from "../src/domain/analysisDecision.js";
import { addTurnUsage } from "../src/integrations/codex/runner.js";
import { planWaves } from "../src/domain/teamOrchestrator.js";

const process = { exitCode: 0, stdout: "", stderr: "" };
const usage = { input: 8, cachedInput: 3, output: 2 };
const execute = async () => ({ process, usage });

it("aggregates turns without counting cached input twice and rejects corrupt counters", () => {
  expect(addTurnUsage(usage, { input_tokens: 4, cached_input_tokens: 2, output_tokens: 1 }))
    .toEqual({ input: 12, cachedInput: 5, output: 3 });
  expect(addTurnUsage(undefined, { input_tokens: 2, output_tokens: 0 })).toEqual({ input: 2, cachedInput: 0, output: 0 });
  for (const input_tokens of [-1, null, 2.5, "12", Number.MAX_SAFE_INTEGER]) {
    expect(addTurnUsage(undefined, { input_tokens, output_tokens: 2 })).toBeUndefined();
  }
  expect(addTurnUsage(undefined, { input_tokens: 3, cached_input_tokens: 4, output_tokens: 1 })).toBeUndefined();
});

it("isolates concurrent budgets, charges failed calls and rejects the next call before launch", async () => {
  const events: AgentRun[] = [];
  const record = async (event: AgentRun) => { events.push(event); };
  const skipped = vi.fn(execute);
  await Promise.all([
    withAgentBudget(9, record, async () => {
      await withAgentStage("analysis", () => meterAgent(undefined, "primary", async () =>
        ({ process: { ...process, exitCode: 1 }, usage })));
      await expect(meterAgent("blocked", undefined, skipped)).rejects.toThrow(/10\/9/);
    }),
    withAgentBudget(20, record, async () => {
      await meterAgent("qa", "small", execute);
      await meterAgent("reviewer", "primary", execute);
    }),
  ]);
  expect(skipped).not.toHaveBeenCalled();
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ agent: "analysis", cumulativeUsage: 10, status: "failed" }),
    expect.objectContaining({ agent: "reviewer", cumulativeUsage: 20, status: "completed" }),
  ]));
});

it("stops a limited session on missing usage and leaves unlimited runs available", async () => {
  for (const limit of [undefined, 100]) {
    const record = vi.fn();
    await withAgentBudget(limit, record, async () => {
      await meterAgent("planner", undefined, async () => ({ process }));
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ incomplete: true }));
      const next = meterAgent("qa", undefined, execute);
      if (limit) await expect(next).rejects.toThrow(/complete token usage/);
      else await expect(next).resolves.toEqual({ process, usage });
    });
  }
});

it("restricts economy routing to simple high-confidence work without risk flags", () => {
  const config = { economyModel: "small" };
  const docs = createReadyAnalysisDecision({ taskType: "documentation", expectedFiles: ["README.md"] });
  expect(executionPolicy(config, docs)).toEqual({ model: "small", maxAgents: 1, concurrency: 2 });
  expect(executionPolicy({}, docs)).toMatchObject({ model: undefined, maxAgents: 4 });
  expect(executionPolicy({ tokenBudget: 10 }, { ...docs, taskType: "backend_endpoint" }))
    .toMatchObject({ model: undefined, maxAgents: 2, concurrency: 1 });
  for (const change of [{ confidence: 60 }, { riskFactors: ["schema"] }, { expectedFiles: [] },
    { expectedSubsystems: ["web", "api"] }, { missingContext: ["test"] }]) {
    expect(executionPolicy(config, { ...docs, ...change })).toMatchObject({ model: undefined, maxAgents: 4 });
  }
});

it("enforces the planner cap and runs one specialist at a time under a budget", () => {
  const plan = JSON.stringify({ tasks: ["api", "ui"].map(id =>
    ({ id, role: "backend", files: [id], goal: "update", dependsOn: [] })) });
  expect(() => planWaves(plan, 1)).toThrow(/Invalid team plan/);
  expect(planWaves(plan, 2, 1).map(w => w.length)).toEqual([1, 1]);
});
