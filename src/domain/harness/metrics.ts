import type { TokenUsage } from "../../models/types.js";
import type { Observation, Registry, Version } from "./registry.js";

type Interval = [number, number] | null;

// Wilson score intervals, with the task (not the model call) as sampling unit.
function interval(hits: number, n: number): Interval {
  if (!n) return null;
  const z = 1.96;
  const p = hits / n;
  const center = p + z ** 2 / (2 * n);
  const half = z * Math.sqrt((p * (1 - p) + z ** 2 / (4 * n)) / n);
  const scale = 1 + z ** 2 / n;
  return [Math.max(0, (center - half) / scale), Math.min(1, (center + half) / scale)];
}

function known(usage?: TokenUsage): usage is TokenUsage {
  return !!usage && [usage.input, usage.cachedInput, usage.output].every(n => Number.isSafeInteger(n) && n >= 0)
    && usage.cachedInput <= usage.input;
}

export interface Totals {
  tasks: number;
  completed: number;
  incomplete: number;
  successes: number;
  successRate: number | null;
  success95: Interval;
  firstPassed: number;
  knownFirst: number;
  firstRate: number | null;
  first95: Interval;
  manual: number;
  acceptance: Record<string, number>;
  fixes: number;
  repeatFixes: number;
  reviewFixes: number;
  executed: number;
  applied: number;
  originalBytes: number;
  sentBytes: number;
  input: number;
  cachedInput: number;
  output: number;
  unknownUsage: number;
  tokensPerSuccess: number | null;
  modelMs: number | null;
  meanTimeToResultMs: number | null;
}

export function totals(rows: Observation[]): Totals {
  const calls = [...new Map(rows.map(o => [o.key, o])).values()].sort((a, b) => a.at - b.at);
  const tasks = new Map<string, Observation[]>();
  let input = 0, cachedInput = 0, output = 0, unknownUsage = 0;
  let originalBytes = 0, sentBytes = 0;
  for (const o of calls) {
    if (!tasks.has(o.task)) tasks.set(o.task, []);
    tasks.get(o.task)!.push(o);
    originalBytes += o.original;
    sentBytes += o.sent;
    if (known(o.usage)) {
      input += o.usage.input;
      cachedInput += o.usage.cachedInput;
      output += o.usage.output;
    } else unknownUsage++;
  }
  let successes = 0, completed = 0, firstPassed = 0, knownFirst = 0, elapsed = 0, timed = 0;
  const acceptance: Record<string, number> = Object.create(null);
  for (const task of tasks.values()) {
    const first = task[0]!, last = task.at(-1)!;
    const outcome = task.reduce<string | undefined>((value, o) => o.acceptance ?? value, undefined);
    const key = outcome && /^(approved|manual|failed|passed|done|human_testing|rework)$/.test(outcome)
      ? outcome : "unknown";
    acceptance[key] = (acceptance[key] ?? 0) + 1;
    if (!last.completed || last.nextPassed === undefined) continue;
    completed++;
    if (last.nextPassed) successes++;
    if (first.attempt === 1 && first.nextPassed !== undefined) {
      knownFirst++;
      if (first.nextPassed) firstPassed++;
    }
    if (last.finished !== undefined && last.finished >= first.at) {
      elapsed += last.finished - first.at;
      timed++;
    }
  }
  return {
    tasks: tasks.size, completed, incomplete: tasks.size - completed,
    successes, successRate: completed ? successes / completed : null, success95: interval(successes, completed),
    firstPassed, knownFirst, firstRate: knownFirst ? firstPassed / knownFirst : null,
    first95: interval(firstPassed, knownFirst),
    manual: calls.filter(o => o.manual).length, acceptance,
    fixes: calls.length, repeatFixes: calls.length - tasks.size,
    reviewFixes: calls.filter(o => o.stage === "review_fix").length,
    executed: calls.filter(o => o.executed).length,
    applied: calls.filter(o => o.applied !== "baseline").length,
    originalBytes, sentBytes, input, cachedInput, output, unknownUsage,
    // Failed and incomplete attempts remain in the numerator. The cache is part of input.
    tokensPerSuccess: successes && !unknownUsage ? (input + output) / successes : null,
    modelMs: calls.every(o => o.modelMs !== undefined) ? calls.reduce((sum, o) => sum + o.modelMs!, 0) : null,
    meanTimeToResultMs: timed && timed === completed ? elapsed / timed : null,
  };
}

export function trial(r: Registry, v: Version) {
  const assigned = r.observations.filter(o => o.version === v.id && o.scope === v.scope &&
    (o.arm === "trial" || o.arm === "control") && o.at >= (v.trialAt ?? 0) && o.at < (v.trialEnd ?? Infinity));
  // Determine eligibility from the input, never from a successful execution. Keep
  // all subsequent attempts and fallbacks in the cost of the assigned task.
  const eligible = new Set(assigned.filter(o => o.eligible).map(o => o.task));
  const rows = assigned.filter(o => eligible.has(o.task));
  const control = totals(rows.filter(o => o.arm === "control"));
  const probe = totals(rows.filter(o => o.arm === "trial"));
  const operation = r.operations.find(o => o.id === v.operation);
  const generation = known(operation?.usage) ? operation.usage : null;
  const checks = r.evaluations.filter(e => e.version === v.id);
  const evaluationMs = checks.every(e => e.durationMs !== undefined)
    ? checks.reduce((sum, e) => sum + e.durationMs!, 0) : null;
  const withGeneration = generation && probe.tokensPerSuccess !== null
    ? (probe.input + probe.output + generation.input + generation.output) / probe.successes : null;

  const enough = Math.min(control.completed, probe.completed) >= v.criteria.trialTasks;
  const first = rows[0];
  const comparable = first !== undefined && control.tasks > 0 && probe.tasks > 0 &&
    rows.every(o => o.model && o.model === first.model && o.profile === first.profile &&
      o.taskType === first.taskType && o.budget === first.budget) &&
    new Set(rows.map(o => o.task)).size === control.tasks + probe.tasks;
  const finalDrop = enough && comparable && control.successRate !== null && probe.successRate !== null
    ? control.successRate - probe.successRate : null;
  const firstDrop = comparable && Math.min(control.knownFirst, probe.knownFirst) >= v.criteria.trialTasks &&
    control.firstRate !== null && probe.firstRate !== null ? control.firstRate - probe.firstRate : null;
  const regression = Math.max(finalDrop ?? 0, firstDrop ?? 0) * 100 > v.criteria.tolerance + 1e-9;
  const ready = finalDrop !== null && finalDrop <= 0 && firstDrop !== null && firstDrop <= 0 &&
    probe.knownFirst === probe.tasks && control.knownFirst === control.tasks &&
    rows.some(o => o.arm === "trial" && o.applied === v.id) && withGeneration !== null &&
    control.tokensPerSuccess !== null && withGeneration < control.tokensPerSuccess;

  return {
    start: v.trialAt, end: v.trialEnd, control, probe, enough, comparable, regression, ready,
    generation, generationMs: operation?.durationMs ?? null, evaluationMs,
    probeTokensPerSuccessWithGeneration: withGeneration,
  };
}
