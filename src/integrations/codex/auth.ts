import type { AppConfig } from "../../models/types.js";
import { ConfigurationError } from "../../utils/errors.js";
import { buildExecutionEnvironment } from "../../utils/executionEnvironment.js";
import { Logger } from "../../utils/logger.js";
import { runCommand } from "../../utils/shell.js";
import { runCodexProbe } from "./isolation.js";
import { assertExecutionIsolation, loadExecutionIsolation } from "../../utils/executorIsolation.js";

export const getCodexShellEnv = (
  config: Pick<AppConfig, "codexHome">,
  extraEnv: NodeJS.ProcessEnv = {},
  auth: "configured" | "api-key-only" = "configured",
): NodeJS.ProcessEnv => buildExecutionEnvironment("codex", {
  ...extraEnv,
  CODEX_HOME: config.codexHome,
}, auth === "api-key-only" ? { CODEX_API_KEY: process.env.CODEX_API_KEY } : process.env);

export const assertCodexAuthenticated = async (
  config: AppConfig,
  logger: Logger,
): Promise<void> => {
  const policy = config.executionIsolation ?? loadExecutionIsolation();
  await assertExecutionIsolation(policy);
  const env = getCodexShellEnv(config);
  if (env.CODEX_API_KEY?.trim()) {
    if (policy.mode === "bubblewrap") {
      const probe = await runCodexProbe({ command: config.codexCliCommand, args: [...config.codexCliArgs, "--version"], cwd: config.repoPath, env }, policy);
      if (probe.exitCode !== 0) throw new ConfigurationError("Codex CLI unavailable inside Bubblewrap.");
    }
    logger.info("Using CODEX_API_KEY authentication for Codex CLI.");
    return;
  }

  const openAiApiKeyPresent = Boolean(env.OPENAI_API_KEY?.trim());
  if (openAiApiKeyPresent) {
    logger.info(
      "OPENAI_API_KEY is present; still checking Codex CLI auth preflight.",
    );
  }

  logger.info("Checking Codex authentication status.", {
    codexHome: config.codexHome,
    command: config.codexCliCommand,
    args: [...config.codexCliArgs, "login", "status"],
  });

  const input = {
    command: config.codexCliCommand,
    args: [...config.codexCliArgs, "login", "status"],
    cwd: config.repoPath,
    env,
  };
  const result = await (policy.mode === "bubblewrap" ? runCodexProbe(input, policy) : runCommand(input));

  const combinedOutput = `${result.stdout}\n${result.stderr}`.trim();

  if (result.exitCode !== 0) {
    throw new ConfigurationError(
      [
        `Codex CLI is not authenticated for CODEX_HOME=${config.codexHome}.`,
        "Mount or initialize a writable CODEX_HOME with an existing codex login before starting the worker.",
        "Recommended flow: bootstrap a dedicated Docker volume from your existing ~/.codex, then mount that volume into the worker container.",
        openAiApiKeyPresent
          ? "OPENAI_API_KEY alone no longer skips this preflight. To persist API key auth into CODEX_HOME, run: printenv OPENAI_API_KEY | codex login --with-api-key"
          : "",
        combinedOutput ? `codex login status output:\n${combinedOutput}` : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
  }
};
