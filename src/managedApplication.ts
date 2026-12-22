import { laboratory } from "./domain/harness/runtime.js";
import { workspaceRuntime } from "./workspaceRuntime.js";
import { FileMemoryStore } from "./domain/memoryStore.js";
import { Pool } from "pg";
import { buildRepositoryRuntimeConfig } from "./config.js";
import { PostgresProjectManagerStore } from "./integrations/internalTracker/index.js";
import { ManagedAgentsController } from "./managedAgents.js";
import type { ActiveProject } from "./domain/settings/types.js";
import { createProjectManagerStoreController, createTelegramAssistantController, type ApplicationRuntime } from "./app.js";
import { InternalWorkerOrchestrator, type InternalExecutionContext } from "./domain/internalWorkerOrchestrator.js";
import { EXECUTION_TASK_STATUSES, isExecutionInProgress } from "./domain/taskTracker/recovery.js";
import { loadManagedBootstrap } from "./domain/settings/bootstrap.js";
import { ManagedSettingsService } from "./domain/settings/service.js";
import { ManagedRuntime, type ManagedExecutionSnapshot } from "./domain/settings/runtime.js";
import { pinManagedTaskConfiguration } from "./domain/settings/taskSnapshot.js";
import { TokenCipher } from "./domain/settings/tokenCipher.js";
import { PostgresTaskTrackerClient } from "./integrations/internalTracker/postgresTaskTracker.js";
import { runInternalTrackerMigrations } from "./integrations/internalTracker/migrations.js";
import { PostgresSettingsStore } from "./integrations/settings/postgresStore.js";
import { ManagedGitLabGateway } from "./integrations/settings/gitlab.js";
import { assertManagedCheckout, ManagedWorkspace } from "./integrations/settings/workspace.js";
import { createDiagnosticsRuntime } from "./integrations/settings/diagnosticsRuntime.js";
import { prepareManagedTaskWorkspace } from "./integrations/settings/taskWorkspace.js";
import { assertExecutionIsolation, loadExecutionIsolation } from "./utils/executorIsolation.js";
import { CliCodexRunner } from "./integrations/codex/runner.js";
import { RepositoryGitService } from "./integrations/git/service.js";
import { GitLabApiClient } from "./integrations/gitlab/client.js";
import { createObservabilityService } from "./observability/service.js";
import type { AppConfig, GlobalWorkerConfig, RepositoryProfile } from "./models/types.js";
import { Logger } from "./utils/logger.js";

const managedProfile = (id: string, active: ActiveProject, repoPath: string): RepositoryProfile => {
  const definition = active.definition;
  return {
    name: id,
    repoPath,
    gitlabProjectId: definition.gitlabProjectId,
    gitRemoteName: "origin",
    gitRepositoryUrl: active.cloneUrl,
    baseBranch: definition.baseBranch,
    queues: ["MANAGED"],
    tags: ["ai_dev"],
    testCommand: definition.testCommand,
    lintCommand: definition.lintCommand,
    buildCommand: definition.buildCommand,
    typeCheckCommand: definition.typeCheckCommand,
    securityScanCommand: definition.securityScanCommand,
    sastCommand: definition.sastCommand,
    coverageCommand: definition.coverageCommand,
    economyModel: definition.economyModel,
    tokenBudget: definition.tokenBudget,
    teamModeEnabled: definition.teamModeEnabled,
    agentProfiles: definition.agentProfiles,
    premergeAcceptanceEnabled: definition.premergeAcceptanceEnabled,
    previewDir: definition.previewDir,
    previewPath: definition.previewPath,
    visualQaDir: definition.visualQaDir,
    visualQaPath: definition.visualQaPath,
    qaScenariosEnabled: definition.qaScenariosEnabled,
    visualRegressionCommand: definition.visualRegressionCommand,
    coverageReportFile: definition.coverageReportFile,
    minCoveragePercent: definition.minCoveragePercent,
  };
};

export const buildManagedProjectRuntimeConfig = (
  fleet: GlobalWorkerConfig,
  repoPath: string,
  snapshot: ManagedExecutionSnapshot,
): { profile: RepositoryProfile; config: AppConfig } => {
  const definition = snapshot.active.definition;
  const profile = managedProfile(snapshot.project.id, snapshot.active, repoPath);
  const config: AppConfig = {
    ...buildRepositoryRuntimeConfig(fleet, profile),
    independentReviewerEnabled: snapshot.independentReviewerEnabled,
    gitlabUrl: snapshot.connection.origin,
    gitlabToken: snapshot.connection.token,
    gitRepositoryToken: snapshot.connection.token,
    codexModel: definition.model || fleet.codex.model,
    codexTimeoutMs: definition.timeoutSeconds * 1000,
    maxFixAttempts: definition.maxFixAttempts,
    maxReviewFixAttempts: definition.maxReviewFixAttempts ?? definition.maxFixAttempts,
    coverageReportWorkspaceOnly: true,
  };
  return { profile, config };
};

export const buildManagedApplication = async (env: NodeJS.ProcessEnv = process.env): Promise<ApplicationRuntime & {
  preflight: { run(): Promise<{ name: string; status: "pass" | "warn" | "fail"; details: string }[]> };
}> => {
  const bootstrap = loadManagedBootstrap(env);
  const { fleet } = bootstrap;
  const policy = loadExecutionIsolation(env);
  const logger = new Logger();
  const pool = new Pool({ connectionString: bootstrap.databaseUrl, max: 10, connectionTimeoutMillis: 5_000 });
  try { await runInternalTrackerMigrations(pool); }
  catch { await pool.end(); throw new Error("Managed database initialization failed. Check database access and migration status."); }
  const store = new PostgresSettingsStore(pool);
  const tracker = new PostgresTaskTrackerClient(pool, { autonomyPolicy: fleet.autonomy });
  const workspace = new ManagedWorkspace(bootstrap.workspaceRoot);
  const hasUnfinishedTasks = async (id: string): Promise<boolean> => {
    const tasks = await tracker.listTasks({ repositoryName: id, statuses: [...EXECUTION_TASK_STATUSES], limit: 1 });
    const leases = await tracker.listActiveLeases();
    return tasks.some(task => isExecutionInProgress(task.status)) || leases.some(lease => lease.repositoryName === id);
  };
  const diagnostics = createDiagnosticsRuntime(fleet.codex, hasUnfinishedTasks, env);
  const settings = new ManagedSettingsService(store, new TokenCipher(bootstrap.encryptionKey),
    new ManagedGitLabGateway(bootstrap.allowedOrigins), workspace, bootstrap.allowedOrigins, fleet.memory?.enabled, diagnostics);
  const profiles: RepositoryProfile[] = [];
  const observability = createObservabilityService(fleet.observability, logger, profiles, tracker, undefined, undefined, settings,
    () => agents.fleet.memory?.enabled ? new FileMemoryStore(agents.fleet.memory, logger) : undefined,
    workspaceRuntime(() => agents.fleet, profiles, logger),
    async (repository, iid) => {
      const snapshot = await settings.executionSnapshot(repository);
      if (!snapshot) return null;
      const { config } = buildManagedProjectRuntimeConfig(agents.fleet, workspace.pathFor(repository), snapshot);
      return new GitLabApiClient(config, logger).getMergeRequest(iid);
    });
  const managerStore = new PostgresProjectManagerStore(pool);
  const agents = new ManagedAgentsController({
    fleet, profiles, settings, root: bootstrap.workspaceRoot,
    profile: (id, active) => managedProfile(id, active, workspace.pathFor(id)),
    manager: config => createProjectManagerStoreController(config, tracker, logger, managerStore).dependencies,
    telegram: config => createTelegramAssistantController(config, tracker, logger, settings.projectManager, observability, config.telegramAssistant?.adminUserIds),
    warn: () => logger.warn("Managed agents refresh failed. Retrying shortly."),
  });
  const lab = laboratory(env, fleet, logger);
  const context = (fleet: GlobalWorkerConfig, snapshot: ManagedExecutionSnapshot,
    path = workspace.pathFor(snapshot.project.id)): InternalExecutionContext => {
    const { profile, config } = buildManagedProjectRuntimeConfig(fleet, path, snapshot);
    return { profile, config, harness: lab?.get(snapshot.project.id), git: new RepositoryGitService(config, logger), gitlab: new GitLabApiClient(config, logger), codex: new CliCodexRunner(config, logger) };
  };
  const checkExecutor = async (path: string): Promise<void> => {
    await assertManagedCheckout(path);
    await assertExecutionIsolation(policy);
    await diagnostics.checkCodex(path);
  };
  const orchestrator = new ManagedRuntime(settings, fleet.workerId, async snapshot => {
    const fleet = agents.fleet;
    const ctx = context(fleet, snapshot);
    const execution = new InternalWorkerOrchestrator(fleet, [ctx], tracker, logger, undefined, observability, [],
      async (_context, task) => {
        const pinned = await pinManagedTaskConfiguration(tracker, task, snapshot, fleet.workerId, policy.mode);
        const path = policy.mode === "bubblewrap"
          ? await prepareManagedTaskWorkspace(bootstrap.workspaceRoot, pinned, task.id)
          : workspace.pathFor(pinned.project.id);
        return context(fleet, pinned, path);
      });
    await execution.runOnce();
  }, checkExecutor, hasUnfinishedTasks);
  return {
    config: fleet, logger, observability, orchestrator, startHarness: lab?.start,
    preflight: { run: async () => [
      { name: "managed_registry", status: "pass", details: `${(await store.read()).projects.length} managed projects; unconfigured projects do not block the control interface.` },
      ...(policy.mode === "bubblewrap" ? [await diagnostics.checkIsolation(bootstrap.workspaceRoot)
        ? { name: "execution_isolation", status: "pass" as const, details: "Bubblewrap is available." }
        : { name: "execution_isolation", status: "fail" as const, details: "Check Linux user namespaces, bwrap and prlimit." }] : []),
    ] },
    cleanup: { start() {}, runOnce: async () => undefined, stop: () => pool.end() },
    telegramAssistant: agents,
    assertRepositoryReady: async () => { await store.read(); },
    // Codex and individual repositories are checked on activation, not at control-plane startup.
    assertCodexAuthenticated: async () => {},
  } as ApplicationRuntime & { preflight: { run(): Promise<{ name: string; status: "pass" | "warn" | "fail"; details: string }[]> } };
};
