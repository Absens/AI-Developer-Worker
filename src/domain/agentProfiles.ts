import { redactSecrets } from "../observability/redaction.js";
import { ConfigurationError } from "../utils/errors.js";

const roles = ["frontend", "backend", "qa", "general", "planner", "reviewer"] as const;
export interface AgentProfile {
  id: string;
  name: string;
  role: typeof roles[number];
  enabled: boolean;
  specialty: string;
  instructions: string;
  model?: string;
  budget?: number;
  writePaths: string[];
}

const fields = new Set(["id", "name", "role", "enabled", "specialty", "instructions", "model", "budget", "writePaths"]);
const readOnly = (role: AgentProfile["role"]): boolean => role === "planner" || role === "reviewer";

function safePath(path: string): boolean {
  if (typeof path !== "string" || path.length > 512 || /[\\:*?\[\]{}\x00-\x1f\x7f]/.test(path)) return false;
  return path.split("/").every(part =>
    !!part && part === part.trim() && !part.endsWith(".") && !/^(?:\.git|auth\.json|\.env(?:\..*)?)$/i.test(part));
}

/** Match a canonical relative file name, never a glob or a path outside the checkout. */
export function canAssignFile(profile: AgentProfile, file: string): boolean {
  if (!profile.enabled || readOnly(profile.role) || !safePath(file)) return false;
  return profile.writePaths.some(path =>
    path === "*" || (path.endsWith("/") ? file.startsWith(path) : file === path));
}

function label(value: unknown, max: number, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw new ConfigurationError(`Проверьте поле ${field} в профиле агента. Допустимо от 1 до ${max} символов.`);
  }
  return value.trim();
}

function parseProfile(value: unknown): AgentProfile {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !fields.has(key))) {
    throw new ConfigurationError("Проверьте поля профиля агента.");
  }
  const { id, name, role, enabled, specialty, instructions, model, budget, writePaths } = value as Record<string, unknown>;
  if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) {
    throw new ConfigurationError("ID агента должен начинаться с буквы и содержать до 32 строчных латинских букв, цифр и дефисов.");
  }
  const validRole = roles.find(option => option === role);
  if (!validRole || typeof enabled !== "boolean") {
    throw new ConfigurationError("Проверьте роль и признак активности агента.");
  }
  if (typeof instructions !== "string" || instructions.length > 3000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(instructions)) {
    throw new ConfigurationError("Инструкции агента должны быть текстом до 3000 символов.");
  }
  const displayName = label(name, 80, "name");
  const focus = label(specialty, 160, "specialty");
  if ([instructions, focus, displayName].some(field => redactSecrets(field) !== field)) {
    throw new ConfigurationError("Уберите токены, пароли и другие секреты из профиля агента.");
  }
  if (model !== undefined && (typeof model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(model))) {
    throw new ConfigurationError("Некорректное имя модели агента.");
  }
  if (budget !== undefined && (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1 || budget > 1_000_000_000)) {
    throw new ConfigurationError("Бюджет агента должен составлять от 1 до 1 000 000 000 токенов.");
  }
  if (!Array.isArray(writePaths) || writePaths.length > 16 || readOnly(validRole) !== (writePaths.length === 0)) {
    throw new ConfigurationError("Для исполнителя укажите от 1 до 16 путей. Планировщик и ревьюер работают только на чтение.");
  }
  if (new Set(writePaths).size !== writePaths.length) {
    throw new ConfigurationError("Уберите повторяющиеся пути в профиле агента.");
  }
  for (const path of writePaths) {
    if (path === "*" && writePaths.length === 1) continue;
    if (typeof path !== "string" || !safePath(path.endsWith("/") ? path.slice(0, -1) : path)) {
      throw new ConfigurationError("Нужен относительный путь к файлу, каталогу с / в конце или единственное значение *.");
    }
  }
  return {
    id, name: displayName, role: validRole, enabled, specialty: focus,
    instructions, ...(model !== undefined ? { model } : {}), ...(budget !== undefined ? { budget } : {}),
    writePaths: [...writePaths],
  };
}

export function validateAgentProfiles(value: unknown): AgentProfile[] {
  if (!Array.isArray(value) || value.length > 12) {
    throw new ConfigurationError("Можно настроить до 12 профилей агентов на проект.");
  }
  const profiles = Array.from(value, parseProfile);
  if (new Set(profiles.map(profile => profile.id)).size !== profiles.length) {
    throw new ConfigurationError("ID агентов в одном проекте должны быть уникальны.");
  }
  for (const role of ["planner", "reviewer"]) {
    if (profiles.filter(p => p.enabled && p.role === role).length > 1) {
      throw new ConfigurationError(`Допустим один активный агент с ролью ${role}.`);
    }
  }
  const workers = profiles.filter(p => !readOnly(p.role));
  if (workers.length && !workers.some(p => p.enabled)) {
    throw new ConfigurationError("Включите хотя бы одного исполнителя.");
  }
  return profiles;
}
