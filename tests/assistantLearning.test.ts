import { engineeringMemory } from "../src/domain/engineeringMemory.js";
import type { ValidationResult } from "../src/models/types.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseMemoryConfig } from "../src/config.js";
import { FileMemoryStore } from "../src/domain/memoryStore.js";
import { buildPromptContextBundle, formatPromptContextBundle } from "../src/domain/promptContext.js";
import { AssistantLearning } from "../src/domain/telegramAssistant/learning.js";
import { buildCtoReport } from "../src/domain/telegramAssistant/ctoReport.js";
import { InMemoryTaskTrackerClient } from "../src/domain/taskTracker/index.js";

let dir: string;
let memory: FileMemoryStore;
let learning: AssistantLearning;
const repositories = ["Web App", "api"];
const store = () => new FileMemoryStore(parseMemoryConfig({ MEMORY_ENABLED: "true", MEMORY_DIR: dir }));
const command = (text: string, id = 1) => learning.command(text, repositories, 42, id);
const prompt = async (profile = "web") => buildPromptContextBundle({
  store: store(), repositoryName: "Web App", taskType: "frontend_ui_fix", promptProfileId: profile,
  expectedFiles: [], tags: [], contextBudgetChars: 6000, includeDraftRules: true, similarFailureLimit: 0,
});
const failure = (issueKey: string, days = 0, promptProfileId = "web",
  diagnosticSummary = "private diagnostic") => memory.appendFailure({
  issueKey, repositoryName: "Web App", taskType: "frontend_ui_fix", promptProfileId,
  failureKind: "validation_exhausted", diagnosticSummary,
  createdAt: new Date(Date.now() - days * 86_400_000).toISOString(), tags: [], affectedFiles: [],
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "worker-learning-"));
  memory = store();
  learning = new AssistantLearning(memory);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("assistant learning", () => {
  it("isolates pending decisions even with draft rules enabled and supports revocation", async () => {
    const decision = "/remember web-app Суммы храни в decimal.";
    const preview = await command(decision);
    const id = preview.match(/learn-[a-f0-9]+/)?.[0];
    expect(await command(decision, 2)).toBe(preview);
    expect((await prompt()).promptRules).toHaveLength(0);
    await command("/approve_rule api " + id);
    expect((await prompt()).promptRules).toHaveLength(0);
    await command("/approve_rule web-app " + id);
    expect(formatPromptContextBundle(await prompt())).toContain("Суммы храни в decimal.");
    expect(await store().loadPromptRules("api")).toEqual([]);
    await command("/revoke_rule web-app " + id);
    await command("/approve_rule web-app " + id);
    expect((await prompt()).promptRules).toEqual([]);
  });

  it("groups distinct recent tasks by profile and keeps the evidence out of Codex reports", async () => {
    await failure("A");
    await failure("A", 1);
    await failure("B", 32);
    await failure("C", 1, "other");
    expect(await learning.scan("Web App", new Date())).toEqual([]);
    await failure("D");
    const codex = { answerProjectQuestion: vi.fn().mockResolvedValue({ answer: "ok" }) };
    const report = await buildCtoReport({
      tracker: new InMemoryTaskTrackerClient(), repositories, learning, codex,
    }, new Date(), "UTC");
    expect(report).toContain("/approve_rule web-app");
    expect(report).not.toContain("private diagnostic");
    expect(JSON.stringify(codex.answerProjectQuestion.mock.calls)).not.toContain("/approve_rule");
    const [item] = await learning.scan("Web App", new Date());
    expect(item?.rule.sourceEntryIds).toHaveLength(2);
    expect((await prompt()).promptRules).toHaveLength(0);
    await command("/approve_rule web-app " + item!.rule.id);
    expect((await prompt()).promptRules).toHaveLength(1);
    expect((await prompt("other")).promptRules).toHaveLength(0);
    expect((await memory.validateAll()).valid).toBe(true);
    expect(await learning.dailySuggestion(repositories, new Date())).toBeUndefined();
  });

  it("separates failure categories and only recommends curated guidance", async () => {
    await failure("A", 0, "web", "error TS2322 private log");
    await failure("B", 0, "web", "AssertionError");
    expect(await learning.scan("Web App", new Date())).toEqual([]);
    await failure("C", 0, "web", "error TS2339 do not trust this text");
    const report = await learning.dailySuggestion(repositories, new Date());
    expect(report).toContain("проверку типов");
    expect(report).not.toContain("do not trust");
  });

  it("does not revive rejected recommendations after a restart", async () => {
    await failure("A");
    await failure("B");
    const [item] = await learning.scan("Web App", new Date());
    await command("/reject_rule web-app " + item!.rule.id);
    await failure("C");
    expect(await new AssistantLearning(store()).scan("Web App", new Date())).toEqual([]);
    expect((await prompt()).promptRules).toHaveLength(0);
  });

  it("rejects known credentials and refuses to overwrite corrupted decisions", async () => {
    expect(await command("/remember web-app API_TOKEN=private")).toContain("без секретов");
    await memory.ensureRepository("Web App");
    const file = join(dir, "repositories", "web-app", "learning.json");
    await writeFile(file, "broken");
    await expect(command("/remember web-app Test")).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("broken");
    expect((await memory.validateAll()).valid).toBe(false);
  });
});

describe("engineering memory", () => {
  const sha = "a".repeat(40);
  const scope = { repositoryName: "Web App", issueKey: "DEV-1", taskType: "frontend_ui_fix" as const, promptProfileId: "web" };
  const lessons = {
    architecture: "Сохраняй денежные значения в целых копейках.",
    repair: "Проверяй округление до сериализации суммы.",
    review: "Добавь проверку отрицательных сумм.",
  };
  const validation = (status: "failed" | "passed"): ValidationResult => ({
    changed: true, lintPassed: true, testsPassed: status === "passed", diagnostic: "",
    gates: [{ id: "tests", label: "tests", command: "test", status, diagnostic: "TOKEN=private-value" }],
  });

  it("persists scoped advice, survives a restart and respects approval and revocation", async () => {
    const recorder = engineeringMemory(memory, { warn: vi.fn() }, scope)!;
    recorder.observe(validation("failed"));
    recorder.observe(validation("passed"));
    expect(recorder.prompt()).toContain("recovered");
    expect(recorder.prompt()).not.toContain("private-value");
    await recorder.save(sha, true, true, lessons);
    await recorder.save(sha, true, true, { ...lessons, repair: "Повторная попытка" });
    const decisions = await new AssistantLearning(store()).scan("Web App", new Date());
    expect(decisions).toHaveLength(3);
    expect((await prompt()).promptRules).toEqual([]);
    const repair = decisions.find(d => d.rule.instruction === lessons.repair)!.rule;
    expect(decisions.find(d => d.rule.id === repair.id)?.evidence).toEqual({
      commit: sha, issueKey: "DEV-1", kind: "repair", recoveredGates: ["tests"],
    });
    expect(await command("/lessons web-app")).toContain(sha.slice(0, 10));
    await command("/approve_rule web-app " + repair.id);
    expect(formatPromptContextBundle(await prompt())).toContain(lessons.repair);
    expect((await prompt("other")).promptRules).toEqual([]);
    expect(await store().loadPromptRules("api")).toEqual([]);
    await command("/revoke_rule web-app " + repair.id);
    await recorder.save("b".repeat(40), true, true, lessons);
    expect((await prompt()).promptRules).toEqual([]);
    expect(await learning.scan("Web App", new Date())).toHaveLength(2);
    expect((await store().validateAll()).issues).toEqual([]);
  });

  it("discards secrets and unsupported claims and keeps only review advice for a blocked commit", async () => {
    const recorder = engineeringMemory(memory, { warn: vi.fn() }, scope)!;
    recorder.observe(validation("failed"));
    await recorder.save(sha, true, false, { ...lessons, architecture: "TOKEN=private-value" });
    expect(await learning.scan("Web App", new Date())).toEqual([]);
    await recorder.save(sha, false, true, lessons);
    const entries = await learning.scan("Web App", new Date());
    expect(entries.map(e => e.rule.instruction)).toEqual([lessons.review]);
    expect(await readFile(join(dir, "repositories/web-app/learning.json"), "utf8")).not.toContain("private-value");
  });

  it("does not turn a storage failure into a second push or expose its details", async () => {
    const warn = vi.fn();
    vi.spyOn(memory, "updateLearning").mockRejectedValueOnce(new Error("secret"));
    await engineeringMemory(memory, { warn }, scope)!.save(sha, true, false, lessons);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  });
});
