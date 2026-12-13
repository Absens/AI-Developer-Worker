import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { planWaves, runTeamImplementation } from "../src/domain/teamOrchestrator.js";
import type { CodexRunner } from "../src/models/types.js";

const api = { id: "api", role: "backend", goal: "Build API", files: ["api.ts"], dependsOn: [] };
const ui = { ...api, id: "ui", role: "frontend", files: ["ui.ts"] };
const qa = { ...api, id: "tests", role: "qa", files: ["test.ts"], dependsOn: ["ui", "api"] };
const plan = (tasks: unknown[]) => JSON.stringify({ tasks });

it("bounds concurrency and resolves dependencies even for unordered plans", () => {
  expect(planWaves(plan([qa, api, ui]))).toEqual([[api, ui], [qa]]);
  expect(planWaves(plan([api, ui, { ...qa, dependsOn: [] }])).map(w => w.length)).toEqual([2, 1]);
});

it("rejects ambiguous ownership, invalid paths, cycles and unknown dependencies", () => {
  for (const tasks of [
    [], [api, api], [qa], [api, { ...ui, dependsOn: ["ui"] }], [{ ...api, role: "reviewer" }],
    ...["API.ts", "api.ts/b", ".git/config", "../a", "C:\\file", ".env.local", "/a"].map(file =>
      [api, { ...ui, files: [file] }]),
  ]) expect(() => planWaves(plan(tasks))).toThrow(/Invalid team plan/);
});

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
afterEach(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
});

function fixture(run: (dir: string, role: string) => Promise<void>, checkLease?: () => Promise<void>) {
  repo = mkdtempSync(join(tmpdir(), "team-test-"));
  git("init", "-b", "task");
  git("-c", "user.name=Tester", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-m", "base");
  const process = { exitCode: 0, stdout: "", stderr: "" };
  const codex = {
    runFix: vi.fn(), runResume: vi.fn(), runReview: vi.fn(),
    runInitial: async () => ({ process, finalMessage: plan([qa, api, ui]) }),
    forWorkspace: (dir: string) => ({
      runFix: vi.fn(), runResume: vi.fn(), runReview: vi.fn(),
      runInitial: async (prompt: string) => {
        if (prompt.startsWith("Mode: team planner")) return { process, finalMessage: plan([qa, api, ui]) };
        await run(dir, prompt.split(" ")[3]!.split(".")[0]!);
        return { process, finalMessage: "done" };
      },
    }),
  } satisfies CodexRunner;
  return runTeamImplementation({ codex, repoPath: repo, prompt: "task", options: {}, checkLease, report: vi.fn() });
}

it("runs siblings concurrently, then exposes their combined result to QA and removes clones", async () => {
  const paths = new Set<string>();
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  await fixture(async (dir, role) => {
    paths.add(dir);
    if (paths.size === 2) release();
    await barrier;
    if (role === "qa") {
      expect(existsSync(join(dir, "api.ts")) && existsSync(join(dir, "ui.ts"))).toBe(true);
      expect(git("status", "--porcelain")).toBe("");
    }
    writeFileSync(join(dir, [api, ui, qa].find(t => t.role === role)!.files[0]!), role);
  });
  expect(paths.size).toBe(3);
  for (const dir of paths) expect(existsSync(dir)).toBe(false);
  expect(git("diff", "--cached", "--name-only")).toBe("api.ts\ntest.ts\nui.ts");
  expect(git("rev-list", "--count", "HEAD")).toBe("1");
}, 20000);

it("waits for the sibling and discards all changes on ownership violation", async () => {
  let finished = false;
  await expect(fixture(async (dir, role) => {
    if (role === "frontend") {
      await new Promise(resolve => setTimeout(resolve, 100));
      finished = true;
    }
    writeFileSync(join(dir, "ui.ts"), role);
  })).rejects.toThrow(/unassigned/);
  expect(finished).toBe(true);
  expect(git("status", "--porcelain")).toBe("");
}, 20000);

it("leaves the branch untouched if the lease expires before integration", async () => {
  let checks = 0;
  await expect(fixture(async (dir, role) => {
    writeFileSync(join(dir, [api, ui, qa].find(t => t.role === role)!.files[0]!), role);
  }, async () => {
    if (++checks === 3) throw new Error("lease lost");
  })).rejects.toThrow("lease lost");
  expect(git("status", "--porcelain")).toBe("");
}, 20000);
