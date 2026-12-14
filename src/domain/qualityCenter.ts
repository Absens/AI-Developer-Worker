import { currentSubmission, latestEvent, premergeReport } from "./premerge.js";
import type { QualityTask, TaskEvent, TaskRecord } from "./taskTracker/types.js";
import { reviewAreas, type ReviewCheck } from "./independentReviewer.js";
import { qualityGatesPassed } from "./qualityGates.js";
import { redactSecrets } from "../observability/redaction.js";

const areaLabels = {
  product: "Соответствие задаче", architecture: "Архитектура", logic: "Логика и данные",
  security: "Безопасность", qa: "Покрытие сценариев", ui: "Интерфейс и доступность",
};
const gateLabels: Record<string, string> = {
  lint: "Линтер", tests: "Тесты", build: "Сборка", typecheck: "Типы", security_scan: "Сканирование зависимостей",
  sast: "Статический анализ", coverage: "Покрытие", visual_regression: "Визуальная регрессия",
  visual_qa: "Визуальная проверка", qa_scenarios: "Браузерные сценарии",
};

const text = (value: unknown, length = 1500) => typeof value === "string" ? redactSecrets(value, length) : "";
const items = (value: unknown) => Array.isArray(value) ? value.slice(0, 16).map(v => text(v)).filter(Boolean) : [];
const sha = (value: unknown) => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? value : undefined;
const newest = <T extends { createdAt: string }>(rows: T[]) =>
  [...rows].reverse().sort((a,b) => b.createdAt.localeCompare(a.createdAt));

function review(event: TaskEvent) {
  const data = event.payload ?? {};
  const checks = reviewAreas.flatMap(id => {
    const check = (data.checks as Record<string, ReviewCheck> | undefined)?.[id];
    if (!check || !["passed","warning","failed","not_applicable","unverified"].includes(check.status) ||
        !text(check.reason)) return [];
    return [{ id, label: areaLabels[id], status: check.status, reason: text(check.reason) }];
  });
  const blockers = items(data.blockers);
  const approved = data.verdict === "approve" && Array.isArray(data.blockers) && !data.blockers.length &&
    !checks.some(c => c.status === "failed" || c.status === "unverified");
  return {
    time: event.createdAt, commit: sha(data.commit) ?? "",
    verdict: approved ? "approve" : "request_changes",
    summary: text(data.summary), blockers, warnings: items(data.warnings), checks,
  };
}

// A passing run and a review belong together only when publication ties both
// to the same revision, validation run and GitLab source commit.
function assess(task: QualityTask) {
  const latest = task.revisions.at(-1);
  const revision = latest?.revisionNumber ?? 0;
  const events = newest(task.events);
  const worker = (kind: string) => events.find(e => e.source === "worker_agent" && e.kind === kind);
  const published = worker("quality_published");
  const payload = published?.payload;
  const submitted = currentSubmission(task);
  const approved = latestEvent(task, "premerge_approved", "human")?.payload;
  const beforeMerge = task.status === "review" && !!submitted;
  const waiting = beforeMerge && (!approved || approved.commit !== submitted.commit ||
    approved.validationId !== submitted.validationId || approved.revision !== revision || approved.iid !== submitted.iid);
  const merged = events.find(e => e.source === "gitlab_sync" && (e.kind === "human_testing_started" || e.kind === "premerge_merged"));
  const last = newest(task.qualityGateRuns)[0];
  const run = last && latest && last.createdAt >= latest.createdAt ? last : undefined;
  const reviewed = worker("independent_review");
  const currentReview = reviewed && run && reviewed.createdAt >= run.createdAt &&
    (reviewed.payload?.validationId === undefined || reviewed.payload.validationId === run.id) &&
    (reviewed.payload?.revision === undefined || reviewed.payload.revision === revision) ? reviewed : undefined;
  const result = currentReview && review(currentReview);
  const stopped = worker("quality_review_failed");
  const failure = stopped && stopped.payload?.revision === revision && stopped.payload?.validationId === run?.id &&
    (!published || published.createdAt <= stopped.createdAt);
  const released = task.status === "human_testing" || task.status === "done";
  const bound = Boolean(run && payload?.validationId === run.id && payload.revision === revision && sha(payload.commit));
  const mergedSha = sha(merged?.kind === "premerge_merged" ? merged.payload?.commit : merged?.payload?.sourceSha);
  const mismatch = released && Boolean(mergedSha && bound && payload?.commit !== mergedSha);
  const reviewMismatch = released && bound && payload?.reviewed === true && result?.commit !== payload.commit;
  const stale = released && Boolean((published && !bound) || (last && !run) || mismatch || reviewMismatch);
  const reasons: string[] = [];
  if (mismatch) reasons.push("В GitLab слит другой коммит. Требуется повторная проверка.");
  else if (reviewMismatch) reasons.push("Ревью не подтверждает опубликованный коммит.");
  else if (stale) reasons.push("Результаты относятся к другой ревизии или попытке.");
  const broken = run && (run.status !== "passed" || !run.changed || !qualityGatesPassed(run.gates));
  if (broken) reasons.push("Не пройдены обязательные проверки или нет изменений.");
  if (failure) reasons.push("Проверка перед публикацией прервана.");
  if (result?.verdict === "request_changes") reasons.push("Ревьюер заблокировал изменения.");
  if (task.status === "failed" || task.status === "blocked") reasons.push("Выполнение задачи остановлено.");
  if (submitted && task.status === "human_testing") {
    reasons.push("MR слит без подтверждения принятой версии. Запросите доработку с новой проверкой.");
  }
  if (beforeMerge && (!bound || submitted.commit !== payload?.commit || submitted.validationId !== run?.id ||
      !result || result.commit !== submitted.commit || result.checks.length !== reviewAreas.length)) {
    reasons.push("Не подтверждена связь ревизии, проверок и независимого ревью с черновиком MR.");
  }
  if (beforeMerge && (!Array.isArray(submitted.criteria) || !submitted.criteria.length ||
      submitted.criteria.some(c => c?.status === "failed"))) reasons.push("Не пройдены все обязательные критерии.");
  const blocked = reasons.length > 0;
  if (waiting && Array.isArray(submitted.criteria) && submitted.criteria.some(c => c?.status === "manual")) {
    reasons.push("Остались критерии для ручной проверки.");
  }
  if (!run) reasons.push("Нет актуального прогона автоматических проверок.");
  if (released && (!mergedSha || !bound)) reasons.push("Нет подтверждения связи проверок с коммитом GitLab.");
  if (!result) reasons.push("Независимое ревью не зафиксировано.");
  else {
    if (result.checks.length !== reviewAreas.length) reasons.push("Нет полной оценки по шести направлениям.");
    if (result.warnings.length || result.checks.some(c => c.status === "warning")) reasons.push("Есть замечания ревьюера.");
    if (released && (!payload?.reviewed || result.commit !== payload.commit)) reasons.push("Не подтверждена версия ревью.");
  }
  const risks = new Set([...task.riskFactors, ...(bound ? items(payload?.riskFactors) : [])]);
  for (const factor of risks) reasons.push(text(factor, 300));
  const state = task.status === "done" ? "accepted" : blocked ? "blocked" :
    !released && !waiting ? "pending" : reasons.length ? "attention" : "ready";
  const risk = blocked ? "high" : !run || !result || !bound || (released && !mergedSha) ? "unknown" :
    reasons.length ? "medium" : "low";
  return {
    summary: { id: task.id, title: text(task.title, 300), status: task.status,
      repository: task.repositoryName ?? "", updatedAt: task.updatedAt, state, ...(beforeMerge ? { premergePending: waiting } : {}) },
    revision, reasons, risk, canAccept: task.status === "human_testing" && !!revision && !blocked,
    canRework: task.status === "human_testing" && !!revision,
    runId: stale ? undefined : run?.id, reviewId: stale ? undefined : currentReview?.id,
  };
}

export const qualitySummary = (task: QualityTask) => assess(task).summary;

function usageByModel(task: TaskRecord) {
  const models = new Map<string, { model: string; input: number; cached: number; output: number; unknown: number }>();
  for (const event of task.events) {
    if (event.kind !== "agent_usage" || event.source !== "worker_agent") continue;
    const model = text(event.payload?.model, 120) || "CLI default";
    const row = models.get(model) ?? { model, input: 0, cached: 0, output: 0, unknown: 0 };
    const u = event.payload?.usage as { input: number; cachedInput: number; output: number } | undefined;
    if (u && [u.input,u.cachedInput,u.output].every(n => Number.isSafeInteger(n) && n >= 0) && u.cachedInput <= u.input) {
      row.input += u.input;
      row.cached += u.cachedInput;
      row.output += u.output;
    } else row.unknown++;
    models.set(model, row);
  }
  return [...models.values()];
}

export function qualityReport(task: TaskRecord) {
  const { summary, runId, reviewId, ...assessment } = assess(task);
  const attempts = newest(task.qualityGateRuns).map(run => ({
    time: run.createdAt, status: run.status, current: run.id === runId,
    gates: run.gates.map(g => ({
      id: g.id, label: Object.hasOwn(gateLabels, g.id) ? gateLabels[g.id] : text(g.label),
      status: g.status, durationMs: g.durationMs, coveragePercent: g.coveragePercent,
      coverageThreshold: g.coverageThreshold, diagnostic: g.status === "failed" ? text(g.diagnostic, 900) : undefined,
    })),
  }));
  const reviews = newest(task.events.filter(e => e.kind === "independent_review" && e.source === "worker_agent"))
    .map(e => ({ ...review(e), current: e.id === reviewId }));
  const workerEvents = task.events.filter(e => e.source === "worker_agent");
  const latest = task.revisions.at(-1)?.createdAt ?? "";
  const result = [...task.agentRuns].reverse().find(a => a.startedAt >= latest && a.status === "completed" &&
    (a.stage === "implementation" || a.stage === "review_fix") && a.finalMessage);
  const request = newest(task.mergeRequests)[0];
  const mr = request?.mergeRequest;
  const elapsed = Date.parse(task.updatedAt) - Date.parse(task.createdAt);
  const premerge = premergeReport(task);
  if (premerge && !premerge.canApprove && !premerge.approved && !assessment.reasons.some(r => r.includes("обязательные критерии"))) {
    assessment.reasons.push(premerge.preview?.available === false ? "Срок хранения предпросмотра истёк. Запросите новую проверку."
      : "Для этой версии не хватает подтверждённых результатов. Требуется повторная проверка.");
    summary.state = "blocked";
    assessment.risk = "high";
  }
  const plan = latestEvent(task, "acceptance_plan")?.payload;
  const criteria = plan?.revision === assessment.revision && Array.isArray(plan.criteria)
    ? plan.criteria.map(item => text(item?.text)).filter(Boolean) : [];
  const feedback = newest(task.events.filter(e => e.kind === "rework_requested"))[0]?.message;
  return {
    ...summary, ...assessment, attempts, reviews, ...(premerge ? { premerge } : {}),
    criteria: criteria.length ? criteria : [...task.acceptanceCriteria, ...(feedback ? [feedback] : [])].map(c => text(c)),
    summary: text(reviews.find(r => r.current)?.summary || result?.finalMessage || task.humanSummary),
    usage: usageByModel(task), durationMs: elapsed >= 0 ? elapsed : undefined,
    fixes: workerEvents.filter(e => e.kind === "quality_fix_started").length +
      task.plans.flatMap(p => p.steps).filter(s => s.kind === "fix" || s.kind === "review_fix").length,
    mr: mr && request.createdAt >= latest && /^https?:\/\/[^\s/@]+\//i.test(mr.url)
      ? { url: mr.url, iid: mr.iid } : undefined,
  };
}
