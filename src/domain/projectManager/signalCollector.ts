import type {
  AgentRun,
  ClarificationQuestionRecord,
  MergeRequestRecord,
  QualityGateRun,
  TaskRecord,
  TaskTrackerClient,
} from "../taskTracker/types.js";
import type { ProjectSignalSnapshot, ProjectTaskSignal } from "./types.js";

export interface CollectProjectSignalsInput {
  taskTracker: TaskTrackerClient;
  repositoryName: string;
  now?: Date;
  limit?: number;
}

const timeValue = (value: string | undefined): number => {
  if (!value) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
};

const latestByTime = <T>(
  values: readonly T[],
  getTime: (value: T) => string | undefined,
): T | undefined =>
  values.reduce<T | undefined>((latest, value) => {
    if (!latest) {
      return value;
    }
    return timeValue(getTime(value)) >= timeValue(getTime(latest)) ? value : latest;
  }, undefined);

const latestAgentRun = (task: TaskRecord): AgentRun | undefined =>
  latestByTime(task.agentRuns, (run) => run.completedAt ?? run.startedAt);

const latestValidation = (task: TaskRecord): QualityGateRun | undefined =>
  latestByTime(task.qualityGateRuns, (run) => run.createdAt);

const latestMergeRequest = (task: TaskRecord): MergeRequestRecord | undefined =>
  latestByTime(task.mergeRequests, (mergeRequest) => mergeRequest.createdAt);

const latestOpenQuestion = (
  task: TaskRecord,
): ClarificationQuestionRecord | undefined =>
  latestByTime(
    task.clarificationQuestions.filter((question) => question.status === "open"),
    (question) => question.createdAt,
  );

const nonBlank = (value: string | undefined): string | undefined =>
  value?.trim() ? value : undefined;

const firstNonBlank = (
  ...values: Array<string | undefined>
): string | undefined => values.map(nonBlank).find((value) => value !== undefined);

const toTaskSignal = (task: TaskRecord): ProjectTaskSignal => {
  const agentRun = latestAgentRun(task);
  const validation = latestValidation(task);
  const mergeRequest = latestMergeRequest(task);
  const openQuestion = latestOpenQuestion(task);
  const latestAiSummary = firstNonBlank(
    agentRun?.finalMessage,
    agentRun?.diagnostic,
  );
  const latestValidationSummary = firstNonBlank(
    validation?.summary,
    validation?.diagnostic,
  );

  return {
    id: task.id,
    title: task.title,
    status: task.status,
    ...(task.repositoryName ? { repositoryName: task.repositoryName } : {}),
    ...(task.queue ? { queue: task.queue } : {}),
    ...(task.priority ? { priority: task.priority } : {}),
    ...(task.taskType ? { taskType: task.taskType } : {}),
    updatedAt: task.updatedAt,
    ...(latestAiSummary ? { latestAiSummary } : {}),
    ...(latestValidationSummary ? { latestValidationSummary } : {}),
    ...(mergeRequest?.mergeRequest.url
      ? { mergeRequestUrl: mergeRequest.mergeRequest.url }
      : {}),
    ...(openQuestion?.question.blockingReason
      ? { blockerReason: openQuestion.question.blockingReason }
      : {}),
    failedAgentRuns: task.agentRuns.filter((run) => run.status === "failed").length,
    failedValidations: task.qualityGateRuns.filter((run) => run.status === "failed")
      .length,
  };
};

const statusCountsFor = (tasks: readonly TaskRecord[]): Record<string, number> => {
  const statusCounts: Record<string, number> = {};
  for (const task of tasks) {
    statusCounts[task.status] = (statusCounts[task.status] ?? 0) + 1;
  }
  return statusCounts;
};

export const collectProjectSignals = async (
  input: CollectProjectSignalsInput,
): Promise<ProjectSignalSnapshot> => {
  const now = input.now ?? new Date();
  const { taskTracker, repositoryName } = input;
  const limit = Math.min(500, Math.max(1, input.limit ?? 500));
  const summary = await taskTracker.getRepositoryTaskSummary?.(repositoryName, Math.min(10, limit));
  const recent = await taskTracker.listTasks({ repositoryName, limit });
  const byId = new Map(recent.map((task) => [task.id, task]));
  const oldest = await Promise.all((summary?.oldestWaitingIds ?? []).map(
    (id) => byId.get(id) ?? taskTracker.getTask(id),
  ));
  const tasks = [...oldest, ...recent.filter((task) => !summary?.oldestWaitingIds.includes(task.id))]
    .filter((task) => task.repositoryName === repositoryName)
    .slice(0, limit);
  const statusCounts = summary?.statusCounts ?? statusCountsFor(tasks);
  const signals = tasks.map(toTaskSignal);
  const activeLeases = (await input.taskTracker.listActiveLeases()).filter(
    (lease) => lease.repositoryName === input.repositoryName,
  );

  return {
    repositoryName: input.repositoryName,
    generatedAt: now.toISOString(),
    totalTasks: Object.values(statusCounts).reduce((sum, count) => sum + count, 0),
    statusCounts,
    sampledTasks: tasks.length,
    activeLeases: activeLeases.length,
    // The prompt has a character limit. Keep the oldest human blockers first.
    waitingForHuman: signals.filter((task) => task.status === "awaiting_human"),
    readyTasks: signals.filter((task) => task.status === "ready"),
    failedTasks: signals.filter((task) => task.status === "failed"),
    repeatedFailures: signals.filter(
      (task) => task.failedAgentRuns > 1 || task.failedValidations > 1,
    ),
    recentReviewTasks: signals.filter(
      (task) => task.status === "review" || task.status === "human_testing",
    ),
  };
};
