import { createHash } from "node:crypto";
import type { FailureMemoryEntry } from "../../models/types.js";
import { redactSecrets } from "../../observability/redaction.js";
import { sanitizeRepositoryKey } from "../../utils/repositoryKey.js";
import type { FileMemoryStore, LearningDecision } from "../memoryStore.js";

const guidance = new Map([
  ["no_repository_changes", "До завершения сравни diff с базовой веткой и проверь, что изменены нужные файлы. Если правки не нужны, объясни это на конкретном примере."],
  ["validation_exhausted", "Воспроизведи сбой узким тестом, зафиксируй исходный результат и повтори тот же тест после правки перед полной проверкой."],
  ["review_validation_exhausted", "После исправления замечаний проверь затронутый сценарий и повтори проверку, которая упала в предыдущей итерации ревью."],
  ["self_review_exhausted", "Перед отправкой сопоставь каждый критерий приёмки с изменением в diff и результатом конкретной проверки."],
  ["self_review_fix_validation_failed", "После каждого исправления по самопроверке запускай тест изменённого модуля до следующего раунда ревью."],
  ["invalid_decomposition", "До декомпозиции проверь, что у каждой подзадачи есть самостоятельный проверяемый результат, а зависимости не образуют циклов."],
]);

// Only fixed categories and instructions can become rules. Never copy log text.
const diagnosticPatterns = [
  { pattern: /\berror TS\d{4,5}\b/i, label: "TypeScript",
    instruction: "При изменении типов проверь все места вызова и выполни штатную проверку типов до запуска полного набора тестов." },
  { pattern: /coverage.{0,80}(below|threshold|not met|too low)/i, label: "Покрытие",
    instruction: "Проверь отчёт покрытия изменённых веток и добавь тесты на пропущенные сценарии, сохранив текущие пороги." },
  { pattern: /AssertionError|expect\(.{0,80}\)\.to(Equal|Be|Match)/i, label: "Проверка ожиданий",
    instruction: "Сначала воспроизведи падение отдельного теста. Сверь ожидаемое поведение с требованиями и исправь причину, сохранив строгость проверки." },
];

const diagnosis = (failure: FailureMemoryEntry) =>
  failure.failureKind.includes("validation")
    ? diagnosticPatterns.find(({ pattern }) => pattern.test(failure.diagnosticSummary))
    : undefined;

const ruleId = (...parts: string[]): string =>
  "learn-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12);

const proposals = (repository: string, failures: FailureMemoryEntry[], now: Date): LearningDecision[] => {
  const groups = new Map<string, Map<string, FailureMemoryEntry>>();
  for (const failure of failures) {
    const age = now.getTime() - Date.parse(failure.createdAt);
    if (failure.repositoryName !== repository || !guidance.has(failure.failureKind) ||
        !Number.isFinite(age) || age < 0 || age > 30 * 86_400_000 ||
        !/^[a-zA-Z0-9._-]{1,80}$/.test(failure.promptProfileId)) continue;
    const id = ruleId(repository, failure.failureKind, failure.taskType, failure.promptProfileId,
      diagnosis(failure)?.label ?? "general");
    const tasks = groups.get(id) ?? new Map<string, FailureMemoryEntry>();
    tasks.set(failure.issueKey, failure);
    groups.set(id, tasks);
  }
  const result: LearningDecision[] = [];
  for (const [id, tasks] of groups) {
    if (tasks.size < 2) continue;
    const examples = [...tasks.values()].slice(-5);
    const first = examples[0]!;
    const specific = diagnosis(first);
    result.push({
      actor: "worker", state: "pending",
      rule: {
        id, repositoryName: repository,
        title: (specific?.label ?? first.failureKind) + " · задач за 30 дней при выявлении " + tasks.size,
        instruction: specific?.instruction ?? guidance.get(first.failureKind)!,
        taskTypes: [first.taskType], promptProfileIds: [first.promptProfileId],
        sourceEntryIds: examples.map((entry) => "failure:" + entry.issueKey + ":" + entry.createdAt),
        confidence: 70, approvalState: "draft", createdAt: now.toISOString(), updatedAt: now.toISOString(),
      },
    });
  }
  return result;
};

const help = [
  "/remember проект текст решения",
  "/lessons проект",
  "/approve_rule проект ID",
  "/reject_rule проект ID",
  "/revoke_rule проект ID",
].join("\n");

export const isLearningCommand = (text?: string): boolean =>
  /^\/(?:remember|lessons|approve_rule|reject_rule|revoke_rule)(?:\s|$)/i.test(text?.trim() ?? "");

const describe = (key: string, item: LearningDecision): string => {
  const { rule } = item;
  const target = key + " " + rule.id;
  const commands = item.state === "approved" ? "/revoke_rule " + target
    : "/approve_rule " + target + "\n/reject_rule " + target;
  const type = rule.taskTypes[0];
  const profile = rule.promptProfileIds[0];
  return [
    (item.state === "approved" ? "Действует" : "На согласовании") + " · " + rule.title,
    [key, !type || type === "unknown" ? "все типы" : type,
      !profile || profile === "general" ? "все профили" : profile].join(" · "),
    rule.instruction, commands,
  ].join("\n");
};

export class AssistantLearning {
  constructor(private readonly memory: FileMemoryStore) {}

  async scan(repository: string, now: Date): Promise<LearningDecision[]> {
    const candidates = proposals(repository, await this.memory.loadFailures(repository), now);
    return this.memory.updateLearning(repository, (entries) => {
      const known = new Set(entries.map((item) => item.rule.id));
      entries.push(...candidates.filter((item) => !known.has(item.rule.id)));
      return entries.filter((item) => item.state === "pending" || item.state === "approved");
    });
  }

  async dailySuggestion(repositories: readonly string[], now: Date): Promise<string | undefined> {
    let suggestion: string | undefined;
    for (const name of new Set(repositories)) {
      const key = sanitizeRepositoryKey(name);
      if (key === "." || key === ".." || key.length > 100) continue;
      const items = await this.scan(name, now);
      const pending = items.find((item) => item.state === "pending" && item.actor === "worker");
      if (pending && !suggestion) suggestion = describe(sanitizeRepositoryKey(name), pending);
    }
    return suggestion;
  }

  async command(text: string, repositories: string[], userId: number, updateId: number): Promise<string> {
    const [raw, key, ...words] = text.trim().split(/\s+/);
    const command = raw?.toLowerCase();
    const matches = repositories.filter((name) => sanitizeRepositoryKey(name) === key);
    const repository = matches[0];
    if (!key || key.length > 100 || !repository || matches.length !== 1 || key === "." || key === "..") {
      return (help + "\nПроекты · " + repositories.map(sanitizeRepositoryKey).join(", ")).slice(0, 4000);
    }
    const now = new Date();
    const actor = "telegram:" + userId;
    const value = words.join(" ");
    if (command === "/lessons") {
      const items = await this.scan(repository, now);
      const page = Number(value || 1);
      if (!Number.isSafeInteger(page) || page < 1) return help;
      const visible = items.filter((item) => item.state === "pending")
        .concat(items.filter((item) => item.state === "approved"));
      const offset = (page - 1) * 3;
      const lines = visible.slice(offset, offset + 3).map((item) => describe(key, item));
      if (offset + 3 < visible.length) lines.push("/lessons " + key + " " + (page + 1));
      return lines.join("\n\n") || "Нет правил на этой странице.";
    }
    if (!value) return help;
    if (command === "/remember" && (value.length > 500 || redactSecrets(value) !== value)) {
      return "Решение должно быть без секретов и не длиннее 500 символов.";
    }
    return this.memory.updateLearning(repository, (entries) => {
      if (command === "/remember") {
        const id = ruleId(repository, actor, String(updateId), value);
        const duplicate = entries.find((item) => item.rule.id === id ||
          (item.rule.instruction === value && (item.state === "pending" || item.state === "approved")));
        if (duplicate) return duplicate.state === "pending" || duplicate.state === "approved"
          ? describe(key, duplicate) : "Решение уже обработано.";
        const entry: LearningDecision = {
          actor, state: "pending",
          rule: {
            id, repositoryName: repository, title: "Решение администратора", instruction: value,
            taskTypes: [], promptProfileIds: [], sourceEntryIds: [], confidence: 100,
            approvalState: "draft", createdAt: now.toISOString(), updatedAt: now.toISOString(),
          },
        };
        entries.push(entry);
        return describe(key, entry);
      }
      const item = entries.find((entry) => entry.rule.id === value);
      if (!item) return "Правило не найдено. Проверь /lessons " + key;
      if (command === "/revoke_rule" ? item.state !== "approved" : item.state !== "pending") {
        return "Переход недоступен. Текущее состояние — " + item.state;
      }
      item.state = command === "/approve_rule" ? "approved" : command === "/reject_rule" ? "rejected" : "revoked";
      item.actor = actor;
      item.rule.approvalState = item.state === "approved" ? "approved" : "draft";
      item.rule.updatedAt = now.toISOString();
      return item.state === "approved" ? "Правило утверждено для следующих задач проекта " + key
        : item.state === "rejected" ? "Предложение отклонено." : "Правило отозвано.";
    });
  }
}
