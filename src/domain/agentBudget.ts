import { AsyncLocalStorage } from "node:async_hooks";
import type { AppConfig, CodexExecution, TaskAnalysisDecision, TokenUsage } from "../models/types.js";
import { PermanentTaskError } from "../utils/errors.js";
import { outsideAgentLedger, withAgentLedger } from "./agentExecution.js";

export interface AgentRun {
  agent: string;
  model: string;
  status: "completed" | "failed" | "clarification";
  durationMs: number;
  usage?: TokenUsage;
  cumulativeUsage: number;
  incomplete: boolean;
  limit?: number;
}

interface Budget {
  limit?: number;
  total: number;
  incomplete: boolean;
  started?: (agent: string, model: string) => Promise<void>;
  record: (run: AgentRun) => Promise<void>;
}

const current = new AsyncLocalStorage<Budget>();
const stage = new AsyncLocalStorage<string>();

export function withAgentBudget<T>(limit: number | undefined, record: Budget["record"], run: () => Promise<T>, started?: Budget["started"]): Promise<T> {
  return current.run({ limit, record, started, total: 0, incomplete: false }, () => withAgentLedger(run));
}

export function withAgentStage<T>(name: string, run: () => Promise<T>): Promise<T> {
  return stage.run(name, run);
}

export async function meterAgent(
  agent: string | undefined, model: string | undefined, run: () => Promise<CodexExecution>,
): Promise<CodexExecution> {
  const budget = current.getStore();
  if (!budget) return run();
  if (budget.limit && (budget.incomplete || budget.total >= budget.limit)) {
    throw new PermanentTaskError(budget.incomplete
      ? "Codex did not report complete token usage. Further calls stopped."
      : `Codex token budget exhausted (${budget.total}/${budget.limit}). Further calls stopped.`);
  }
  const name = agent ?? stage.getStore() ?? "codex";
  await budget.started?.(name, model ?? "CLI default");
  const start = Date.now();
  let result: CodexExecution | undefined;
  try {
    result = await run();
    return result;
  } finally {
    const usage = result?.usage;
    if (usage) budget.total += usage.input + usage.output;
    if (!usage || !Number.isSafeInteger(budget.total)) budget.incomplete = true;
    const status = !result || result.process.exitCode || result.process.timedOut
      ? "failed" : result.clarification || result.question ? "clarification" : "completed";
    await budget.record({
      agent: name, model: model ?? "CLI default",
      status, durationMs: Date.now() - start, usage, cumulativeUsage: budget.total,
      incomplete: budget.incomplete, limit: budget.limit,
    });
  }
}

export function executionPolicy(
  config: Pick<AppConfig, "economyModel" | "tokenBudget">,
  analysis?: TaskAnalysisDecision,
) {
  const bounded = config.tokenBudget !== undefined;
  const known = (bounded || !!config.economyModel) && analysis && analysis.confidence >= 85 &&
    analysis.recommendedMode === "implement" && !analysis.riskFactors.length && !analysis.missingContext.length &&
    analysis.expectedSubsystems.length <= 1 && analysis.expectedFiles.length > 0;
  const simple = known && analysis.expectedFiles.length <= 2 &&
    (analysis.taskType === "documentation" || analysis.taskType === "tests_only");
  return {
    model: simple ? config.economyModel : undefined,
    maxAgents: simple ? 1 : known && analysis.expectedFiles.length <= 4 ? 2 : 4,
    concurrency: bounded ? 1 : 2,
  };
}

/** Background maintenance must never reuse the task ledger or the current stage. */
export function outsideAgentRun<T>(run: () => T): T {
  return current.exit(() => stage.exit(() => outsideAgentLedger(run)));
}
