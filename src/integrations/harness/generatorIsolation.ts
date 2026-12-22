import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { CodexRunner } from "../../models/types.js";
import { loadExecutionIsolation, withTemporaryDirectory } from "../../utils/executorIsolation.js";
import { Logger } from "../../utils/logger.js";
import { runCommand } from "../../utils/shell.js";
import { buildIsolatedCodexCommand } from "../codex/isolation.js";
import { CliCodexRunner } from "../codex/runner.js";

// Event previews, CLI error text and even the last message can contain source.
class PrivateLogger extends Logger {
  override info(): void {}
  override warn(): void {}
  override error(): void {}
}

const cliArgs = [
  "--disable", "shell_tool", "--disable", "plugins", "--disable", "multi_agent",
  "-c", 'web_search="disabled"',
];
const execArgs = ["--ephemeral", "--ignore-user-config", "--ignore-rules"];

async function prepare(root: string, deadline: number): Promise<CliCodexRunner> {
  const executionIsolation = loadExecutionIsolation();
  if (executionIsolation.mode !== "bubblewrap" || process.platform !== "linux") {
    throw new Error("isolation_unavailable");
  }
  const command = process.env.CODEX_CLI_COMMAND?.trim() || "codex";
  if (command !== "codex" && !isAbsolute(command)) throw new Error("isolation_unavailable");
  const cwd = join(root, "empty");
  const home = join(root, "home");
  const marker = join(root, "outside");
  await mkdir(cwd);
  await mkdir(home);
  await writeFile(marker, "must not be visible");

  // Smoke-test the actual mounts in the same profile as the CLI. Never probe with credentials.
  const probe = async (binary: string, args: string[]) => {
    const result = await runCommand(await buildIsolatedCodexCommand({
      command: binary, cwd, args, timeoutMs: Math.min(deadline - Date.now(), 5000),
      env: { CODEX_HOME: home, GITLAB_TOKEN: "sentinel", TRACKER_TOKEN: "sentinel" },
    }, { readOnly: true }));
    if (result.timedOut || result.exitCode !== 0) throw new Error("isolation_unavailable");
    return result.stdout;
  };
  await probe("/bin/sh", ["-ec", [
    'test "$PWD" = /work', 'test "$CODEX_HOME" = /codex', 'test ! -e "$1"',
    'test -z "${GITLAB_TOKEN:-}${TRACKER_TOKEN:-}"',
    'test -z "$(ls -A /work)"', 'test -z "$(ls -A /codex)"',
    'if touch /work/probe 2>/dev/null; then exit 1; fi',
  ].join("\n"), "probe", marker]);
  const help = await probe(command, [...cliArgs, "exec", ...execArgs, "--help"]);
  for (const flag of [...execArgs, "--output-schema", "--sandbox"]) {
    if (!help.includes(flag)) throw new Error("isolation_unavailable");
  }
  return new CliCodexRunner({
    executionIsolation, baseBranch: "", repoPath: cwd, codexHome: home,
    codexCliCommand: command, codexCliArgs: [...cliArgs], codexExecArgs: [...execArgs],
    codexSandbox: "read-only", codexTimeoutMs: Math.max(1, deadline - Date.now() - 50),
    codexProgressLogIntervalMs: 30_000, codexLogFullEvents: false, codexQuestionMarker: "AI_QUESTION:",
  }, new PrivateLogger(), "api-key-only");
}

export async function withGeneratorRunner<T>(
  timeoutMs: number, run: (runner: CodexRunner, remainingMs: number) => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  return withTemporaryDirectory("worker-generator-", async root => {
    const runner = await prepare(root, deadline).catch(() => { throw new Error("isolation_unavailable"); });
    if (!process.env.CODEX_API_KEY?.trim()) throw new Error("auth_unavailable");
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("generation_timeout");
    return run(runner, remaining);
  });
}
