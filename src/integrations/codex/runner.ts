import { meterAgent } from "../../domain/agentBudget.js";
import type {
  AppConfig,
  ClarificationQuestion,
  CodexExecution,
  CodexOutputSchema,
  CodexProgressEvent,
  CodexReviewRunOptions,
  CodexRunner,
  CodexRunObserver,
  CodexRunOptions,
  CodexSandbox,
  TokenUsage,
} from "../../models/types.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { redactSecrets } from "../../observability/redaction.js";
import { Logger } from "../../utils/logger.js";
import { buildIsolatedCodexCommand, readCodexOutput } from "./isolation.js";
import { loadExecutionIsolation } from "../../utils/executorIsolation.js";
import { runCommand, type CommandOptions } from "../../utils/shell.js";
import { getCodexShellEnv } from "./auth.js";

const normalizeClarification = (
  value: unknown,
): ClarificationQuestion | undefined => {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }

  const payload = value as Record<string, unknown>;
  const summary =
    typeof payload.summary === "string" && payload.summary.trim() !== ""
      ? payload.summary.trim()
      : undefined;
  const blockingReason =
    typeof payload.blockingReason === "string" && payload.blockingReason.trim() !== ""
      ? payload.blockingReason.trim()
      : undefined;
  const question =
    typeof payload.question === "string" && payload.question.trim() !== ""
      ? payload.question.trim()
      : undefined;
  const options = Array.isArray(payload.options)
    ? payload.options
        .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
        .filter(Boolean)
    : [];
  const resumeHint =
    typeof payload.resumeHint === "string" && payload.resumeHint.trim() !== ""
      ? payload.resumeHint.trim()
      : "Reply with /resume <option> or /resume freeform: <your answer>.";

  if (!summary || !blockingReason || !question) {
    return undefined;
  }

  return {
    summary,
    blockingReason,
    question,
    options,
    resumeHint,
  };
};

const extractClarification = (
  message: string,
  marker: string,
): ClarificationQuestion | undefined => {
  const lines = message
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (lines.length !== 1 || !lines[0]?.startsWith(marker)) {
    return undefined;
  }

  const payload = lines[0].slice(marker.length).trim();
  if (!payload.startsWith("{")) {
    return undefined;
  }

  try {
    return normalizeClarification(JSON.parse(payload));
  } catch {
    return undefined;
  }
};

interface CodexEvent {
  [key: string]: unknown;
  type?: string;
  thread_id?: string;
  turn_id?: string;
  item_id?: string;
  call_id?: string;
  message?: string;
  error?: { message?: string };
  usage?: Record<string, unknown>;
}

interface CodexJsonlState {
  usage?: TokenUsage;
  incomplete?: boolean;
  threadId?: string;
  errors: string[];
  stdoutRemainder: string;
  stderrRemainder: string;
}

type CodexRunnerMode = "new" | "resume" | "review";

const createCodexJsonlState = (): CodexJsonlState => ({
  errors: [],
  stdoutRemainder: "",
  stderrRemainder: "",
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const MAX_LOG_LINE_LENGTH = 1_000;
const MAX_DIAGNOSTIC_LENGTH = 4_000;
const MAX_PROGRESS_MESSAGE_LENGTH = 500;

const truncateForLog = (value: string, maxLength = 240): string =>
  value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}...`;

const formatSeconds = (milliseconds: number): string => {
  const seconds = Math.ceil(milliseconds / 1000);
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
};

const truncateForDiagnostic = (
  value: string,
  maxLength = MAX_DIAGNOSTIC_LENGTH,
): string => {
  if (value.length <= maxLength) {
    return value;
  }

  const omittedCharacters = value.length - maxLength;
  return `${value.slice(0, maxLength)}\n[truncated ${omittedCharacters} characters]`;
};

const sanitizeProgressMessage = (value: string, maxLength = MAX_PROGRESS_MESSAGE_LENGTH): string =>
  truncateForLog(redactSecrets(value).replace(/\s+/g, " ").trim(), maxLength);

const collectPreviewSnippets = (
  value: unknown,
  snippets: string[],
  parentKey?: string,
  depth = 0,
): void => {
  if (snippets.length >= 3 || depth > 6) {
    return;
  }

  if (typeof value === "string") {
    const normalized = value.replace(/\s+/g, " ").trim();
    if (
      normalized &&
      parentKey &&
      ["text", "delta", "arguments", "message", "command", "summary", "output"].includes(
        parentKey,
      )
    ) {
      snippets.push(truncateForLog(normalized));
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      collectPreviewSnippets(entry, snippets, parentKey, depth + 1);
      if (snippets.length >= 3) {
        return;
      }
    }
    return;
  }

  if (!isRecord(value)) {
    return;
  }

  for (const [key, entry] of Object.entries(value)) {
    collectPreviewSnippets(entry, snippets, key, depth + 1);
    if (snippets.length >= 3) {
      return;
    }
  }
};

const extractEventPreview = (event: CodexEvent): string | undefined => {
  const snippets: string[] = [];
  collectPreviewSnippets(event, snippets);
  return snippets.length > 0 ? snippets.join(" | ") : undefined;
};

const extractEventErrorMessage = (event: CodexEvent): string | undefined => {
  const message =
    typeof event.error?.message === "string" && event.error.message.trim() !== ""
      ? event.error.message
      : typeof event.message === "string" && event.message.trim() !== ""
        ? event.message
        : undefined;

  return message ? truncateForDiagnostic(message.trim()) : undefined;
};

const extractItemExitCode = (item: Record<string, unknown> | undefined): number | undefined => {
  const value = item?.exit_code ?? item?.exitCode;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

const extractAgentMessage = (item: Record<string, unknown> | undefined): string | undefined => {
  if (!item) {
    return undefined;
  }

  const directText = typeof item.text === "string" ? item.text : undefined;
  if (directText?.trim()) {
    return sanitizeProgressMessage(directText);
  }

  const content = item.content;
  if (Array.isArray(content)) {
    const snippets = content
      .map((entry) => {
        if (typeof entry === "string") {
          return entry;
        }
        if (isRecord(entry) && typeof entry.text === "string") {
          return entry.text;
        }
        return "";
      })
      .map((entry) => entry.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 3);
    if (snippets.length > 0) {
      return sanitizeProgressMessage(snippets.join(" | "));
    }
  }

  return undefined;
};

const isCommandItem = (itemType: string | undefined): boolean =>
  itemType === "command_execution" || itemType === "function_call";

const isAgentMessageItem = (
  itemType: string | undefined,
  item: Record<string, unknown> | undefined,
): boolean =>
  itemType === "agent_message" ||
  (itemType === "message" && (!item?.role || item.role === "assistant"));

const progressEventFromCodexEvent = (
  mode: CodexRunnerMode,
  event: CodexEvent,
): CodexProgressEvent | undefined => {
  const item = isRecord(event.item) ? event.item : undefined;
  const itemType = typeof item?.type === "string" ? item.type : undefined;
  const itemStatus = typeof item?.status === "string" ? item.status : undefined;
  const base = {
    mode,
    type: event.type ?? "unknown",
    ...(itemType ? { itemType } : {}),
    ...(itemStatus ? { itemStatus } : {}),
  };

  if (event.type === "item.started" && isCommandItem(itemType)) {
    return {
      kind: "codex_command_started",
      ...base,
      message: "Codex command execution started.",
    };
  }

  if (event.type === "item.completed" && isCommandItem(itemType)) {
    const exitCode = extractItemExitCode(item);
    return {
      kind: "codex_command_completed",
      ...base,
      ...(exitCode !== undefined ? { exitCode } : {}),
      message: "Codex command execution completed.",
    };
  }

  if (
    (event.type === "item.started" || event.type === "item.completed") &&
    isAgentMessageItem(itemType, item)
  ) {
    const message = extractAgentMessage(item);
    return {
      kind: "codex_agent_message",
      ...base,
      ...(message ? { message } : { message: "Codex agent message updated." }),
    };
  }

  if (event.type === "turn.completed") {
    return {
      kind: "codex_turn_completed",
      ...base,
      message: "Codex turn completed.",
    };
  }

  if (event.type === "turn.failed" || event.type === "error") {
    const errorMessage = extractEventErrorMessage(event);
    return {
      kind: "codex_error",
      ...base,
      ...(errorMessage
        ? { message: sanitizeProgressMessage(errorMessage) }
        : { message: "Codex reported an error." }),
    };
  }

  return undefined;
};

const emitObserverEvent = (
  observer: CodexRunObserver | undefined,
  event: CodexProgressEvent,
  logger: Logger,
): void => {
  if (!observer) {
    return;
  }

  try {
    observer(event);
  } catch (error) {
    logger.warn("Codex progress observer failed.", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const appendImageArgs = (args: string[], imagePaths: readonly string[]): void => {
  for (const imagePath of imagePaths) {
    args.push("--image", imagePath);
  }
};

const isSandboxConfigOverride = (value: string): boolean => {
  const separatorIndex = value.indexOf("=");
  if (separatorIndex < 0) {
    const normalizedValue = value.trim().replace(/^["']|["']$/g, "").toLowerCase();
    return normalizedValue === "sandbox" || normalizedValue === "sandbox_mode";
  }

  const normalizedKey = value
    .slice(0, separatorIndex)
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  return (
    normalizedKey === "sandbox" ||
    normalizedKey === "sandbox_mode" ||
    normalizedKey === "sandbox-mode" ||
    normalizedKey.endsWith(".sandbox") ||
    normalizedKey.endsWith(".sandbox_mode") ||
    normalizedKey.endsWith(".sandbox-mode")
  );
};

const withoutSandboxArgs = (args: readonly string[]): string[] => {
  // The runner appends its own --sandbox. An option terminator would turn it into prompt text.
  if (args.includes("--")) {
    throw new Error("Cannot enforce the Codex sandbox with a -- argument separator.");
  }
  const overridesPolicy = (value: string): boolean => {
    if (isSandboxConfigOverride(value)) return true;
    // Inspect TOML keys only. Values such as model_provider="sandboxed-local" are unrelated.
    const key = value.split("=", 1)[0]!.replace(/["'\s]/g, "").replace(/-/g, "_").toLowerCase();
    return /(^|\.)(sandbox(?:_\w+)?|permissions|default_permissions|approval_policy|approvals_reviewer|shell_environment_policy|mcp_servers|hooks)(\.|$)/.test(key)
      || /^profiles(?:\.[^.]+)?$/.test(key);
  };
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (/^(?:--sandbox|-s|--add-dir|--remote|--remote-auth-token-env)(?:=|$)/.test(arg)) {
      if (!arg.includes("=") && !args[index + 1]?.startsWith("-")) index += 1;
      continue;
    }
    if (
      arg.startsWith("-s") ||
      /^--(?:yolo|full-auto|approve-for-me|trust|dangerously-bypass-approvals-and-sandbox|dangerously-bypass-hook-trust)(?:=|$)/.test(arg)
    ) {
      continue;
    }
    if (arg === "--config" || arg === "-c") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) continue;
      index += 1;
      if (!overridesPolicy(value)) filtered.push(arg, value);
      continue;
    }
    // Clap accepts both -ckey=value and -c=key=value.
    const inline = /^(?:--config=|-c=?)(.*)$/s.exec(arg);
    if (inline && overridesPolicy(inline[1]!)) continue;
    filtered.push(arg);
  }
  return filtered;
};

const writeOutputSchemaFile = async (
  tempDir: string,
  outputSchema: CodexOutputSchema | undefined,
): Promise<string | undefined> => {
  if (!outputSchema) {
    return undefined;
  }

  const outputSchemaPath = join(tempDir, "output-schema.json");
  await writeFile(outputSchemaPath, `${JSON.stringify(outputSchema)}\n`, "utf8");
  return outputSchemaPath;
};

const summarizeEvent = (
  mode: CodexRunnerMode,
  event: CodexEvent,
): Record<string, unknown> => {
  const item = isRecord(event.item) ? event.item : undefined;
  const errorMessage = extractEventErrorMessage(event);
  const summary = {
    mode,
    type: event.type ?? "unknown",
    ...(event.thread_id ? { threadId: event.thread_id } : {}),
    ...(event.turn_id ? { turnId: event.turn_id } : {}),
    ...(event.item_id ? { itemId: event.item_id } : {}),
    ...(event.call_id ? { callId: event.call_id } : {}),
    ...(item && typeof item.type === "string" ? { itemType: item.type } : {}),
    ...(item && typeof item.role === "string" ? { itemRole: item.role } : {}),
    ...(item && typeof item.status === "string" ? { itemStatus: item.status } : {}),
    ...(item && typeof item.name === "string" ? { itemName: item.name } : {}),
    ...(event.usage ? { usage: event.usage } : {}),
    ...(errorMessage ? { error: truncateForLog(errorMessage, MAX_LOG_LINE_LENGTH) } : {}),
  } satisfies Record<string, unknown>;
  const preview = extractEventPreview(event);

  return {
    ...summary,
    ...(preview ? { preview } : {}),
  };
};

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function addTurnUsage(previous: TokenUsage | undefined, usage?: Record<string, unknown>): TokenUsage | undefined {
  const input = usage?.input_tokens;
  const output = usage?.output_tokens;
  const cached = usage?.cached_input_tokens === undefined ? 0 : usage.cached_input_tokens;
  if (!count(input) || !count(output) || !count(cached) || cached > input) return undefined;
  const total = {
    input: (previous?.input ?? 0) + input,
    cachedInput: (previous?.cachedInput ?? 0) + cached,
    output: (previous?.output ?? 0) + output,
  };
  return count(total.input + total.output) ? total : undefined;
}

const logParsedStdoutEvent = (
  event: CodexEvent,
  state: CodexJsonlState,
  logger: Logger,
  mode: CodexRunnerMode,
  includeRawEvents: boolean,
  observer?: CodexRunObserver,
): void => {
  if (event.type === "turn.completed") {
    const usage = addTurnUsage(state.usage, event.usage);
    if (!usage) state.incomplete = true;
    else state.usage = usage;
  }
  if (event.type === "thread.started" && typeof event.thread_id === "string") {
    state.threadId = event.thread_id;
  }

  if (event.type === "turn.failed" || event.type === "error") {
    const errorMessage = extractEventErrorMessage(event);
    if (errorMessage) {
      state.errors.push(errorMessage);
    }
    logger.warn("Codex event.", summarizeEvent(mode, event));
  } else {
    logger.info("Codex event.", summarizeEvent(mode, event));
  }

  if (includeRawEvents) {
    logger.info("Codex raw event.", {
      mode,
      event,
    });
  }

  const progressEvent = progressEventFromCodexEvent(mode, event);
  if (progressEvent) {
    emitObserverEvent(observer, progressEvent, logger);
  }
};

const processStdoutLine = (
  line: string,
  state: CodexJsonlState,
  logger: Logger,
  mode: CodexRunnerMode,
  includeRawEvents: boolean,
  observer?: CodexRunObserver,
): void => {
  try {
    const event = JSON.parse(line) as CodexEvent;
    logParsedStdoutEvent(event, state, logger, mode, includeRawEvents, observer);
  } catch {
    state.incomplete = true;
    const message = truncateForDiagnostic(`Failed to parse Codex JSONL event: ${line}`);
    state.errors.push(message);
    logger.warn("Failed to parse Codex JSONL event.", {
      mode,
      line: truncateForLog(line, MAX_LOG_LINE_LENGTH),
    });
  }
};

const consumeChunkLines = (
  chunk: string,
  state: CodexJsonlState,
  channel: "stdout" | "stderr",
  onLine: (line: string) => void,
): void => {
  const current = channel === "stdout" ? state.stdoutRemainder : state.stderrRemainder;
  const combined = current + chunk;
  const lines = combined.split(/\r?\n/);
  const remainder = lines.pop() ?? "";

  for (const line of lines.map((entry) => entry.trim()).filter(Boolean)) {
    onLine(line);
  }

  if (channel === "stdout") {
    state.stdoutRemainder = remainder;
    return;
  }
  state.stderrRemainder = remainder;
};

const flushRemainders = (
  state: CodexJsonlState,
  logger: Logger,
  mode: CodexRunnerMode,
  includeRawEvents: boolean,
  observer?: CodexRunObserver,
): void => {
  const stdoutLine = state.stdoutRemainder.trim();
  if (stdoutLine) {
    processStdoutLine(stdoutLine, state, logger, mode, includeRawEvents, observer);
  }
  const stderrLine = state.stderrRemainder.trim();
  if (stderrLine) {
    logger.warn("Codex stderr.", {
      mode,
      line: truncateForLog(stderrLine, MAX_LOG_LINE_LENGTH),
    });
  }
  state.stdoutRemainder = "";
  state.stderrRemainder = "";
};

interface CommandInput {
  agent?: string;
  model?: string;
  prompt: string;
  mode: CodexRunnerMode;
  threadId?: string;
  observer?: CodexRunObserver;
  imagePaths: string[];
  sandbox?: CodexSandbox;
  review?: { baseBranch: string; title?: string };
  outputSchema?: CodexOutputSchema;
}

// An isolated single-purpose caller does not need tracker, GitLab or project settings.
type CliConfig = Pick<AppConfig,
  "executionIsolation" | "baseBranch" | "repoPath" | "codexHome" | "codexCliCommand" |
  "codexCliArgs" | "codexModel" | "codexProfile" | "codexSandbox" | "codexExecArgs" |
  "codexTimeoutMs" | "codexProgressLogIntervalMs" | "codexLogFullEvents" | "codexQuestionMarker"
>;

export class CliCodexRunner implements CodexRunner {
  constructor(
    private readonly config: CliConfig,
    private readonly logger: Logger,
    private readonly auth: "configured" | "api-key-only" = "configured",
  ) {}

  forWorkspace(repoPath: string): CliCodexRunner {
    if (this.config.codexSandbox === "read-only") {
      throw new Error("Team implementation requires a writable Codex sandbox.");
    }
    return new CliCodexRunner({ ...this.config, repoPath }, this.logger, this.auth);
  }

  runInitial(
    prompt: string,
    observer?: CodexRunObserver,
    options: CodexRunOptions = {},
  ): Promise<CodexExecution> {
    return this.run({
      prompt,
      mode: "new",
      agent: options.agent,
      model: options.model,
      observer,
      imagePaths: options.imagePaths ?? [],
      sandbox: options.sandbox,
      outputSchema: options.outputSchema,
    });
  }

  runFix(
    prompt: string,
    observer?: CodexRunObserver,
    options: CodexRunOptions = {},
  ): Promise<CodexExecution> {
    return this.run({
      prompt,
      mode: "new",
      observer,
      imagePaths: options.imagePaths ?? [],
      sandbox: options.sandbox,
      outputSchema: options.outputSchema,
    });
  }

  runResume(
    threadId: string,
    prompt: string,
    observer?: CodexRunObserver,
    options: CodexRunOptions = {},
  ): Promise<CodexExecution> {
    return this.run({
      prompt,
      mode: "resume",
      threadId,
      observer,
      imagePaths: options.imagePaths ?? [],
      sandbox: options.sandbox,
      outputSchema: options.outputSchema,
    });
  }

  runReview(
    prompt: string,
    observer?: CodexRunObserver,
    options?: CodexReviewRunOptions,
  ): Promise<CodexExecution> {
    return this.run({
      prompt,
      mode: "review",
      observer,
      imagePaths: [],
      review: {
        baseBranch: options?.baseBranch ?? this.config.baseBranch,
        title: options?.title,
      },
      outputSchema: options?.outputSchema,
    });
  }

  private buildBaseArgs(
    lastMessagePath: string,
    sandboxOverride?: CodexSandbox,
    model = this.config.codexModel,
    outputSchemaPath?: string,
  ): string[] {
    const args = [
      "exec",
      "--json",
      "--output-last-message",
      lastMessagePath,
      "-C",
      this.config.repoPath,
      "--skip-git-repo-check",
      "--sandbox",
      this.config.codexSandbox,
    ];

    if (model) {
      args.push("--model", model);
    }
    if (this.config.codexProfile) {
      args.push("--profile", this.config.codexProfile);
    }
    if (outputSchemaPath) {
      args.push("--output-schema", outputSchemaPath);
    }
    args.push(...this.config.codexExecArgs);
    if (sandboxOverride) {
      return [...withoutSandboxArgs(args), "--sandbox", sandboxOverride];
    }
    return args;
  }

  private buildReviewArgs(
    lastMessagePath: string,
    review: { baseBranch: string; title?: string },
    outputSchemaPath?: string,
  ): string[] {
    const args = [
      "exec",
      "review",
      "--json",
      "--output-last-message",
      lastMessagePath,
    ];

    const title = review.title?.trim();
    if (title) {
      args.push("--title", title);
    }
    if (this.config.codexModel) {
      args.push("--model", this.config.codexModel);
    }
    if (outputSchemaPath) {
      args.push("--output-schema", outputSchemaPath);
    }

    args.push("--skip-git-repo-check", "--ephemeral", "-");
    return args;
  }

  private run(input: CommandInput): Promise<CodexExecution> {
    return meterAgent(input.agent, input.model ?? this.config.codexModel, () => this.execute(input));
  }

  private async execute(input: CommandInput): Promise<CodexExecution> {
    if (input.mode === "resume" && (!input.threadId?.trim() || input.threadId.trimStart().startsWith("-"))) {
      throw new Error("Invalid Codex thread ID.");
    }
    const tempDir = await mkdtemp(join(tmpdir(), "codex-runner-"));
    const lastMessagePath = join(tempDir, "last-message.txt");
    const outputSchemaPath = await writeOutputSchemaFile(tempDir, input.outputSchema);
    const startedAt = Date.now();
    const jsonlState = createCodexJsonlState();
    const heartbeat = setInterval(() => {
      const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000);
      this.logger.info("Codex command still running.", {
        mode: input.mode,
        elapsedSeconds,
        tempDir,
      });
      emitObserverEvent(
        input.observer,
        {
          kind: "codex_command_progress",
          mode: input.mode,
          type: "progress",
          elapsedSeconds,
          message: `Codex command still running after ${elapsedSeconds} seconds.`,
        },
        this.logger,
      );
    }, this.config.codexProgressLogIntervalMs);
    heartbeat.unref?.();
    try {
      const isolated = (this.config.executionIsolation ?? loadExecutionIsolation()).mode === "bubblewrap";
      const readOnly = input.mode === "review" || input.sandbox === "read-only" || this.config.codexSandbox === "read-only";
      const sandbox = isolated ? (readOnly ? "read-only" : "workspace-write") : input.sandbox;
      const args =
        input.mode === "review" && input.review
          ? this.buildReviewArgs(lastMessagePath, input.review, outputSchemaPath)
          : this.buildBaseArgs(lastMessagePath, sandbox, input.model, outputSchemaPath);
      const codexCliArgs = sandbox
        ? withoutSandboxArgs(this.config.codexCliArgs)
        : this.config.codexCliArgs;
      if (isolated) {
        // exec review accepts the sandbox as an exec option, before its subcommand.
        if (input.mode === "review") args.splice(1, 0, "--sandbox", "read-only");
        codexCliArgs.push("-c", "sandbox_workspace_write.network_access=false", "-c", 'shell_environment_policy.inherit="none"',
          "-c", 'shell_environment_policy.set={PATH="/usr/local/bin:/usr/bin:/bin",HOME="/tmp/home",LANG="C.UTF-8"}');
      }
      if (input.mode === "resume" && input.threadId) {
        args.push("resume");
        appendImageArgs(args, input.imagePaths);
        args.push(input.threadId);
      } else if (input.mode !== "review") {
        appendImageArgs(args, input.imagePaths);
      }
      this.logger.info("Running Codex command.", {
        command: this.config.codexCliCommand,
        args: [...codexCliArgs, ...args],
        mode: input.mode,
      });

      const command: CommandOptions = {
        command: this.config.codexCliCommand,
        args: [...codexCliArgs, ...args],
        cwd: this.config.repoPath,
        // CLI review selectors --base and --uncommitted exclude each other and a custom prompt.
        stdin: input.review
          ? `Compare with base ${JSON.stringify(input.review.baseBranch)} and include all uncommitted changes.\n${input.prompt}`
          : input.prompt,
        env: getCodexShellEnv(this.config, {}, this.auth),
        timeoutMs: this.config.codexTimeoutMs,
        onStdoutChunk: (chunk) => {
          consumeChunkLines(chunk, jsonlState, "stdout", (line) => {
            processStdoutLine(
              line,
              jsonlState,
              this.logger,
              input.mode,
              this.config.codexLogFullEvents,
              input.observer,
            );
          });
        },
        onStderrChunk: (chunk) => {
          consumeChunkLines(chunk, jsonlState, "stderr", (line) => {
            this.logger.warn("Codex stderr.", {
              mode: input.mode,
              line: truncateForLog(line, MAX_LOG_LINE_LENGTH),
            });
          });
        },
      };
      const process = await runCommand(isolated ? await buildIsolatedCodexCommand(command, {
        readOnly, output: tempDir, images: input.imagePaths,
      }) : command);
      flushRemainders(
        jsonlState,
        this.logger,
        input.mode,
        this.config.codexLogFullEvents,
        input.observer,
      );
      this.logger.info("Codex command completed.", {
        mode: input.mode,
        elapsedSeconds: Math.floor((Date.now() - startedAt) / 1000),
        exitCode: process.exitCode,
        ...(process.timedOut ? { timedOut: true } : {}),
      });
      if (process.timedOut) {
        this.logger.warn("Codex command timed out.", {
          mode: input.mode,
          timeout: formatSeconds(this.config.codexTimeoutMs),
        });
      }
      const finalMessage = await readCodexOutput(lastMessagePath).catch(() => "");
      const clarification = extractClarification(
        finalMessage,
        this.config.codexQuestionMarker,
      );

      if (jsonlState.errors.length > 0) {
        this.logger.warn("Codex JSONL stream contained parseable errors.", {
          mode: input.mode,
          errors: jsonlState.errors.map((error) =>
            truncateForLog(error, MAX_LOG_LINE_LENGTH),
          ),
        });
      }

      const timeoutDiagnostic = process.timedOut
        ? `Codex command timed out after ${formatSeconds(this.config.codexTimeoutMs)}.`
        : "";
      const stderr = truncateForDiagnostic(
        [timeoutDiagnostic, process.stderr].filter(Boolean).join("\n"),
      );
      const returnedStderr =
        process.exitCode !== 0 && jsonlState.errors.length > 0
          ? [...jsonlState.errors, stderr.trim()].filter(Boolean).join("\n")
          : stderr;

      return {
        process: {
          ...process,
          stderr: truncateForDiagnostic(returnedStderr),
        },
        ...(!jsonlState.incomplete && jsonlState.usage ? { usage: jsonlState.usage } : {}),
        ...(finalMessage ? { finalMessage } : {}),
        ...(jsonlState.threadId ? { threadId: jsonlState.threadId } : {}),
        ...(clarification
          ? {
              clarification,
              question: clarification.question,
            }
          : {}),
      };
    } finally {
      clearInterval(heartbeat);
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
