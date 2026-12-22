import { validationFix } from "../src/domain/harness/fix.js";
import { createGenerator, type Proposal } from "../src/domain/harness/generator.js";
import { Observations } from "../src/domain/harness/observations.js";
import type { Adapters } from "../src/domain/harness/cycle.js";
import type { Sample } from "../src/domain/harness/diagnostics.js";
import type { Store } from "../src/domain/harness/registry.js";
import { limits } from "../src/domain/harness/settings.js";
import { formatQualityGateDiagnostics, runQualityGates } from "../src/domain/qualityGates.js";
import type { Execute } from "../src/integrations/harness/executor.js";
import type { AppConfig, CodexExecution } from "../src/models/types.js";

export const testLimits = limits({
  WORKER_HARNESS_MIN_BYTES: "256", WORKER_HARNESS_SHADOW_TASKS: "2",
  WORKER_HARNESS_TRIAL_TASKS: "1", WORKER_HARNESS_DAILY_CALLS: "5",
});

export const good = `export default function(input) {
  const groups = [], keep = [];
  let last;
  for (const {id, kind} of input.blocks) {
    if (kind !== "passed") { keep.push(id); last = undefined; continue; }
    if (!last) { last = []; groups.push(last); }
    last.push(id);
  }
  for (const g of groups) if (g.length === 1) keep.push(g[0]);
  return {keep: keep.sort((a,b) => a-b), groups: groups.filter(g => g.length > 1)};
}`;
export const pairs = `export default function(input) {
  const groups = [], keep = [];
  for (let i=0; i<input.blocks.length; i++) {
    if (input.blocks[i].kind === 'passed' && input.blocks[i+1]?.kind === 'passed') groups.push([i, ++i]);
    else keep.push(i);
  }
  return {keep,groups};
}`;
export const regression = good.replace("return {keep:", "if(groups[0]?.length===13) keep.pop(); return {keep:");
export const bad = good.replace("return {keep:", "keep.splice(keep.lastIndexOf(input.blocks.filter(b=>b.kind==='failure').at(-1).id),1); return {keep:");
export const unchanged = "export default input => ({keep:input.blocks.map(b=>b.id),groups:[]})";

// Explicit test double. No dynamic loading, only known fixture bytes.
export const fakeExecute: Execute = async (source, _hash, input) => {
  const { blocks } = input as Sample["input"];
  if (![good, pairs, bad, unchanged, regression].includes(source)) throw new Error("unknown_fixture");
  const keep: number[] = [];
  const groups: number[][] = [];
  for (const b of blocks) {
    if (b.kind !== "passed" || source === unchanged) keep.push(b.id);
    else {
      const current = groups.at(-1);
      if (!current || current.at(-1) !== b.id - 1 || (source === pairs && current.length === 2)) groups.push([b.id]);
      else current.push(b.id);
    }
  }
  if (source === regression && groups[0]?.length === 13) keep.pop();
  if (source === bad) keep.splice(keep.indexOf(blocks.filter(b => b.kind === "failure").at(-1)!.id), 1);
  groups.filter(g => g.length === 1).forEach(g => keep.push(g[0]!));
  return { keep: keep.sort((a, b) => a - b), groups: groups.filter(g => g.length > 1) };
};

export function candidate(source: string): Proposal {
  return { kind: "candidate", hypothesis: "Group consecutive passed suites", expectedBenefit: "Fewer repeated rows",
    risks: ["Ambiguous suite boundaries"], source, exampleCases: [{
      input: { schemaVersion: 1, gate: "tests", blocks: [{ id: 0, kind: "header", shape: "run" }] },
      expected: { keep: [0], groups: [] },
    }] };
}

export const success = { stdout: "", stderr: "", exitCode: 0 };
export function fixture(source = good, observe?: (prompt: string) => void): Adapters {
  return {
    execute: fakeExecute, checkExecutor: async () => {}, checkGenerator: async () => {},
    generate: createGenerator({ runInitial: async prompt => {
      observe?.(prompt);
      return { process: success, finalMessage: JSON.stringify({ proposal: candidate(source) }),
        threadId: "fixture-call", usage: { input: 50, cachedInput: 0, output: 100 } };
    } }),
  };
}

export function lines(n: number): string {
  return [
    " RUN  v3.2.4 /synthetic", ...Array.from({ length: n }, (_, i) =>
      " ✓ tests/green-" + (i + 1) + ".test.ts (2 tests) 14ms"),
    " ❯ tests/red.test.ts (2 tests | 2 failed) 10ms",
    " Test Files  1 failed | " + n + " passed (" + (n + 1) + ")",
    " FAIL  tests/red.test.ts > first", "AssertionError: expected 1 to be 0",
    " FAIL  tests/red.test.ts > second", "TypeError: missing cart", " at tests/red.test.ts:24:6",
  ].join("\n");
}

export async function repair(store: Store | undefined, task: string, n: number, options: {
  execute?: Execute; log?: string; attempt?: number; passed?: boolean; resume?: boolean;
} = {}) {
  const gates = await runQualityGates({
    testCommand: "vitest run", lintCommand: "lint", executionIsolation: { mode: "process", timeoutMs: 1000 },
  } as AppConfig, { cwd: ".", commandRunner: async cmd => cmd === "lint" ? success :
    { stdout: options.log ?? lines(n), stderr: "", exitCode: 1 } });
  const diagnostic = formatQualityGateDiagnostics(gates);
  let prompt = "", calls = 0;
  async function capture(value: string): Promise<CodexExecution> {
    prompt = value;
    calls++;
    return { process: success, usage: { input: value.includes("[Vitest:") ? 200 : 1000, cachedInput: 50, output: 20 } };
  }
  const fix = validationFix({
    issue: { id: task, key: task, title: "Repair", description: "" },
    validation: { diagnostic, gates, changed: true, lintPassed: true, testsPassed: false },
    thread: options.resume ? "fixture" : undefined,
    context: { task, revision: 1, stage: options.resume ? "review_fix" : "implementation", run: "initial",
      attempt: options.attempt ?? 1, model: "fixture", profile: "basic", taskType: "code", budget: 10_000 },
    harness: store && new Observations(store, options.execute ?? fakeExecute),
    codex: { runFix: capture, runResume: async (_id, value) => capture(value) },
  });
  await fix.run();
  fix.finish(options.passed ?? true, true);
  return { diagnostic, prompt, calls };
}
