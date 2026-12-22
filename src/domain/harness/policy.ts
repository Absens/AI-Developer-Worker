import type { Comparison } from "./diagnostics.js";
import type { Context, Mode, Registry, State, Stats, Version } from "./registry.js";
import { day, digest, fingerprint } from "./settings.js";
import { totals, trial } from "./metrics.js";

export const kind = "validation_diagnostic";
export const contract = 1;
export const evaluator = 1;
export const scopeOf = (c: Context): string =>
  fingerprint([kind, contract, c.model, c.profile, c.taskType, c.budget]);
export const active = (r: Registry, scope: string): Version | undefined =>
  r.versions.find(v => v.scope === scope && v.state === "active");
export const valid = (v: Version): boolean =>
  v.kind === kind && v.contract === contract && digest(v.source) === v.hash;
/** Never trust the mutable state field alone, including when restoring standby. */
export function approved(r: Registry, v: Version): boolean {
  const stage = v.state === "canary" ? "canary" : "active";
  return valid(v) && r.decisions.some(d => d.version === v.id && d.state === stage &&
    d.hash === v.hash && d.actor.startsWith("uid:") && d.reason === "approved" &&
    d.binding === fingerprint([r.project, v.kind, v.contract, v.scope, v.operation, v.incumbent]) &&
    /^[a-f0-9]{64}$/.test(d.report ?? ""));
}

export const testing = (v: Version): boolean =>
  ["candidate", "shadow", "pending_approval", "canary"].includes(v.state);
export const enabled = (mode: Mode): boolean => mode === "experiment" || mode === "managed-use";

export function stats(): Stats {
  return { count: 0, fallbacks: 0, original: 0, bytes: 0, simple: 0, active: 0, maxMs: 0, reasons: {} };
}

export function add(s: Stats, c: Comparison): void {
  s.count++;
  s.original += c.original;
  s.simple += c.simple;
  s.active += c.active ?? c.original;
  s.bytes += c.reason ? c.original : c.bytes;
  s.maxMs = Math.max(s.maxMs, c.durationMs);
  if (c.reason) {
    s.fallbacks++;
    s.reasons[c.reason] = (s.reasons[c.reason] ?? 0) + 1;
  }
}

export function beats(s: Stats, percent: number): boolean {
  const best = Math.min(s.original, s.simple, s.active);
  return !s.reasons.active_unavailable && s.count > 0 && s.bytes > 0 && s.bytes < best && s.bytes * 100 <= (100 - percent) * best;
}

export function report(r: Registry, v: Version) {
  const { source: _, ...metadata } = v;
  const data = {
    project: r.project, ...metadata, current: active(r, v.scope)?.id ?? null,
    operation: r.operations.find(o => o.id === v.operation), trial: trial(r, v),
    use: totals(r.observations.filter(o => o.version === v.id)),
  };
  return { ...data, report: fingerprint(data) };
}

export function move(r: Registry, v: Version, state: State, reason: string, actor = "worker", hash?: string): void {
  const previous = active(r, v.scope)?.id;
  r.decisions.push({ at: Date.now(), version: v.id, hash: v.hash, state, reason, actor, previous, report: hash,
    binding: fingerprint([r.project, v.kind, v.contract, v.scope, v.operation, v.incumbent]) });
  v.state = state;
  v.reason = reason;
  if (previous === v.id && ["revoked", "retired", "suspended"].includes(state)) {
    const fallback = [...r.versions].reverse().find(x => x.scope === v.scope && x.state === "standby" && approved(r, x));
    if (fallback) move(r, fallback, "active", "rollback");
    for (const child of r.versions.filter(x => x.scope === v.scope && testing(x))) {
      move(r, child, "suspended", "incumbent_changed");
    }
  }
}

export function guardTrial(r: Registry, v: Version): void {
  if (v.state !== "canary") return;
  const check = trial(r, v);
  if (check.regression || Date.now() >= (v.trialEnd ?? 0)) {
    move(r, v, "suspended", check.regression ? "quality_regression" : "trial_expired");
  }
}

export function approve(r: Registry, v: Version, hash: string, stage: "canary" | "active", actor: string): void {
  guardTrial(r, v);
  if (!enabled(r.mode) || !valid(v) || v.incumbent !== active(r, v.scope)?.id ||
      report(r, v).report !== hash || r.operations.find(o => o.id === v.operation)?.evaluator !== evaluator) {
    throw new Error("stale_report");
  }
  if (stage === "canary" && v.state === "pending_approval" &&
      v.shadowTasks.length >= v.criteria.shadowTasks && beats(v.shadow, v.criteria.savingPercent)) {
    v.trialAt = Date.now();
    v.trialEnd = v.trialAt + v.criteria.trialDays * day;
  } else if (stage === "active" && v.state === "canary" && approved(r, v) && trial(r, v).ready) {
    const old = active(r, v.scope);
    if (old) move(r, old, "standby", "superseded", actor, hash);
  } else throw new Error("insufficient_data");
  move(r, v, stage, "approved", actor, hash);
}
