import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDependencies, copyProjectFiles, withDiagnosticWorkspace, withGitTreeWorkspace } from "../src/integrations/settings/diagnosticWorkspace.js";

const execute = promisify(execFile);
const branch = "release/v1.0";

describe.skipIf(process.platform !== "linux")("Diagnostic workspace", () => {
  let root: string;
  let source: string;
  beforeEach(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), "diagnostic-test-"));
    source = join(root, "checkout");
    await mkdir(source);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { force: true, recursive: true });
  });
  const git = (...args: string[]) => execute("git", args, {
    cwd: source, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  async function project(format = "sha1") {
    await git("init", "--template=", "--object-format=" + format, "-b", "main");
    await mkdir(join(source, "src"));
    await writeFile(join(source, "src/файл с пробелами.js"), "base");
    await writeFile(join(source, "binary"), Buffer.from([255, 0, 10, 124, 32, 0]));
    await writeFile(join(source, "empty"), "");
    await writeFile(join(source, "script"), "base", { mode: 0o755 });
    await writeFile(join(source, ".gitattributes"), "script filter=leak export-ignore\n");
    for (const name of [".env", "src/.ENV.local", ".npmrc", "auth.json", "src/id_rsa", "key.pem"]) {
      await writeFile(join(source, name), "hidden");
    }
    await symlink("../.env", join(source, "src/link"));
    await git("add", "-f", ".");
    await git("-c", "user.name=Tests", "-c", "user.email=tests@example.test", "commit", "-m", "base");
    await git("update-ref", "refs/remotes/origin/" + branch, "HEAD");
    await writeFile(join(source, "script"), "local");
    await git("add", "script");
    await git("-c", "user.name=Tests", "-c", "user.email=tests@example.test", "commit", "-m", "local");
    await writeFile(join(source, "src/файл с пробелами.js"), "edited");
    await writeFile(join(source, "new.js"), "untracked");
  }

  async function dependencies() {
    const modules = join(source, "node_modules");
    await mkdir(join(modules, ".bin"), { recursive: true });
    await mkdir(join(modules, "pkg"));
    await writeFile(join(modules, "pkg/bin.js"), "installed", { mode: 0o755 });
    await writeFile(join(modules, "pkg/.npmrc"), "hidden");
    await link(join(modules, "pkg/.npmrc"), join(modules, "alias.js"));
    await symlink("../pkg/bin.js", join(modules, ".bin/tool"));
    await symlink("../pkg/.npmrc", join(modules, ".bin/secret"));
    await symlink("/etc/passwd", join(modules, ".bin/absolute"));
    await symlink("../../script", join(modules, ".bin/escaped"));
    await symlink("..", join(modules, "loop"));
    await symlink(join(root, "elsewhere"), join(modules, "outside"));
    return modules;
  }

  it.each([false, true])("exports raw local origin blobs, not HEAD, checkout, filters or hooks (packed = %s)", async packed => {
    await project();
    if (packed) {
      await git("pack-refs", "--all");
      await git("repack", "-ad");
    }
    const marker = join(root, "unexpected");
    await git("config", "filter.leak.smudge", "touch " + marker);
    await git("config", "core.hooksPath", root);
    await writeFile(join(root, "post-checkout"), "#!/bin/sh\ntouch " + marker + "\n", { mode: 0o755 });
    const index = await readFile(join(source, ".git/index"));
    const modules = await dependencies();
    const result = await withDiagnosticWorkspace(source, branch, async path => {
      expect(await readFile(join(path, "script"), "utf8")).toBe("base");
      expect((await lstat(join(path, "script"))).mode & 0o111).not.toBe(0);
      expect(await readFile(join(path, "src/файл с пробелами.js"), "utf8")).toBe("base");
      expect(await readFile(join(path, "binary"))).toEqual(Buffer.from([255, 0, 10, 124, 32, 0]));
      expect(await readFile(join(path, "empty"), "utf8")).toBe("");
      expect(await readdir(dirname(path))).toEqual(["project"]);
      expect((await readdir(path)).sort()).toEqual([".gitattributes", "binary", "empty", "node_modules", "script", "src"]);
      expect(await readdir(join(path, "src"))).toEqual(["файл с пробелами.js"]);
      const copied = join(path, "node_modules");
      expect((await readdir(copied)).sort()).toEqual([".bin", "pkg"]);
      expect(await readdir(join(copied, ".bin"))).toEqual(["tool"]);
      expect(await readlink(join(copied, ".bin/tool"))).toBe("../pkg/bin.js");
      expect(await readdir(join(copied, "pkg"))).toEqual(["bin.js"]);
      expect((await lstat(join(copied, "pkg/bin.js"))).nlink).toBe(1);
      await writeFile(join(copied, ".bin/tool"), "changed");
      return path;
    });
    expect(existsSync(dirname(result))).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(await readFile(join(source, ".git/index"))).toEqual(index);
    expect(await readFile(join(source, "script"), "utf8")).toBe("local");
    expect(await readFile(join(modules, "pkg/bin.js"), "utf8")).toBe("installed");
  });

  it("resolves packed SHA-256 references without using checkout configuration", async () => {
    await project("sha256");
    await git("pack-refs", "--all");
    await writeFile(join(source, ".git/config"), "invalid-and-not-used");
    const text = await withDiagnosticWorkspace(source, branch, path => readFile(join(path, "script"), "utf8"));
    expect(text).toBe("base");
  });

  it("does not fetch or fall back to local branches, ref expressions or missing objects", async () => {
    await project();
    const run = vi.fn();
    const marker = join(root, "unexpected");
    await git("config", "remote.origin.promisor", "true");
    await git("config", "remote.origin.url", "ext::touch " + marker);
    await git("config", "protocol.ext.allow", "always");
    for (const name of ["main", "HEAD", "-c", "x..y", "x/.git", "x.lock/y", "x//y", branch + "~1", branch + "^{commit}", "a\nb"]) {
      await expect(withDiagnosticWorkspace(source, name, run)).rejects.toThrow();
    }
    const oid = (await git("rev-parse", "refs/remotes/origin/" + branch + ":script")).stdout.trim();
    const object = join(source, ".git/objects", oid.slice(0, 2), oid.slice(2));
    await rename(object, join(root, "missing-object"));
    await expect(withDiagnosticWorkspace(source, branch, run)).rejects.toThrow();
    expect(existsSync(marker)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("removes staging after a failed callback, even when it leaves symlinks", async () => {
    await project();
    let staging = "";
    await expect(withDiagnosticWorkspace(source, branch, async path => {
      staging = dirname(path);
      await symlink(source, join(path, "external"));
      throw new Error("failed check");
    })).rejects.toThrow("failed check");
    expect(staging).toBeTruthy();
    expect(existsSync(staging)).toBe(false);
    expect(existsSync(source)).toBe(true);
  });

  it("rejects a redirected checkout, ref, object database or root dependencies", async () => {
    await project();
    await dependencies();
    const run = vi.fn();
    const alias = join(root, "alias");
    await symlink(source, alias);
    await expect(withDiagnosticWorkspace(alias, branch, run)).rejects.toThrow();
    for (const item of [".git", ".git/refs/remotes/origin", ".git/objects", "node_modules"]) {
      const file = join(source, item);
      const backup = join(root, "backup");
      await rename(file, backup);
      await symlink(backup, file);
      await expect(withDiagnosticWorkspace(source, branch, run)).rejects.toThrow();
      await rm(file);
      await rename(backup, file);
    }
    await writeFile(join(source, ".git/objects/info/alternates"), root);
    await expect(withDiagnosticWorkspace(source, branch, run)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it("copies the live tree including changes or just dependencies into a fresh clone", async () => {
    await project();
    await dependencies();
    const dest = join(root, "sandbox");
    await mkdir(dest);
    await copyProjectFiles(source, dest);
    expect(await readFile(join(dest, "new.js"), "utf8")).toBe("untracked");
    expect(await readFile(join(dest, "src/файл с пробелами.js"), "utf8")).toBe("edited");
    expect(await readFile(join(dest, "node_modules/.bin/tool"), "utf8")).toBe("installed");
    expect(await readdir(join(dest, "src"))).toEqual(["файл с пробелами.js"]);
    for (const item of [".git", ".env", ".npmrc", "auth.json", "key.pem"]) {
      expect(existsSync(join(dest, item))).toBe(false);
    }
    await expect(copyProjectFiles(source, dest)).rejects.toThrow();
    await expect(copyProjectFiles(source, join(source, "inside"))).rejects.toThrow();
    const clone = join(root, "clone");
    await mkdir(clone);
    await writeFile(join(clone, "other"), "existing clone");
    await copyDependencies(source, clone);
    expect((await readdir(clone)).sort()).toEqual(["node_modules", "other"]);
    expect(await readFile(join(clone, "node_modules/.bin/tool"), "utf8")).toBe("installed");
    await expect(copyDependencies(source, clone)).rejects.toThrow();
  });

  it("runs nested package tools from the Git snapshot and a fresh task clone without root dependencies", async () => {
    await project();
    const app = "apps/web";
    const modules = join(source, app, "node_modules");
    await mkdir(join(modules, ".bin"), { recursive: true });
    await writeFile(join(source, app, "package.json"), "{}");
    await git("add", "apps/web/package.json");
    const tree = (await git("write-tree")).stdout.trim();
    await writeFile(join(modules, "cli"), "#!/bin/sh\necho installed\n", { mode: 0o755 });
    // npm installs esbuild's executable under both the CLI and platform package.
    await mkdir(join(modules, "platform"));
    await link(join(modules, "cli"), join(modules, "platform/cli"));
    await link(join(modules, "cli"), join(modules, "platform/other-name"));
    await symlink("../cli", join(modules, ".bin/ng"));
    await writeFile(join(modules, ".npmrc"), "private");
    await writeFile(join(source, app, "local-only"), "untracked");
    await link(join(modules, ".npmrc"), join(modules, "alias"));
    await link(join(source, app, "local-only"), join(modules, "outside"));
    await mkdir(join(source, "src/node_modules"));
    await writeFile(join(source, "src/package.json"), "{}"); // absent from the candidate
    const check = async (target: string) => {
      const web = join(target, app);
      expect((await execute("./node_modules/.bin/ng", [], { cwd: web })).stdout.trim()).toBe("installed");
      expect((await readdir(join(web, "node_modules"))).sort()).toEqual([".bin", "cli", "platform"]);
      expect((await lstat(join(web, "node_modules/cli"))).nlink).toBe(1);
      expect(existsSync(join(web, "local-only"))).toBe(false);
      expect(existsSync(join(target, "src/node_modules"))).toBe(false);
      await writeFile(join(web, "node_modules/cli"), "modified");
      expect(await readFile(join(web, "node_modules/platform/cli"), "utf8")).toContain("installed");
    };
    await withGitTreeWorkspace(source, tree, check);
    const clone = join(root, "clone");
    await mkdir(join(clone, app), { recursive: true });
    await writeFile(join(clone, app, "package.json"), "{}");
    await copyDependencies(source, clone);
    await check(clone);
    expect(await readFile(join(modules, "cli"), "utf8")).toContain("installed");
  });

  it.each(["apps", "apps/web", "apps/web/node_modules"])("rejects redirected nested dependencies at %s", async path => {
    await project();
    await mkdir(join(source, "apps/web/node_modules"), { recursive: true });
    await writeFile(join(source, "apps/web/package.json"), "{}");
    await git("add", "apps/web/package.json");
    const tree = (await git("write-tree")).stdout.trim();
    const backup = join(root, "external");
    await rename(join(source, path), backup);
    await symlink(backup, join(source, path));
    const run = vi.fn();
    await expect(withGitTreeWorkspace(source, tree, run)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it("bounds sparse dependencies and removes incomplete diagnostics", async () => {
    await project();
    const modules = await dependencies();
    const temp = join(root, "temporary");
    await mkdir(temp);
    vi.stubEnv("TMPDIR", temp);
    await truncate(join(modules, "pkg/bin.js"), 257 * 1024 * 1024);
    await expect(withDiagnosticWorkspace(source, branch, vi.fn())).rejects.toThrow();
    expect(await readdir(temp)).toEqual([]);
  });
});
