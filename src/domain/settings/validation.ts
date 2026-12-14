import { validateAgentProfiles } from "../agentProfiles.js";
import { ConfigurationError } from "../../utils/errors.js";
import { validVisualQaSettings } from "../visualQaConfig.js";
import { SettingsError, type ProjectDefinition } from "./types.js";

export const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SettingsError(400, "Ожидается объект настроек.");
  return value as Record<string, unknown>;
};
export const string = (value: unknown, label: string, max = 200): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00\r\n]/.test(value)) {
    throw new SettingsError(400, `Некорректное поле: ${label}.`);
  }
  return value.trim();
};
export const revision = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new SettingsError(400, "Нужна версия настроек (expectedRevision).");
  return value;
};
export const validateOrigin = (value: unknown, allowed: string[]): string => {
  const input = string(value, "origin", 1000);
  let url: URL;
  try { url = new URL(input); } catch { throw new SettingsError(400, "Некорректный адрес GitLab."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      url.pathname !== "/" || !allowed.includes(url.origin)) {
    throw new SettingsError(400, "Адрес GitLab не разрешён конфигурацией сервера. Нужен HTTPS origin без пути и credentials.");
  }
  return url.origin;
};
export const validateDefinition = (input: unknown): ProjectDefinition => {
  const body = object(input);
  const optionalStrings = [
    "buildCommand", "typeCheckCommand", "securityScanCommand", "sastCommand", "coverageCommand",
    "coverageReportFile", "visualRegressionCommand", "visualQaDir", "visualQaPath", "previewDir", "previewPath", "model", "economyModel",
  ] as const;
  const fields = [
    "name", "connectionId", "gitlabProjectId", "baseBranch", "testCommand", "lintCommand",
    "timeoutSeconds", "maxFixAttempts", "maxReviewFixAttempts", "minCoveragePercent", "tokenBudget", "teamModeEnabled",
    "agentProfiles", "qaScenariosEnabled", "premergeAcceptanceEnabled", ...optionalStrings,
  ];
  if (Object.keys(body).some(key => !fields.includes(key))) throw new SettingsError(400, "Неизвестные поля настроек проекта.");
  const baseBranch = string(body.baseBranch, "baseBranch");
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(baseBranch) || /\.\.|\/\/|\/$|\.$|\.lock$/.test(baseBranch)) {
    throw new SettingsError(400, "Недопустимое имя базовой ветки.");
  }
  const gitlabProjectId = string(body.gitlabProjectId, "gitlabProjectId", 20);
  if (!/^[1-9][0-9]*$/.test(gitlabProjectId)) throw new SettingsError(400, "Нужен числовой ID GitLab-проекта.");
  const boundedInt = (value: unknown, min: number, max: number): number => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new SettingsError(400, "Значение лимита вне допустимого диапазона.");
    }
    return value;
  };
  const result: ProjectDefinition = {
    name: string(body.name, "name", 120), connectionId: string(body.connectionId, "connectionId", 80), gitlabProjectId, baseBranch,
    testCommand: string(body.testCommand, "testCommand", 4000), lintCommand: string(body.lintCommand, "lintCommand", 4000),
    timeoutSeconds: boundedInt(body.timeoutSeconds ?? 1800, 30, 7200),
    maxFixAttempts: boundedInt(body.maxFixAttempts ?? 2, 0, 5),
  };
  for (const key of optionalStrings) {
    const value = body[key];
    if (value === undefined || (typeof value === "string" && !value.trim())) continue;
    result[key] = string(value, key, key === "model" || key === "economyModel" ? 120 : 4000);
  }

  if (body.tokenBudget != null) result.tokenBudget = boundedInt(body.tokenBudget, 1, 1_000_000_000);
  if (body.agentProfiles !== undefined) {
    try {
      result.agentProfiles = validateAgentProfiles(body.agentProfiles);
    } catch (error) {
      if (error instanceof ConfigurationError) throw new SettingsError(400, error.message);
      throw error;
    }
  }
  if (body.teamModeEnabled !== undefined) {
    if (typeof body.teamModeEnabled !== "boolean") throw new SettingsError(400, "Проверьте флаг командного режима.");
    result.teamModeEnabled = body.teamModeEnabled;
  }
  if (body.qaScenariosEnabled !== undefined) {
    if (typeof body.qaScenariosEnabled !== "boolean") throw new SettingsError(400, "Проверьте флаг сценариев QA.");
    result.qaScenariosEnabled = body.qaScenariosEnabled;
  }
  if (!validVisualQaSettings(result)) {
    throw new SettingsError(400, "Visual QA требует относительный каталог сборки и путь страницы от корня сайта через /.");
  }
  if (body.premergeAcceptanceEnabled !== undefined) {
    if (typeof body.premergeAcceptanceEnabled !== "boolean") {
      throw new SettingsError(400, "Проверьте флаг приёмки перед слиянием.");
    }
    result.premergeAcceptanceEnabled = body.premergeAcceptanceEnabled;
  }
  if (!validVisualQaSettings({ visualQaDir: result.previewDir, visualQaPath: result.previewPath })) {
    throw new SettingsError(400, "Для предпросмотра укажите каталог сборки относительно корня проекта и путь страницы, начинающийся с /.");
  }
  if (result.previewDir && (!result.premergeAcceptanceEnabled || !result.buildCommand)) {
    throw new SettingsError(400, "Для предпросмотра включите приёмку перед слиянием и укажите команду сборки.");
  }
  const minCoverage = body.minCoveragePercent;
  if (minCoverage !== undefined && minCoverage !== null) {
    if (typeof minCoverage !== "number" || !Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 100) {
      throw new SettingsError(400, "Минимальное покрытие должно быть числом от 0 до 100.");
    }
    result.minCoveragePercent = minCoverage;
  }
  if (body.maxReviewFixAttempts !== undefined && body.maxReviewFixAttempts !== null) {
    result.maxReviewFixAttempts = boundedInt(body.maxReviewFixAttempts, 0, 5);
  }
  if ((result.coverageReportFile || result.minCoveragePercent !== undefined) && !result.coverageCommand) {
    throw new SettingsError(400, "Укажите команду проверки покрытия.");
  }
  if (result.coverageReportFile) {
    const path = result.coverageReportFile;
    if (/[\\:]/.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
      throw new SettingsError(400, "Укажите относительный путь к отчёту о покрытии через / внутри репозитория.");
    }
  }
  return result;
};
