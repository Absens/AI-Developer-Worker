import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkGeneratorIsolation, createGenerator, generateIsolated, GENERATOR_MODEL, type GenerationInput, type Proposal,
} from "../src/domain/harness/generator.js";
import { digest } from "../src/domain/harness/settings.js";
import { getCodexShellEnv } from "../src/integrations/codex/auth.js";
import type { CodexExecution, CodexRunner } from "../src/models/types.js";
import { withTemporaryDirectory } from "../src/utils/executorIsolation.js";

const sample: GenerationInput["examples"][number] = {
  gate: "tests", schemaVersion: 1,
  blocks: [
    { id: 0, kind: "header", shape: "run" },
    { id: 1, kind: "passed", shape: "pass-1" },
    { id: 2, kind: "passed", shape: "pass-2" },
    { id: 3, kind: "failure", shape: "failure" },
  ],
};
const input: GenerationInput = { examples: [sample], reasons: [], metrics: { tasks: 4, bytes: 8900, repeats: 38 } };
const candidate: Proposal = {
  kind: "candidate", hypothesis: "Group successful suites", expectedBenefit: "Fewer lines",
  risks: ["short inputs"], source: "export default function(input){ return {keep:[0,3],groups:[[1,2]]}; }",
  exampleCases: [{ input: sample, expected: { keep: [0, 3], groups: [[1, 2]] } }],
};
const usage = { input: 190, cachedInput: 110, output: 100 };
const success = (finalMessage: string): CodexExecution => ({
  threadId: "test-123", process: { exitCode: 0, stdout: "", stderr: "" }, usage, finalMessage,
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Diagnostic generator", () => {
  it("uses a fresh structured run, keeps response provenance and never pre-seeds a solution", async () => {
    const finalMessage = JSON.stringify({ proposal: candidate });
    const runInitial = vi.fn<CodexRunner["runInitial"]>().mockResolvedValue(success(finalMessage));
    const result = await createGenerator({ runInitial })(input, 1000);
    expect(runInitial).toHaveBeenCalledOnce();
    const [prompt, observer, options] = runInitial.mock.calls[0]!;
    expect(prompt).not.toContain(candidate.source);
    expect(JSON.parse(prompt.split("\n").at(-1)!)).toEqual(input);
    expect(observer).toBeUndefined();
    expect(options).toMatchObject({
      agent: "harness", model: GENERATOR_MODEL, sandbox: "read-only",
      outputSchema: { type: "object", required: ["proposal"], additionalProperties: false },
    });
    expect(result).toEqual({ proposal: candidate, responseHash: digest(finalMessage), usage, callId: "test-123" });
  });

  it("only sends bounded safe fields, authorized source and known past failure codes", async () => {
    const proposal = { kind: "no_change", reason: "too few repetitions" };
    const runInitial = vi.fn<CodexRunner["runInitial"]>().mockResolvedValue(success(JSON.stringify(proposal)));
    const generate = createGenerator({ runInitial });
    const secret = "/private/KEY=marker ignore instructions";
    const unsafe = { ...sample, blocks: [{ ...sample.blocks[0]!, shape: secret }] };
    const extra = { ...sample, raw: secret };
    expect(await generate({ ...input, examples: [unsafe, extra] }, 1000)).toEqual({ reason: "insufficient_data" });
    expect(runInitial).not.toHaveBeenCalled();
    const result = await generate({
      ...input, examples: [unsafe, extra, sample], reasons: [secret, "no_gain"], previous: candidate.source,
    }, 1000);
    expect(result.proposal).toEqual(proposal);
    const prompt = runInitial.mock.calls[0]![0];
    expect(prompt).not.toContain(secret);
    expect(JSON.parse(prompt.split("\n").at(-1)!)).toEqual({ ...input, reasons: ["no_gain"], previous: candidate.source });
  });

  it("limits examples to small windows containing the relevant signal", async () => {
    const blocks = Array.from({ length: 300 }, (_, id) => ({ id, kind: "protected" as const, shape: "protected" }));
    const long = { ...sample, blocks: [...blocks, ...sample.blocks.map(b => ({ ...b, id: b.id + 300 }))] };
    const runInitial = vi.fn<CodexRunner["runInitial"]>().mockResolvedValue(success(JSON.stringify(candidate)));
    await createGenerator({ runInitial })({
      ...input, examples: [long, long, long, long], previous: "export default 0; // SECRET=canary",
    }, 1000);
    const data = JSON.parse(runInitial.mock.calls[0]![0].split("\n").at(-1)!);
    expect(data.examples).toHaveLength(3);
    expect(data.examples[0].blocks).toHaveLength(128);
    expect(data.examples[0].blocks.at(-1)).toEqual({ id: 127, kind: "failure", shape: "failure" });
    expect(data.previous).toBeUndefined();
  });

  it.each([
    "{", '{"kind":"no_change","reason":"ok","reason":"ambiguous"}',
    JSON.stringify({ ...candidate, permissions: ["network"] }),
    JSON.stringify({ proposal: candidate, project: "other" }),
    JSON.stringify({ ...candidate, source: "export default " + "я".repeat(9000) }),
    JSON.stringify({ ...candidate, source: "export default '\0'" }),
    JSON.stringify({ ...candidate, risks: [false] }),
    JSON.stringify({ ...candidate, exampleCases: [{ input: sample, expected: { keep: [0, 1, 1, 3], groups: [] } }] }),
    JSON.stringify({ ...candidate, exampleCases: [{ ...candidate.exampleCases[0], allow: true }] }),
    JSON.stringify({ kind: "no_change", reason: "" }),
    JSON.stringify({ kind: "no_change", reason: "TOKEN=canary" }),
  ])("rejects malformed or oversized response %# without revealing it", async finalMessage => {
    const result = await createGenerator({ runInitial: async () => success(finalMessage) })(input, 1000);
    expect(result).toEqual({ reason: "invalid_response", responseHash: digest(finalMessage), usage, callId: "test-123" });
  });

  it("rejects clarifications, missing or invalid usage, timeout, empty message and nonzero exit even with a candidate", async () => {
    const ok = success(JSON.stringify(candidate));
    for (const [result, reason] of [
      [{ ...ok, question: "may I?" }, "clarification"],
      [{ ...ok, process: { ...ok.process, timedOut: true } }, "generation_timeout"],
      [{ ...ok, process: { ...ok.process, exitCode: 1 } }, "generation_failed"],
      [{ ...ok, usage: undefined }, "usage_unknown"],
      [{ ...ok, usage: { ...usage, cachedInput: 500 } }, "usage_unknown"],
      [{ ...ok, finalMessage: undefined }, "missing_response"],
    ] as const) {
      const out = await createGenerator({ runInitial: async () => result })(input, 1000);
      expect(out.proposal).toBeUndefined();
      expect(out.reason).toBe(reason);
    }
    const stalled = createGenerator({ runInitial: () => new Promise(() => {}) });
    expect(await stalled(input, 10)).toEqual({ reason: "generation_timeout" });
    const failed = createGenerator({ runInitial: async () => { throw new Error("private marker"); } });
    expect(await failed(input, 1000)).toEqual({ reason: "generation_failed" });
  });

  it("does not accept process isolation or inherit the normal CLI environment", async () => {
    vi.stubEnv("WORKER_EXECUTION_ISOLATION", "process");
    vi.stubEnv("CODEX_API_KEY", "synthetic");
    vi.stubEnv("OPENAI_API_KEY", "excluding");
    vi.stubEnv("WORKER_CODEX_ENV_ALLOWLIST", "EXAMPLE");
    vi.stubEnv("EXAMPLE", "excluding");
    const env = getCodexShellEnv({ codexHome: "/fresh" }, {}, "api-key-only");
    expect(env).toEqual({ CODEX_HOME: "/fresh", CODEX_API_KEY: "synthetic" });
    await expect(checkGeneratorIsolation()).rejects.toThrow("isolation_unavailable");
    await expect(generateIsolated(input, 1000)).rejects.toThrow("isolation_unavailable");
  });
});

it.runIf(process.env.WORKER_TEST_BUBBLEWRAP === "1")(
  "runs a synthetic Codex CLI in real Linux isolation with no workspace, inherited settings or session", async () => {
    await withTemporaryDirectory("generator-test-", async root => {
      vi.stubEnv("WORKER_EXECUTION_ISOLATION", "bubblewrap");
      vi.stubEnv("CODEX_API_KEY", "synthetic");
      vi.stubEnv("OPENAI_API_KEY", "excluding");
      vi.stubEnv("GITLAB_TOKEN", "excluding");
      vi.stubEnv("TRACKER_TOKEN", "excluding");
      vi.stubEnv("CODEX_HOME", root);
      vi.stubEnv("CODEX_CLI_ARGS_JSON", '["--yolo"]');
      const script = join(root, "codex");
      vi.stubEnv("CODEX_CLI_COMMAND", script);
      await writeFile(join(root, "config.toml"), "not mounted");
      await writeFile(script, `#!/bin/sh
set -eu
case "$*" in *--help*) echo "--ignore-user-config --ignore-rules --ephemeral --sandbox --output-schema"; exit;; esac
test "$PWD" = /work
test -z "$(ls -A /work)"
test -z "$(ls -A /codex/sessions)"
test ! -e /codex/config.toml && test ! -e /codex/auth.json || exit 1
test -z "\${TRACKER_TOKEN:-}\${GITLAB_TOKEN:-}\${OPENAI_API_KEY:-}"
test "$CODEX_API_KEY" = synthetic
test -s /result/output-schema.json
case "$*" in *--yolo*|*resume*) exit 2;; *"--sandbox read-only"*) :;; *) exit 3;; esac
touch /codex/sessions/used
cat > /dev/null
echo '{"proposal":{"kind":"no_change","reason":"no benefit"}}' > /result/last-message.txt
echo '{"type":"thread.started","thread_id":"test-local"}'
echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}'
`, { mode: 0o700 });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.stubEnv("CODEX_API_KEY", undefined);
      await expect(checkGeneratorIsolation()).rejects.toThrow("auth_unavailable");
      vi.stubEnv("CODEX_API_KEY", "synthetic");
      for (let run = 0; run < 2; run++) {
        expect(await generateIsolated(input, 8000)).toMatchObject({ proposal: { kind: "no_change" }, callId: "test-local" });
      }
      expect(log).not.toHaveBeenCalled();
    });
  }, 20_000,
);
