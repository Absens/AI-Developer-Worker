import { spawnSync } from "node:child_process";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { digest } from "../../domain/harness/settings.js";
import { empty, type Registry, type Store } from "../../domain/harness/registry.js";

const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT";
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;

// One local Linux node. flock(2) belongs to the open file description shared with
// fd 3 in the child. Closing our descriptor (including on crash) releases it.
export class FileStore implements Store {
  private readonly path: string;

  constructor(private readonly root: string, readonly project: string, private readonly maxBytes: number) {
    if (!/^[\w.:-][\w.:/#-]{0,255}$/.test(project)) throw new Error("invalid_project");
    this.path = join(root, digest(project));
    this.checkRoot();
  }

  private checkRoot(): void {
    const info = lstatSync(this.root);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077 ||
        realpathSync(this.root) !== this.root || process.platform !== "linux") throw new Error("unsafe_storage");
  }

  stopped(): boolean {
    try { lstatSync(join(this.root, "STOP")); return true; }
    catch (error) { return !missing(error); }
  }

  private open(path: string, mode: number): number {
    this.checkRoot();
    const fd = openSync(path, mode | flags, 0o600);
    const info = fstatSync(fd);
    if (info.uid !== process.getuid?.() || !info.isFile() || info.nlink !== 1 || info.mode & 0o077 ||
        info.size > this.maxBytes) {
      closeSync(fd);
      throw new Error("unsafe_registry");
    }
    return fd;
  }

  private lock(name: string): number {
    const fd = this.open(this.path + name, constants.O_RDWR | constants.O_CREAT);
    const lock = spawnSync("/usr/bin/flock", ["-w", name === ".cycle" ? "0" : "0.15", "3"], {
      cwd: "/", env: {}, stdio: ["ignore", "ignore", "ignore", fd], timeout: 500,
    });
    if (lock.status === 0) return fd;
    closeSync(fd);
    throw new Error("registry_busy");
  }

  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    const fd = this.lock(".cycle");
    try { return await run(); } finally { closeSync(fd); }
  }

  read(): Registry {
    let fd;
    try { fd = this.open(this.path + ".json", constants.O_RDONLY); }
    catch (error) {
      if (missing(error)) return empty(this.project);
      throw error;
    }
    try {
      const data: Registry = JSON.parse(readFileSync(fd, "utf8"));
      if (data.schema !== 1 || data.project !== this.project ||
        !["disabled", "observe", "experiment", "managed-use"].includes(data.mode) ||
        !Array.isArray(data.decisions) || !Array.isArray(data.operations) ||
        !Array.isArray(data.versions) || !Array.isArray(data.observations)) throw new Error("invalid_registry");
      return data;
    } finally { closeSync(fd); }
  }

  update<T>(change: (data: Registry) => T): T {
    const lock = this.lock(".lock");
    try {
      const data = this.read();
      const result = change(data);
      const raw = JSON.stringify(data);
      if (Buffer.byteLength(raw) > this.maxBytes) throw new Error("storage_limit");
      const temp = this.path + ".next";
      try { unlinkSync(temp); } catch (error) { if (!missing(error)) throw error; }
      const fd = this.open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
      try { writeFileSync(fd, raw); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, this.path + ".json");
      const dir = openSync(this.root, flags | constants.O_DIRECTORY);
      try { fsyncSync(dir); } finally { closeSync(dir); }
      return result;
    } finally { closeSync(lock); }
  }
}
