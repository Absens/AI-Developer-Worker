import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManagedExecutionSnapshot } from "../src/domain/settings/runtime.js";
import { prepareManagedTaskWorkspace } from "../src/integrations/settings/taskWorkspace.js";
import { ManagedWorkspace } from "../src/integrations/settings/workspace.js";
import type { CommandOptions } from "../src/utils/shell.js";

const temporary: string[] = [];
afterEach(async () => {
  for (const root of temporary.splice(0)) await rm(root, { force: true, recursive: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "managed-task-"));
  temporary.push(root);
  const projectId = randomUUID();
  const source = join(root, projectId);
  const parent = join(root, ".tasks-" + projectId);
  const origin = "https://gitlab.example.test";
  const cloneUrl = origin + "/team/project.git";
  const definition = {
    name: "Example", baseBranch: "main", gitlabProjectId: "42", connectionId: "connection",
    testCommand: "npm test", lintCommand: "npm run lint", maxFixAttempts: 1, timeoutSeconds: 30,
  };
  const active = { revision: 1, definition, cloneUrl };
  const snapshot: ManagedExecutionSnapshot = {
    project: { id: projectId, enabled: true, active, status: "ready", revision: 1, desired: definition },
    active, independentReviewerEnabled: false,
    connection: { id: "connection", revision: 1, origin, token: "private-token" },
  };
  await mkdir(join(source, ".git"), { recursive: true });
  const git = vi.fn(async ({ command, args }: CommandOptions) => {
    if (command !== "git") throw new Error("Unexpected process");
    if (args.includes("clone")) await mkdir(join(args.at(-1)!, ".git"), { recursive: true });
    return { exitCode: 0, stdout: args.includes("get-url") ? cloneUrl : "", stderr: "" };
  });
  const prepare = (id = "task_123") =>
    prepareManagedTaskWorkspace(root, snapshot, id, path => new ManagedWorkspace(path, git));
  return { root, parent, source, git, snapshot, prepare };
}

describe.skipIf(process.platform !== "linux")("isolated managed task checkout", () => {
  it("uses a stable UUID under the project and keeps modified files and dependencies on resume", async () => {
    const f = await fixture();
    const modules = join(f.source, "node_modules");
    await mkdir(modules);
    await writeFile(join(modules, "package.js"), "installed");
    await writeFile(join(modules, ".npmrc"), "credential");
    await writeFile(join(f.source, "workspace-only"), "private");
    const id = "../../untrusted/task_name";
    const first = await f.prepare(id);
    expect(dirname(first)).toBe(f.parent);
    expect(basename(first)).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(await readdir(first)).not.toContain("workspace-only");
    expect(await readdir(join(first, "node_modules"))).toEqual(["package.js"]);
    const dependency = join(first, "node_modules", "package.js");
    expect(await readFile(dependency, "utf8")).toBe("installed");
    await writeFile(dependency, "task copy");
    expect(await readFile(join(modules, "package.js"), "utf8")).toBe("installed");
    await writeFile(join(first, "in-progress"), "local change");
    f.snapshot.connection.token = "rotated-token";
    expect(await f.prepare(id)).toBe(first);
    expect(await readFile(join(first, "in-progress"), "utf8")).toBe("local change");
    expect(await readFile(dependency, "utf8")).toBe("task copy");
    const calls = f.git.mock.calls.map(([options]) => options.args);
    expect(calls.filter(args => args.includes("clone"))).toHaveLength(1);
    expect(calls.flat()).toContain(f.snapshot.active.cloneUrl);
    expect(calls.flat()).not.toContain("reset");
    expect(JSON.stringify(calls)).not.toMatch(/private-token|rotated-token/);
    const other = await f.prepare("task_456");
    expect(other).not.toBe(first);
    expect(await readFile(join(other, "node_modules", "package.js"), "utf8")).toBe("installed");
    expect(await readdir(other)).not.toContain("in-progress");
  });

  it("leaves a task checkout intact if its origin changes", async () => {
    const f = await fixture();
    const path = await f.prepare();
    await writeFile(join(path, "important"), "preserve");
    f.git.mockResolvedValueOnce({ exitCode: 0, stdout: "https://wrong.test/team/repo.git", stderr: "" });
    await expect(f.prepare()).rejects.toThrow("Не удалось подготовить");
    expect(await readFile(join(path, "important"), "utf8")).toBe("preserve");
  });

  it("discards incomplete clones before retry without exposing adapter errors", async () => {
    const f = await fixture();
    f.git.mockImplementationOnce(async ({ args }) => {
      await mkdir(join(args.at(-1)!, ".git"), { recursive: true });
      throw new Error(f.root + " private-token");
    });
    await expect(f.prepare()).rejects.toThrow(/^Не удалось подготовить отдельную копию задачи\. Проверьте подключение, хранилище и зависимости проекта\.$/);
    expect(await readdir(f.parent)).toEqual([]);
    const path = await f.prepare();
    expect(await readdir(f.parent)).toEqual([basename(path)]);
  });

  it.each(["source", "modules", "parent", "checkout", "git", "installed"])("rejects a symlink at %s without spawning git", async location => {
    const f = await fixture();
    const existing = ["checkout", "git", "installed"].includes(location) ? await f.prepare() : f.source;
    const target = {
      source: f.source, modules: join(f.source, "node_modules"), parent: f.parent,
      checkout: existing, git: join(existing, ".git"), installed: join(existing, "node_modules"),
    }[location]!;
    if (["source", "checkout", "git"].includes(location)) await rename(target, join(f.root, "saved"));
    await symlink(f.root, target);
    f.git.mockClear();
    await expect(f.prepare()).rejects.toThrow();
    expect(f.git).not.toHaveBeenCalled();
  });

  it("rejects malformed project IDs before making a directory", async () => {
    const f = await fixture();
    f.snapshot.project.id = "../other";
    await expect(f.prepare()).rejects.toThrow();
    expect(await readdir(f.root)).toEqual([basename(f.source)]);
    expect(f.git).not.toHaveBeenCalled();
  });
});
