import { buildRepositoryRuntimeConfig } from "./config.js";
import { AiWorkspace } from "./domain/aiWorkspace.js";
import { CliCodexRunner } from "./integrations/codex/runner.js";
import type { GlobalWorkerConfig, RepositoryProfile } from "./models/types.js";
import type { Logger } from "./utils/logger.js";

export function workspaceRuntime(fleet: () => GlobalWorkerConfig, profiles: RepositoryProfile[], logger: Logger) {
  const root = process.env.AI_WORKSPACE_DIR?.trim();
  if (!root) return;
  return new AiWorkspace(root, repo => {
    const profile = profiles.find(p => p.name === repo);
    if (!profile) return;
    const config = buildRepositoryRuntimeConfig(fleet(), profile);
    const runner = new CliCodexRunner({ ...config, codexSandbox: "read-only", codexLogFullEvents: false,
      codexTimeoutMs: Math.min(config.codexTimeoutMs, 180000) }, logger);
    return { runner, model: config.codexModel || "CLI default", baseBranch: profile.baseBranch,
      tags: profile.tags, queue: config.trackerDefaultQueue };
  });
}
