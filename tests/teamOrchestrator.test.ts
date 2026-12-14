import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { planWaves, runTeamImplementation } from "../src/domain/teamOrchestrator.js";
import type { AgentProfile } from "../src/domain/agentProfiles.js";
import type { CodexRunner, CodexRunOptions } from "../src/models/types.js";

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

function fixture(run: (dir: string, role: string) => Promise<void>, checkLease?: () => Promise<void>, input: {
  profiles?: AgentProfile[];
  tasks?: unknown[];
  report?: (kind: string, message: string, ids: string[]) => Promise<void>;
  observe?: (prompt: string, options?: CodexRunOptions) => void;
} = {}) {
  repo = mkdtempSync(join(tmpdir(), "team-test-"));
  git("init", "-b", "task");
  git("-c", "user.name=Tester", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-m", "base");
  const process = { exitCode: 0, stdout: "", stderr: "" };
  const usage = { input: 20, cachedInput: 0, output: 5 };
  const codex = {
    runFix: vi.fn(), runResume: vi.fn(), runReview: vi.fn(),
    runInitial: async () => ({ process, finalMessage: plan([qa, api, ui]) }),
    forWorkspace: (dir: string) => ({
      runFix: vi.fn(), runResume: vi.fn(), runReview: vi.fn(),
      runInitial: async (prompt: string, _observer, options) => {
        input.observe?.(prompt, options);
        if (prompt.startsWith("Mode: team planner")) return { process, usage, finalMessage: plan(input.tasks ?? [qa, api, ui]) };
        await run(dir, prompt.split(" ")[3]!.split(".")[0]!);
        return { process, usage, finalMessage: "done" };
      },
    }),
  } satisfies CodexRunner;
  return runTeamImplementation({ codex, repoPath: repo, prompt: "task", options: {}, checkLease,
    report: input.report ?? vi.fn(), profiles: input.profiles });
}

const builder: AgentProfile = {
  id: "services", name: "Инженер API", role: "backend", enabled: true, model: "dev-model",
  specialty: "REST API", instructions: "Keep API types explicit.", writePaths: ["api.ts", "src/"],
};
const planner: AgentProfile = {
  id: "lead", name: "Техлид", role: "planner", enabled: true, model: "plan-model",
  specialty: "Planning", instructions: "Plan backend first.", writePaths: [],
};
const disabled = { ...builder, id: "unused-agent", enabled: false };
const custom = { ...api, role: builder.id };

it("assigns custom roles by enabled profile id and serializes repeated budgeted assignments", () => {
  const tasks = plan([custom, { ...ui, role: builder.id, files: ["src/ui.ts"] }]);
  expect(planWaves(tasks, 4, 2, [builder])).toHaveLength(1);
  expect(planWaves(tasks, 4, 2, [{ ...builder, budget: 100 }])).toHaveLength(2);
  expect(planWaves(plan([api]), 4, 2, [planner])).toEqual([[api]]);
  for (const role of ["backend", "lead", "unused-agent"]) {
    expect(() => planWaves(plan([{ ...custom, role }]), 4, 2, [planner, builder, disabled])).toThrow(/Invalid team plan/);
  }
});

it("keeps instructions private and selects the configured planner and specialist", async () => {
  const observe = vi.fn<(prompt: string, options?: CodexRunOptions) => void>();
  const report = vi.fn();
  await fixture(async dir => { writeFileSync(join(dir, "api.ts"), "ok"); }, undefined, {
    profiles: [planner, builder, disabled], tasks: [custom], observe, report,
  });
  const [planPrompt, planOptions] = observe.mock.calls[0]!;
  const [specialistPrompt, specialistOptions] = observe.mock.calls[1]!;
  expect(planPrompt).toContain(planner.instructions);
  expect(planPrompt).toContain(builder.specialty);
  expect(planPrompt).toContain(JSON.stringify(builder.writePaths));
  expect(planPrompt).not.toContain(builder.instructions);
  expect(planPrompt).not.toContain(disabled.id);
  expect(planOptions).toMatchObject({ model: "plan-model", sandbox: "read-only", outputSchema: {
    properties: { tasks: { items: { properties: { role: { enum: ["services"] } } } } },
  } });
  expect(specialistPrompt).toContain(builder.instructions);
  expect(specialistPrompt).not.toContain(planner.instructions);
  expect(specialistOptions).toMatchObject({ model: "dev-model", sandbox: "workspace-write" });
  expect(report).toHaveBeenCalledWith("team_plan_completed", expect.stringContaining(planner.name), ["planner"]);
  expect(report).toHaveBeenCalledWith("team_agent_result", expect.stringContaining(builder.name), ["services/api"]);
  expect(git("diff", "--cached", "--name-only")).toBe("api.ts");
}, 20000);

it("rejects all-disabled rosters before planning", async () => {
  const observe = vi.fn();
  await expect(fixture(vi.fn(), undefined, { profiles: [disabled], observe })).rejects.toThrow(/disabled/);
  expect(observe).not.toHaveBeenCalled();
}, 20000);

it("rejects a forbidden later assignment before any specialist runs", async () => {
  const observe = vi.fn();
  const run = vi.fn();
  await expect(fixture(run, undefined, {
    profiles: [builder], tasks: [custom, { ...ui, role: builder.id, dependsOn: [custom.id] }], observe,
  })).rejects.toThrow(/write paths/);
  expect(observe).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
  expect(git("status", "--porcelain")).toBe("");
}, 20000);

it("stops a planner that exceeds its token budget before assigning work", async () => {
  const run = vi.fn();
  await expect(fixture(run, undefined, { profiles: [{ ...planner, budget: 20 }] })).rejects.toThrow(/budget/i);
  expect(run).not.toHaveBeenCalled();
}, 20000);

it("shares the specialist's budget across assignments and discards all waves on excess", async () => {
  const run = vi.fn(async (dir: string) => {
    const file = existsSync(join(dir, "api.ts")) ? "ui.ts" : "api.ts";
    writeFileSync(join(dir, file), "updated");
  });
  await expect(fixture(run, undefined, {
    profiles: [{ ...builder, budget: 40, writePaths: ["*"] }], tasks: [custom, { ...ui, role: builder.id }],
  })).rejects.toThrow(/budget/i);
  expect(run).toHaveBeenCalledTimes(2);
  expect(git("status", "--porcelain")).toBe("");
}, 20000);

it("rejects unassigned files even inside the specialist's permitted scope", async () => {
  await expect(fixture(async dir => { writeFileSync(join(dir, "ui.ts"), "outside assignment"); }, undefined, {
    profiles: [{ ...builder, writePaths: ["*"] }], tasks: [custom],
  })).rejects.toThrow(/unassigned/);
  expect(git("status", "--porcelain")).toBe("");
}, 20000);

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
