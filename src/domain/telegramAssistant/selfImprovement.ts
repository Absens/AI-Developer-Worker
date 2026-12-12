import { createHash } from "node:crypto";
import type { RepositoryProfile, TaskTrackerClient } from "../../models/types.js";
import { readDeveloperSnapshot } from "../../integrations/git/developerSnapshot.js";
import {
  DuplicateTaskProposalError, ProposalPolicyError, TaskNotFoundError,
  TaskProposalStateError, TaskWriteConflictError,
} from "../taskTracker/index.js";
import type { ProposeTaskInput, TaskRecord } from "../taskTracker/types.js";

const author = "developer-self-improvement";
const policy = "developer_manual_review";
const checks = [
  {
    key: "telegram-task-window",
    path: "src/domain/telegramAssistant/service.ts",
    pattern: /listTasks\(\{\s*limit:\s*500\s*\}\);\s*const candidates = resolveTelegramTaskCandidates/,
    title: "Находить старые задачи по точному ID в Telegram",
    reason: "Поиск статуса ограничен 500 последними задачами. Более старая задача может не попасть в выборку.",
    fix: "Добавь прямой поиск по точному ID перед поиском по тексту. Сохрани проверку доступа и выбор при неоднозначности.",
    test: "Тест на 501 задаче находит самую старую по ID. Поиск по теме и неизвестный ID проверены.",
  },
  {
    key: "postgres-concurrent-queries",
    path: "src/integrations/internalTracker/postgresTaskTracker.ts",
    pattern: /await Promise\.all\(\[\s*client\.query\("SELECT \* FROM task_external_refs/,
    title: "Исключить параллельные запросы на одном клиенте PostgreSQL",
    reason: "Загрузка задачи через Promise.all может одновременно вызвать несколько query на транзакционном клиенте.",
    fix: "В getTaskUsing раздели работу с пулом и одним подключением. В транзакции выполняй запросы последовательно.",
    test: "Тест с клиентом, запрещающим перекрытие запросов, загружает задачу полностью. Интеграционные тесты PostgreSQL проходят.",
  },
  {
    key: "project-snapshot-cut",
    path: "src/domain/projectManager/promptBuilder.ts",
    pattern: /snapshotJson\.slice\(0, maxChars\)/,
    title: "Сохранять валидный JSON при сокращении отчёта Project Manager",
    reason: "Обрезка сериализованной строки по числу символов может разорвать JSON внутри поля.",
    fix: "Сокращай структуру до сериализации. Сохрани общие счётчики и признак неполной выборки.",
    test: "Тесты на длинных данных проверяют JSON.parse, соблюдение лимита и сохранение приоритетных полей.",
  },
] as const;

type Profile = Pick<RepositoryProfile, "name" | "repoPath" | "baseBranch" | "queues" | "tags">;
interface Check {
  key: string;
  path: string;
  pattern: RegExp;
  title: string;
  reason: string;
  fix: string;
  test: string;
}

const testCheck = (path: string): Check => ({
  key: "test-selection:" + path, path,
  pattern: /^[ \t]*(?:it|test|describe)\.(?:skip|only)\(/m,
  title: "Проверить ограничение запуска тестов в " + path,
  reason: "В тестовом файле есть безусловный skip или only. Часть сценариев может не выполняться.",
  fix: "Проверь причину ограничения. Устрани зависимость от внешних сервисов через локальную фикстуру. Не удаляй проверки и не подключай рабочие сервисы.",
  test: "Проверенный сценарий запускается изолированно и в общем наборе. Если пропуск необходим, запроси уточнение.",
});

export const isImprovementCommand = (text?: string): boolean =>
  /^\/improve(?:_approve|_reject|_status)?(?:\s|$)/i.test(text?.trim() ?? "");

export class SelfImprovement {
  constructor(
    private readonly tracker: TaskTrackerClient,
    private readonly profile: Profile,
    private readonly snapshot = readDeveloperSnapshot,
  ) {}

  private key(check: Check): string {
    return author + ":" + createHash("sha256").update(JSON.stringify([
      this.profile.name, this.profile.baseBranch, check.key,
    ])).digest("hex");
  }

  private proposal(check: Check, commit: string, line: number): ProposeTaskInput {
    const location = check.path + "#L" + line;
    return {
      source: "ai_proposal", proposedBy: author, approvalPolicy: policy, autonomyLevel: "proposal_only",
      repositoryName: this.profile.name, repoPathKey: this.profile.name, baseBranch: this.profile.baseBranch,
      queue: this.profile.queues[0] ?? "AI_PROPOSALS", tags: [...this.profile.tags],
      title: check.title, taskType: check.path.startsWith("tests/") ? "tests_only" : "refactor", proposalReason: check.reason,
      description: [
        check.reason, location + " @ " + commit, check.fix, check.test,
        "Сначала проверь актуальность проблемы. Ограничь изменения этим модулем и его тестами. Не меняй полномочия, политики, CI и деплой.",
      ].join("\n"),
      evidenceRefs: [{ kind: "file", ref: location, summary: commit }],
      suggestedAcceptanceCriteria: [check.test], idempotencyKey: this.key(check),
    };
  }

  private identify(task: TaskRecord): Check | undefined {
    if (task.repositoryName !== this.profile.name || task.repoPathKey !== this.profile.name ||
        task.baseBranch !== this.profile.baseBranch || task.proposal?.proposedBy !== author ||
        task.proposal.approvalPolicy !== policy || task.proposal.autonomyLevel !== "proposal_only") return;
    const path = task.proposal.evidenceRefs[0]?.ref.split("#")[0];
    const candidates: Check[] = [...checks];
    if (path && /^tests\/[a-zA-Z0-9._/-]{1,140}\.ts$/.test(path)) candidates.push(testCheck(path));
    return candidates.find((check) => task.externalRefs.some((ref) =>
      ref.provider === "ai_proposal" && ref.externalKey === this.key(check)));
  }

  private preview(task: TaskRecord): string {
    const revision = task.revisions.at(-1)?.revisionNumber;
    if (task.status !== "triage" || task.proposal?.supervisorStatus !== "proposed" || revision !== 1) {
      return [task.id + " · " + task.status, task.mergeRequests.at(-1)?.mergeRequest.url,
        revision !== 1 ? "Задача изменена. Проверь её в трекере." : undefined].filter(Boolean).join("\n");
    }
    return [
      "Developer · " + this.profile.name, task.title, task.description,
      "/improve_approve " + task.id, "/improve_reject " + task.id,
    ].join("\n");
  }

  async scan(): Promise<string> {
    const { commit, files } = await this.snapshot(this.profile, checks.map((c) => c.path), true);
    const tests = [...files.keys()].filter((name) => name.startsWith("tests/")).map(testCheck);
    for (const check of [...tests, ...checks]) {
      const file = files.get(check.path);
      if (!file) continue;
      const index = file.search(check.pattern);
      if (index < 0) continue;
      const previous = await this.tracker.findTaskByExternalRef("ai_proposal", this.key(check));
      if (previous) {
        if (this.identify(previous) && previous.proposal?.supervisorStatus === "proposed" &&
            previous.status === "triage" && previous.revisions.at(-1)?.revisionNumber === 1) {
          return this.preview(previous);
        }
        continue;
      }
      try {
        const input = this.proposal(check, commit, file.slice(0, index).split("\n").length);
        const created = await this.tracker.proposeTask(input);
        return this.preview(await this.tracker.getTask(created.id));
      } catch (error) {
        if (error instanceof DuplicateTaskProposalError) continue;
        if (error instanceof ProposalPolicyError) return "Создание предложений ограничено политикой или лимитом трекера.";
        throw error;
      }
    }
    return "Новых предложений по проверкам Developer нет.";
  }

  async command(text: string, userId: number): Promise<string> {
    const [command, id, ...extra] = text.trim().toLowerCase().split(/\s+/);
    if (command === "/improve" && !id) return this.scan();
    if (!id || !/^task_[0-9a-f-]+$/.test(id) || extra.length ||
        !["/improve_approve", "/improve_reject", "/improve_status"].includes(command ?? "")) {
      return "Для проверки напиши /improve. Для статуса — /improve_status ID.";
    }
    const missing = "Предложение Developer не найдено.";
    try {
      const task = await this.tracker.getTask(id);
      const check = this.identify(task);
      if (!check) return missing;
      if (command === "/improve_status" || task.status !== "triage" ||
          task.proposal?.supervisorStatus !== "proposed" || task.revisions.at(-1)?.revisionNumber !== 1) {
        return this.preview(task);
      }
      const actor = { owner: "human" as const, id: "telegram:" + userId };
      if (command === "/improve_reject") {
        await this.tracker.rejectProposal(id, { actor, expectedRevisionNumber: 1, reason: "Отклонено администратором в Telegram." });
        return "Предложение отклонено · " + id;
      }
      const { files } = await this.snapshot(this.profile, [check.path]);
      if (!check.pattern.test(files.get(check.path) ?? "")) {
        return "Проблема больше не обнаружена. Задача не запущена.\n/improve_reject " + id;
      }
      await this.tracker.approveProposal(id, { actor, expectedRevisionNumber: 1, reason: "Согласовано администратором в Telegram." });
      return "Передано в очередь. Планируемая ветка feature/ai-task-" + id + "\n/improve_status " + id;
    } catch (error) {
      if (error instanceof TaskNotFoundError) return missing;
      if (error instanceof TaskProposalStateError || error instanceof TaskWriteConflictError) {
        return "Состояние изменилось. Проверь /improve_status " + id;
      }
      throw error;
    }
  }
}
