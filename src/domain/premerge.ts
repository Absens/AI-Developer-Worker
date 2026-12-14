import type { MergeRequestInfo } from "../models/types.js";
import type { PreviewArtifact } from "../integrations/acceptancePreview.js";
import { validateCriteriaPlan, validateCriteriaResults, type CriterionResult } from "./acceptanceCriteria.js";
import { reviewAreas } from "./independentReviewer.js";
import { qualityGatesPassed } from "./qualityGates.js";
import type { QualityTask, TaskEvent, TaskRecord } from "./taskTracker/types.js";

export interface PremergeReport {
  commit: string;
  validationId: string;
  iid: number;
  targetBranch: string;
  approved: boolean;
  released: boolean;
  canApprove: boolean;
  canRework: boolean;
  criteria: CriterionResult[];
  preview?: { available: boolean; expiresAt: string; path: string };
}

export function latestEvent(task: QualityTask, kind: string, source: TaskEvent["source"] = "worker_agent") {
  return [...task.events].reverse().find(e => e.source === source && e.kind === kind);
}

export function currentSubmission(task: QualityTask) {
  const entry = latestEvent(task, "premerge_submission");
  return entry && entry.payload?.revision === task.revisions.at(-1)?.revisionNumber ? entry.payload : undefined;
}

export function previewArtifact(task: QualityTask): PreviewArtifact | undefined {
  const data = currentSubmission(task)?.preview as Partial<PreviewArtifact> | undefined;
  if (!data || typeof data.id !== "string" || typeof data.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(data.expiresAt)) || typeof data.path !== "string") return;
  return { id: data.id, expiresAt: data.expiresAt, path: data.path };
}

const sha = (value: unknown): value is string => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

export function sameMergeRequest(task: TaskRecord, mr: MergeRequestInfo): boolean {
  const previous = task.mergeRequests.at(-1)?.mergeRequest;
  return !!previous && previous.id === mr.id && previous.iid === mr.iid && previous.url === mr.url;
}

export function matchesSubmission(task: TaskRecord, mr: MergeRequestInfo): boolean {
  const data = currentSubmission(task);
  return !!data && sameMergeRequest(task, mr) && data.iid === mr.iid && data.branch === mr.sourceBranch && data.targetBranch === mr.targetBranch &&
    sha(data.commit) && mr.sourceSha === data.commit;
}

export function submissionIdentity(report: PremergeReport, revision: number) {
  return { revision, validationId: report.validationId, commit: report.commit, iid: report.iid };
}

// Derive approval from the immutable plan, the final validation, the independent
// review and the specific publication. No boolean supplied by the UI is trusted.
export function premergeReport(task: TaskRecord): PremergeReport | undefined {
  const data = currentSubmission(task);
  const latest = task.revisions.at(-1);
  if (task.status !== "review" || !data || !latest || !sha(data.commit) ||
      typeof data.validationId !== "string" || !data.validationId ||
      typeof data.iid !== "number" || !Number.isSafeInteger(data.iid) || data.iid < 1 ||
      typeof data.targetBranch !== "string" || !data.targetBranch || !data.branch) return;
  const mr = task.mergeRequests.at(-1);
  if (!mr || mr.createdAt < latest.createdAt || mr.mergeRequest.iid !== data.iid || mr.branch !== data.branch ||
      mr.mergeRequest.sourceBranch !== data.branch || mr.mergeRequest.targetBranch !== data.targetBranch) return;

  const same = (e?: TaskEvent) => !!e?.payload && e.payload.revision === data.revision &&
    e.payload.commit === data.commit && e.payload.validationId === data.validationId;
  const matches = (e?: TaskEvent) => same(e) && e?.payload?.iid === data.iid;
  const run = task.qualityGateRuns.at(-1);
  const plan = latestEvent(task, "acceptance_plan");
  const reviewed = latestEvent(task, "independent_review");
  const published = latestEvent(task, "quality_published");
  const review = reviewed?.payload;
  const checks = review?.checks as Record<string, { status?: string; reason?: string }> | undefined;
  const passedReview = same(reviewed) && review?.verdict === "approve" && Array.isArray(review.blockers) &&
    !review.blockers.length && reviewAreas.every(key => {
      const area = checks?.[key];
      return typeof area?.reason === "string" && !!area.reason.trim() && (area.status === "passed" || area.status === "warning" ||
        (area.status === "not_applicable" && key !== "product"));
    });
  const publishedRun = run && run.id === data.validationId && run.createdAt >= latest.createdAt &&
    run.status === "passed" && run.changed && qualityGatesPassed(run.gates) &&
    same(published) && published?.payload?.reviewed === true && passedReview &&
    !same(latestEvent(task, "quality_review_failed"));
  const stale = matches(latestEvent(task, "premerge_stale", "gitlab_sync"));

  let criteria: CriterionResult[] = [];
  if (plan?.payload?.revision === latest.revisionNumber) {
    try {
      criteria = validateCriteriaResults(data.criteria, validateCriteriaPlan(plan.payload.criteria, task));
    } catch { /* Missing or inconsistent evidence must block a decision. */ }
  }
  const ok = !!publishedRun && !stale && criteria.length > 0 && criteria.every(item => {
    if (item.status === "manual") return true;
    if (item.status !== "passed") return false;
    return item.gate === "browser" ? !!previewArtifact(task) :
      run?.gates.some(g => g.id === item.gate && g.status === "passed");
  });
  const decision = latestEvent(task, "premerge_approved", "human");
  const confirmed = decision?.payload?.confirmedCriteria;
  const manual = criteria.filter(c => c.status === "manual");
  const approved = ok && matches(decision) && decision?.actor?.owner === "human" && !!decision.actor.id?.trim() &&
    !!decision.message?.trim() &&
    Array.isArray(confirmed) && confirmed.length === manual.length && manual.every(c => confirmed.includes(c.id));
  const released = approved && matches(latestEvent(task, "premerge_released", "gitlab_sync"));
  const artifact = previewArtifact(task);
  const preview = artifact ? {
    available: Date.parse(artifact.expiresAt) > Date.now(), expiresAt: artifact.expiresAt, path: artifact.path,
  } : undefined;
  return {
    commit: data.commit, validationId: data.validationId, iid: data.iid, targetBranch: data.targetBranch,
    approved, released, criteria,
    canApprove: ok && !approved && (!(plan?.payload?.preview || data.preview) || !!preview?.available),
    canRework: !approved && !stale,
    ...(preview ? { preview } : {}),
  };
}
