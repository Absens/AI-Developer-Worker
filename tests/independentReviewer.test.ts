import { expect, it, vi } from "vitest";
import { withAgentBudget } from "../src/domain/agentBudget.js";
import type { EngineeringMemory } from "../src/domain/engineeringMemory.js";
import { parseReview, reviewAndPush, ReviewChangesRequested } from "../src/domain/independentReviewer.js";
import type { AppConfig, CodexExecution, CodexRunner, GitService } from "../src/models/types.js";

const commit = "a".repeat(40);
const legacy = { commit, verdict: "approve", summary: "OK", blockers: [], warnings: [] };
const approved = { ...legacy, checks: Object.fromEntries(
  ["product","architecture","logic","security","qa","ui"].map(k => [k, {status:"passed",reason:"Checked"}]),
) };
const setup = (message = JSON.stringify(approved), team: Pick<AppConfig, "teamModeEnabled" | "agentProfiles"> = {}) => {
  const push = vi.fn(async () => {});
  const getHeadSha = vi.fn(async () => commit);
  const record = vi.fn(async () => {});
  const git = { getHeadSha, getCurrentBranch: async () => "feature/test", hasChanges: async () => false,
    getReviewBaseSha: async () => "b".repeat(40), push } as unknown as GitService;
  const runInitial = vi.fn(async (): Promise<CodexExecution> => ({ process: { exitCode: 0, stdout: "", stderr: "" }, finalMessage: message }));
  const codex = { runInitial } as unknown as CodexRunner;
  const run = (enabled = true, memory?: EngineeringMemory, expectedCommit?: string) => reviewAndPush({ memory, expectedCommit, config: { ...team, independentReviewerEnabled: enabled },
    git, codex, branch: "feature/test", issue: { title: "Test", description: "Test" }, record });
  return { push, run, record, getHeadSha, runInitial };
};

it.each(["", "pass", "{}", JSON.stringify(legacy), JSON.stringify({ ...approved, commit: "c".repeat(40) }),
  JSON.stringify({ ...approved, blockers: ["stop"] }), JSON.stringify({ ...approved, warnings: [null] }),
  JSON.stringify({ ...approved, verdict: "request_changes" })])("blocks invalid review %s", async raw => {
  const f = setup(raw);
  await expect(f.run()).rejects.toThrow(/invalid/);
  expect(f.push).not.toHaveBeenCalled();
});
it("refuses a different HEAD even with a valid approval", async () => {
  const f = setup();
  f.getHeadSha.mockResolvedValueOnce(commit).mockResolvedValueOnce("d".repeat(40));
  await expect(f.run()).rejects.toThrow(/changed/);
  expect(f.push).not.toHaveBeenCalled();
});
it.each([true, false])("blocks changed or invalid validation SHAs before review or push (review %s)", async enabled => {
  const f = setup();
  await expect(f.run(enabled, undefined, "d".repeat(40))).rejects.toThrow(/changed after validation/);
  f.getHeadSha.mockResolvedValueOnce("HEAD");
  await expect(f.run(enabled, undefined, "HEAD")).rejects.toThrow(/changed after validation/);
  expect(f.runInitial).not.toHaveBeenCalled();
  expect(f.push).not.toHaveBeenCalled();
});
it.each([true, false])("pins a validated SHA even if review is optional (review %s)", async enabled => {
  const f = setup();
  await f.run(enabled, undefined, commit);
  expect(f.runInitial).toHaveBeenCalledTimes(enabled ? 1 : 0);
  expect(f.push).toHaveBeenCalledWith("feature/test", commit);
});
it("pins the push to the approved commit and redacts persisted warnings", async () => {
  const f = setup(JSON.stringify({ ...approved, warnings: ["TOKEN=sample-secret"] }));
  await f.run();
  expect(f.push).toHaveBeenCalledWith("feature/test", commit);
  expect(JSON.stringify(f.record.mock.calls)).not.toContain("sample-secret");
});
it("leaves disabled projects on their normal push path", async () => {
  const f = setup();
  await f.run(false);
  expect(f.runInitial).not.toHaveBeenCalled();
  expect(f.push).toHaveBeenCalledWith("feature/test");
});

it("blocks a failed model process even if it produced a valid approval", async () => {
  const f = setup();
  f.runInitial.mockResolvedValueOnce({ process: { exitCode: 1, stdout: "", stderr: "" }, finalMessage: JSON.stringify(approved) });
  await expect(f.run()).rejects.toThrow(/did not complete/);
  expect(f.push).not.toHaveBeenCalled();
});

it("records only review feedback on a rejected verdict and never pushes", async () => {
  const lessons = { architecture: "", repair: "", review: "Проверяй пустые списки." };
  const f = setup(JSON.stringify({ ...approved, verdict: "request_changes", blockers: ["List is empty"], lessons }));
  const save = vi.fn();
  await expect(f.run(true, { prompt: () => "", save, observe: vi.fn() })).rejects.toThrow(/request_changes/);
  expect(save).toHaveBeenCalledWith(commit, false, true, lessons);
  expect(f.push).not.toHaveBeenCalled();
  expect(JSON.stringify(f.record.mock.calls)).not.toContain(lessons.review);
});

it("does not learn a solution when the approved push fails", async () => {
  const f = setup(JSON.stringify({ ...approved, lessons: { architecture: "proposal" } }));
  const save = vi.fn();
  f.push.mockRejectedValueOnce(new Error("push failed"));
  await expect(f.run(true, { prompt: () => "", save, observe: vi.fn() })).rejects.toThrow("push failed");
  expect(save).not.toHaveBeenCalled();
});

const checks = {
  product: { status: "passed", reason: "Критерии задачи выполнены." },
  architecture: { status: "passed", reason: "Слой API сохранил контракт." },
  logic: { status: "passed", reason: "Пустой список обработан." },
  security: { status: "passed", reason: "Права чтения проверяются сервером." },
  qa: { status: "warning", reason: "Нет отдельного теста на пустой список." },
  ui: { status: "not_applicable", reason: "Изменён только API." },
};

it("requests all six evidence areas in a single read-only review and records warnings", async () => {
  const f = setup(JSON.stringify({ ...approved, checks }));
  await f.run();
  expect(f.runInitial).toHaveBeenCalledTimes(1);
  expect(f.runInitial).toHaveBeenCalledWith(expect.stringContaining("static review only"), undefined,
    expect.objectContaining({ sandbox: "read-only", outputSchema: expect.objectContaining({
      required: expect.arrayContaining(["checks"]),
      properties: expect.objectContaining({ checks: expect.objectContaining({ required: Object.keys(checks) }) }),
    }) }));
  expect(f.record).toHaveBeenCalledWith({ ...approved, checks, warnings: [checks.qa.reason] }, expect.any(String));
  expect(f.push).toHaveBeenCalledWith("feature/test", commit);
});

it("does not fabricate checks for legacy reports", () => {
  expect(parseReview(JSON.stringify(legacy), commit)).toEqual(legacy);
});

it.each([
  null, {}, { ...checks, other: checks.qa }, { ...checks, product: checks.ui },
  { ...checks, ui: { status: "passed", reason: " " } },
  { ...checks, logic: { status: "ok", reason: "OK" } },
  { ...checks, security: { ...checks.security, extra: true } },
])("blocks malformed or incomplete check evidence %#", async invalidChecks => {
  const f = setup(JSON.stringify({ ...approved, checks: invalidChecks }));
  await expect(f.run()).rejects.toThrow(/invalid/);
  expect(f.record).not.toHaveBeenCalled();
  expect(f.push).not.toHaveBeenCalled();
});

it("overrides an approval with concrete blockers and exposes only redacted feedback to the repair loop", async () => {
  const security = { status: "failed", reason: "src/api.ts:55 TOKEN=secret-value" };
  const f = setup(JSON.stringify({ ...approved, checks: { ...checks, security } }));
  const rejected = f.run();
  await expect(rejected).rejects.toBeInstanceOf(ReviewChangesRequested);
  await expect(rejected).rejects.toMatchObject({ report: {
    verdict: "request_changes", blockers: ["src/api.ts:55 TOKEN=[redacted]"],
  } });
  expect(JSON.stringify(f.record.mock.calls)).not.toContain("secret-value");
  expect(f.push).not.toHaveBeenCalled();
});

it("stops an unverifiable review without requesting code changes", async () => {
  const product = { status: "unverified", reason: "Критерии приёмки не читаются." };
  const f = setup(JSON.stringify({ ...approved, checks: { ...checks, product } }));
  const stopped = f.run();
  await expect(stopped).rejects.toThrow(product.reason);
  await expect(stopped).rejects.not.toBeInstanceOf(ReviewChangesRequested);
  expect(f.record).toHaveBeenCalledWith(expect.objectContaining({ verdict: "request_changes" }), expect.any(String));
  expect(f.push).not.toHaveBeenCalled();
});

it("never authorizes repairs on a checkout that changed during review", async () => {
  const f = setup(JSON.stringify({ ...approved, verdict: "request_changes", blockers: ["Broken access control"] }));
  f.getHeadSha.mockResolvedValueOnce(commit).mockResolvedValueOnce("d".repeat(40));
  const stopped = f.run();
  await expect(stopped).rejects.toThrow(/changed/);
  await expect(stopped).rejects.not.toBeInstanceOf(ReviewChangesRequested);
  expect(f.push).not.toHaveBeenCalled();
});

it("keeps a custom reviewer read-only and refuses an unmetered approval under a profile cap", async () => {
  const agentProfiles = [{
    role: "reviewer" as const, id: "data-review", enabled: true, name: "Analyst", specialty: "Data quality",
    model: "review-model", budget: 100, instructions: "Check migrations", writePaths: [],
  }];
  const f = setup(undefined, { teamModeEnabled: true, agentProfiles });
  await expect(f.run(false)).rejects.toThrow(/complete token usage/);
  expect(f.runInitial).toHaveBeenCalledWith(expect.stringContaining("Check migrations"), undefined,
    expect.objectContaining({ sandbox: "read-only", model: "review-model",
      outputSchema: expect.objectContaining({ required: expect.arrayContaining(["checks", "commit"]) }) }));
  expect(f.push).not.toHaveBeenCalled();
  expect(f.record).not.toHaveBeenCalled();

  const single = setup(undefined, { teamModeEnabled: false, agentProfiles });
  await single.run();
  expect(single.runInitial).toHaveBeenCalledWith(expect.not.stringContaining("Check migrations"), undefined,
    expect.objectContaining({ agent: "reviewer", sandbox: "read-only" }));
});

it("charges rejected verdicts before accepting a follow-up review in the same execution", async () => {
  const f = setup(undefined, { teamModeEnabled: true, agentProfiles: [{
    role: "reviewer", id: "review", enabled: true, name: "Review", specialty: "Quality",
    instructions: "", budget: 10, writePaths: [],
  }] });
  const result = { process: { exitCode: 0, stdout: "", stderr: "" }, usage: { input: 5, cachedInput: 2, output: 1 } };
  f.runInitial.mockResolvedValueOnce({ ...result, finalMessage: JSON.stringify({
    ...approved, verdict: "request_changes", blockers: ["Check the empty case"],
  }) }).mockResolvedValueOnce({ ...result, finalMessage: JSON.stringify(approved) });
  await withAgentBudget(undefined, async () => {}, async () => {
    await expect(f.run()).rejects.toBeInstanceOf(ReviewChangesRequested);
    await expect(f.run()).rejects.toThrow(/exceeded.*12\/10/);
    await expect(f.run()).rejects.toThrow(/exhausted/);
  });
  expect(f.runInitial).toHaveBeenCalledTimes(2);
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(f.push).not.toHaveBeenCalled();
});
