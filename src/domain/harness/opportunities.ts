import type { Observation, Registry } from "./registry.js";
import { testing } from "./policy.js";
import { day, fingerprint, type Limits } from "./settings.js";

export function opportunities(r: Registry, limits: Limits) {
  const groups = new Map<string, Map<string, Observation>>();
  const since = Date.now() - limits.windowDays * day;
  const completed = new Set(r.observations.filter(o => o.completed).map(o => o.assignment));
  for (const o of r.observations) {
    if (o.at < since || !o.sample || !o.repeats || o.removableBytes < limits.minBytes) continue;
    if (!completed.has(o.assignment)) continue;
    const group = groups.get(o.scope) ?? new Map<string, Observation>();
    // Only the first eligible failure of each independent task enters a sample.
    if (!group.has(o.task)) group.set(o.task, o);
    groups.set(o.scope, group);
  }
  return [...groups].map(([scope, group]) => {
    const rows = [...group.values()];
    const seen = new Set(r.operations.flatMap(op => op.shapes));
    const priorTests = new Set(r.operations.flatMap(op => op.shapes.slice(op.train.length)));
    const priorTasks = new Set(r.operations.flatMap(op => op.train.concat(op.test)));
    const prior = new Set(r.observations.filter(o => priorTasks.has(o.key)).map(o => o.task));
    const latest = [...r.operations].reverse().find(op => op.scope === scope);
    const fresh = rows.filter(o => !seen.has(o.shape) && !prior.has(o.task) && o.at >= (latest?.at ?? 0));
    // Reserve the most recent independent shapes before Codex sees any input.
    const test = fresh.slice(-Math.min(5, Math.max(1, Math.floor(fresh.length / 3))));
    const train = rows.filter(o => o.at <= (test[0]?.at ?? 0) && !test.some(x => x.shape === o.shape) &&
      !priorTests.has(o.shape)).slice(0, 3);
    const tasks = rows.length;
    const bytes = rows.reduce((a, x) => a + x.removableBytes, 0);
    const repeats = rows.reduce((a, x) => a + x.repeats, 0);
    const failures = rows.filter(o => o.nextPassed === false).length;
    const evidence = fingerprint(rows.map(o => o.key));
    const cost = Math.max(1, rows.reduce((a, x) => a + x.blocks, 0));
    const reason = r.versions.some(v => v.scope === scope && testing(v)) ? "in_progress" :
      r.operations.some(op => op.evidence === evidence) ? "already_evaluated" :
      tasks < limits.minTasks || !train.length || !test.length ? "insufficient_data" : undefined;
    return { scope, tasks, bytes, repeats, failures, cost, score: bytes * (repeats + failures) / cost,
      reason, evidence, train, test };
  }).sort((a, b) => b.score - a.score);
}

export function prune(r: Registry, limits: Limits): void {
  const cutoff = Date.now() - limits.retentionDays * day;
  r.evaluations = r.evaluations.filter(x => x.at >= cutoff);
  r.observations = r.observations.filter(o => {
    if (o.at >= cutoff) return true;
    delete o.sample;
    return r.versions.some(v => v.id === o.version && v.state === "canary");
  });
  // Keep the small assignment records. Even a very late resume must not silently switch versions.
}
