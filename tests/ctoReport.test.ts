import { describe, expect, it, vi } from "vitest";
import { InMemoryTaskTrackerClient } from "../src/domain/taskTracker/index.js";
import { InMemoryTelegramAssistantStore } from "../src/domain/telegramAssistant/store.js";
import { buildCtoReport, CtoReportScheduler } from "../src/domain/telegramAssistant/ctoReport.js";

const now = new Date("2026-12-12T06:00:00Z");
const fixture = () => {
  const tracker = new InMemoryTaskTrackerClient();
  vi.spyOn(tracker, "getRepositoryTaskSummary").mockImplementation(async (name) => ({
    statusCounts: { awaiting_human: name === "api" ? 1 : 0, review: 1, failed: 2 },
    oldestWaitingIds: name === "api" ? ["task_123"] : [],
    activity: { created: 3, completed: 2 },
  }));
  return {
    tracker, repositories: ["web", "api", "api"],
    store: new InMemoryTelegramAssistantStore(),
    telegram: { sendMessage: vi.fn().mockResolvedValue({}) },
    codex: { answerProjectQuestion: vi.fn().mockResolvedValue({ answer: "Проверить API_TOKEN=secret" }) },
    config: { adminId: "42", time: "09:00", timeZone: "Europe/Moscow", useCodex: false },
    onError: vi.fn(),
  };
};

describe("CTO report", () => {
  it("uses local days, catches up on startup and survives a restart with persisted state", async () => {
    const input = fixture();
    const scheduler = new CtoReportScheduler(input);
    await scheduler.tick(new Date(now.getTime() - 1));
    expect(input.telegram.sendMessage).not.toHaveBeenCalled();
    await scheduler.tick(now);
    await new CtoReportScheduler(input).tick(new Date("2026-12-12T20:55:00Z"));
    expect(input.telegram.sendMessage).toHaveBeenCalledTimes(1);
    expect(input.telegram.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      chatId: "42", text: expect.stringContaining("За 24 часа создано 6 · Завершено 4"),
    }));
    expect(input.telegram.sendMessage.mock.calls[0]?.[0].text).toContain("1. api · Ответить на вопрос по task_123");
    await scheduler.tick(new Date("2026-12-13T10:00:00Z"));
    expect(input.telegram.sendMessage).toHaveBeenCalledTimes(2);
    expect(input.codex.answerProjectQuestion).not.toHaveBeenCalled();
  });

  it("retries Telegram without repeating Codex or recording a failed delivery", async () => {
    const input = fixture();
    input.config.useCodex = true;
    input.telegram.sendMessage.mockRejectedValueOnce(new Error("offline"));
    const scheduler = new CtoReportScheduler(input);
    await expect(scheduler.tick(now)).rejects.toThrow("offline");
    await scheduler.tick(now);
    expect(input.telegram.sendMessage).toHaveBeenCalledTimes(2);
    expect(input.codex.answerProjectQuestion).toHaveBeenCalledOnce();
    expect(input.telegram.sendMessage.mock.calls[1]?.[0].text).toContain("API_TOKEN=[redacted]");
  });

  it("retries persistence without resending after Telegram has acknowledged the message", async () => {
    const input = fixture();
    vi.spyOn(input.store, "saveOffset").mockRejectedValueOnce(new Error("db offline"));
    const scheduler = new CtoReportScheduler(input);
    await expect(scheduler.tick(now)).rejects.toThrow("db offline");
    await scheduler.tick(now);
    await new CtoReportScheduler(input).tick(now);
    expect(input.telegram.sendMessage).toHaveBeenCalledOnce();
  });

  it("keeps all totals and stays within the Telegram limit when Codex fails", async () => {
    const input = fixture();
    input.repositories = Array.from({ length: 200 }, (_, i) => "repo-" + i);
    input.codex.answerProjectQuestion.mockRejectedValue(new Error("offline"));
    const text = await buildCtoReport(input, now, "UTC");
    expect(text).toContain("Проектов 200");
    expect(text).toContain("Завершено 400");
    expect(text.length).toBeLessThan(4096);
    expect(text).not.toContain("offline");
  });

  it("stops scheduling and waits for active delivery", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const input = fixture();
      const scheduler = new CtoReportScheduler(input);
      scheduler.start();
      await scheduler.stop();
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(input.telegram.sendMessage).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
