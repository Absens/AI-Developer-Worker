import { join } from "node:path";
import type { TelegramAssistantController } from "./app.js";
import { parseMemoryConfig } from "./config.js";
import { telegramConfig } from "./domain/settings/agents.js";
import type { ManagedSettingsService } from "./domain/settings/service.js";
import type { ActiveProject } from "./domain/settings/types.js";
import type { GlobalWorkerConfig, RepositoryProfile } from "./models/types.js";
import type { ProjectManagerApiDependencies } from "./observability/taskTrackerHumanApi.js";

interface Dependencies {
  settings: ManagedSettingsService;
  root: string;
  fleet: GlobalWorkerConfig;
  profiles: RepositoryProfile[];
  profile(id: string, active: ActiveProject): RepositoryProfile;
  manager(config: GlobalWorkerConfig): ProjectManagerApiDependencies | undefined;
  telegram(config: GlobalWorkerConfig): TelegramAssistantController;
  warn(): void;
}

export class ManagedAgentsController {
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private current?: TelegramAssistantController;
  private signature?: string;
  fleet: GlobalWorkerConfig;

  constructor(private readonly deps: Dependencies) {
    this.fleet = deps.fleet;
  }

  async start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refresh(), 5000);
    this.timer.unref();
    await this.refresh();
  }

  refresh() {
    return this.pending ??= this.apply().catch(() => {
      this.deps.settings.agentStatus = "error";
      this.deps.warn();
    }).finally(() => { this.pending = undefined; });
  }

  private async apply() {
    const { settings, profiles, fleet, root, profile, manager, telegram } = this.deps;
    const { agents, projects } = await settings.store.read();
    const active = projects.flatMap(p => p.enabled && p.active ? [profile(p.id, p.active)] : []);
    const signature = JSON.stringify([agents?.revision, projects.filter(p => p.enabled && p.active).map(p => [p.id, p.active?.revision])]);
    if (signature === this.signature) {
      settings.agentStatus = "ready";
      return;
    }
    settings.agentStatus = "pending";
    settings.appliedAgentRevision = agents?.revision ?? 0;
    this.signature = undefined;
    await this.disconnect();
    profiles.splice(0, profiles.length, ...active);
    const options = agents?.options;
    this.fleet = {
      ...fleet,
      repositories: active,
      memory: options ? {
        ...(fleet.memory ?? parseMemoryConfig({})),
        enabled: options.memoryEnabled,
        dir: fleet.memory?.enabled ? fleet.memory.dir : join(root, ".agent-memory"),
      } : fleet.memory,
      projectManager: { ...fleet.projectManager!, enabled: Boolean(options?.projectManagerEnabled) },
    };
    settings.projectManager = manager(this.fleet);
    if (agents && options?.telegramEnabled) {
      const config = telegramConfig({
        ...options,
        selfImprovementRepository: active.some(p => p.name === options.selfImprovementRepository)
          ? options.selfImprovementRepository : "",
      }, settings.telegramToken(agents));
      if (active.length === 1) config.defaultRepository = active[0]!.name;
      this.current = telegram({ ...this.fleet, telegramAssistant: config });
      try { await this.current.start(); }
      catch (error) { await this.disconnect(); throw error; }
    }
    this.signature = signature;
    settings.agentStatus = "ready";
  }

  private async disconnect() {
    const previous = this.current;
    this.current = undefined;
    await previous?.stop();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.pending;
    await this.disconnect();
    this.signature = undefined;
  }
}
