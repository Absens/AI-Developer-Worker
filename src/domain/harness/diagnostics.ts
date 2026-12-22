import type { Execute } from "../../integrations/harness/executor.js";
import { digest } from "./settings.js";

interface Block {
  id: number;
  kind: "header" | "passed" | "failure" | "protected";
  shape: string;
}

export interface Sample {
  input: { schemaVersion: 1; gate: "tests"; blocks: Block[] };
  /** UTF-8 bytes including each line's delimiter. Never sent to a candidate. */
  sizes: number[];
}

interface Analysis {
  sample?: Sample;
  shape: string;
  failure: string;
  blocks: number;
  repeats: number;
  removableBytes: number;
  truncated: boolean;
  reason?: string;
}

export interface Artifact {
  source: string;
  hash: string;
}

export interface Comparison {
  original: number;
  simple: number;
  active?: number;
  bytes: number;
  durationMs: number;
  critical: boolean;
  reason?: string;
  text?: string;
}

const maxBlocks = 4096;
const run = /^ *RUN +v3\.\d+\.\d+(?: +.+)?$/;
const passed = /^ ?✓ [\w./-]+\.(?:test|spec)\.[cm]?[jt]sx? \([1-9]\d* tests?\) \d+ms$/;
const summary = /^ *Test Files +(\d+) failed \| (\d+) passed \((\d+)\) *$/;
const failure = /^ *FAIL +\S/;
const split = (text: string): string[] => text.split(/(?<=\n)/);
const summaryLine = (count: number): string => `[Vitest: ${count} passed suites]\n`;

/** Vitest v3 default reporter. Only complete suite rows in the result table can be folded. */
export function analyze(text: string): Analysis {
  // shell.ts retains the tail of each stream, without a marker. Refuse logs near that limit.
  const truncated = Buffer.byteLength(text) >= 511 * 1024 || /\[(?:output )?truncated\b|\uFFFD/i.test(text);
  const count = (text.match(/\n/g)?.length ?? 0) + Number(!text.endsWith("\n"));
  const skip = (reason: string): Analysis => ({
    shape: digest(reason), failure: digest("unknown"), blocks: count, repeats: 0, removableBytes: 0,
    truncated, reason,
  });
  if (truncated) return skip("input_truncated");
  if (count > maxBlocks) return skip("input_limit");

  const raw = split(text);
  const lines = raw.map(line => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());
  if (lines.some((line, i) => line.startsWith("Quality gate ") &&
    (i !== 0 || !/^Quality gate "Tests" \(tests\) (?:failed with exit code \d+|timed out)\.$/.test(line)))) {
    return skip("unsupported_format");
  }
  const start = lines.findIndex(line => run.test(line));
  const end = lines.findIndex(line => summary.test(line));
  const totals = lines[end]?.match(summary);
  if (start < 0 || !totals || end <= start || !lines.slice(end).some(line => failure.test(line))
    || lines.some((line, i) => (i !== start && run.test(line)) || (i !== end && /^ *Test Files +/.test(line)))) {
    return skip("unsupported_format");
  }

  const table = lines.slice(start + 1, end);
  const successes = table.filter(line => passed.test(line)).length;
  const failures = table.filter(line => /^ ?❯ \S.*\(\d+ tests? \| \d+ failed\) \d+ms$/.test(line)).length;
  if (!successes || !failures || successes !== Number(totals[2]) || failures !== Number(totals[1])
    || successes + failures !== Number(totals[3]) || table.some(line => /^(?:stdout|stderr)\b/.test(line))) {
    return skip("unsupported_format");
  }

  const labels = new Map<string, string>();
  const blocks = lines.map((line, id): Block => {
    if (id === start) return { id, kind: "header", shape: "run" };
    if (id > start && id < end && passed.test(line)) {
      const row = raw[id]!;
      const shape = labels.get(row) ?? `pass-${labels.size + 1}`;
      labels.set(row, shape);
      return { id, kind: "passed", shape };
    }
    if (failure.test(line) || /^ ?❯ /.test(line)) return { id, kind: "failure", shape: "failure" };
    return { id, kind: "protected", shape: "protected" };
  });
  const sizes = raw.map(line => Buffer.byteLength(line));
  const removableBytes = blocks.reduce((total, { id, kind }) => total + (
    kind === "passed" && (blocks[id - 1]?.kind === "passed" || blocks[id + 1]?.kind === "passed")
      ? sizes[id]! : 0
  ), 0);
  // Neither fingerprint includes paths, test names, expected values, times or other log text.
  const types = new Set(lines.slice(end).flatMap(line =>
    /^ *(AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error|TimeoutError):/.exec(line)?.[1] ?? [],
  ));
  const cause = digest([...types].sort().join(",") || "vitest-failure");
  return {
    sample: { input: { schemaVersion: 1, gate: "tests", blocks }, sizes },
    shape: digest(`vitest-3:${Math.ceil(successes / 8)}:${failures}:${cause}`),
    failure: cause,
    blocks: count,
    repeats: successes - 1,
    removableBytes,
    truncated: false,
  };
}

/** One allowlist for training, model examples, replay and live execution. */
export function safeBlocks(blocks: unknown): Block[] {
  const invalid = new Error("invalid_sample");
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > maxBlocks) throw invalid;
  return blocks.map((value: unknown, index): Block => {
    if (!value || typeof value !== "object" || Object.keys(value).length !== 3
      || !["id", "kind", "shape"].every(key => Object.hasOwn(value, key))) throw invalid;
    const { id, kind, shape } = value as Block;
    if (id !== index || typeof shape !== "string") throw invalid;
    switch (kind) {
      case "passed":
        if (!/^pass-[1-9]\d{0,3}$/.test(shape) || Number(shape.slice(5)) > maxBlocks) throw invalid;
        break;
      case "header":
        if (shape !== "run") throw invalid;
        break;
      case "failure":
      case "protected":
        if (shape !== kind) throw invalid;
        break;
      default: throw invalid;
    }
    return { id, kind, shape };
  });
}

function safeInput(sample: Sample): Sample["input"] {
  const { schemaVersion, gate, blocks } = sample.input;
  if (schemaVersion !== 1 || gate !== "tests" || !Array.isArray(sample.sizes) || sample.sizes.length !== blocks.length
    || sample.sizes.some(size => !Number.isSafeInteger(size) || size <= 0 || size > 512 * 1024)) {
    throw new Error("invalid_sample");
  }
  return { schemaVersion, gate, blocks: safeBlocks(blocks) };
}

function simpleSize(blocks: Block[], sizes: number[]): number {
  const seen = new Set<string>();
  let total = 0;
  for (const { id, kind, shape } of blocks) {
    if (kind === "passed") {
      if (seen.has(shape)) continue;
      seen.add(shape);
    }
    total += sizes[id]!;
  }
  return total;
}

/** Validate a total, ordered partition and index the length of each group by its first id. */
export function verify(value: unknown, blocks: Block[]): Map<number, number> {
  const invalid = new Error("invalid_partition");
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2
    || !Object.hasOwn(value, "keep") || !Object.hasOwn(value, "groups")) throw invalid;
  const { keep, groups } = value as { keep: unknown; groups: unknown };
  if (!Array.isArray(keep) || !Array.isArray(groups)) throw invalid;
  const lengths = new Map<number, number>();
  const seen = new Set<number>();
  const claim = (id: number, prev: number): void => {
    if (!Number.isSafeInteger(id) || id <= prev || id >= blocks.length || seen.has(id)) throw invalid;
    seen.add(id);
  };
  let prev = -1;
  for (const id of keep) {
    claim(id, prev);
    prev = id;
  }
  prev = -1;
  for (const group of groups) {
    if (!Array.isArray(group) || group.length < 2) throw invalid;
    for (const [index, id] of group.entries()) {
      claim(id, prev);
      if (blocks[id]!.kind !== "passed") throw new Error("protected_block");
      if (index && id !== prev + 1) throw invalid;
      prev = id;
    }
    lengths.set(group[0], group.length);
  }
  for (const { id, kind } of blocks) {
    if (!seen.has(id)) throw new Error(kind === "failure" ? "missing_failure" : "missing_block");
  }
  return lengths;
}

function render(lengths: Map<number, number>, sizes: number[], lines?: string[]): { bytes: number; text?: string } {
  const parts: string[] = [];
  let bytes = 0;
  for (let id = 0; id < sizes.length;) {
    const count = lengths.get(id);
    if (count) {
      const line = summaryLine(count);
      bytes += Buffer.byteLength(line);
      if (lines) parts.push(line);
    } else {
      bytes += sizes[id]!;
      if (lines) parts.push(lines[id]!);
    }
    id += count ?? 1;
  }
  return lines ? { bytes, text: parts.join("") } : { bytes };
}

// Only fixed reason codes cross the boundary. Never propagate executor output or exception text.
const reasons = new Set([
  "isolation_unavailable", "hash_mismatch", "input_limit", "output_limit", "timeout",
  "invalid_output", "invalid_sample", "invalid_partition", "protected_block", "missing_failure",
  "missing_block", "nondeterministic", "execution_failed",
]);

export async function evaluate(
  sample: Sample,
  candidate: Artifact,
  active: Artifact | undefined,
  execute: Execute,
  timeoutMs: number,
  text?: string,
): Promise<Comparison> {
  const start = performance.now();
  const elapsed = (): number => Math.ceil(performance.now() - start);
  const original = text !== undefined ? Buffer.byteLength(text)
    : Array.isArray(sample.sizes) ? sample.sizes.reduce((a, b) => a + (Number.isSafeInteger(b) ? b : 0), 0) : 0;
  const baseline = { original, bytes: original, simple: original, ...(text !== undefined ? { text } : {}) };
  try {
    const input = safeInput(sample);
    if (text !== undefined && JSON.stringify(analyze(text).sample) !== JSON.stringify({ input, sizes: sample.sizes })) {
      throw new Error("invalid_sample");
    }
    baseline.simple = simpleSize(input.blocks, sample.sizes);
    const measure = async ({ source, hash }: Artifact, lines?: string[]) => {
      if (digest(source) !== hash) throw new Error("hash_mismatch");
      const once = async () => {
        const remaining = timeoutMs - elapsed();
        if (!Number.isSafeInteger(remaining) || remaining <= 0) throw new Error("timeout");
        let timer: NodeJS.Timeout | undefined;
        try {
          // The executor also enforces its own process-tree timeout.
          const answer = await Promise.race([
            execute(source, hash, structuredClone(input), remaining),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("timeout")), remaining);
            }),
          ]);
          if (elapsed() > timeoutMs) throw new Error("timeout");
          return verify(answer, input.blocks);
        } finally {
          clearTimeout(timer);
        }
      };
      const first = await once();
      const second = await once();
      if (first.size !== second.size || [...first].some(([id, count]) => second.get(id) !== count)) {
        throw new Error("nondeterministic");
      }
      return render(first, sample.sizes, lines);
    };
    const result = await measure(candidate, text === undefined ? undefined : split(text));
    const comparison: Comparison = { ...baseline, critical: false, durationMs: elapsed() };
    if (active) {
      try {
        const reference = active.hash === candidate.hash && active.source === candidate.source ? result : await measure(active);
        comparison.active = Math.min(original, reference.bytes);
        comparison.durationMs = elapsed();
      } catch {
        // A broken reference cannot establish a win over the incumbent.
        return { ...comparison, active: original, reason: "active_unavailable", durationMs: elapsed() };
      }
    }
    if (result.bytes >= original) return { ...comparison, reason: "no_gain" };
    return { ...comparison, ...result };
  } catch (error) {
    const reason = error instanceof Error && reasons.has(error.message) ? error.message : "execution_failed";
    return { ...baseline, critical: true, reason, durationMs: elapsed() };
  }
}
