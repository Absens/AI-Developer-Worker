import { createHash } from "node:crypto";
import type { TaskRecord, TaskTrackerClient } from "./taskTracker/index.js";
import type { QaSession } from "./qaScenarios.js";

const author = "functional_qa";

export async function proposeQaDefects(tracker: TaskTrackerClient, task: TaskRecord, session: QaSession): Promise<void> {
  if (!task.repositoryName || task.proposal?.proposedBy === author) return;
  for (const defect of session.confirmed ?? []) {
    const key = "qa:" + createHash("sha256").update(JSON.stringify([
      task.repositoryName, task.id, defect.signature,
    ])).digest("hex");
    let id: string;
    try {
      const proposed = await tracker.proposeTask({
        source: "ai_proposal", proposedBy: author, autonomyLevel: "proposal_only", approvalPolicy: "qa_triage",
        idempotencyKey: key, repositoryName: task.repositoryName, repoPathKey: task.repoPathKey,
        baseBranch: task.baseBranch, queue: task.queue, tags: task.tags, taskType: "frontend_ui_fix",
        title: "QA · " + defect.title,
        description: "Проверить дефект в сборке задачи " + task.id + " до начала исправлений.\n" + defect.report,
        proposalReason: "Проверка дважды завершилась одинаковой ошибкой после исчерпания попыток исправления.",
        suggestedAcceptanceCriteria: ["Повторить сценарий в чистом контексте и подтвердить ожидаемый результат."],
        evidenceRefs: [{ kind: "validation_failure", ref: task.id + "/" + key, summary: defect.title }],
      });
      id = proposed.id;
    } catch {
      await tracker.appendEvent(task.id, { kind: "qa_proposal_failed", source: "worker_agent",
        message: "Не удалось создать предложение QA. Проверьте лимиты и правила трекера." });
      continue;
    }
    await tracker.appendEventOnce(task.id, {
      kind: "qa_defect_proposed", source: "worker_agent", message: "Дефект QA передан на рассмотрение — " + id,
      payload: { registrationKey: key, proposalId: id },
    });
  }
}
