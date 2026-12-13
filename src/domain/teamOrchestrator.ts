import type { CodexExecution, CodexRunner, CodexRunOptions } from "../models/types.js";
import { withTeamWorkspace } from "../integrations/git/teamWorkspace.js";
import { redactSecrets } from "../observability/redaction.js";
import { PermanentTaskError } from "../utils/errors.js";

const roles = ["frontend", "backend", "qa"];
const strings = { type: "array", items: { type: "string" } };
const schema = {
  type: "object", additionalProperties: false, required: ["tasks"],
  properties: { tasks: { type: "array", items: {
    type: "object", additionalProperties: false, required: ["id", "role", "goal", "files", "dependsOn"],
    properties: {
      id: { type: "string" }, role: { type: "string", enum: roles },
      goal: { type: "string" }, files: strings, dependsOn: strings,
    },
  } } },
};
interface Assignment {
  id: string;
  role: string;
  goal: string;
  files: string[];
  dependsOn: string[];
}
const invalid = (): never => { throw new PermanentTaskError("Invalid team plan or conflicting file ownership."); };

export function planWaves(message: string, maxAgents = 4, concurrency = 2): Assignment[][] {
  let parsed;
  try { parsed = JSON.parse(message); } catch { return invalid(); }
  if (!Array.isArray(parsed?.tasks) || !parsed.tasks.length || parsed.tasks.length > Math.min(4, maxAgents)) return invalid();
  const tasks: Assignment[] = parsed.tasks;
  const ids = new Set<string>();
  const owned: string[] = [];
  for (const task of tasks) {
    if (typeof task?.id !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(task.id) || ids.has(task.id) ||
        !roles.includes(task.role) || typeof task.goal !== "string" || !task.goal.trim() || task.goal.length > 2000 ||
        !Array.isArray(task.files) || !task.files.length || task.files.length > 32 ||
        !Array.isArray(task.dependsOn) || task.dependsOn.length > 3) return invalid();
    ids.add(task.id);
    for (const file of task.files) {
      if (typeof file !== "string" || file.length > 512 || /[\\:*?\x00-\x1f]/.test(file)) return invalid();
      const name = file.normalize().toLowerCase();
      if (name.split("/").some(part => !part || !part.trim() || [".", "..", ".git", "auth.json"].includes(part) ||
          /^\.env(?:\.|$)/.test(part)) ||
          owned.some(other => name === other || name.startsWith(other + "/") || other.startsWith(name + "/"))) return invalid();
      owned.push(name);
    }
  }
  const waves: Assignment[][] = [];
  const done = new Set<string>();
  while (done.size < tasks.length) {
    const wave = tasks.filter(t => !done.has(t.id) && t.dependsOn.every(id => done.has(id))).slice(0, concurrency === 1 ? 1 : 2);
    if (!wave.length) return invalid();
    waves.push(wave);
    wave.forEach(t => done.add(t.id));
  }
  return waves;
}

function result(execution: CodexExecution, id: string): string {
  if (execution.process.exitCode || execution.process.timedOut || execution.question || execution.clarification) {
    throw new PermanentTaskError(`Team agent ${id} did not complete its assignment.`);
  }
  return execution.finalMessage?.trim() ?? "";
}

export async function runTeamImplementation(input: {
  repoPath: string;
  codex: CodexRunner;
  prompt: string;
  options: CodexRunOptions;
  policy?: { model?: string; maxAgents: number; concurrency: number };
  checkLease?: () => Promise<void>;
  report: (kind: string, message: string, ids: string[]) => Promise<void>;
}): Promise<CodexExecution> {
  const { codex, prompt, options, report, checkLease } = input;
  const { maxAgents, concurrency, model } = input.policy ?? { maxAgents: 4, concurrency: 2 };
  const runner = codex.forWorkspace?.bind(codex);
  if (!runner) throw new PermanentTaskError("Team mode requires isolated Codex runners.");
  const summaries: string[] = [];
  await withTeamWorkspace(input.repoPath, async workspace => {
    const plan = await runner(workspace.staging).runInitial([
      "Mode: team planner. Inspect the repository read-only. Return only a JSON plan with tasks.",
      `Use 1-${maxAgents} tasks with unique short lowercase slug id, role frontend/backend/qa, goal (max 2000 characters),`,
      "files (1-32 exact relative regular file paths per task, no shared ownership), dependsOn (array of task ids).",
      "Each task must change files. Specify shared contracts in goals. Parallelize independent tasks.",
      "Assign test writing to qa when relevant. Independent review runs separately. Do not implement.",
      prompt,
    ].join("\n"), undefined, { ...options, agent: "planner", sandbox: "read-only", outputSchema: schema });
    const waves = planWaves(result(plan, "planner"), maxAgents, concurrency);
    for (const wave of waves) {
      await checkLease?.();
      const ids = wave.map(t => t.role + "/" + t.id);
      await report("team_wave_started", "Начали работу " + ids.join(", "), ids);
      const results = await Promise.allSettled(wave.map(async task => {
        let summary = "";
        const patch = await workspace.collect(task.files, async path => {
          const execution = await runner(path).runInitial([
            `Mode: team specialist ${task.role}. Only implement the assignment below in this isolated clone.`,
            "Dependencies are integrated. Edit only assigned files. No commits, push, dependency installs or changes outside the clone.",
            "Return a short change summary. The full request below is context only.",
            JSON.stringify(task), prompt,
          ].join("\n"), undefined, { ...options, agent: task.role + "/" + task.id, model, sandbox: "workspace-write" });
          summary = task.id + ": " + redactSecrets(result(execution, task.id)).slice(0, 1000);
        });
        return { patch, summary };
      }));
      for (const [index, result] of results.entries()) {
        const id = ids[index]!;
        await report("team_agent_result",
          id + (result.status === "fulfilled" ? " · патч прошёл проверку файлов" : " · патч не принят"), [id]);
      }
      const completed = results.map(r => {
        if (r.status === "rejected") throw r.reason;
        return r.value;
      });
      await workspace.integrate(completed.map(r => r.patch));
      summaries.push(...completed.map(r => r.summary));
      await report("team_wave_completed", "Завершили работу " + ids.join(", "), ids);
    }
  }, checkLease);
  return { process: { exitCode: 0, stdout: "", stderr: "" }, finalMessage: summaries.join("\n") };
}
