import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { administer, inspect, status, type Action } from "../src/domain/harness/admin.js";
import { cycle } from "../src/domain/harness/cycle.js";
import { assignment } from "../src/domain/harness/observations.js";
import { FileStore } from "../src/integrations/harness/fileStore.js";
import { checkIsolation, executeIsolated } from "../src/integrations/harness/executor.js";
import { bad, fakeExecute, fixture, pairs, regression, repair, testLimits } from "../tests/harnessFixture.js";

const project = "demo";
const real = process.argv.includes("--real");
const linux = process.argv.includes("--linux");
const execute = linux ? executeIsolated : fakeExecute;
const log = (event: string, data: unknown) => console.log(JSON.stringify({ event, data }));

async function demo(root: string, restart: boolean) {
  const store = new FileStore(root, project, testLimits.maxBytes);
  const admin = (action: Action) => store.update(r => administer(r, action, testLimits));
  const run = (source: string) => cycle(store, testLimits, {
    ...fixture(source), execute, checkExecutor: linux ? checkIsolation : async () => {},
  });
  const task = (id: string, count: number) => repair(store, id, count, { execute });
  if (!restart) {
    log("adapters", { generator: real ? "Codex CLI" : "fixture CodexRunner",
      executor: real || linux ? "Linux Bubblewrap" : "TEST DOUBLE", data: "synthetic" });
    assert.deepEqual(await task("off", 32), await repair(undefined, "off", 32));
    admin({ command: "mode", set: "observe" });
    for (const n of [16, 32, 48]) await task("observe-" + n, n);
    log("opportunity", status(store.read(), testLimits).opportunities);
    admin({ command: "mode", set: "experiment" });
    if (real) {
      const result = await cycle(store, testLimits);
      const { operations, versions } = status(store.read(), testLimits);
      log("real", { result, operations, versions });
      if (result !== "shadow" && result !== "no_change") process.exitCode = 1;
      return;
    }
    assert.equal(await run(bad), "rejected");
    log("rejected", status(store.read(), testLimits).versions[0]);
    await task("fresh", 64);
    assert.equal(await run(regression), "shadow");
    for (const count of [20, 33]) {
      const { diagnostic, prompt } = await task("shadow-" + count, count);
      assert(prompt.includes(diagnostic));
    }
    assert.equal(await run(regression), "pending_approval");
    const version = store.read().versions.at(-1)!;
    log("shadow", version.shadow);
    const approve = (stage: string) => admin({ command: "approve", version: version.id,
      stage, report: inspect(store.read(), version.id, testLimits).report });
    approve("canary");
    admin({ command: "mode", set: "managed-use" });
    for (const probe of [true, false]) {
      let i = 0;
      while ((assignment(project, "trial-" + i, version.id) < version.criteria.trialPercent) !== probe) i++;
      const { diagnostic, prompt } = await task("trial-" + i, 30);
      assert.equal(prompt.includes(diagnostic), !probe);
    }
    approve("active");
    log("before_restart", { hash: version.hash, pid: process.pid, budget: status(store.read(), testLimits).budget });
    return;
  }
  const paid = store.read().operations.length;
  const before = await repair(undefined, "new", 32);
  const after = await task("new", 32);
  assert(!after.prompt.includes(after.diagnostic));
  assert(after.prompt.includes("expected 1 to be 0") && after.prompt.includes("TypeError: missing cart"));
  assert.equal(after.calls, 1);
  const row = store.read().observations.at(-1)!;
  const hash = store.read().versions.find(v => v.id === row.applied)!.hash;
  log("after_restart", { hash, pid: process.pid, original: row.original, sent: row.sent,
    generatorCalls: store.read().operations.length - paid,
    before: before.prompt.split("\n").filter(l => l.includes("✓")).slice(0, 2),
    after: after.prompt.split("\n").filter(l => /Vitest:| FAIL |Error:/.test(l)) });
  const unknown = await repair(store, "future", 32, { log: "New reporter format", execute });
  assert(unknown.prompt.includes(unknown.diagnostic));
  log("format", store.read().observations.at(-1)?.reason);
  const broken = await task("regression", 13);
  assert(broken.prompt.includes(broken.diagnostic));
  const old = store.read().versions.at(-1)!;
  assert.equal(old.state, "suspended");
  log("rollback", { state: old.state, reason: old.reason, applied: store.read().observations.at(-1)?.applied });
  await task("more-evidence", 88);
  assert.equal(await run(pairs), "shadow");
  const child = store.read().versions.at(-1)!;
  assert.equal(child.parent, old.id);
  log("child", { state: child.state, parent: child.parent, hash: child.hash });
  admin({ command: "disable" });
  assert.deepEqual(await task("disabled", 32), await repair(undefined, "disabled", 32));
  log("disabled", status(store.read(), testLimits).budget);
}

if (real) {
  const root = mkdtempSync(join(tmpdir(), "harness-real-"));
  try { await demo(root, false); } finally { rmSync(root, { recursive: true, force: true }); }
} else if (process.env.DEMO_TEMPORARY_ROOT && process.argv.includes("--child")) {
  await demo(process.env.DEMO_TEMPORARY_ROOT, process.argv.includes("--restart"));
} else {
  const root = mkdtempSync(join(tmpdir(), "harness-demo-"));
  try {
    for (const phase of ["--first", "--restart"]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--child",
        phase, ...(linux ? ["--linux"] : [])], { stdio: "inherit", env: {
        DEMO_TEMPORARY_ROOT: root, WORKER_EXECUTION_ISOLATION: linux ? "bubblewrap" : "process",
      } });
      if (result.status !== 0) { process.exitCode = 1; break; }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
