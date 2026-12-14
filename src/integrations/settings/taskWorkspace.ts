import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ManagedExecutionSnapshot } from "../../domain/settings/runtime.js";
import { copyDependencies } from "./diagnosticWorkspace.js";
import { ManagedWorkspace } from "./workspace.js";

// A task ID is untrusted text, never a path component. Use a deterministic UUIDv8.
function taskKey(taskId: string): string {
  if (!taskId.trim()) throw new Error("Missing managed task ID.");
  const hash = createHash("sha256").update(taskId).digest().subarray(0, 16);
  hash[6] = 0x80 | (hash[6]! & 0x0f);
  hash[8] = 0x80 | (hash[8]! & 0x3f);
  return [hash.subarray(0, 4), hash.subarray(4, 6), hash.subarray(6, 8), hash.subarray(8, 10), hash.subarray(10)]
    .map(part => part.toString("hex")).join("-");
}

async function directory(path: string, optional = false): Promise<boolean> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (!optional || error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!stat) return false;
  if (!stat.isDirectory() || await realpath(path) !== path) throw new Error("Unsafe managed workspace.");
  return true;
}

/** Caller holds the managed project lock. Resume and review use the original task checkout. */
export async function prepareManagedTaskWorkspace(
  root: string, snapshot: ManagedExecutionSnapshot, taskId: string,
  workspace: (path: string) => ManagedWorkspace = path => new ManagedWorkspace(path),
): Promise<string> {
  try {
    const { project, active, connection } = snapshot;
    const source = workspace(root).pathFor(project.id); // Validate the project UUID before joining paths.
    const key = taskKey(taskId);
    await directory(resolve(root));
    const parent = join(root, ".tasks-" + project.id);
    if (!await directory(parent, true)) await mkdir(parent, { mode: 0o700 });
    await directory(parent);
    const tasks = workspace(parent);
    const target = tasks.pathFor(key);
    const remote = {
      id: active.definition.gitlabProjectId, name: active.definition.name,
      defaultBranch: active.definition.baseBranch, cloneUrl: active.cloneUrl,
    };
    if (await directory(target, true)) {
      await directory(join(target, ".git"));
      await directory(join(target, "node_modules"), true);
      await tasks.prepare(key, remote, connection);
      return target;
    }

    await directory(source);
    await directory(join(source, "node_modules"), true);
    // Publish only a complete checkout. A failed clone or dependency copy must not
    // become the saved workspace on the next attempt.
    const staging = await mkdtemp(join(parent, ".prepare-"));
    try {
      const fresh = workspace(staging);
      await fresh.prepare(key, remote, connection);
      const clone = fresh.pathFor(key);
      await directory(clone);
      await directory(join(clone, ".git"));
      await directory(join(clone, "node_modules"), true);
      await copyDependencies(source, clone);
      await rename(clone, target);
      return target;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch {
    throw new Error("Не удалось подготовить отдельную копию задачи. Проверьте подключение, хранилище и зависимости проекта.");
  }
}
