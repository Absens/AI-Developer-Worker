import { isDeepStrictEqual } from "node:util";
import {
  BranchUnavailableError, type DiagnosticCheck, type DiagnosticCommand, type DiagnosticMode,
  type DiagnosticsRuntime, type GitLabRepository, type ManagedProject, type ProjectDiagnostics,
  type SettingsGateway, type SettingsWorkspace, type WorkspaceInspection,
} from "./types.js";
import { validateDefinition } from "./validation.js";

interface DiagnosticInput {
  project: ManagedProject;
  mode: DiagnosticMode;
  gateway: SettingsGateway;
  workspace: SettingsWorkspace;
  runtime?: DiagnosticsRuntime;
  credentials(): { origin: string; token: string };
  beforeValidation(): Promise<void>;
}

const labels = {
  project: "Состояние проекта", gitlab: "Подключение GitLab", repository: "Репозиторий GitLab",
  branch: "Базовая ветка", permissions: "Права на создание MR", checkout: "Локальная копия",
  dependencies: "Зависимости", team: "Настройки команды", isolation: "Изоляция команд",
  codex: "Codex CLI", tasks: "Незавершённые задачи", validation: "Запуск команд",
  typecheck: "Проверка типов", lint: "Линтер", tests: "Тесты", build: "Сборка",
  model: "Запрос к модели", publish: "Публикация в GitLab",
};
type AddCheck = (id: keyof typeof labels, status: DiagnosticCheck["status"], detail: string,
  hint?: string, durationMs?: number) => void;

const commands = [
  ["typecheck", "typeCheckCommand"], ["lint", "lintCommand"], ["tests", "testCommand"], ["build", "buildCommand"],
] as const satisfies readonly [DiagnosticCommand, string][];

function checkProject({ project }: DiagnosticInput, add: AddCheck): boolean {
  const { active, desired, status, enabled, revision } = project;
  const applied = enabled && status === "ready" && active?.revision === revision &&
    isDeepStrictEqual(active.definition, desired);
  if (applied) {
    add("project", "pass", "Включена последняя сохранённая версия проекта.");
  } else if (status === "error") {
    add("project", "fail", "Последняя версия не применилась.", "Проверьте подключение и настройки проекта, затем повторите включение.");
  } else if (!enabled) {
    add("project", "warn", status === "paused" ? "Проект на паузе." : "Проект ещё не включён.",
      "Для запуска команд нажмите «Проверить и включить» и дождитесь применения.");
  } else {
    add("project", "warn", "Сохранённая версия ещё не применена.", "Дождитесь статуса «Применено» и обновите страницу.");
  }
  try {
    validateDefinition(desired);
    const agents = desired.agentProfiles?.filter(agent => agent.enabled).length ?? 0;
    add("team", "pass", desired.teamModeEnabled
      ? agents ? `Командный режим включён. Активных профилей — ${agents}. Независимое ревью обязательно.`
        : "Используется стандартная команда с независимым ревью."
      : "Командный режим выключен. Работает один исполнитель.");
    return applied;
  } catch {
    add("team", "fail", "Настройки проекта или профили агентов некорректны.", "Проверьте обязательные команды, роли и разрешённые пути.");
    return false;
  }
}

async function checkRemote(input: DiagnosticInput, add: AddCheck): Promise<GitLabRepository | undefined> {
  const { gitlabProjectId, baseBranch } = input.project.desired;
  let credentials;
  try {
    credentials = input.credentials();
    await input.gateway.checkConnection(credentials.origin, credentials.token);
    add("gitlab", "pass", "GitLab распознал учётную запись.");
  } catch {
    add("gitlab", "fail", "Не удалось подключиться к GitLab.", "Проверьте адрес сервера, доступность сети и срок действия токена.");
    add("repository", "skipped", "Нет подключения к GitLab.");
    add("branch", "skipped", "Нет подключения к GitLab.");
    return;
  }
  try {
    const remote = await input.gateway.project(credentials.origin, credentials.token, gitlabProjectId, baseBranch);
    if (remote.id !== gitlabProjectId) throw new Error();
    add("repository", "pass", "Репозиторий доступен для чтения.");
    add("branch", "pass", "Базовая ветка доступна в GitLab.");
    return remote;
  } catch (error) {
    if (error instanceof BranchUnavailableError) {
      add("repository", "pass", "Репозиторий доступен для чтения.");
      add("branch", "fail", "Не удалось прочитать базовую ветку.", "Проверьте имя ветки и доступ к ней в GitLab.");
    } else {
      add("repository", "fail", "Не удалось прочитать репозиторий.", "Проверьте ID проекта, статус архива и права учётной записи.");
      add("branch", "skipped", "Репозиторий недоступен.");
    }
  }
}

async function checkWorkspace(input: DiagnosticInput, add: AddCheck, remote?: GitLabRepository): Promise<boolean> {
  const { workspace, project } = input;
  if (!remote || !workspace.inspect) {
    add("checkout", "skipped", remote ? "Проверка локальной копии недоступна." : "Адрес репозитория не подтверждён.");
    add("dependencies", "skipped", "Локальная копия не проверена.");
    return false;
  }
  let inspection: WorkspaceInspection;
  try {
    inspection = project.active && project.active.cloneUrl !== remote.cloneUrl
      ? { checkout: "mismatch", dependencies: "unknown" }
      : await workspace.inspect(project.id, remote.cloneUrl, project.desired.baseBranch, remote.branchSha);
  } catch {
    add("checkout", "fail", "Не удалось безопасно прочитать рабочую копию.", "Проверьте каталог проекта и права исполнителя.");
    add("dependencies", "skipped", "Локальная копия недоступна.");
    return false;
  }
  const { checkout, dependencies } = inspection;
  if (checkout !== "ready" && checkout !== "stale") {
    if (checkout === "missing") {
      add("checkout", project.active ? "fail" : "warn", "Локальная копия отсутствует.", "Проверьте хранилище исполнителя и включите проект.");
    } else if (checkout === "no_branch") {
      add("checkout", "fail", "Локальная ссылка на базовую ветку отсутствует.", "Синхронизируйте базовую ветку с GitLab.");
    } else {
      add("checkout", "fail", "Не удалось подтвердить каталог проекта и адрес origin.", "Сверьте подключение и рабочую копию с администратором.");
    }
    add("dependencies", "skipped", "Нет проверенной локальной копии.");
    return false;
  }
  if (checkout === "stale") {
    add("checkout", "warn", "Версия базовой ветки в локальной копии отличается от GitLab. Команды проверят локальную версию.",
      "Для проверки актуального кода сначала синхронизируйте базовую ветку.");
  } else {
    add("checkout", "pass", "Адрес origin совпадает. Локальная базовая ветка доступна.");
  }
  if (dependencies === "missing") {
    add("dependencies", "warn", "Не найден каталог зависимостей Node.js.", "Подготовьте зависимости до запуска проверок без сети.");
  } else if (dependencies === "present") {
    add("dependencies", "pass", "Каталог зависимостей Node.js найден. Совместимость версий не проверялась.");
  } else {
    add("dependencies", "skipped", "Автоматическая проверка доступна для проектов с package.json в корне.");
  }
  return true;
}

async function checkRuntime(input: DiagnosticInput, path: string, add: AddCheck): Promise<boolean> {
  const { runtime, project } = input;
  if (!runtime) {
    add("isolation", "warn", "Проверка изоляции недоступна.", "Проверьте конфигурацию исполнителя.");
    add("codex", "skipped", "Проверка Codex CLI недоступна.");
    add("tasks", "skipped", "Состояние задач неизвестно.");
    return false;
  }
  try {
    const auth = await runtime.checkCodex(path);
    if (auth === "key-present") {
      add("codex", "warn", "Codex CLI доступен. Ключ API задан, его действительность не проверялась.");
    } else {
      add("codex", "pass", "Codex CLI доступен, вход выполнен.");
    }
  } catch {
    add("codex", "fail", "Не удалось проверить Codex CLI или вход.", "Проверьте установку CLI и авторизацию исполнителя.");
  }
  const isolated = await runtime.checkIsolation(path).catch(() => false);
  if (isolated === true) {
    add("isolation", "pass", "Изолированный запуск без сети доступен.");
  } else {
    add("isolation", "warn", "Изоляция команд выключена или недоступна.",
      "Проверьте установку Bubblewrap и параметр WORKER_EXECUTION_ISOLATION=bubblewrap.");
  }
  try {
    if (await runtime.hasUnfinishedTasks(project.id) === false) {
      add("tasks", "pass", "Незавершённых задач нет.");
      return isolated === true;
    }
    add("tasks", "warn", "Есть незавершённые задачи.", "Проверьте очередь проекта и дождитесь завершения работы.");
  } catch {
    add("tasks", "fail", "Состояние задач неизвестно.", "Проверьте доступность трекера и повторите диагностику.");
  }
  return false;
}

export async function diagnoseProject(input: DiagnosticInput): Promise<ProjectDiagnostics> {
  const { mode, project, runtime } = input;
  const checks: DiagnosticCheck[] = [];
  // Only fixed, public messages leave the server. Never include a command, remote URL, error or subprocess output.
  const add: AddCheck = (id, status, detail, hint, durationMs) => {
    checks.push({ id, label: labels[id], status, detail, ...(hint ? { hint } : {}),
      ...(typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
        ? { durationMs: Math.round(durationMs) } : {}) });
  };
  const applied = checkProject(input, add);
  const remote = await checkRemote(input, add);
  if (remote?.mrAccess === "likely") {
    add("permissions", "pass", "Роль допускает создание MR. Права токена и правила отправки веток не подтверждены.");
  } else if (remote?.mrAccess === "denied") {
    add("permissions", "warn", "Роль может быть недостаточной или MR отключены.", "Проверьте роль, разрешения токена и настройки MR в GitLab.");
  } else {
    add("permissions", remote ? "warn" : "skipped", "Недостаточно данных для оценки прав на создание MR.");
  }
  const checkout = await checkWorkspace(input, add, remote);
  const path = input.workspace.pathFor(project.id);
  const available = await checkRuntime(input, path, add);
  const canValidate = applied && checkout && available;
  let results: Awaited<ReturnType<DiagnosticsRuntime["validate"]>> | undefined;
  if (mode === "validate") {
    if (!canValidate || !runtime || !project.active) {
      add("validation", "fail", "Условия для безопасного запуска команд не выполнены.", "Устраните указанные проблемы и повторите диагностику.");
    } else {
      await input.beforeValidation();
      try {
        results = await runtime.validate(path, structuredClone(project.active.definition));
      } catch {
        add("validation", "fail", "Не удалось проверить проект в изоляции.", "Проверьте локальную копию и доступность изолированной среды.");
      }
    }
  }
  for (const [id, field] of commands) {
    const result = results?.[id];
    if (!project.desired[field]) {
      add(id, "skipped", "Команда не настроена.");
    } else if (!results) {
      add(id, "skipped", mode === "inspect" ? "Команда настроена. Диагностика её не запускает." : "Команда не запускалась.");
    } else if (result?.status === "pass") {
      add(id, "pass", "Команда завершилась успешно.", undefined, result.durationMs);
    } else if (result?.status === "skipped") {
      add(id, "skipped", "Исполнитель пропустил этот этап.");
    } else {
      add(id, "fail", "Команда не прошла проверку.", "Проверьте команду и наличие зависимостей для работы без сети.", result?.durationMs);
    }
  }
  add("model", "skipped", "Модель не вызывалась. Доступ и лимиты не проверялись.");
  add("publish", "skipped", "Отправка изменений и создание MR не выполнялись.");
  const status = checks.some(c => c.status === "fail") ? "fail" : checks.some(c => c.status === "warn") ? "warn" : "pass";
  return { projectId: project.id, projectRevision: project.revision, checkedAt: new Date().toISOString(), mode, status, canValidate, checks };
}
