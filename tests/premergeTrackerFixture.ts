import { reviewAreas } from "../src/domain/independentReviewer.js";
import type { PremergeDecisionInput, TaskActor, TaskTrackerClient } from "../src/domain/taskTracker/types.js";

const human: TaskActor = { owner: "human", id: "acceptance-tester" };
const criteria = [
  { id: "C1", text: "Фильтр сохраняется", check: "Обновить страницу и сверить выбранный фильтр." },
  { id: "C2", text: "Список обновляется", check: "Поменять фильтр и сверить содержимое списка." },
  { id: "C3", text: "Сборка проходит", check: "Проверить сборку проекта." },
];

/** Exercise both stores through their public APIs, including the actual validation ID. */
export async function submitForAcceptance(tracker: TaskTrackerClient, leased = false) {
  const { id } = await tracker.createTask({
    title: "Сохранить фильтры", description: "Восстанавливать выбор пользователя при обновлении страницы.",
    createdBy: human, repositoryName: "shop", repoPathKey: "shop", queue: "DEV", baseBranch: "main",
    status: "ready", acceptanceCriteria: criteria.map(item => item.text),
  });
  const workerId = "worker";
  if (leased) {
    const claim = await tracker.claimNextTask({ workerId, leaseTtlSeconds: 100, repositoryProfiles: [{ name: "shop" }] });
    if (claim?.task.id !== id) throw new Error("Expected an active lease for the test task.");
  } else {
    await tracker.setStatus(id, "claimed");
  }
  await tracker.setStatus(id, "analyzing");
  await tracker.appendEvent(id, { kind: "acceptance_plan", source: "worker_agent", payload: { revision: 1, criteria } });
  await tracker.setStatus(id, "validating");
  await tracker.recordValidation(id, {
    workerId, status: "passed", validation: {
      changed: true, lintPassed: true, testsPassed: true, diagnostic: "ok",
      gates: ["lint", "tests", "build"].map(key => ({
        id: key, label: key, command: `run ${key}`, status: "passed", diagnostic: "ok",
      })),
    },
  });
  const validationId = (await tracker.getTask(id)).qualityGateRuns.at(-1)!.id;
  const commit = "a".repeat(40);
  const publication = { commit, validationId, revision: 1 };
  await tracker.appendEvent(id, { kind: "independent_review", source: "worker_agent", payload: {
    ...publication, verdict: "approve", blockers: [], warnings: [], summary: "ok",
    checks: Object.fromEntries(reviewAreas.map(area => [area, { status: "passed", reason: "ok" }])),
  } });
  const branch = "feature/filters";
  const targetBranch = "main";
  const iid = 42;
  await tracker.recordMergeRequest(id, { workerId, branch, outcome: "created", mergeRequest: {
    id: 100, iid, url: "https://gitlab.test/shop/-/merge_requests/42", title: "Draft: Filters",
    sourceBranch: branch, targetBranch, sourceSha: commit, draft: true, state: "opened",
  } });
  await tracker.appendEvent(id, { kind: "quality_published", source: "worker_agent", payload: { ...publication, reviewed: true } });
  const identity = { ...publication, iid };
  await tracker.appendEvent(id, { kind: "premerge_submission", source: "worker_agent", payload: {
    ...identity, branch, targetBranch,
    criteria: criteria.map(item => item.id === "C3"
      ? { ...item, status: "passed", evidence: "Сборка успешна.", gate: "build" }
      : { ...item, status: "manual", evidence: "Нужна ручная проверка." }),
  } });
  await tracker.setStatus(id, "review");
  const task = await tracker.getTask(id);
  const input: PremergeDecisionInput = {
    actor: human, reason: "  Фильтры проверены  ", expectedRevisionNumber: 1, expectedUpdatedAt: task.updatedAt,
    expectedCommit: commit, expectedValidationId: validationId, expectedMergeRequestIid: iid, confirmedCriteria: ["C1", "C2"],
  };
  return { id, input, task, identity };
}
