import { checkManagedExecutor } from "../../domain/settings/executorReadiness.js";
import type { DiagnosticsRuntime, DiagnosticCommand } from "../../domain/settings/types.js";
import type { CodexGlobalConfig } from "../../models/types.js";
import { buildExecutionEnvironment } from "../../utils/executionEnvironment.js";
import { checkExecutionIsolation, loadExecutionIsolation, runIsolatedProjectCommand } from "../../utils/executorIsolation.js";
import { runCodexProbe } from "../codex/isolation.js";
import { withDiagnosticWorkspace } from "./diagnosticWorkspace.js";

export function createDiagnosticsRuntime(
  codex: CodexGlobalConfig,
  hasUnfinishedTasks: DiagnosticsRuntime["hasUnfinishedTasks"],
  source: NodeJS.ProcessEnv = process.env,
): DiagnosticsRuntime {
  const policy = loadExecutionIsolation(source);
  return {
    hasUnfinishedTasks,
    checkIsolation: () => checkExecutionIsolation(policy),
    async checkCodex(cwd) {
      const env = buildExecutionEnvironment("codex", { CODEX_HOME: codex.home }, source);
      await checkManagedExecutor({ command: codex.cliCommand, args: codex.cliArgs, cwd, env },
        input => runCodexProbe(input, policy));
      if (env.CODEX_API_KEY?.trim()) return "key-present";
    },
    async validate(path, definition) {
      if (policy.mode !== "bubblewrap") throw new Error("Active diagnostics require isolation.");
      return withDiagnosticWorkspace(path, definition.baseBranch, async cwd => {
        const results: Awaited<ReturnType<DiagnosticsRuntime["validate"]>> = {};
        const checks: [DiagnosticCommand, string | undefined][] = [
          ["typecheck", definition.typeCheckCommand], ["lint", definition.lintCommand],
          ["tests", definition.testCommand], ["build", definition.buildCommand],
        ];
        let failed = false;
        for (const [id, command] of checks) {
          if (!command || failed) {
            results[id] = { status: "skipped" };
            continue;
          }
          const started = Date.now();
          const result = await runIsolatedProjectCommand(command, { cwd, maxBufferBytes: 4096 }, policy);
          failed = !!result.timedOut || result.exitCode !== 0;
          results[id] = { status: failed ? "fail" : "pass", durationMs: Date.now() - started };
        }
        return results;
      });
    },
  };
}
