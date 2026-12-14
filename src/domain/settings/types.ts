import type { AgentProfile } from "../agentProfiles.js";
/** Persistent records. Only the service's explicit DTO projection may leave the server. */
export interface ManagedConnection {
  id: string;
  name: string;
  origin: string;
  encryptedToken: string;
  revision: number;
}
export interface ProjectDefinition {
  name: string;
  connectionId: string;
  gitlabProjectId: string;
  baseBranch: string;
  testCommand: string;
  lintCommand: string;
  buildCommand?: string;
  typeCheckCommand?: string;
  securityScanCommand?: string;
  sastCommand?: string;
  coverageCommand?: string;
  coverageReportFile?: string;
  minCoveragePercent?: number;
  premergeAcceptanceEnabled?: boolean;
  previewDir?: string;
  previewPath?: string;
  visualQaDir?: string;
  visualQaPath?: string;
  economyModel?: string;
  tokenBudget?: number;
  teamModeEnabled?: boolean;
  agentProfiles?: AgentProfile[];
  qaScenariosEnabled?: boolean;
  visualRegressionCommand?: string;
  model?: string;
  timeoutSeconds: number;
  maxFixAttempts: number;
  maxReviewFixAttempts?: number;
}
export interface ActiveProject {
  revision: number;
  definition: ProjectDefinition;
  cloneUrl: string;
}
export interface ManagedProject {
  id: string;
  revision: number;
  desired: ProjectDefinition;
  enabled: boolean;
  active?: ActiveProject;
  status: "draft" | "pending" | "ready" | "error" | "paused";
  lastError?: string;
}
export interface SettingsDocument {
  agents?: import("./agents.js").ManagedAgents;
  revision: number;
  connections: ManagedConnection[];
  projects: ManagedProject[];
}
export interface AppliedWorkerState {
  workerId: string;
  projectId: string;
  revision: number;
  connectionRevision: number;
  state: "ready" | "running" | "error" | "paused";
  updatedAt: string;
  message?: string;
}
export interface SettingsStore {
  read(): Promise<SettingsDocument>;
  change(expectedRevision: number | undefined, actor: string, action: string,
    mutate: (document: SettingsDocument) => void): Promise<SettingsDocument>;
  withProjectLock<T>(id: string, run: () => Promise<T>): Promise<{ acquired: boolean; result?: T }>;
  recordWorker(state: AppliedWorkerState): Promise<void>;
  workers(): Promise<AppliedWorkerState[]>;
}
export interface GitLabRepository {
  id: string;
  name: string;
  cloneUrl: string;
  defaultBranch: string;
  branchSha?: string;
  mrAccess?: "likely" | "denied" | "unknown";
}
/** Repository metadata was readable, but the selected branch was unavailable. */
export class BranchUnavailableError extends Error {}
export interface SettingsGateway {
  checkConnection(origin: string, token: string): Promise<void>;
  repositories(origin: string, token: string, page?: number): Promise<{ repositories: GitLabRepository[]; nextPage: number | null }>;
  project(origin: string, token: string, id: string, branch: string): Promise<GitLabRepository>;
}
export interface SettingsWorkspace {
  pathFor(id: string): string;
  prepare(id: string, remote: GitLabRepository, connection: { origin: string; token: string }): Promise<void>;
  inspect?(id: string, cloneUrl: string, branch: string, branchSha?: string): Promise<WorkspaceInspection>;
}
export interface WorkspaceInspection {
  checkout: "ready" | "missing" | "no_branch" | "mismatch" | "stale";
  dependencies: "present" | "missing" | "unknown" | "not_required";
}
export type DiagnosticCommand = "typecheck" | "lint" | "tests" | "build";
export type DiagnosticMode = "inspect" | "validate";
export interface DiagnosticsRuntime {
  hasUnfinishedTasks(projectId: string): Promise<boolean>;
  checkCodex(path: string): Promise<void | "key-present">;
  checkIsolation(path: string): Promise<boolean>;
  validate(path: string, definition: ProjectDefinition): Promise<Partial<Record<DiagnosticCommand, {
    status: "pass" | "fail" | "skipped";
    durationMs?: number;
  }>>>;
}
export interface DiagnosticCheck {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail" | "skipped";
  detail: string;
  hint?: string;
  durationMs?: number;
}
export interface ProjectDiagnostics {
  projectId: string;
  projectRevision: number;
  checkedAt: string;
  mode: DiagnosticMode;
  status: "pass" | "warn" | "fail";
  canValidate: boolean;
  checks: DiagnosticCheck[];
}
export class SettingsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "SettingsError";
  }
}
