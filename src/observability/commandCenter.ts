import type { ConsoleTask, TaskLeaseRecord } from "../domain/taskTracker/types.js";
import { redactSecrets } from "./redaction.js";

const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const label = (value: unknown) => typeof value === "string" ? redactSecrets(value, 160) : "";
const runs = () => ({ calls: 0, completed: 0, unknown: 0, input: 0, cached: 0, output: 0, milliseconds: 0 });
type Usage = ReturnType<typeof runs> & { agent: string; model: string; project: string; taskId: string };
type Activity = { id: string; time: string; taskId: string; kind: string; message: string };

export function commandSnapshot(tasks: ConsoleTask[], leases: TaskLeaseRecord[], since: number) {
  const active = new Map(leases.filter(l => l.kind === "task").map(l => [l.taskId, l]));
  const usage = new Map<string, Usage>();
  const feed: Activity[] = [];
  const decisions: Activity[] = [];
  const rows = tasks.map(task => {
    const { id, status, updatedAt, priority } = task;
    const project = task.repositoryName ?? "";
    const lease = active.get(id);
    const agents = new Set<string>();
    let request = "";
    let fixes = 0;
    for (const e of task.events) {
      if (Date.parse(e.createdAt) < since) continue;
      const p = e.payload ?? {};
      if (lease && e.kind === "operator_request" && p.leaseId === lease.leaseId) request = label(p.action);
      if (lease && e.kind === "agent_started" && p.leaseId === lease.leaseId && p.agent) agents.add(label(p.agent));
      if (e.kind === "agent_usage") {
        const agent = label(p.agent) || "codex";
        agents.delete(agent);
        const model = label(p.model) || "CLI default";
        const key = JSON.stringify([id, agent, model]);
        const row = usage.get(key) ?? { ...runs(), agent, model, project, taskId: id };
        row.calls++;
        if (p.status === "completed") row.completed++;
        if (agent === "review_fix") fixes++;
        row.milliseconds += count(p.durationMs);
        const u = p.usage as Record<string, unknown> | undefined;
        if (!u || typeof u.input !== "number" || typeof u.output !== "number") row.unknown++;
        else {
          row.input += count(u.input);
          row.cached += count(u.cachedInput);
          row.output += count(u.output);
        }
        usage.set(key, row);
      }
      const entry = { id: e.id, time: e.createdAt, taskId: id, kind: e.kind, message: redactSecrets(e.message ?? "", 320) };
      if (e.kind === "independent_review") decisions.push(entry);
      if (e.kind !== "codex_command_progress") feed.push(entry);
    }
    for (const d of task.decisions) {
      if (Date.parse(d.createdAt) < since) continue;
      decisions.push({ id: d.id, time: d.createdAt, taskId: id, kind: d.kind,
        message: label(d.payload.reasoning) || label(d.payload.summary) || label(d.payload.recommendedMode) });
    }
    return { id, title: label(task.title), project, status, updatedAt, priority, fixes,
      worker: lease?.workerId, agents: [...agents], request };
  });
  const latest = (list: Activity[]) => list.sort((a,b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, 60);
  return { tasks: rows, usage: [...usage.values()], feed: latest(feed), decisions: latest(decisions),
    limited: tasks.length === 500, generatedAt: new Date().toISOString() };
}
