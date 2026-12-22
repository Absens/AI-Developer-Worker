import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkIsolation, executeIsolated } from "../src/integrations/harness/executor.js";
import { withTemporaryDirectory } from "../src/utils/executorIsolation.js";

const run = (source: string, input: unknown = {}, timeoutMs = 3_000) =>
  executeIsolated(source, createHash("sha256").update(source).digest("hex"), input, timeoutMs);

// Explicit opt-in as with executorIsolation.test.ts. A broken sandbox on an
// opted-in host is a test failure, never a successful run with a fake executor.
describe.runIf(process.env.WORKER_TEST_BUBBLEWRAP === "1")("Linux harness (needs WORKER_TEST_BUBBLEWRAP=1)", () => {
  beforeEach(() => {
    vi.stubEnv("WORKER_EXECUTION_ISOLATION", "bubblewrap");
    vi.stubEnv("HARNESS_TEST_SECRET", "not-for-child");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("isolates a real file, environment, process creation and host loopback", async () => {
    await checkIsolation();
    await withTemporaryDirectory("harness-host-", async dir => {
      const file = join(dir, "host-only");
      await writeFile(file, "fake-secret");
      const server = createServer(socket => socket.end());
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing test listener");
        const result = await run(`
          import { readFileSync } from "node:fs";
          import { spawnSync } from "node:child_process";
          import { connect } from "node:net";
          const denied = await new Promise(resolve => {
            const socket = connect(${address.port}, "127.0.0.1");
            socket.on("connect", () => { socket.destroy(); resolve(false); });
            socket.on("error", () => resolve(true));
          });
          function blocked(attempt) {
            try { attempt(); return false; } catch { return true; }
          }
          export default () => ({
            denied,
            hidden: blocked(() => readFileSync(${JSON.stringify(file)})),
            anonymous: !process.env.HARNESS_TEST_SECRET && !process.env.CODEX_HOME,
            cannotSpawn: blocked(() => spawnSync("/node", ["--version"])),
          });
        `);
        expect(result).toEqual({ denied: true, hidden: true, anonymous: true, cannotSpawn: true });
      } finally {
        server.close();
      }
    });
  }, 10_000);

  it("depends on the exact artifact bytes for the same safe input", async () => {
    const input = {
      schemaVersion: 1, gate: "tests",
      blocks: ["header", "passed", "passed", "passed", "passed", "failure"].map((kind, id) =>
        ({ id, kind, shape: kind === "passed" ? "suite-A" : kind })),
    };
    const source = `export default ({blocks}) => {
      const ids = blocks.filter(b => b.kind === "passed").map(b => b.id);
      const keep = blocks.filter(b => b.kind !== "passed").map(b => b.id);
    `;
    const all = source + "return {keep, groups:[ids]}}";
    const pairs = source + "return {keep, groups:[ids.slice(0,2), ids.slice(2)]}}";
    expect(await run(all, input)).toEqual({ keep: [0, 5], groups: [[1, 2, 3, 4]] });
    expect(await run(pairs, input)).toEqual({ keep: [0, 5], groups: [[1, 2], [3, 4]] });
    await expect(executeIsolated(pairs, createHash("sha256").update(all).digest("hex"), input, 1000))
      .rejects.toThrow("hash_mismatch");
  });

  it("enforces the CPU ceiling independently of the wall clock and bounds the heap", async () => {
    await expect(run("export default () => { while (true) {} }", {}, 10_000)).rejects.toThrow("execution_failed");
    await expect(run('export default () => Buffer.alloc(512 * 1024 * 1024)')).rejects.toThrow("execution_failed");
  }, 15_000);

  it("kills a runaway invocation and rejects oversized and ambiguous output", async () => {
    await expect(run("export default () => { while (true) {} }", {}, 300)).rejects.toThrow("timeout");
    await expect(run('export default () => "x".repeat(80000)')).rejects.toThrow("output_limit");
    await expect(run('export default () => { console.log("{}"); return {}; }')).rejects.toThrow("invalid_output");
    await expect(run('export default () => { console.error("x".repeat(80000)); return {}; }'))
      .rejects.toThrow("output_limit");
    await expect(run(`import { writeFileSync } from "node:fs";
      export default () => { writeFileSync(1, '{"keep":[],"keep":[]}'); process.exit(0); }`))
      .rejects.toThrow("invalid_output");
    await expect(run("export default input => input.length", "a".repeat(250_000))).resolves.toBe(250_000);
  }, 12_000);
});
