import { executeIsolated, type Execute } from "../../integrations/harness/executor.js";
import type { TaskRecord } from "../taskTracker/types.js";
import type { CodexExecution, ValidationResult } from "../../models/types.js";
import { analyze, evaluate } from "./diagnostics.js";
import { active, approved, enabled, guardTrial, move, scopeOf, valid } from "./policy.js";
import type { Context, Observation, Pin, Registry, Store, Version } from "./registry.js";
import { fingerprint } from "./settings.js";

export function assignment(project: string, task: string, version: string): number {
  return parseInt(fingerprint([project, task, version]).slice(0, 8), 16) % 100;
}

function choose(r: Registry, context: Context, scope: string): Pin {
  const id = fingerprint([r.project, context.task, context.revision]);
  if (r.pins[id]) return r.pins[id];
  const pin: Pin = { assignment: id, arm: "baseline" };
  const pending = r.versions.find(v => v.scope === scope && v.state === "shadow");
  const trial = r.versions.find(v => v.scope === scope && v.state === "canary");
  const current = active(r, scope);
  if (pending && enabled(r.mode)) {
    pin.version = pending.id;
    pin.arm = "shadow";
  } else if (r.mode === "managed-use" && trial) {
    pin.version = trial.id;
    pin.arm = assignment(r.project, context.task, trial.id) < trial.criteria.trialPercent ? "trial" : "control";
  } else if (r.mode === "managed-use" && current) {
    pin.version = current.id;
    pin.arm = "active";
  }
  r.pins[id] = pin;
  return pin;
}

function permitted(r: Registry, o: Observation, version: Version | undefined): version is Version {
  if (!version || r.mode !== "managed-use" || o.version !== version.id || version.scope !== o.scope ||
      !approved(r, version) || r.pins[o.assignment]?.version !== version.id) return false;
  return o.arm === "trial" ? version.state === "active" ||
    (version.state === "canary" && Date.now() < (version.trialEnd ?? 0)) :
    o.arm === "active" && (version.state === "active" || version.state === "standby");
}

export interface Prepared {
  text: string;
  key?: string;
}

export class Observations {
  constructor(readonly store: Store, private readonly execute: Execute = executeIsolated) {}

  async prepare(context: Context, validation: ValidationResult): Promise<Prepared> {
    const text = validation.diagnostic;
    try {
      if (this.store.stopped() || this.store.read().mode === "disabled") return { text };
      const failed = validation.gates.filter(g => g.status === "failed");
      const gate = failed[0];
      const analysis = analyze(text);
      if (gate && [gate.stdout, gate.stderr].some(stream => stream && Buffer.byteLength(stream) >= 511 * 1024)) {
        delete analysis.sample;
        analysis.truncated = true;
        analysis.reason = "input_truncated";
      }
      if (failed.length !== 1 || gate?.id !== "tests" || gate.diagnostic !== text || gate.exitCode === 124) {
        delete analysis.sample;
        analysis.reason = "unsupported_gate";
      }
      const original = Buffer.byteLength(text);
      const key = fingerprint([this.store.project, context.task, context.revision, context.run,
        context.stage, context.attempt, gate?.id]);
      const scope = scopeOf(context);
      const pending = this.store.update(r => {
        if (r.mode === "disabled" || this.store.stopped() || r.observations.some(o => o.key === key)) return null;
        for (const v of r.versions) guardTrial(r, v);
        const pin = choose(r, context, scope);
        const previous = r.observations.some(o => o.assignment === pin.assignment && o.failure === analysis.failure);
        const row: Observation = {
          ...context, ...pin, ...analysis, schema: 1, key, scope, at: Date.now(), mode: r.mode,
          gate: gate?.id ?? "unknown", status: gate?.status ?? "unknown", original, sent: original,
          eligible: !!analysis.sample && analysis.removableBytes > 0, applied: "baseline", executed: false,
        };
        r.observations.push(row);
        const v = r.versions.find(item => item.id === row.version);
        if (!v || pin.arm === "control") return;
        if (!valid(v) && ["shadow", "canary", "active", "standby"].includes(v.state)) {
          move(r, v, "suspended", "hash_mismatch");
          row.reason = "hash_mismatch";
          return;
        }
        if (["active", "canary", "standby"].includes(v.state) && !approved(r, v)) {
          move(r, v, "suspended", "missing_approval");
          row.reason = "missing_approval";
          return;
        }
        if (row.sample && previous) row.reason = "repeated_failure";
        if (!row.sample || row.reason || pin.arm === "shadow") return;
        if (!permitted(r, row, v)) {
          row.reason = "version_unavailable";
          return;
        }
        row.reason = "interrupted";
        return { row, v, sample: row.sample };
      });
      if (pending === null) return { text };
      if (!pending) return { text, key };
      const { row, v, sample } = pending;
      const guarded: Execute = async (...args) => {
        const current = this.store.read();
        const now = current.versions.find(x => x.id === v.id);
        if (this.store.stopped() || !permitted(current, row, now) || now.hash !== v.hash) throw new Error("disabled");
        return this.execute(...args);
      };
      const { text: output, ...result } = await evaluate(sample, v, undefined, guarded, v.criteria.timeoutMs, text);
      return this.store.update(r => {
        const item = r.observations.find(o => o.key === key);
        const now = r.versions.find(x => x.id === v.id);
        if (!item) return { text };
        item.executed = true;
        item.comparison = result;
        if (this.store.stopped() || !permitted(r, item, now) || now.hash !== v.hash) {
          item.reason = "version_unavailable";
          return { text, key };
        }
        item.reason = result.reason;
        if (result.critical || result.durationMs > now.criteria.timeoutMs) {
          move(r, now, "suspended", result.reason ?? "latency");
        } else if (output && !result.reason && result.bytes < original && Buffer.byteLength(output) === result.bytes) {
          item.applied = now.id;
          item.sent = result.bytes;
          return { text: output, key };
        }
        return { text, key };
      });
    } catch { return { text }; }
  }

  /** Reuse the internal queue snapshot. Never request additional tracker reads for the lab. */
  reconcile(tasks: TaskRecord[]): void {
    try {
      if (this.store.stopped()) return;
      const snapshot = this.store.read();
      if (snapshot.mode === "disabled") return;
      const changes = new Map<string, string>();
      const byId = new Map(tasks.map(t => [t.id, t]));
      for (const o of snapshot.observations) {
        const task = byId.get(o.task);
        if (!task) continue;
        const revision = task.revisions.at(-1)?.revisionNumber;
        const outcome = revision !== undefined && revision > o.revision ? "rework" :
          task.status === "done" || task.status === "human_testing" ? task.status :
          task.status === "awaiting_human" ? "manual" : undefined;
        if (outcome && outcome !== o.acceptance) changes.set(o.key, outcome);
      }
      if (changes.size) this.store.update(r => {
        if (r.mode === "disabled" || this.store.stopped()) return;
        for (const o of r.observations) {
          const outcome = changes.get(o.key);
          if (outcome) o.acceptance = outcome;
        }
      });
    } catch { /* Optional, like the other measurements. */ }
  }

  private amend(key: string, change: (row: Observation) => void): void {
    try {
      if (this.store.stopped()) return;
      this.store.update(r => {
        const row = r.observations.find(o => o.key === key);
        if (!row || r.mode === "disabled") return;
        change(row);
        const v = r.versions.find(item => item.id === row.version);
        if (v) guardTrial(r, v);
      });
    } catch { /* No laboratory failure may replace the actual validation result. */ }
  }

  execution(key: string, execution: CodexExecution | undefined, durationMs: number): void {
    this.amend(key, o => {
      o.modelMs = durationMs;
      o.manual = !!(execution?.clarification || execution?.question);
      const u = execution?.usage;
      if (u && [u.input, u.cachedInput, u.output].every(n => Number.isSafeInteger(n) && n >= 0) &&
          u.cachedInput <= u.input) o.usage = { input: u.input, cachedInput: u.cachedInput, output: u.output };
    });
  }

  validation(key: string, passed: boolean, last: boolean, acceptance?: string): void {
    this.amend(key, o => {
      o.finished = Date.now();
      o.nextPassed = passed;
      o.completed = passed || last;
      o.acceptance = acceptance;
    });
  }
}
