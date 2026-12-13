import { parseTelegramAssistantConfig } from "../../config.js";
import type { TokenCipher } from "./tokenCipher.js";
import { SettingsError, type SettingsDocument } from "./types.js";

export const agentDefaults = {
  telegramEnabled: false, adminIds: "", taskCreationEnabled: false,
  independentReviewerEnabled: false, memoryEnabled: false, projectManagerEnabled: false, selfImprovementRepository: "",
  ctoEnabled: false, ctoAdminId: "", ctoTime: "09:00", ctoTimeZone: "UTC", ctoUseCodex: false,
};
export type AgentOptions = typeof agentDefaults;
export interface ManagedAgents {
  revision: number;
  options: AgentOptions;
  encryptedToken?: string;
}

export const telegramConfig = (a: AgentOptions, token?: string) => parseTelegramAssistantConfig({
  TELEGRAM_ASSISTANT_ENABLED: String(a.telegramEnabled),
  TELEGRAM_ASSISTANT_BOT_TOKEN: token,
  TELEGRAM_ADMIN_USER_IDS: a.adminIds,
  TELEGRAM_TASK_CREATION_ENABLED: String(a.taskCreationEnabled),
  TELEGRAM_SELF_IMPROVEMENT_REPOSITORY: a.telegramEnabled ? a.selfImprovementRepository : "",
  TELEGRAM_CTO_ENABLED: String(a.telegramEnabled && a.ctoEnabled),
  TELEGRAM_CTO_ADMIN_ID: a.ctoAdminId,
  TELEGRAM_CTO_TIME: a.ctoTime,
  TELEGRAM_CTO_TIME_ZONE: a.ctoTimeZone,
  TELEGRAM_CTO_USE_CODEX: String(a.ctoUseCodex),
  TELEGRAM_GROUP_MODE: "private_only",
});

export function updateAgents(data: SettingsDocument, input: Record<string, unknown>, cipher: TokenCipher) {
  const options = { ...agentDefaults };
  for (const [key, fallback] of Object.entries(agentDefaults)) {
    // Older consoles omit this option. Preserve the current gate on unrelated saves.
    const value = key === "independentReviewerEnabled" && input[key] === undefined
      ? data.agents?.options.independentReviewerEnabled ?? false : input[key];
    if (typeof value !== typeof fallback || (typeof value === "string" && value.length > 512)) {
      throw new SettingsError(400, "Проверьте поля настроек агентов.");
    }
    Object.assign(options, { [key]: typeof value === "string" ? value.trim() : value });
  }
  const ids = options.adminIds.split(",").map(id => id.trim());
  if ((options.telegramEnabled || options.adminIds) && ids.some(id => !/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    throw new SettingsError(400, "Укажите числовые ID администраторов Telegram через запятую.");
  }
  options.adminIds = [...new Set(ids)].join(",");
  if (options.selfImprovementRepository && !data.projects.some(p => p.id === options.selfImprovementRepository)) {
    throw new SettingsError(400, "Выберите существующий проект для самоулучшения.");
  }
  let encryptedToken = data.agents?.encryptedToken;
  if (input.botToken !== undefined && input.botToken !== "") {
    if (typeof input.botToken !== "string" || !/^\d{1,16}:[\w-]{25,128}$/.test(input.botToken)) {
      throw new SettingsError(400, "Неверный формат токена Telegram.");
    }
    encryptedToken = cipher.seal(input.botToken, "telegram");
  }
  if (options.telegramEnabled && !encryptedToken) throw new SettingsError(400, "Укажите токен Telegram.");
  try { telegramConfig(options, "validation"); }
  catch { throw new SettingsError(400, "Проверьте ID получателя, время и часовой пояс отчёта CTO."); }
  data.agents = { options, encryptedToken, revision: data.revision + 1 };
}
