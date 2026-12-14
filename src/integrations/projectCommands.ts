import { resolve } from "node:path";
import { copyProjectFiles } from "./settings/diagnosticWorkspace.js";
import {
  loadExecutionIsolation, runIsolatedProjectCommand, withTemporaryDirectory,
} from "../utils/executorIsolation.js";

export async function withProjectSnapshot<T>(
  path: string, run: (cwd: string, execute: typeof runIsolatedProjectCommand) => Promise<T>,
  policy = loadExecutionIsolation(),
): Promise<T> {
  if (policy.mode !== "bubblewrap") throw new Error("Isolated project commands require Bubblewrap.");
  return withTemporaryDirectory("worker-gates-", async cwd => {
    await copyProjectFiles(resolve(path), cwd);
    return run(cwd, (command, options) => runIsolatedProjectCommand(command, options, policy));
  });
}
