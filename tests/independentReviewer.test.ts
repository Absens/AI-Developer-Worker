import { expect, it, vi } from "vitest";
import type { EngineeringMemory } from "../src/domain/engineeringMemory.js";
import { reviewAndPush } from "../src/domain/independentReviewer.js";
import type { CodexRunner, GitService } from "../src/models/types.js";

const commit = "a".repeat(40);
const approved = { commit, verdict: "approve", summary: "OK", blockers: [], warnings: [] };
const setup = (message = JSON.stringify(approved)) => {
  const push = vi.fn(async () => {});
  const getHeadSha = vi.fn(async () => commit);
  const record = vi.fn(async () => {});
  const git = { getHeadSha, getCurrentBranch: async () => "feature/test", hasChanges: async () => false,
    getReviewBaseSha: async () => "b".repeat(40), push } as unknown as GitService;
  const runInitial = vi.fn(async () => ({ process: { exitCode: 0, stdout: "", stderr: "" }, finalMessage: message }));
  const codex = { runInitial } as unknown as CodexRunner;
  const run = (enabled = true, memory?: EngineeringMemory) => reviewAndPush({ memory, config: { independentReviewerEnabled: enabled },
    git, codex, branch: "feature/test", issue: { title: "Test", description: "Test" }, record });
  return { push, run, record, getHeadSha, runInitial };
};

it.each(["", "pass", "{}", JSON.stringify({ ...approved, commit: "c".repeat(40) }),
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
