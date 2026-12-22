import type { TokenUsage } from "../../models/types.js";
import type { Artifact, Comparison, Sample } from "./diagnostics.js";
import type { Criteria } from "./settings.js";

export type Mode = "disabled" | "observe" | "experiment" | "managed-use";
export type State = "candidate" | "shadow" | "pending_approval" | "canary" | "active" |
  "standby" | "suspended" | "revoked" | "rejected" | "retired";
export type Stage = "implementation" | "review_fix";

export interface Context {
  task: string;
  revision: number;
  attempt: number;
  run: string;
  stage: Stage;
  profile: string;
  taskType: string;
  model: string | null;
  budget: number | null;
}

export interface Pin {
  assignment: string;
  version?: string;
  arm: "baseline" | "shadow" | "control" | "trial" | "active";
}

export interface Observation extends Context, Pin {
  schema: 1;
  key: string;
  scope: string;
  at: number;
  gate: string;
  status: string;
  mode: Mode;
  original: number;
  sent: number;
  blocks: number;
  repeats: number;
  removableBytes: number;
  truncated: boolean;
  shape: string;
  failure: string;
  sample?: Sample;
  eligible: boolean;
  executed: boolean;
  applied: string;
  reason?: string;
  comparison?: Omit<Comparison, "text">;
  usage?: TokenUsage;
  modelMs?: number;
  manual?: boolean;
  nextPassed?: boolean;
  finished?: number;
  acceptance?: string;
  completed?: boolean;
}

export interface Operation {
  id: string;
  scope: string;
  at: number;
  evidence: string;
  tasks: number;
  bytes: number;
  repeats: number;
  train: string[];
  test: string[];
  trainHash: string;
  testHash: string;
  shapes: string[];
  parent?: string;
  incumbent?: string;
  criteria: Criteria;
  evaluator: number;
  generator: number;
  model: string;
  reservation: number;
  status: string;
  usage?: TokenUsage;
  callId?: string;
  responseHash?: string;
  durationMs?: number;
  reason?: string;
}

export interface Stats {
  count: number;
  fallbacks: number;
  original: number;
  bytes: number;
  simple: number;
  active: number;
  maxMs: number;
  reasons: Record<string, number>;
}

export interface Version extends Artifact {
  id: string;
  scope: string;
  kind: string;
  contract: number;
  operation: string;
  created: number;
  parent?: string;
  incumbent?: string;
  hypothesis: string;
  expectedBenefit: string;
  risks: string[];
  criteria: Criteria;
  state: State;
  reason: string;
  offline: Stats;
  shadow: Stats;
  shadowTasks: string[];
  trialAt?: number;
  trialEnd?: number;
}

export interface Registry {
  schema: 1;
  project: string;
  mode: Mode;
  observations: Observation[];
  pins: Record<string, Pin>;
  operations: Operation[];
  versions: Version[];
  decisions: { at: number; actor: string; version?: string; hash?: string; state: State | Mode;
    reason: string; report?: string; previous?: string; binding?: string }[];
  evaluations: { at: number; durationMs?: number; version: string }[];
  lastResult?: string;
}

export function empty(project: string): Registry {
  return { schema: 1, project, mode: "disabled", observations: [], pins: {},
    operations: [], versions: [], decisions: [], evaluations: [] };
}

export interface Store {
  project: string;
  stopped(): boolean;
  read(): Registry;
  update<T>(change: (data: Registry) => T): T;
  exclusive<T>(run: () => Promise<T>): Promise<T>;
}
