import { parseArgs } from "node:util";
import { administer, inspect, status } from "./domain/harness/admin.js";
import { cycle } from "./domain/harness/cycle.js";
import { limits, storagePath } from "./domain/harness/settings.js";
import { FileStore } from "./integrations/harness/fileStore.js";

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: {
      project: { type: "string" }, version: { type: "string" }, report: { type: "string" },
      stage: { type: "string" }, set: { type: "string" }, reason: { type: "string" },
      operation: { type: "string" }, once: { type: "boolean" }, json: { type: "boolean" },
    },
  });
  const command = positionals[0];
  if (!values.project || !command || positionals.length !== 1) throw new Error("expected_command_and_project");
  const policy = limits();
  const store = new FileStore(storagePath(process.env), values.project, policy.maxBytes);
  if (command === "cycle") {
    if (!values.once) throw new Error("expected_once");
    const result = await cycle(store, policy);
    if (["registry_unavailable", "auth_unavailable", "isolation_unavailable", "uncertain"].includes(result)) {
      process.exitCode = 1;
    }
  } else if (command === "settle") {
    await store.exclusive(async () => store.update(r => administer(r, { command, ...values }, policy)));
  } else if (command !== "status" && command !== "inspect") {
    if (command === "approve" && store.stopped()) throw new Error("disabled");
    store.update(r => administer(r, { command, ...values }, policy));
  }
  const r = store.read();
  const data = command === "inspect" ? inspect(r, values.version ?? "", policy) : status(r, policy);
  console.log(JSON.stringify({ stopped: store.stopped(), ...data }, null, values.json ? 0 : 2));
}
main().catch(error => {
  const reason = error instanceof Error && /^[a-zA-Z_]+$/.test(error.message) ? error.message : "check_options_or_storage";
  console.error(JSON.stringify({ error: reason }));
  process.exitCode = 1;
});
