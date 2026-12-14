import { describe, expect, it } from "vitest";
import { canAssignFile, validateAgentProfiles, type AgentProfile } from "../src/domain/agentProfiles.js";
import { validateDefinition } from "../src/domain/settings/validation.js";
import { SettingsError } from "../src/domain/settings/types.js";

const worker: AgentProfile = {
  id: "api-1", role: "backend", enabled: true, name: "API", specialty: "TypeScript",
  instructions: "Проверь схемы.\nОбнови тесты.", model: "vendor:gpt-5.3/test_1",
  budget: 50_000, writePaths: ["src/", "tests/main.ts"],
};
const planner: AgentProfile = { ...worker, role: "planner", id: "lead", writePaths: [] };
const reviewer: AgentProfile = { ...worker, role: "reviewer", id: "review", writePaths: [] };

describe("project agent profiles", () => {
  it("supports optional settings, read-only teams and multiple specialists in a role", () => {
    expect(validateAgentProfiles([])).toEqual([]);
    expect(validateAgentProfiles([planner, reviewer])).toEqual([planner, reviewer]);
    const profiles = [planner, reviewer, worker, { ...worker, id: "dev", instructions: "", budget: 1_000_000_000 }];
    expect(validateAgentProfiles(profiles)).toEqual(profiles);
    expect(validateAgentProfiles([{ ...worker, id: "x", instructions: "", budget: 1, writePaths: ["*"] }])).toHaveLength(1);
    expect(validateAgentProfiles([planner, { ...planner, id: "off", enabled: false }])).toHaveLength(2);
  });

  it("rejects malformed, duplicate or unassignable profiles", () => {
    for (const patch of [
      { id: "" }, { id: "ABC" }, { id: "1-api" }, { id: "a".repeat(33) }, { name: " " }, { name: "x".repeat(81) },
      { specialty: "x".repeat(161) }, { specialty: "\n" }, { instructions: 11 }, { instructions: "x".repeat(3001) },
      { instructions: "API_KEY=never-store" }, { specialty: "Bearer testing" },
      { model: "--sandbox" }, { model: "a b" }, { model: "" }, { model: "x".repeat(121) },
      { budget: 0 }, { budget: 1.5 }, { budget: 1_000_000_001 }, { budget: "100" },
      { enabled: false }, { enabled: "true" }, { role: "other" }, { writePaths: [] }, { writePaths: "src" },
      { writePaths: Array(17).fill("a") }, { writePaths: ["src/", "src/"] }, { writePaths: ["*", "src/"] }, { unknown: true },
    ]) expect(() => validateAgentProfiles([{ ...worker, ...patch }])).toThrow();
    for (const profiles of [
      {}, null, [null], [worker, worker], [planner, { ...planner, id: "second" }],
      [reviewer, { ...reviewer, id: "other" }], [{ ...reviewer, writePaths: ["*"] }],
      [{ ...planner, writePaths: ["src/"] }], Array.from({ length: 13 }, (_, i) => ({ ...worker, id: "id" + i })),
    ]) expect(() => validateAgentProfiles(profiles)).toThrow();
    expect(() => validateDefinition({
      name: "demo", connectionId: "test", gitlabProjectId: "42", baseBranch: "main", testCommand: "test",
      lintCommand: "lint", agentProfiles: [worker, worker],
    })).toThrow(SettingsError);
  });

  it("checks canonical file paths even for full-project workers", () => {
    const all = { ...worker, writePaths: ["*"] };
    expect(canAssignFile(worker, "src/api/index.ts")).toBe(true);
    expect(canAssignFile(worker, "tests/main.ts")).toBe(true);
    for (const file of ["src-other/a", "src", "src/", "Src/index.ts", "tests/main.ts/b", "tests/MAIN.ts"]) {
      expect(canAssignFile(worker, file)).toBe(false);
    }
    expect(canAssignFile(all, "docs/Обзор.md")).toBe(true);
    expect(canAssignFile({ ...worker, enabled: false }, "src/api.ts")).toBe(false);
    expect(canAssignFile({ ...reviewer, writePaths: ["*"] }, "src/api.ts")).toBe(false);
    for (const file of [
      ".git/config", "a/.git/", ".env", ".ENV.local", "src/AUTH.json", "src/.env.dev",
      "", "/src/a", "c:/src", "dir\\file", "../a", "src/../file", "src//foo", "src/./a", "src/*",
      "src/a?", "src/**/file", "src/[abc]", "src/ /.txt", "foo\nbar", "src/.git /config",
    ]) {
      expect(canAssignFile(all, file)).toBe(false);
      expect(() => validateAgentProfiles([{ ...worker, writePaths: [file] }])).toThrow();
    }
  });
});
