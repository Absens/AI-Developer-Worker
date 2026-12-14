import { agentDefaults, updateAgents, type ManagedAgents } from "./agents.js";
import type { ProjectManagerApiDependencies } from "../../observability/taskTrackerHumanApi.js";
import { randomUUID } from "node:crypto";
import { TokenCipher } from "./tokenCipher.js";
import { diagnoseProject } from "./diagnostics.js";
import type { DiagnosticsRuntime, ProjectDiagnostics } from "./types.js";
import { object, revision, string, validateDefinition, validateOrigin } from "./validation.js";
import { SettingsError, type ManagedProject, type ProjectDefinition, type SettingsDocument, type SettingsGateway, type SettingsStore, type SettingsWorkspace } from "./types.js";

interface ManagedCatalogProject {
  id: string;
  name: string;
  repositoryName: string;
  repoPathKey: string;
  baseBranch: string;
  queue: string;
  tags: string[];
  repositoryPath?: string;
  gitlabHost?: string;
}

export type RepositoryDirectoryEntry = Pick<ManagedCatalogProject, "id" | "name" | "gitlabHost" | "repositoryPath">;

const repositoryLocation = (
  cloneUrl: string,
  origin: string | undefined,
): { repositoryPath: string; gitlabHost: string } | undefined => {
  let url: URL;
  try {
    url = new URL(cloneUrl);
  } catch {
    return undefined;
  }

  if (
    url.protocol !== "https:" || url.origin !== origin || url.username || url.password ||
    url.search || url.hash || !url.pathname.endsWith(".git")
  ) {
    return undefined;
  }

  const repositoryPath = url.pathname.slice(1, -4);
  const parts = repositoryPath.split("/");
  if (parts.length < 2 || parts.some(part => !part)) {
    return undefined;
  }
  return { repositoryPath, gitlabHost: url.host };
};

// A diagnostic holds a PostgreSQL session lock and needs other connections for reads.
const MAX_ACTIVE_DIAGNOSTICS = 3;

export class ManagedSettingsService {
  private activeDiagnostics = 0;

  constructor(
    readonly store: SettingsStore,
    private readonly cipher: TokenCipher,
    private readonly gateway: SettingsGateway,
    readonly workspace: SettingsWorkspace,
    private readonly allowedOrigins: string[],
    private readonly initialMemoryEnabled = false,
    private readonly diagnosticsRuntime?: DiagnosticsRuntime,
  ) {}

  projectManager?: ProjectManagerApiDependencies;
  agentStatus: "pending" | "ready" | "error" = "pending";
  appliedAgentRevision = 0;

  async saveAgents(input: Record<string, unknown>, expected: number, actor: string) {
    await this.store.change(revision(expected), actor, "agents_updated", data => updateAgents(data, input, this.cipher));
  }

  telegramToken(agents: ManagedAgents) {
    return agents.encryptedToken ? this.cipher.open(agents.encryptedToken, "telegram") : undefined;
  }

  async view() {
    const data = await this.store.read();
    return { revision: data.revision,
      agents: { ...agentDefaults, memoryEnabled: this.initialMemoryEnabled, ...data.agents?.options, botCredentialConfigured: Boolean(data.agents?.encryptedToken),
        status: this.appliedAgentRevision === (data.agents?.revision ?? 0) ? this.agentStatus : "pending" },
      connections: data.connections.map(c => ({ id: c.id, name: c.name, origin: c.origin, revision: c.revision, credentialConfigured: true })),
      projects: data.projects, workers: await this.store.workers(), allowedOrigins: this.allowedOrigins };
  }

  async addConnection(input: unknown, expected: number, actor: string): Promise<void> {
    revision(expected);
    const value = object(input);
    const name = string(value.name, "name", 120);
    const origin = validateOrigin(value.origin, this.allowedOrigins);
    const token = string(value.token, "token", 4096);
    await this.checkConnection(origin, token);
    const id = randomUUID(); const encryptedToken = this.cipher.seal(token, id);
    await this.store.change(expected, actor, "connection_created", data => {
      data.connections.push({ id, name, origin, encryptedToken, revision: 1 });
    });
  }

  async rotateConnection(id: string, newToken: unknown, expected: number, actor: string): Promise<void> {
    revision(expected);
    const token = string(newToken, "token", 4096);
    const document = await this.store.read();
    const connection = this.connection(document, id);
    await this.checkConnection(connection.origin, token);
    // A valid account token may still lack access to projects using this connection.
    try {
      for (const project of document.projects) {
        if (project.enabled && project.active?.definition.connectionId === id) {
          await this.gateway.project(connection.origin, token, project.active.definition.gitlabProjectId, project.active.definition.baseBranch);
        }
      }
    } catch { throw new SettingsError(502, "Новый токен не подтвердил доступ к действующим проектам. Прежний токен сохранён."); }
    await this.store.change(expected, actor, "connection_rotated", data => {
      const current = this.connection(data, id);
      current.encryptedToken = this.cipher.seal(token, id); current.revision++;
      for (const project of data.projects) {
        if (project.desired.connectionId === id && project.enabled) project.status = "pending";
      }
    });
  }

  async repositories(id: string, page = 1) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000) throw new SettingsError(400, "Некорректная страница.");
    const c = this.connection(await this.store.read(), id);
    try { return await this.gateway.repositories(c.origin, this.cipher.open(c.encryptedToken, c.id), page); }
    catch { throw new SettingsError(502, "Не удалось получить проекты GitLab. Проверьте подключение."); }
  }

  async saveProject(id: string | undefined, input: unknown, expected: number, actor: string): Promise<void> {
    revision(expected); const definition = validateDefinition(input);
    await this.store.change(expected, actor, id ? "project_updated" : "project_created", data => {
      this.connection(data, definition.connectionId);
      if (!id) {
        if (data.projects.some(p => p.desired.connectionId === definition.connectionId && p.desired.gitlabProjectId === definition.gitlabProjectId)) {
          throw new SettingsError(409, "Этот репозиторий уже зарегистрирован.");
        }
        data.projects.push({ id: randomUUID(), revision: 1, desired: definition, enabled: false, status: "draft" });
      } else {
        const project = this.project(data, id);
        if (project.desired.connectionId !== definition.connectionId || project.desired.gitlabProjectId !== definition.gitlabProjectId) {
          throw new SettingsError(400, "Нельзя сменить репозиторий существующего проекта. Создайте новый проект.");
        }
        this.updateProject(project, definition);
      }
    });
  }

  async saveTeam(id: string, input: Record<string, unknown>, expected: number, actor: string): Promise<void> {
    if (typeof input.teamModeEnabled !== "boolean" || !Array.isArray(input.agentProfiles) ||
        Object.keys(input).some(key => !["expectedRevision", "teamModeEnabled", "agentProfiles"].includes(key))) {
      throw new SettingsError(400, "Укажите командный режим и список профилей агентов.");
    }
    // Merge against the stored definition inside the revision check. The HTTP view
    // can contain redacted commands and must never be written back by this editor.
    await this.store.change(revision(expected), actor, "project_team_updated", data => {
      const project = this.project(data, id);
      this.updateProject(project, validateDefinition({
        ...project.desired, teamModeEnabled: input.teamModeEnabled, agentProfiles: input.agentProfiles,
      }));
    });
  }

  private updateProject(project: ManagedProject, definition: ProjectDefinition): void {
    project.desired = definition;
    project.revision++;
    project.status = project.enabled ? "pending" : "draft";
    delete project.lastError;
  }

  async setEnabled(id: string, enabled: boolean, expected: number, actor: string): Promise<void> {
    revision(expected);
    if (typeof enabled !== "boolean") throw new SettingsError(400, "enabled должен быть boolean.");
    await this.store.change(expected, actor, enabled ? "project_apply_requested" : "project_paused", data => {
      const project = this.project(data, id);
      project.enabled = enabled; project.status = enabled ? "pending" : "paused"; delete project.lastError;
    });
  }

  async diagnostics(id: string, mode: unknown, expected: number): Promise<ProjectDiagnostics> {
    revision(expected);
    if (mode !== "inspect" && mode !== "validate") throw new SettingsError(400, "Выберите режим диагностики.");
    if (this.activeDiagnostics >= MAX_ACTIVE_DIAGNOSTICS) {
      throw new SettingsError(409, "Уже идут три проверки проектов. Дождитесь завершения одной из них и повторите запрос.");
    }

    // The worker shares this lock. Settings editors can still advance the registry revision.
    const readCurrent = async () => {
      const data = await this.store.read();
      if (data.revision !== expected) throw new SettingsError(409, "Настройки изменились. Обновите страницу и повторите диагностику.");
      return data;
    };
    const run = async (): Promise<ProjectDiagnostics> => {
      const data = await readCurrent();
      const project = this.project(data, id);
      const report = await diagnoseProject({
        project, mode, gateway: this.gateway, workspace: this.workspace, runtime: this.diagnosticsRuntime,
        credentials: () => {
          const connection = this.connection(data, project.desired.connectionId);
          const origin = validateOrigin(connection.origin, this.allowedOrigins);
          return { origin, token: this.cipher.open(connection.encryptedToken, connection.id) };
        },
        beforeValidation: async () => { await readCurrent(); },
      });
      await readCurrent();
      return report;
    };
    this.activeDiagnostics++;
    try {
      const locked = await this.store.withProjectLock(id, run);
      if (!locked.acquired || !locked.result) {
        throw new SettingsError(409, "Проект занят исполнителем или проверкой. Повторите диагностику позже.");
      }
      return locked.result;
    } finally {
      this.activeDiagnostics--;
    }
  }

  /** Invoked at a worker boundary, never concurrently with execution of this checkout. */
  async applyPending(id: string, checkExecutor: (path: string) => Promise<void> = async () => {}): Promise<void> {
    const data = await this.store.read(); const project = this.project(data, id);
    if (!project.enabled || project.status !== "pending") return;
    const candidate = structuredClone(project);
    try {
      const connection = this.connection(data, candidate.desired.connectionId);
      const token = this.cipher.open(connection.encryptedToken, connection.id);
      const remote = await this.gateway.project(connection.origin, token, candidate.desired.gitlabProjectId, candidate.desired.baseBranch);
      await this.workspace.prepare(id, remote, { origin: connection.origin, token });
      await checkExecutor(this.workspace.pathFor(id));
      await this.store.change(undefined, "worker", "project_applied", current => {
        const target = this.project(current, id);
        if (target.revision !== candidate.revision || !target.enabled || this.connection(current, connection.id).revision !== connection.revision) {
          throw new SettingsError(409, "Настройки изменились во время проверки.");
        }
        target.active = { revision: candidate.revision, definition: candidate.desired, cloneUrl: remote.cloneUrl };
        target.status = "ready"; delete target.lastError;
      });
    } catch (error) {
      if (error instanceof SettingsError && error.status === 409) return;
      await this.store.change(undefined, "worker", "project_apply_failed", current => {
        const target = this.project(current, id);
        if (target.revision !== candidate.revision || !target.enabled) return;
        target.status = "error";
        target.lastError = "Не удалось подготовить проект или проверить Codex. Проверьте доступ, ветку, checkout и авторизацию исполнителя. Предыдущая действующая версия сохранена.";
      });
    }
  }

  async catalog(): Promise<ManagedCatalogProject[]> {
    const { connections, projects } = await this.store.read();
    const origins = new Map(connections.map(connection => [connection.id, connection.origin]));
    return projects.flatMap(({ id, desired, active, enabled }) => {
      if (!enabled || !active) {
        return [];
      }
      return [{
        id,
        name: desired.name,
        repositoryName: id,
        repoPathKey: id,
        baseBranch: active.definition.baseBranch,
        queue: "MANAGED",
        tags: ["ai_dev"],
        ...repositoryLocation(active.cloneUrl, origins.get(active.definition.connectionId)),
      }];
    });
  }

  async repositoryDirectory(): Promise<RepositoryDirectoryEntry[]> {
    const { connections, projects } = await this.store.read();
    const origins = new Map(connections.map(({ id, origin }) => [id, origin]));
    return projects.map(({ id, desired, active }) => ({
      id,
      name: desired.name,
      ...(active ? repositoryLocation(active.cloneUrl, origins.get(active.definition.connectionId)) : undefined),
    }));
  }

  /** Server-only runtime snapshot. Never pass this object to json(). */
  async executionSnapshot(id: string) {
    const data = await this.store.read(); const project = this.project(data, id);
    if (!project.enabled || !project.active) return undefined;
    const connection = this.connection(data, project.active.definition.connectionId);
    return { project: structuredClone(project), active: structuredClone(project.active),
      independentReviewerEnabled: data.agents?.options.independentReviewerEnabled ?? false,
      connection: { id: connection.id, origin: connection.origin, revision: connection.revision,
        token: this.cipher.open(connection.encryptedToken, connection.id) } };
  }

  private async checkConnection(origin: string, token: string): Promise<void> {
    try { await this.gateway.checkConnection(origin, token); }
    catch { throw new SettingsError(400, "Не удалось проверить подключение GitLab. Проверьте адрес и токен."); }
  }
  private connection(data: SettingsDocument, id: string) {
    const value = data.connections.find(c => c.id === id);
    if (!value) throw new SettingsError(404, "Подключение не найдено.");
    return value;
  }
  private project(data: SettingsDocument, id: string): ManagedProject {
    const value = data.projects.find(p => p.id === id);
    if (!value) throw new SettingsError(404, "Проект не найден.");
    return value;
  }
}
