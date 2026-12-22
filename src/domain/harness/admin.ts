import { redactSecrets } from "../../observability/redaction.js";
import { budget } from "./cycle.js";
import { totals } from "./metrics.js";
import { opportunities, prune } from "./opportunities.js";
import { approve, move, report, testing, valid } from "./policy.js";
import type { Mode, Registry, Version } from "./registry.js";
import type { Limits } from "./settings.js";

export interface Action {
  command: string;
  version?: string;
  report?: string;
  stage?: string;
  set?: string;
  reason?: string;
  operation?: string;
}

const actor = () => "uid:" + process.getuid?.();

export function status(r: Registry, limits: Limits) {
  return {
    project: r.project, mode: r.mode, lastResult: r.lastResult, budget: budget(r, limits), limits,
    observations: totals(r.observations),
    supported: r.observations.filter(o => o.sample).length,
    truncated: r.observations.filter(o => o.truncated).length,
    reasons: r.observations.reduce<Record<string, number>>((summary, o) => {
      if (o.reason) summary[o.reason] = (summary[o.reason] ?? 0) + 1;
      return summary;
    }, {}),
    opportunities: opportunities(r, limits).map(({ train, test, ...data }) =>
      ({ ...data, training: train.length, heldOut: test.length })),
    operations: r.operations.map(({ id, at, status, reason, usage, callId, responseHash, durationMs }) =>
      ({ id, at, status, reason, usage, callId, responseHash, durationMs })),
    versions: r.versions.map(v => {
      const rows = r.observations.filter(o => o.version === v.id && o.arm !== "control");
      const { id, hash, state, scope, reason } = v;
      const calls = rows.filter(o => o.executed).length;
      const fallbacks = rows.filter(o => o.reason).length;
      const saving = rows.reduce((a, o) => a + o.original - o.sent, 0);
      return { id, hash, state, scope, reason, calls, fallbacks, saving,
        health: !calls ? "unused" : fallbacks === rows.length ? "always_fallback" : !saving ? "no_savings" : "used" };
    }),
  };
}

export function inspect(r: Registry, id: string, limits: Limits) {
  const v = r.versions.find(x => x.id === id);
  if (!v) throw new Error("unknown_version");
  const parent = r.versions.find(x => x.id === v.parent);
  const old = parent?.source.split("\n") ?? [];
  const lines = v.source.split("\n");
  const diff = Array.from({ length: Math.max(old.length, lines.length) }, (_, index) => index)
    .filter(i => lines[i] !== old[i]).slice(0, 60).map(i =>
      ({ line: i + 1, before: old[i]?.slice(0, 160), after: lines[i]?.slice(0, 160) }));
  const rows = r.observations.filter(o => o.version === v.id);
  const example = r.observations.find(o => o.scope === v.scope);
  const data = report(r, v);
  return { ...data, compatible: valid(v), source: v.source.slice(0, 16_384), diff,
    match: example && { model: example.model, profile: example.profile, taskType: example.taskType, budget: example.budget },
    transitions: transitions(v, data.trial.ready), budget: budget(r, limits),
    decisions: r.decisions.filter(d => d.version === v.id),
    uses: rows.slice(-20).map(({ task, revision, attempt, stage, assignment, arm, applied, reason, original, sent }) =>
      ({ task, revision, attempt, stage, assignment, arm, applied, reason, original, sent })) };
}

function transitions(v: Version, ready: boolean): string[] {
  switch (v.state) {
    case "candidate": case "shadow": return ["reject", "revoke"];
    case "pending_approval": return ["approve canary", "reject", "revoke"];
    case "canary": return [...(ready ? ["approve active"] : []), "rollback", "revoke"];
    case "active": return ["rollback", "revoke", "retire"];
    case "standby": case "suspended": return ["revoke", "retire"];
    default: return [];
  }
}

export function administer(r: Registry, a: Action, limits: Limits): void {
  if (a.command === "mode" || a.command === "disable") {
    const mode = a.command === "disable" ? "disabled" : a.set;
    if (!mode || !["observe", "disabled", "experiment", "managed-use"].includes(mode)) throw new Error("invalid_mode");
    r.mode = mode as Mode;
    r.decisions.push({ actor: actor(), at: Date.now(), state: r.mode, reason: "mode" });
    return;
  }
  if (a.command === "prune") return prune(r, limits);
  if (a.command === "settle") {
    const op = r.operations.find(x => x.id === a.operation && x.status === "uncertain");
    if (!op) throw new Error("unknown_reservation");
    // After operator reconciliation quarantine the entire reservation, never retry this evidence.
    op.status = "settled";
    r.decisions.push({ actor: actor(), at: Date.now(), state: r.mode, reason: "settled " + op.id });
    return;
  }
  let v = r.versions.find(x => x.id === a.version);
  if (!a.version && a.command === "rollback") {
    const options = r.versions.filter(x => x.state === "canary" || x.state === "active");
    if (options.length === 1) v = options[0];
  }
  if (!v) throw new Error("specify_version");
  if (a.command === "approve" && a.report && (a.stage === "canary" || a.stage === "active")) {
    return approve(r, v, a.report, a.stage, actor());
  }
  if (!transitions(v, false).includes(a.command)) throw new Error("invalid_transition");
  if (a.command === "rollback") return move(r, v, "suspended", "operator_rollback", actor());
  if (!a.reason?.trim()) throw new Error("missing_reason");
  const reason = redactSecrets(a.reason, 256);
  if (a.command === "reject" && testing(v)) return move(r, v, "rejected", reason, actor());
  if (a.command === "revoke") return move(r, v, "revoked", reason, actor());
  if (a.command === "retire") return move(r, v, "retired", reason, actor());
  throw new Error("invalid_action");
}
