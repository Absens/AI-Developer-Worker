export interface AgentProfileDto {
  id: string;
  name: string;
  role: 'frontend' | 'backend' | 'qa' | 'general' | 'planner' | 'reviewer';
  enabled: boolean;
  specialty: string;
  instructions: string;
  model?: string;
  budget?: number;
  writePaths: string[];
}

export interface ProjectDefinitionDto {
  name: string; connectionId: string; gitlabProjectId: string; baseBranch: string;
  testCommand: string; lintCommand: string; buildCommand?: string; typeCheckCommand?: string;
  securityScanCommand?: string; sastCommand?: string; coverageCommand?: string; visualQaDir?: string;
  visualQaPath?: string;
  premergeAcceptanceEnabled?: boolean;
  previewDir?: string;
  previewPath?: string;
  economyModel?: string;
  tokenBudget?: number;
  teamModeEnabled?: boolean;
  agentProfiles?: AgentProfileDto[];
  qaScenariosEnabled?: boolean;
  visualRegressionCommand?: string;
  coverageReportFile?: string; minCoveragePercent?: number;
  model?: string; timeoutSeconds: number; maxFixAttempts: number; maxReviewFixAttempts?: number;
}
export interface ManagedProjectDto {
  id: string; revision: number; desired: ProjectDefinitionDto; enabled: boolean;
  active?: { revision: number; definition: ProjectDefinitionDto; cloneUrl: string };
  status: 'draft' | 'pending' | 'ready' | 'error' | 'paused'; lastError?: string;
}

export type DiagnosticMode = 'inspect' | 'validate';
export type DiagnosticStatus = 'pass' | 'warn' | 'fail';

export interface ProjectDiagnosticsDto {
  projectId: string;
  projectRevision: number;
  checkedAt: string;
  mode: DiagnosticMode;
  status: DiagnosticStatus;
  canValidate: boolean;
  checks: {
    id: string;
    label: string;
    status: DiagnosticStatus | 'skipped';
    detail: string;
    hint?: string;
    durationMs?: number;
  }[];
}

export interface SettingsViewDto {
  agents?: AgentOptionsDto & { botCredentialConfigured: boolean; status: "pending" | "ready" | "error" };
  revision: number;
  allowedOrigins: string[];
  connections: { id: string; name: string; origin: string; revision: number; credentialConfigured: boolean }[];
  projects: ManagedProjectDto[];
  workers: { workerId: string; projectId: string; revision: number; connectionRevision: number; state: string; updatedAt: string; message?: string }[];
}
export interface RepositoryOptionDto { id: string; name: string; defaultBranch: string; cloneUrl: string; }
export interface ProjectCatalogEntry {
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

export interface AgentOptionsDto {
  independentReviewerEnabled: boolean;
  telegramEnabled: boolean;
  adminIds: string;
  taskCreationEnabled: boolean;
  projectManagerEnabled: boolean;
  memoryEnabled: boolean;
  selfImprovementRepository: string;
  ctoEnabled: boolean;
  ctoAdminId: string;
  ctoTime: string;
  ctoTimeZone: string;
  ctoUseCodex: boolean;
}
