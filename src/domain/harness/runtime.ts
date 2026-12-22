import { FileStore } from "../../integrations/harness/fileStore.js";
import type { AppConfig, GlobalWorkerConfig } from "../../models/types.js";
import type { Logger } from "../../utils/logger.js";
import { cycle } from "./cycle.js";
import { Observations } from "./observations.js";
import { prune } from "./opportunities.js";
import { enabled } from "./policy.js";
import { day, limits, projects, storagePath } from "./settings.js";

export function projectId(config: AppConfig): string {
  if (!/^\d+$/.test(config.gitlabProjectId)) return "";
  try { return new URL(config.gitlabUrl).origin + "#" + config.gitlabProjectId; }
  catch { return ""; }
}

export function laboratory(env: NodeJS.ProcessEnv, fleet: GlobalWorkerConfig, logger: Logger) {
  const ids = projects(env);
  if (!ids.length || !env.WORKER_HARNESS_DIR) return;
  if (fleet.executionIsolation?.mode !== "bubblewrap") {
    logger.warn("Harness disabled: isolation_unavailable.");
    return;
  }
  try {
    const policy = limits(env);
    const root = storagePath(env, [fleet.codex.home, ...fleet.repositories.map(p => p.repoPath)]);
    const labs = new Map(ids.map(id => [id, new Observations(new FileStore(root, id, policy.maxBytes))]));
    return {
      get: (id: string) => labs.get(id),
      start: () => {
        let stopped = false;
        let timer: NodeJS.Timeout | undefined;
        const tick = async (): Promise<void> => {
          for (const lab of labs.values()) {
            if (stopped) return;
            try {
              if (lab.store.stopped()) continue;
              const snapshot = lab.store.read();
              if (!enabled(snapshot.mode)) {
                if (snapshot.observations.some(o => o.at < Date.now() - policy.retentionDays * day)) {
                  lab.store.update(r => prune(r, policy));
                }
                continue;
              }
              const outcome = await cycle(lab.store, policy);
              if (outcome !== "insufficient_data") logger.info("Harness cycle.", { project: lab.store.project, outcome });
            } catch { logger.warn("Harness registry unavailable."); }
          }
          if (!stopped) timer = setTimeout(tick, 60_000).unref();
        };
        timer = setTimeout(tick, 0).unref();
        return () => { stopped = true; clearTimeout(timer); };
      },
    };
  } catch {
    logger.warn("Harness disabled: check storage and settings.");
    return;
  }
}
