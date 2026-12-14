import { createHash } from "node:crypto";
import type { MergeRequestInfo } from "../models/types.js";
import { previewAction, previewAvailable, removePreview, type PreviewResult } from "../integrations/acceptancePreview.js";
import { matchesSubmission, premergeReport, previewArtifact } from "../domain/premerge.js";
import { qualityReport } from "../domain/qualityCenter.js";
import type { TaskActor, TaskRecord, TaskTrackerClient } from "../domain/taskTracker/types.js";
import { SettingsError } from "../domain/settings/types.js";

export type QualityMergeRequest = (repository: string, iid: number) => Promise<MergeRequestInfo | null>;
const pointerKeys = ["expectedRevisionNumber", "expectedUpdatedAt", "expectedCommit", "expectedValidationId", "expectedMergeRequestIid"];

export async function visibleQualityReport(task: TaskRecord) {
  const report = qualityReport(task);
  const artifact = previewArtifact(task);
  if (report.premerge?.preview?.available && artifact && !await previewAvailable(artifact).catch(() => false)) {
    report.premerge.preview.available = false;
    report.premerge.canApprove = false;
    if (!report.premerge.approved) {
      report.state = "blocked";
      report.reasons.push("Сборка недоступна на этом исполнителе. Запросите доработку с новой сборкой.");
    }
  }
  return report;
}

export async function handlePremerge(
  tracker: TaskTrackerClient, taskId: string, action: "approve" | "rework" | "preview",
  actor: TaskActor, body: Record<string, unknown>, lookup?: QualityMergeRequest,
): Promise<PreviewResult | { taskId: string }> {
  const task = await tracker.getTask(taskId);
  const report = premergeReport(task);
  const revision = task.revisions.at(-1)?.revisionNumber;
  const closing = action === "preview" && body.action === "close";
  if (!report || !revision || body.expectedRevisionNumber !== revision || (!closing && body.expectedUpdatedAt !== task.updatedAt) ||
      body.expectedCommit !== report.commit || body.expectedValidationId !== report.validationId ||
      body.expectedMergeRequestIid !== report.iid) {
    throw new SettingsError(409, "Версия результата изменилась. Обновите отчёт приёмки.");
  }
  const artifact = previewArtifact(task);
  const input = Object.fromEntries(Object.entries(body).filter(([key]) => !pointerKeys.includes(key)));
  if (action === "preview" && !artifact) throw new SettingsError(409, "У этой версии нет сборки для просмотра.");
  if (action !== "preview" && (Object.keys(input).some(k => k !== "reason" && k !== "confirmedCriteria") ||
      typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 4000 ||
      !Array.isArray(input.confirmedCriteria) || !input.confirmedCriteria.every(id => typeof id === "string"))) {
    throw new SettingsError(400, "Проверьте комментарий и список подтверждённых критериев.");
  }
  if (action !== "preview" || input.action === "open") {
    if (!lookup || !task.repositoryName) throw new SettingsError(503, "Проверка GitLab недоступна.");
    const mr = await lookup(task.repositoryName, report.iid).catch(() => {
      throw new SettingsError(503, "Не удалось проверить актуальную версию в GitLab.");
    });
    if (!mr || mr.state !== "opened" || mr.mergedAt || mr.closedAt || !matchesSubmission(task, mr) ||
        (!report.approved && mr.draft !== true)) {
      throw new SettingsError(409, "Версия или состояние MR в GitLab изменились. Обновите отчёт.");
    }
  }
  if (action === "preview" && artifact) {
    const owner = createHash("sha256").update(JSON.stringify([
      actor.owner, actor.id, task.id, revision, report.validationId, report.commit,
    ])).digest("hex");
    try {
      return await previewAction(artifact, owner, input);
    } catch {
      throw new SettingsError(409, "Не удалось выполнить действие. Проверьте доступность сборки и откройте просмотр заново.");
    }
  }
  if (!tracker.decidePremerge || action === "preview") throw new SettingsError(503, "Приёмка недоступна.");
  if (action === "approve" && artifact && !await previewAvailable(artifact).catch(() => false)) {
    throw new SettingsError(409, "Сборка недоступна. Требуется повторная проверка.");
  }
  await tracker.decidePremerge(task.id, action, {
    actor: { ...actor, owner: "human" }, reason: input.reason as string, confirmedCriteria: input.confirmedCriteria as string[],
    expectedRevisionNumber: revision, expectedUpdatedAt: task.updatedAt, expectedCommit: report.commit,
    expectedValidationId: report.validationId, expectedMergeRequestIid: report.iid,
  });
  if (action === "rework" && artifact) await removePreview(artifact).catch(() => {});
  return { taskId: task.id };
}
