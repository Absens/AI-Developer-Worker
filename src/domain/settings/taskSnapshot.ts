import type { ExecutionIsolation } from "../../models/types.js";
import type { TaskRecord, TaskTrackerClient } from "../taskTracker/types.js";
import type { ManagedExecutionSnapshot } from "./runtime.js";
import { object, validateDefinition } from "./validation.js";

/** Pins non-secret configuration for the task, including resume/review after process restarts. */
export const pinManagedTaskConfiguration = async (
  tracker: TaskTrackerClient, task: TaskRecord, snapshot: ManagedExecutionSnapshot, workerId: string,
  mode: ExecutionIsolation["mode"] = "process",
): Promise<ManagedExecutionSnapshot> => {
  const previous = task.events.find(event => event.kind === "managed_configuration_pinned" && event.source === "worker_agent");
  if (previous) {
    const payload = previous.payload;
    if (!payload || typeof payload.revision !== "number") throw new Error("Invalid stored managed task configuration.");
    if ((payload.executionIsolation ?? "process") !== mode) {
      throw new Error("Режим изоляции изменился. Для продолжения задачи нужен исходный режим и её рабочая копия.");
    }
    let stored = object(payload.definition);
    // Older events may contain the redaction marker. Never guess a budget from
    // a newer project revision or silently resume without the original limit.
    if (stored.tokenBudget === "[redacted]") {
      if (payload.revision !== snapshot.active.revision || !snapshot.active.definition.tokenBudget) {
        throw new Error("Cannot recover the redacted budget of an older project revision.");
      }
      const budget = snapshot.active.definition.tokenBudget;
      stored = { ...stored, tokenBudget: budget };
    }
    const definition = validateDefinition(stored);
    if (definition.connectionId !== snapshot.active.definition.connectionId || definition.gitlabProjectId !== snapshot.active.definition.gitlabProjectId) {
      throw new Error("Pinned task configuration belongs to a different repository.");
    }
    return { ...snapshot, active: { ...snapshot.active, revision: payload.revision, definition } };
  }
  await tracker.appendEvent(task.id, {
    kind: "managed_configuration_pinned", source: "worker_agent", actor: { owner: "worker_agent", id: workerId },
    message: `Managed project configuration v${snapshot.active.revision} pinned for this task.`,
    payload: { revision: snapshot.active.revision, executionIsolation: mode, definition: snapshot.active.definition },
  });
  return snapshot;
};
