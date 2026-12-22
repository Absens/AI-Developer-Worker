import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

export const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
export const fingerprint = (value: unknown): string => digest(JSON.stringify(value));
export const day = 86_400_000;

export interface Criteria {
  shadowTasks: number;
  savingPercent: number;
  timeoutMs: number;
  trialPercent: number;
  trialTasks: number;
  trialDays: number;
  tolerance: number;
}

export interface Limits {
  criteria: Criteria;
  minTasks: number;
  minBytes: number;
  windowDays: number;
  retentionDays: number;
  calls: number;
  tokens: number;
  evaluations: number;
  cycleMs: number;
  maxBytes: number;
}

export function limits(env: NodeJS.ProcessEnv = process.env): Limits {
  const number = (key: string, fallback: number, max: number, min = 1): number => {
    const raw = env["WORKER_HARNESS_" + key];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error("invalid_setting_" + key);
    }
    return value;
  };
  const windowDays = number("WINDOW_DAYS", 14, 90);
  return {
    minTasks: number("MIN_TASKS", 3, 500, 2),
    minBytes: number("MIN_BYTES", 4096, 1_048_576),
    windowDays,
    retentionDays: number("RETENTION_DAYS", Math.max(30, windowDays), 180, windowDays),
    calls: number("DAILY_CALLS", 1, 10, 0),
    tokens: number("DAILY_TOKENS", 30_000, 1_000_000, 0),
    evaluations: number("DAILY_EVALUATIONS", 100, 1000, 0),
    cycleMs: number("CYCLE_MS", 180_000, 600_000, 1000),
    maxBytes: number("STORE_MIB", 16, 64) * 1024 * 1024,
    criteria: {
      shadowTasks: number("SHADOW_TASKS", 10, 1000),
      savingPercent: number("SAVING_PERCENT", 15, 99),
      timeoutMs: number("TIMEOUT_MS", 1500, 5000, 50),
      trialPercent: number("TRIAL_PERCENT", 10, 50),
      trialTasks: number("TRIAL_TASKS", 10, 1000),
      trialDays: number("TRIAL_DAYS", 14, 90),
      tolerance: number("TOLERANCE_PERCENT", 5, 50, 0),
    },
  };
}

export function projects(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(env.WORKER_HARNESS_PROJECTS?.split(",").map(key => key.trim()).filter(Boolean) ?? [])];
}

export function storagePath(env: NodeJS.ProcessEnv, forbidden: string[] = []): string {
  const path = env.WORKER_HARNESS_DIR;
  if (!path || !isAbsolute(path) || path !== resolve(path) || path === "/") throw new Error("invalid_storage");
  for (const dir of ["/usr", "/etc", "/proc", "/dev", "/sys", process.cwd(), env.CODEX_HOME,
    env.SETTINGS_WORKSPACE_ROOT, env.REPO_PATH, env.MEMORY_DIR, ...forbidden]) {
    if (dir && (path === resolve(dir) || path.startsWith(resolve(dir) + "/") ||
      resolve(dir).startsWith(path + "/"))) throw new Error("unsafe_storage");
  }
  return path;
}
