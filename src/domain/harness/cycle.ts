import { randomUUID } from "node:crypto";
import { checkIsolation, executeIsolated, type Execute } from "../../integrations/harness/executor.js";
import { outsideAgentRun, withAgentBudget } from "../agentBudget.js";
import { evaluate } from "./diagnostics.js";
import {
  checkGeneratorIsolation, generateIsolated, GENERATOR_MODEL, GENERATOR_VERSION,
  type Generate, type GenerationResult,
} from "./generator.js";
import { opportunities, prune } from "./opportunities.js";
import { active, add, approved, beats, contract, enabled, evaluator, guardTrial, kind, move, stats, valid } from "./policy.js";
import type { Observation, Operation, Registry, Store, Version } from "./registry.js";
import { day, digest, fingerprint, type Limits } from "./settings.js";

export interface Adapters {
  generate: Generate;
  execute: Execute;
  checkExecutor(): Promise<void>;
  checkGenerator(): Promise<void>;
}

const production: Adapters = {
  generate: generateIsolated, execute: executeIsolated, checkExecutor: checkIsolation, checkGenerator: checkGeneratorIsolation,
};

export function budget(r: Registry, limits: Limits) {
  const since = Date.now() - day;
  const recent = r.operations.filter(op => op.at > since);
  const tokens = recent.reduce((a, op) => a + (op.usage ? op.usage.input + op.usage.output : op.reservation), 0);
  const evaluations = r.evaluations.filter(e => e.at > since).length;
  const unknown = r.operations.filter(op => op.status !== "settled" && (!op.usage || op.status === "uncertain" || op.status === "reserved"));
  return { calls: recent.length, tokens, evaluations, uncertain: unknown.map(o => o.id),
    remaining: limits.tokens - tokens, allowed: !unknown.length && tokens < limits.tokens && recent.length < limits.calls };
}

function reserve(r: Registry, limits: Limits) {
  const best = opportunities(r, limits).find(o => !o.reason);
  const funds = budget(r, limits);
  if (!enabled(r.mode) || !best || !funds.allowed) return;
  const { scope, evidence, tasks, bytes, repeats, train, test } = best;
  const incumbent = active(r, scope);
  const parent = [...r.versions].reverse().find(v => v.scope === scope);
  const op: Operation = {
    id: randomUUID(), at: Date.now(), scope, evidence, tasks, bytes, repeats,
    generator: GENERATOR_VERSION, model: GENERATOR_MODEL, evaluator, criteria: limits.criteria,
    train: train.map(x => x.key), test: test.map(x => x.key),
    trainHash: fingerprint(train.map(x => x.sample)), testHash: fingerprint(test.map(x => x.sample)),
    shapes: [...train, ...test].map(x => x.shape), parent: parent?.id, incumbent: incumbent?.id,
    reservation: funds.remaining, status: "reserved",
  };
  r.operations.push(op);
  return { op, input: { examples: train.map(o => o.sample!.input), metrics: { tasks, bytes, repeats },
    reasons: r.versions.filter(v => v.scope === scope).map(v => v.reason),
    previous: incumbent && approved(r, incumbent) ? incumbent.source : undefined } };
}

function record(r: Registry, id: string, result: GenerationResult, late: boolean): string {
  const op = r.operations.find(o => o.id === id)!;
  const { proposal, usage, callId, responseHash, reason } = result;
  Object.assign(op, { durationMs: Date.now() - op.at, usage, callId, responseHash, reason });
  if (reason === "cancelled" && !responseHash) {
    op.usage = { input: 0, cachedInput: 0, output: 0 };
    return op.status = "cancelled";
  }
  if (!usage || !responseHash || reason === "generation_timeout") return op.status = "uncertain";
  if (usage.input + usage.output > op.reservation) return op.status = "budget_exhausted";
  if (late || !enabled(r.mode) || active(r, op.scope)?.id !== op.incumbent) return op.status = "cancelled";
  if (!proposal) return op.status = reason ?? "invalid_response";
  if (proposal.kind === "no_change") {
    op.reason = proposal.reason;
    return op.status = "no_change";
  }
  const { source, hypothesis, expectedBenefit, risks } = proposal;
  const hash = digest(source);
  if (r.versions.some(v => v.hash === hash && v.scope === op.scope)) return op.status = "duplicate_artifact";
  const version: Version = {
    source, hash, hypothesis, expectedBenefit, risks, id: randomUUID(), kind, contract,
    scope: op.scope, operation: id, parent: op.parent, incumbent: op.incumbent, created: Date.now(),
    state: "candidate", reason: "generated", criteria: op.criteria, offline: stats(), shadow: stats(), shadowTasks: [],
  };
  r.versions.push(version);
  move(r, version, "candidate", "generated");
  return op.status = "generated";
}

function pending(r: Registry, v: Version): Observation[] {
  const op = r.operations.find(x => x.id === v.operation)!;
  if (v.state === "candidate") {
    const test = op.test.map(key => r.observations.find(o => o.key === key));
    if (fingerprint(test.map(o => o?.sample)) !== op.testHash) throw new Error("expired_samples");
    return (test as Observation[]).slice(v.offline.count);
  }
  if (v.state !== "shadow") return [];
  const completed = new Set(r.observations.filter(o => o.completed).map(o => o.assignment));
  const used = new Set(r.observations.filter(o => o.at < v.created || op.train.includes(o.key) ||
    op.test.includes(o.key)).map(o => o.task));
  return r.observations.filter(o => o.version === v.id && o.arm === "shadow" && o.scope === v.scope &&
    !o.comparison && !used.has(o.task) && !v.shadowTasks.includes(fingerprint(o.task)) &&
    completed.has(o.assignment));
}

function allowed(r: Registry, v: Version): boolean {
  const current = r.versions.find(x => x.id === v.id);
  const incumbent = active(r, v.scope);
  return !!current && current.hash === v.hash && valid(current) && enabled(r.mode) && current.state === v.state &&
    incumbent?.id === v.incumbent && (!incumbent || approved(r, incumbent));
}

async function compare(store: Store, limits: Limits, deps: Adapters, v: Version, row: Observation) {
  const start = Date.now();
  const incumbent = store.update(r => {
    if (!allowed(r, v) || store.stopped()) throw new Error("cancelled");
    if (budget(r, limits).evaluations >= limits.evaluations) throw new Error("budget_exhausted");
    r.evaluations.push({ version: v.id, at: start });
    return active(r, v.scope);
  });
  const result = row.sample && (!row.reason || v.state === "candidate")
    ? await evaluate(row.sample, v, incumbent, async (...args) => {
        if (store.stopped() || !allowed(store.read(), v)) throw new Error("cancelled");
        return deps.execute(...args);
      }, v.criteria.timeoutMs)
    : { bytes: row.original, original: row.original, simple: row.original, durationMs: 0,
        critical: false, reason: row.reason ?? "unsupported_format" };
  return store.update(r => {
    if (store.stopped() || !allowed(r, v)) return "cancelled";
    const version = r.versions.find(x => x.id === v.id)!;
    const event = r.evaluations.find(e => e.version === v.id && e.at === start && e.durationMs === undefined);
    if (event) event.durationMs = result.durationMs;
    const offline = v.state === "candidate";
    const group = offline ? version.offline : version.shadow;
    add(group, result);
    if (!offline) {
      const o = r.observations.find(x => x.key === row.key)!;
      o.comparison = result;
      o.executed = !!row.sample && !row.reason;
      o.reason = result.reason;
      if (o.executed) version.shadowTasks.push(fingerprint(row.task));
    }
    const last = offline ? group.count === r.operations.find(o => o.id === v.operation)!.test.length :
      version.shadowTasks.length >= v.criteria.shadowTasks;
    if (result.reason === "active_unavailable" && incumbent) {
      // Do not reward a challenger for a failed incumbent. Invalidate the
      // comparison, and remove the failed reference from future assignments.
      move(r, active(r, v.scope)!, "suspended", "active_unavailable");
    } else if (result.critical || result.durationMs > v.criteria.timeoutMs) {
      move(r, version, "rejected", result.reason ?? "latency");
    } else if (last) {
      if (!beats(group, offline ? 0 : v.criteria.savingPercent)) {
        move(r, version, "rejected", group.bytes >= group.simple ? "below_simple" : "insufficient_savings");
      } else {
        move(r, version, offline ? "shadow" : "pending_approval", offline ? "offline_passed" : "shadow_passed");
      }
    } else version.reason = "insufficient_data";
    return version.state;
  });
}

async function work(store: Store, limits: Limits, deps: Adapters): Promise<string> {
  const end = Date.now() + limits.cycleMs;
  const r = store.update(data => {
    for (const op of data.operations) {
      // Holding the cycle lock proves a previous reservation has lost its caller.
      if (op.status === "reserved") op.status = "uncertain";
    }
    for (const v of data.versions) {
      guardTrial(data, v);
      if (["candidate", "active", "standby", "canary", "shadow", "pending_approval"].includes(v.state) &&
          !valid(v)) move(data, v, "suspended", "hash_mismatch");
      if (["active", "standby", "canary"].includes(v.state) && !approved(data, v)) {
        move(data, v, "suspended", "missing_approval");
      }
    }
    prune(data, limits);
    for (const v of data.versions.filter(x => x.state === "candidate")) {
      try { pending(data, v); } catch { move(data, v, "rejected", "expired_samples"); }
    }
    return data;
  });
  if (!enabled(r.mode) || store.stopped()) return "disabled";
  let job = r.versions.find(v => ["candidate", "shadow"].includes(v.state) && pending(r, v).length);
  const funds = budget(r, limits);
  if (!job) {
    if (funds.uncertain.length) return "uncertain";
    if (!opportunities(r, limits).some(o => !o.reason)) return "insufficient_data";
    if (!funds.allowed) return "budget_exhausted";
  }
  if (funds.evaluations >= limits.evaluations) return "budget_exhausted";
  await deps.checkExecutor();
  if (!job) {
    await deps.checkGenerator();
    if (Date.now() >= end || store.stopped()) return "cancelled";
    const reserved = store.update(data => reserve(data, limits));
    if (!reserved) return "cancelled";
    const { op, input } = reserved;
    let result: GenerationResult = { reason: "cancelled" };
    if (!store.stopped() && enabled(store.read().mode)) {
      result = await withAgentBudget(op.reservation, async () => {}, () =>
        deps.generate(input, end - Date.now(), () => {
          const latest = store.read();
          return Date.now() < end && !store.stopped() && enabled(latest.mode) &&
            latest.operations.some(x => x.id === op.id && x.status === "reserved") &&
            active(latest, op.scope)?.id === op.incumbent;
        })).catch(() => ({ reason: "generation_failed" }));
    }
    const status = store.update(data => record(data, op.id, result, store.stopped() || Date.now() > end));
    if (status !== "generated") return status;
    job = store.read().versions.find(v => v.operation === op.id)!;
  }
  while (Date.now() + job.criteria.timeoutMs <= end) {
    const current = store.read();
    if (store.stopped() || !allowed(current, job)) return "cancelled";
    job = current.versions.find(x => x.id === job!.id)!;
    const row = pending(current, job)[0];
    if (!row) return "insufficient_data";
    const state = await compare(store, limits, deps, job, row);
    if (state !== job.state) return state;
  }
  return "cycle_timeout";
}

export function cycle(store: Store, limits: Limits, deps: Adapters = production): Promise<string> {
  return outsideAgentRun(() => store.exclusive(async () => {
    if (store.stopped()) return "disabled";
    let result: string;
    try {
      result = await work(store, limits, deps);
    } catch (error) {
      const known = ["isolation_unavailable", "auth_unavailable", "invalid_model", "budget_exhausted",
        "expired_samples", "cancelled", "storage_limit", "generation_timeout"];
      result = error instanceof Error && known.includes(error.message) ? error.message : "registry_unavailable";
    }
    store.update(r => { r.lastResult = result; });
    return result;
  }));
}
