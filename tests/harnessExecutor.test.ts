import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkIsolation, executeIsolated } from "../src/integrations/harness/executor.js";

const source = "export default x => x";
const hash = createHash("sha256").update(source).digest("hex");

describe("Harness execution policy", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["process", undefined, "unknown"])("fails closed in %s mode", async mode => {
    vi.stubEnv("WORKER_EXECUTION_ISOLATION", mode);
    await expect(checkIsolation()).rejects.toThrow("isolation_unavailable");
    await expect(executeIsolated(source, hash, {}, 200)).rejects.toThrow("isolation_unavailable");
  });

  it("rejects corrupted bytes, excessive input and unbounded time before starting a process", async () => {
    vi.stubEnv("WORKER_EXECUTION_ISOLATION", "bubblewrap");
    await expect(executeIsolated(source + " ", hash, {}, 100)).rejects.toThrow("hash_mismatch");
    await expect(executeIsolated(source, hash, "x".repeat(256 * 1024), 100)).rejects.toThrow("input_limit");
    await expect(executeIsolated(source, hash, {}, NaN)).rejects.toThrow("input_limit");
  });
});
