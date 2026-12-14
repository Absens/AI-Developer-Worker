import { expect, it } from "vitest";
import { agentInstructions, agentOptions, assertAgentBudget, withAgentLedger } from "../src/domain/agentExecution.js";
import { withAgentBudget } from "../src/domain/agentBudget.js";
import type { AgentProfile } from "../src/domain/agentProfiles.js";
import type { CodexExecution } from "../src/models/types.js";

const profile: AgentProfile = {
  id: "db", name: "Data", role: "backend", enabled: true, specialty: "SQL",
  instructions: "Review migrations", writePaths: ["db/"], budget: 10,
};
const result = (input: number, output: number): CodexExecution => ({
  process: { exitCode: 0, stdout: "", stderr: "" }, usage: { input, output, cachedInput: 2 },
});

it("keeps the existing model policy unless a profile overrides it and preserves protected options", () => {
  const options = { agent: "db/first", model: "economy", imagePaths: ["a"], sandbox: "workspace-write" as const };
  expect(agentOptions(undefined, options)).toBe(options);
  expect(agentInstructions(undefined)).toBe("");
  expect(agentOptions(profile, options)).toEqual({ ...options, agent: "Data · db/first" });
  expect(agentOptions({ ...profile, role: "planner", model: "planner-model", writePaths: [] }, options))
    .toMatchObject({ imagePaths: ["a"], model: "planner-model", sandbox: "read-only" });
  expect(() => agentOptions({ ...profile, enabled: false }, options)).toThrow(/disabled/);
  expect(agentInstructions(profile)).toContain("Review migrations");
});

it("keeps costs per profile and per attempt across nested team calls, including a final turn at the limit", async () => {
  await Promise.all([1, 2].map(() => withAgentBudget(undefined, async () => {}, async () => {
    await withAgentLedger(async () => assertAgentBudget(profile, result(3, 1)));
    await Promise.resolve();
    assertAgentBudget(profile, result(4, 2));
    expect(() => agentOptions(profile, {})).toThrow(/exhausted.*10\/10/);
    expect(() => agentOptions({ ...profile, id: "other" }, {})).not.toThrow();
  })));
});

it("rejects overages and incomplete usage only for a capped profile", () => {
  expect(() => assertAgentBudget(profile, result(9, 2))).toThrow(/exceeded.*11\/10/);
  for (const invalid of [{ process: result(1, 1).process }, result(-1, 1), result(1, NaN), result(2, 0.1)]) {
    expect(() => assertAgentBudget(profile, invalid)).toThrow(/complete token usage/);
    expect(() => assertAgentBudget({ ...profile, budget: undefined }, invalid)).not.toThrow();
  }
});
