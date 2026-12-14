import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { SelfImprovement } from "../src/domain/telegramAssistant/selfImprovement.js";
import { FileMemoryStore } from "../src/domain/memoryStore.js";
import { premergeReport, previewArtifact } from "../src/domain/premerge.js";
import { previewAvailable, readAsset } from "../src/integrations/acceptancePreviewStore.js";
import { AssistantLearning } from "../src/domain/telegramAssistant/learning.js";
import { parseMemoryConfig } from "../src/config.js";
import { buildApplication } from "../src/app.js";

const STATUS_MAP = JSON.stringify({
  open: { statuses: ["Open"] },
  in_progress: { statuses: ["In Progress"], transition: "start" },
  waiting_for_answer: { statuses: ["Waiting"], transition: "wait" },
  review: { statuses: ["Review"], transition: "review" },
  failed: { statuses: ["Failed"] },
  done: { statuses: ["Done"], transition: "done" },
});

const SMOKE_TEST_TIMEOUT_MS = 30_000;

const runGit = (args: string[], cwd: string): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
  }).trim();

const createTempWorkspace = () => mkdtempSync(join(tmpdir(), "ai-worker-smoke-"));

const readJsonBody = async (request: IncomingMessage): Promise<any> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }
  if (chunks.length === 0) {
    return undefined;
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

const startMockServer = async (remotePath?: string) => {
  const trackerComments: Array<{ text: string }> = [];
  const transitions: string[] = [];
  let attachmentDownloadCount = 0;
  const mergeRequests: Array<{
    sourceBranch: string;
    web_url: string;
    title: string;
    description?: string;
  }> = [];
  const searchBodies: any[] = [];
  const issue = {
    id: "1",
    key: "DEV-100",
    summary: "Smoke task",
    description: "Create a smoke artifact",
    createdAt: "2026-03-10T00:00:00.000Z",
    updatedAt: "2026-03-10T00:00:00.000Z",
    queue: {
      key: "FRONTEND",
      display: "Frontend",
    },
    status: {
      key: "open",
      display: "Open",
    },
  };

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (method === "POST" && url.pathname === "/tracker/v3/issues/_search") {
      searchBodies.push(await readJsonBody(request));
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify([issue]));
      return;
    }

    if (method === "GET" && url.pathname === "/tracker/v3/issues/DEV-100") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(issue));
      return;
    }

    if (method === "GET" && url.pathname === "/tracker/v3/issues/DEV-100/transitions") {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify([
          {
            id: "start",
            key: "start",
            display: "Start progress",
            to: {
              key: "inProgress",
              display: "In Progress",
            },
          },
          {
            id: "review",
            key: "review",
            display: "Send to review",
            to: {
              key: "review",
              display: "Review",
            },
          },
          {
            id: "wait",
            key: "wait",
            display: "Wait for answer",
            to: {
              key: "waiting",
              display: "Waiting",
            },
          },
          {
            id: "fail",
            key: "fail",
            display: "Fail",
            to: {
              key: "failed",
              display: "Failed",
            },
          },
        ]),
      );
      return;
    }

    if (method === "GET" && url.pathname === "/tracker/v3/issues/DEV-100/comments") {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify(
          trackerComments.map((comment, index) => ({
            id: String(index + 1),
            text: comment.text,
            createdAt: new Date(Date.UTC(2026, 2, 10, 0, index, 0)).toISOString(),
            createdBy: { display: "worker" },
          })),
        ),
      );
      return;
    }

    if (method === "GET" && url.pathname === "/tracker/v3/issues/DEV-100/attachments") {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify([
          {
            id: "img-1",
            name: "screen.png",
            mimetype: "image/png",
            size: 8,
            metadata: { size: "1x1" },
          },
        ]),
      );
      return;
    }

    if (
      method === "GET" &&
      url.pathname === "/tracker/v3/issues/DEV-100/attachments/img-1/screen.png"
    ) {
      attachmentDownloadCount += 1;
      response.setHeader("Content-Type", "image/png");
      response.end(Buffer.from("89504e470d0a1a0a", "hex"));
      return;
    }

    if (method === "POST" && url.pathname === "/tracker/v3/issues/DEV-100/comments") {
      const body = await readJsonBody(request);
      trackerComments.push({ text: body.text });
      response.statusCode = 201;
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ ok: true }));
      return;
    }

    if (
      method === "POST" &&
      url.pathname.startsWith("/tracker/v3/issues/DEV-100/transitions/") &&
      url.pathname.endsWith("/_execute")
    ) {
      const transition = url.pathname.split("/")[6];
      if (!transition) {
        response.statusCode = 400;
        response.end("Missing transition");
        return;
      }
      transitions.push(transition);
      if (transition === "start") {
        issue.status = { key: "inProgress", display: "In Progress" };
      } else if (transition === "review") {
        issue.status = { key: "review", display: "Review" };
      } else if (transition === "wait") {
        issue.status = { key: "waiting", display: "Waiting" };
      } else if (transition === "fail") {
        issue.status = { key: "failed", display: "Failed" };
      }
      response.statusCode = 204;
      response.end();
      return;
    }

    if (method === "GET" && url.pathname === "/gitlab/api/v4/projects/1/merge_requests") {
      const sourceBranch = url.searchParams.get("source_branch");
      const opened = mergeRequests.filter((mr) => mr.sourceBranch === sourceBranch);
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify(
          opened.map((mr, index) => ({
            id: index + 1,
            iid: index + 1,
            web_url: mr.web_url,
            title: mr.title,
            source_branch: mr.sourceBranch,
            target_branch: "main",
          })),
        ),
      );
      return;
    }

    if (remotePath && method === "GET" && url.pathname === "/gitlab/api/v4/projects/1/merge_requests/1" && mergeRequests[0]) {
      const mr = mergeRequests[0];
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({
        id: 1, iid: 1, web_url: mr.web_url, title: mr.title, state: "opened", draft: mr.title.startsWith("Draft: "),
        source_branch: mr.sourceBranch, target_branch: "main",
        sha: runGit(["rev-parse", "refs/heads/" + mr.sourceBranch], remotePath),
      }));
      return;
    }

    if (method === "POST" && url.pathname === "/gitlab/api/v4/projects/1/merge_requests") {
      const body = await readJsonBody(request);
      const webUrl = "http://127.0.0.1/gitlab/project/-/merge_requests/1";
      mergeRequests.push({
        sourceBranch: body.source_branch,
        title: body.title,
        web_url: webUrl,
        description: body.description,
      });
      response.statusCode = 201;
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          id: 1,
          iid: 1,
          web_url: webUrl,
          title: body.title,
          source_branch: body.source_branch,
          target_branch: body.target_branch,
        }),
      );
      return;
    }

    response.statusCode = 404;
    response.end(`${method} ${url.pathname}`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unable to determine mock server address.");
  }

  return {
    server,
    port: address.port,
    trackerComments,
    transitions,
    mergeRequests,
    searchBodies,
    get attachmentDownloadCount() {
      return attachmentDownloadCount;
    },
  };
};

const reviewerStub = [
  "if (stdin.includes('independent code reviewer')) {",
  "  if (typeof custom !== 'undefined' && custom && (!args.includes('custom-review') || !stdin.includes('Verify artifacts'))) process.exit(15);",
  "  if (args.includes('resume') || args[args.indexOf('--sandbox') + 1] !== 'read-only' || !args.includes('--output-schema')) process.exit(3);",
  "  const commit = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();",
  "  if (!stdin.includes(commit)) process.exit(4);",
  "  fs.writeSync(1, JSON.stringify({type:'turn.completed', usage:{input_tokens:5,cached_input_tokens:2,output_tokens:1}}));",
  "  const lessons = stdin.includes('For lessons,') ? {architecture:'Use a single transaction per import.',repair:'',review:''} : undefined;",
  "  const reject = typeof reviewRepair !== 'undefined' && reviewRepair && !fs.existsSync('repaired.txt');",
  "  const checks = Object.fromEntries(['product','architecture','logic','security','qa','ui'].map(k => [k,{status:'passed',reason:'OK'}]));",
  "  if (reject) checks.logic = {status:'failed', reason:'Handle empty rows'};",
  "  fs.writeFileSync(outputPath, JSON.stringify({commit, lessons, checks, verdict:reject?'request_changes':'approve', summary:'Reviewed', blockers:reject?['Handle empty rows']:[], warnings:['Check docs']}));",
  "  process.exit(0);",
  "}",
];

describe("worker smoke", () => {
  const cleanupPaths: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    while (cleanupPaths.length > 0) {
      const path = cleanupPaths.pop();
      if (path) {
        rmSync(path, { recursive: true, force: true });
      }
    }
  });

  it("processes a task end-to-end against mock Tracker and GitLab while skipping repo hooks by default", async () => {
    const workspace = createTempWorkspace();
    cleanupPaths.push(workspace);

    const remotePath = join(workspace, "remote.git");
    const seedPath = join(workspace, "seed");
    const repoPath = join(workspace, "project");
    const hooksPath = join(workspace, "hooks");
    const codexScriptPath = join(workspace, "codex-smoke.js");
    const codexArgsPath = join(workspace, "codex-args.jsonl");
    const statusMapFilePath = join(workspace, "trackerStatusMap.json");

    runGit(["init", "--bare", remotePath], workspace);
    runGit(["init", "--initial-branch=main", seedPath], workspace);
    runGit(["config", "user.email", "smoke@example.com"], seedPath);
    runGit(["config", "user.name", "Smoke Worker"], seedPath);
    writeFileSync(join(seedPath, "README.md"), "# seed\n", "utf8");
    runGit(["add", "README.md"], seedPath);
    runGit(["commit", "-m", "seed"], seedPath);
    runGit(["remote", "add", "origin", remotePath], seedPath);
    runGit(["push", "-u", "origin", "main"], seedPath);
    runGit(["symbolic-ref", "HEAD", "refs/heads/main"], remotePath);

    runGit(["clone", "--branch", "main", remotePath, repoPath], workspace);
    runGit(["config", "user.email", "worker@example.com"], repoPath);
    runGit(["config", "user.name", "AI Worker"], repoPath);
    mkdirSync(hooksPath, { recursive: true });
    writeFileSync(
      join(hooksPath, "pre-commit"),
      "#!/bin/sh\necho hook should not run >&2\nexit 1\n",
      "utf8",
    );
    chmodSync(join(hooksPath, "pre-commit"), 0o755);
    runGit(["config", "core.hooksPath", hooksPath], repoPath);

    writeFileSync(
      codexScriptPath,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const args = process.argv.slice(2);",
        `const argsLogPath = ${JSON.stringify(codexArgsPath)};`,
        "const imagePaths = args.flatMap((arg, index) => arg === '--image' ? [args[index + 1]] : []);",
        "fs.appendFileSync(argsLogPath, JSON.stringify(args) + '\\n', 'utf8');",
        "const outputIndex = args.indexOf('--output-last-message');",
        "const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : undefined;",
        "const stdin = fs.readFileSync(0, 'utf8');",
        ...reviewerStub,
        "if (imagePaths.length === 0 || imagePaths.some((imagePath) => !imagePath || !fs.existsSync(imagePath))) {",
        "  process.stderr.write('expected --image path to exist\\n');",
        "  process.exit(2);",
        "}",
        "const isAnalysis = stdin.includes('Mode: analysis-only');",
        "const target = path.join(process.cwd(), 'smoke-output.txt');",
        "if (outputPath) {",
        "  fs.writeFileSync(outputPath, isAnalysis ? 'READY_FOR_IMPLEMENTATION\\n' : 'implementation complete\\n', 'utf8');",
        "}",
        "if (!isAnalysis) {",
        "  fs.writeFileSync(target, 'generated by codex smoke\\n', 'utf8');",
        "}",
        "process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thread-smoke' }) + '\\n');",
        "process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) + '\\n');",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(statusMapFilePath, STATUS_MAP, "utf8");

    const mockServer = await startMockServer();
    try {
      const env = {
        INDEPENDENT_REVIEWER_ENABLED: "true",
        TRACKER_TOKEN: "tracker-token",
        TRACKER_ORG_ID: "org-id",
        TRACKER_DEFAULT_QUEUE: "FRONTEND",
        TRACKER_TAG: "ai_dev",
        TRACKER_API_BASE_URL: `http://127.0.0.1:${mockServer.port}/tracker/v3`,
        TRACKER_STATUS_MAP_FILE: statusMapFilePath,
        GITLAB_URL: `http://127.0.0.1:${mockServer.port}/gitlab`,
        GITLAB_TOKEN: "gitlab-token",
        GITLAB_PROJECT_ID: "1",
        REPO_PATH: repoPath,
        BASE_BRANCH: "main",
        POLL_INTERVAL_MINUTES: "30",
        CODEX_CLI_COMMAND: "node",
        CODEX_CLI_ARGS_JSON: JSON.stringify([codexScriptPath]),
        TEST_COMMAND: `node -e "process.exit(0)"`,
        LINT_COMMAND: `node -e "process.exit(0)"`,
        MAX_FIX_ATTEMPTS: "2",
        WORKER_ID: "worker-1",
        WORKER_RUN_ONCE: "true",
      };

      const { orchestrator } = buildApplication(env);
      const outcome = await orchestrator.runOnce();

      expect(outcome).toBe("processed");
      expect(readFileSync(join(repoPath, "smoke-output.txt"), "utf8")).toContain(
        "generated by codex smoke",
      );
      expect(runGit(["branch", "--show-current"], repoPath)).toBe("feature/ai-task-DEV-100");
      expect(runGit(["rev-list", "--count", "main..HEAD"], repoPath)).toBe("1");
      expect(runGit(["log", "-1", "--pretty=%s"], repoPath)).toBe("feat: implement DEV-100");
      expect(mockServer.searchBodies).toEqual([
        { query: '"Queue": "FRONTEND" AND "Tags": "ai_dev"' },
        { query: '"Queue": "FRONTEND" AND "Tags": "ai_dev"' },
      ]);
      expect(mockServer.transitions).toEqual(["start", "review"]);
      expect(mockServer.trackerComments.some(c => c.text.includes("Reviewer ·") && c.text.includes("Check docs"))).toBe(true);
      expect(mockServer.mergeRequests).toHaveLength(1);
      expect(mockServer.mergeRequests[0]?.description).toContain("## Summary");
      expect(mockServer.mergeRequests[0]?.description).toContain("## Testing");
      expect(mockServer.mergeRequests[0]?.description).toContain("Build: skipped");
      expect(mockServer.mergeRequests[0]?.description).toContain("DEV-100");
      expect(
        mockServer.trackerComments.some((comment) => comment.text.startsWith("AI MR:")),
      ).toBe(true);
      const codexInvocationArgs = readFileSync(codexArgsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(codexInvocationArgs.some((args) => args.includes("--image"))).toBe(true);
      expect(mockServer.attachmentDownloadCount).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        mockServer.server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, SMOKE_TEST_TIMEOUT_MS);

  const chrome = [process.env.VISUAL_QA_CHROMIUM_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium"].find(p => p && existsSync(p));
  it.each(["native", "review-repair", "review-budget", "team", "profiles", "profiles-budget", "pause", "stop", "budget", "economy", "self-improvement",
    ...(process.platform === "linux" ? ["premerge"] : []),
    ...(chrome ? ["visual-qa", "qa-defect", "qa-repair"] : [])])("processes a %s task end-to-end without Yandex comments", async (mode) => {
    const workspace = createTempWorkspace();
    cleanupPaths.push(workspace);

    const remotePath = join(workspace, "remote.git");
    const seedPath = join(workspace, "seed");
    const repoPath = join(workspace, "project");
    const codexScriptPath = join(workspace, "codex-internal-smoke.js");
    const interactive = mode === "qa-defect" || mode === "qa-repair";
    const visual = interactive || mode === "visual-qa";
    const custom = mode.startsWith("profiles");
    const premerge = mode === "premerge";
    const criteria = [
      { id: "C1", text: "Build passes.", check: "Проверить сборку сайта.", scenario: null },
      ...(chrome ? [{
        id: "C2", text: "Show displays the generated message.", check: "Нажать Show и сверить сообщение.",
        scenario: {
          title: "Показ сообщения", steps: [{ action: "click", label: "Show", value: "" }],
          expect: "text", label: "", value: "generated by internal codex smoke",
        },
      }] : []),
    ];
    if (visual || premerge) vi.stubEnv("VISUAL_QA_CHROMIUM_PATH", chrome);

    runGit(["init", "--bare", remotePath], workspace);
    runGit(["init", "--initial-branch=main", seedPath], workspace);
    runGit(["config", "user.email", "smoke@example.com"], seedPath);
    runGit(["config", "user.name", "Smoke Worker"], seedPath);
    writeFileSync(join(seedPath, "README.md"), "# seed\n", "utf8");
    runGit(["add", "README.md"], seedPath);
    if (premerge) {
      const archive = join(workspace, "previews");
      mkdirSync(archive);
      vi.stubEnv("WORKER_PREVIEW_ROOT", archive);
      writeFileSync(join(seedPath, ".gitignore"), "/site/\n");
      writeFileSync(join(seedPath, "build.cjs"), [
        "const fs = require('node:fs');",
        "if (fs.existsSync('.git')) throw new Error('Expected a clean validation tree without git metadata');",
        "const message = fs.readFileSync('internal-output.txt', 'utf8').trim();",
        "fs.mkdirSync('site', { recursive: true });",
        "fs.writeFileSync('site/index.html', '<!doctype html><button>Show</button><output></output><script src=/app.js></script>');",
        `fs.writeFileSync('site/app.js', 'document.querySelector("button").onclick = () => document.querySelector("output").textContent = ' + JSON.stringify(message));`,
      ].join("\n"));
      runGit(["add", ".gitignore", "build.cjs"], seedPath);
    }
    if (mode === "self-improvement") {
      mkdirSync(join(seedPath, "src/domain/projectManager"), { recursive: true });
      writeFileSync(join(seedPath, "package.json"), '{"name":"ai-developer-worker","type":"module"}');
      writeFileSync(join(seedPath, "src/domain/projectManager/promptBuilder.ts"), "return snapshotJson.slice(0, maxChars);");
      runGit(["add", "."], seedPath);
    }
    runGit(["commit", "-m", "seed"], seedPath);
    runGit(["remote", "add", "origin", remotePath], seedPath);
    runGit(["push", "-u", "origin", "main"], seedPath);
    runGit(["symbolic-ref", "HEAD", "refs/heads/main"], remotePath);

    runGit(["clone", "--branch", "main", remotePath, repoPath], workspace);
    runGit(["config", "user.email", "worker@example.com"], repoPath);
    runGit(["config", "user.name", "AI Worker"], repoPath);

    writeFileSync(
      codexScriptPath,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const args = process.argv.slice(2);",
        "const outputIndex = args.indexOf('--output-last-message');",
        "const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : undefined;",
        "const stdin = fs.readFileSync(0, 'utf8');",
        "const isAnalysis = stdin.includes('Mode: analysis-only');",
        `const reviewRepair = ${mode.startsWith("review-")};`,
        `const custom = ${custom};`,
        ...reviewerStub,
        `const criteria = ${JSON.stringify(premerge ? criteria : [])};`,
        "if (criteria.length && stdin.includes('independent acceptance planner')) {",
        "  if (args.includes('resume') || args[args.indexOf('--sandbox') + 1] !== 'read-only' || !args.includes('--output-schema')) process.exit(19);",
        "  if (fs.existsSync('internal-output.txt') || !criteria.every(c => stdin.includes(c.text))) process.exit(20);",
        "  fs.writeFileSync(outputPath, JSON.stringify({ criteria }));",
        "  fs.writeSync(1, JSON.stringify({type:'turn.completed', usage:{input_tokens:3,cached_input_tokens:0,output_tokens:1}}));",
        "  process.exit(0);",
        "}",
        "if (!isAnalysis && !criteria.every(c => stdin.includes(c.check))) process.exit(21);",
        "if (stdin.startsWith('Mode: independent review repair')) {",
        "  if (!stdin.includes('Handle empty rows')) process.exit(17);",
        "  fs.writeFileSync('repaired.txt', 'ok');",
        "}",
        `const economy = ${mode === "economy"};`,
        "if (economy && !isAnalysis && (!args.includes('small-model') || args.includes('resume'))) process.exit(14);",
        "if (stdin.startsWith('Mode: team')) fs.writeSync(1, JSON.stringify({type:'turn.completed',usage:{input_tokens:4,cached_input_tokens:2,output_tokens:1}}));",
        "if (stdin.startsWith('Mode: team planner')) {",
        "  if (custom) {",
        "    if (!args.includes('read-only') || !args.includes('custom-plan') || !stdin.includes('Plan artifacts') || !stdin.includes('api-dev')) process.exit(16);",
        "    fs.writeFileSync(outputPath, JSON.stringify({tasks:[{id:'api',role:'api-dev',files:['internal-output.txt'],goal:'API',dependsOn:[]}]}));",
        "    process.exit(0);",
        "  }",
        "  if (!stdin.includes('Approved planning context')) process.exit(12);",
        "  if (!args.includes('read-only') || args.includes('resume')) process.exit(9);",
        "  fs.writeFileSync(outputPath, JSON.stringify({tasks:[",
        "    {id:'api',role:'backend',files:['internal-output.txt'],goal:'API',dependsOn:[]},",
        "    {id:'ui',role:'frontend',files:['frontend.txt'],goal:'UI',dependsOn:[]},",
        "    {id:'tests',role:'qa',files:['test.txt'],goal:'Test',dependsOn:['api','ui']}",
        "  ]})); process.exit(0);",
        "}",
        "if (stdin.startsWith('Mode: team specialist')) {",
        "  if (!args.includes('workspace-write') || args.includes('resume')) process.exit(10);",
        "  const role = stdin.split(' ')[3].split('.')[0];",
        "  if (role === 'qa' && (!fs.existsSync('frontend.txt') || !fs.existsSync('internal-output.txt'))) process.exit(11);",
        "  if (custom && (role !== 'api-dev' || !args.includes('custom-code') || !stdin.includes('Implement artifacts'))) process.exit(18);",
        "  const files = {'api-dev':'internal-output.txt', qa:'test.txt', frontend:'frontend.txt', backend:'internal-output.txt'};",
        "  fs.writeFileSync(files[role], 'generated by internal codex smoke');",
        "  fs.writeFileSync(outputPath, role); process.exit(0);",
        "}",
        "const target = path.join(process.cwd(), 'internal-output.txt');",
        `const visual = ${visual};`,
        `const interactive = ${interactive};`,
        `const repair = ${mode === "qa-repair"};`,
        `const calls = ${JSON.stringify(join(workspace, "plan-calls"))};`,
        "if (interactive && stdin.includes('functional QA planner')) {",
        "  if (!stdin.includes('Calculate') || !args.includes('read-only') || args.includes('resume')) process.exit(8);",
        "  fs.appendFileSync(calls, 'x');",
        "  const steps = [{action:'fill',label:'Quantity',value:'3'},{action:'click',label:'Calculate',value:''}];",
        "  fs.writeFileSync(outputPath, JSON.stringify({cases:[{title:'Cart total',steps,expect:'text',label:'',value:'Total 30'}]}));",
        "  process.exit(0);",
        "}",
        "if (visual && stdin.includes('visual QA reviewer')) {",
        "  const images = args.flatMap((v,i) => v === '--image' ? [fs.readFileSync(args[i+1])] : []);",
        "  if (images.length !== 2 || images[0].readUInt32BE(16) !== 1440 || images[1].readUInt32BE(16) !== 390) process.exit(5);",
        "  if (!stdin.includes('MR is published.') || args.includes('resume') || !args.includes('read-only')) process.exit(6);",
        "  fs.writeFileSync(outputPath, JSON.stringify({desktop:[],mobile:[]}));",
        "  process.exit(0);",
        "}",
        "if (interactive && !isAnalysis) {",
        "  fs.mkdirSync('site', {recursive:true});",
        "  const price = repair && stdin.includes('Total 27') ? 10 : 9;",
        "  fs.writeFileSync('site/index.html', '<!doctype html><label>Quantity<input id=q></label><button onclick=\"document.querySelector(&quot;output&quot;).innerText=&quot;Total &quot;+q.value*' + price + '\">Calculate</button><output></output>');",
        "} else if (visual && !isAnalysis) {",
        "  const fixed = stdin.includes('горизонтальная прокрутка');",
        "  fs.mkdirSync('site', {recursive:true});",
        "  fs.writeFileSync('site/index.html', '<!doctype html><main style=width:' + (fixed ? '100%' : '900px') + '>Example</main>');",
        "}",
        "if (outputPath) {",
        "  if (economy && isAnalysis) fs.writeFileSync(outputPath, JSON.stringify({confidence:99,taskType:'documentation',recommendedMode:'implement',expectedFiles:['internal-output.txt']}));",
        "  else fs.writeFileSync(outputPath, isAnalysis ? 'READY_FOR_IMPLEMENTATION\\n' : 'internal implementation complete\\n', 'utf8');",
        "}",
        "if (!isAnalysis) {",
        "  fs.writeFileSync(target, 'generated by internal codex smoke\\n', 'utf8');",
        "}",
        "process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thread-internal-smoke' }) + '\\n');",
        "process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'Applying internal smoke change.' } }) + '\\n');",
        "process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) + '\\n');",
      ].join("\n"),
      "utf8",
    );

    const mockServer = await startMockServer(premerge ? remotePath : undefined);
    try {
      const env = {
        NODE_ENV: "test",
        ...(premerge ? {
          PREMERGE_ACCEPTANCE_ENABLED: "true", PREVIEW_DIR: "site", PREVIEW_PATH: "/catalog",
          BUILD_COMMAND: "node build.cjs", WORKER_EXECUTION_ISOLATION: "process", CODEX_SANDBOX: "workspace-write",
        } : {}),
        ...(visual ? { QA_SCENARIOS_ENABLED: String(interactive), VISUAL_QA_DIR: "site", VISUAL_QA_PATH: "/catalog" } : {}),
        TASK_TRACKER_PROVIDER: "internal",
        TASK_TRACKER_STORAGE: "memory",
        TASK_INTAKE_MODE: "standalone",
        MEMORY_ENABLED: String(mode === "team"),
        MEMORY_DIR: join(workspace, "memory"),
        TEAM_MODE_ENABLED: String(mode === "team" || custom),
        ...(custom ? { TEAM_AGENT_PROFILES_JSON: JSON.stringify([
          { id: "lead", name: "Lead", role: "planner", specialty: "Planning", enabled: true,
            model: "custom-plan", instructions: "Plan artifacts", writePaths: [], budget: 5 },
          { id: "api-dev", name: "API", role: "backend", specialty: "Service", enabled: true,
            model: "custom-code", instructions: "Implement artifacts", writePaths: ["internal-output.txt"],
            budget: mode === "profiles-budget" ? 4 : 5 },
          { id: "audit", name: "Audit", role: "reviewer", specialty: "QA", enabled: true,
            model: "custom-review", instructions: "Verify artifacts", writePaths: [], budget: 6 },
        ]) } : {}),
        ...(mode === "review-budget" ? { CODEX_TOKEN_BUDGET: "10" } : {}),
        ...(mode === "budget" ? { CODEX_TOKEN_BUDGET: "2" } : {}),
        ...(mode === "economy" ? { CODEX_ECONOMY_MODEL: "small-model", CODEX_MODEL: "primary", CODEX_TOKEN_BUDGET: "10" } : {}),
        INDEPENDENT_REVIEWER_ENABLED: String(mode !== "team" && !custom && !premerge),
        YANDEX_SYNC_ENABLED: "false",
        GITLAB_URL: `http://127.0.0.1:${mockServer.port}/gitlab`,
        GITLAB_TOKEN: "gitlab-token",
        GITLAB_PROJECT_ID: "1",
        REPO_PATH: repoPath,
        BASE_BRANCH: "main",
        POLL_INTERVAL_MINUTES: "30",
        CODEX_CLI_COMMAND: "node",
        CODEX_CLI_ARGS_JSON: JSON.stringify([codexScriptPath]),
        TEST_COMMAND: `node -e "process.exit(0)"`,
        LINT_COMMAND: `node -e "process.exit(0)"`,
        MAX_FIX_ATTEMPTS: interactive ? "1" : "2",
        WORKER_ID: "worker-1",
        WORKER_RUN_ONCE: "true",
      };

      const memory = new FileMemoryStore(parseMemoryConfig(env));
      const learning = new AssistantLearning(memory);
      if (mode === "team") {
        const proposed = await learning.command("/remember default Approved planning context", ["default"], 42, 1);
        const id = proposed.match(/learn-[a-f0-9]+/)?.[0];
        await learning.command("/approve_rule default " + id, ["default"], 42, 2);
      }
      const { orchestrator, taskTracker } = buildApplication(env);
      if (!taskTracker) {
        throw new Error("Expected internal task tracker.");
      }
      let taskId = "internal-100";
      if (mode === "self-improvement") {
        const improvement = new SelfImprovement(taskTracker, {
          name: "default", baseBranch: "main", queues: ["FRONTEND"], tags: ["ai_dev"], repoPath,
        });
        const preview = await improvement.command("/improve", 42);
        const pending = (await taskTracker.listTasks())[0]!;
        taskId = pending.id;
        expect(preview).toContain("/improve_approve " + taskId);
        expect(pending.status).toBe("triage");
        expect(runGit(["branch", "--show-current"], repoPath)).toBe("main");
        await improvement.command("/improve_approve " + taskId, 42);
        expect((await taskTracker.getTask(taskId)).status).toBe("ready");
      } else {
        await taskTracker.createTask({
          id: "internal-100",
          title: "Internal smoke task",
          description: "Create an internal smoke artifact",
          createdBy: { owner: "human", id: "user-1" },
          repositoryName: "default",
          repoPathKey: "default",
          baseBranch: "main",
          queue: "FRONTEND",
          tags: ["ai_dev"],
          status: "ready",
          taskType: "unknown",
          acceptanceCriteria: premerge ? criteria.map(c => c.text) : ["MR is published."],
        });
      }

      if (mode === "pause" || mode === "stop") {
        const original = taskTracker.appendEvent.bind(taskTracker);
        vi.spyOn(taskTracker, "appendEvent").mockImplementation(async (id, event) => {
          await original(id, event);
          if (event.kind === "agent_usage" && event.payload?.agent === "analysis") {
            const lease = (await taskTracker.listActiveLeases()).find(l => l.kind === "task");
            await original(id, { kind: "operator_request", source: "policy_admin", payload: { leaseId: lease?.leaseId, action: mode } });
          }
        });
        await orchestrator.runOnce();
        expect((await taskTracker.getTask(taskId)).status).toBe(mode === "pause" ? "blocked" : "cancelled");
        expect(await taskTracker.listActiveLeases()).toHaveLength(0);
        expect(mockServer.mergeRequests).toHaveLength(0);
        return;
      }
      const outcome = await orchestrator.runOnce();
      const task = await taskTracker.getTask(taskId);
      const usage = task.events.filter(e => e.kind === "agent_usage").map(e => e.payload);
      if (mode === "profiles-budget") {
        expect(task.status).toBe("failed");
        expect(usage.at(-1)).toMatchObject({ agent: "API · api-dev/api", model: "custom-code" });
        expect(mockServer.mergeRequests).toHaveLength(0);
        expect(existsSync(join(repoPath, "internal-output.txt"))).toBe(false);
        return;
      }
      if (mode === "budget") {
        expect(task.status).toBe("failed");
        expect(usage).toHaveLength(1);
        expect(usage[0]).toMatchObject({ agent: "analysis", cumulativeUsage: 2, limit: 2 });
        expect(mockServer.mergeRequests).toHaveLength(0);
        expect(existsSync(join(repoPath, "internal-output.txt"))).toBe(false);
        return;
      }
      if (mode === "review-budget") {
        expect(task.status).toBe("failed");
        expect(usage.map(e => e?.agent)).toEqual(["analysis", "implementation", "reviewer"]);
        expect(mockServer.mergeRequests).toHaveLength(0);
        expect(existsSync(join(repoPath, "repaired.txt"))).toBe(false);
        return;
      }
      if (mode === "review-repair") {
        expect(task.events.filter(e => e.kind === "independent_review").map(e => e.payload?.verdict))
          .toEqual(["request_changes","approve"]);
        expect(task.qualityGateRuns.map(g => g.status)).toEqual(["passed","passed"]);
        expect(usage.map(e => e?.agent)).toEqual(["analysis","implementation","reviewer","quality_fix","reviewer"]);
        expect(task.events.find(e => e.kind === "quality_published")?.payload).toMatchObject({
          commit: runGit(["rev-parse","HEAD"], repoPath), revision:1, validationId: task.qualityGateRuns[1]?.id, fixes:1,
        });
        expect(runGit(["ls-files"],repoPath)).toContain("repaired.txt");
      }
      if (mode === "economy") {
        expect(usage.map(e => e?.model)).toEqual(["primary", "small-model", "primary"]);
        expect(usage.at(-1)).toMatchObject({ agent: "reviewer", cumulativeUsage: 10, incomplete: false });
      }
      if (mode === "qa-repair") {
        expect(task.qualityGateRuns.map(run => run.status)).toEqual(["failed", "passed"]);
        expect(readFileSync(join(workspace, "plan-calls"), "utf8")).toBe("x");
        expect((await taskTracker.listTasks()).filter(t => t.proposal)).toHaveLength(0);
      }
      if (mode === "qa-defect") {
        expect(task.status).toBe("failed");
        expect(readFileSync(join(workspace, "plan-calls"), "utf8")).toBe("x");
        expect(task.qualityGateRuns.map(run => run.status)).toEqual(["failed", "failed"]);
        expect(mockServer.mergeRequests).toHaveLength(0);
        const proposals = (await taskTracker.listTasks()).filter(t => t.proposal?.proposedBy === "functional_qa");
        expect(proposals).toHaveLength(1);
        expect(proposals[0]?.status).toBe("triage");
        expect(proposals[0]?.description).toContain("Total 30");
        expect(proposals[0]?.description).toContain("Total 27");
        expect(task.events.find(e => e.kind === "qa_defect_proposed")?.payload?.proposalId).toBe(proposals[0]?.id);
        return;
      }

      expect(outcome).toBe("processed");
      expect(task.status, task.events.at(-1)?.message).toBe("review");
      expect(readFileSync(join(repoPath, "internal-output.txt"), "utf8")).toContain(
        "generated by internal codex smoke",
      );
      expect(runGit(["branch", "--show-current"], repoPath)).toBe(
        "feature/ai-task-" + taskId,
      );
      expect(runGit(["rev-list", "--count", "main..HEAD"], repoPath)).toBe(mode === "review-repair" ? "2" : "1");
      if (mode === "visual-qa") {
        expect(task.qualityGateRuns.map(run => run.status)).toEqual(["failed", "passed"]);
        expect(readFileSync(join(repoPath, "site/index.html"), "utf8")).toContain("100%");
        expect(runGit(["ls-files"], repoPath)).not.toContain(".png");
      }
      const commit = runGit(["rev-parse", "HEAD"], repoPath);
      expect(runGit(["rev-parse", "refs/heads/feature/ai-task-" + taskId], remotePath)).toBe(commit);
      expect(task.events.filter(event => event.kind === "independent_review").at(-1)?.payload)
        .toMatchObject({ commit, verdict: "approve", warnings: ["Check docs"] });
      expect(task.decisions.some((decision) => decision.kind === "analysis")).toBe(true);
      expect(task.qualityGateRuns.at(-1)).toMatchObject({ status: "passed" });
      expect(task.mergeRequests.at(-1)).toMatchObject({
        branch: "feature/ai-task-" + taskId,
        mergeRequest: { url: "http://127.0.0.1/gitlab/project/-/merge_requests/1" },
      });
      if (premerge) {
        expect(usage.map(item => item?.agent)).toEqual(["analysis", "acceptance-planner", "implementation", "reviewer"]);
        expect(task.events.filter(event => event.kind === "acceptance_plan")).toHaveLength(1);
        expect(mockServer.mergeRequests[0]?.title).toMatch(/^Draft: /);
        expect(task.mergeRequests.at(-1)?.mergeRequest).toMatchObject({ draft: true, sourceSha: commit });
        expect(premergeReport(task)).toMatchObject({
          commit, validationId: task.qualityGateRuns.at(-1)?.id, iid: 1, targetBranch: "main",
          approved: false, released: false, canApprove: true,
          criteria: criteria.map(({ id, text, scenario }) => ({ id, text, status: "passed", gate: scenario ? "browser" : "build" })),
          preview: { available: true, path: "/catalog" },
        });
        const artifact = previewArtifact(task)!;
        expect(await previewAvailable(artifact)).toBe(true);
        expect((await readAsset(artifact, "/catalog", true)).body.toString()).toContain("/app.js");
        expect((await readAsset(artifact, "/app.js", false)).body.toString())
          .toContain(runGit(["show", commit + ":internal-output.txt"], remotePath));
        expect(runGit(["ls-files", "site"], repoPath)).toBe("");
        expect(existsSync(join(repoPath, "site"))).toBe(false);
      }
      expect(task.plans[0]?.steps.map((step) => [step.kind, step.status])).toEqual(
        expect.arrayContaining([
          ["analyze", "done"],
          ["implement", "done"],
          ["validate", "done"],
          ["publish", "done"],
        ]),
      );
      expect(task.events.map((event) => event.kind)).toEqual(
        expect.arrayContaining([
          "task_picked",
          "codex_agent_message",
          "codex_turn_completed",
          "publish_started",
          "merge_request_recorded",
        ]),
      );
      if (mode === "team") {
        expect(usage.map(e => e?.agent)).toEqual(expect.arrayContaining([
          "analysis", "planner", "frontend/ui", "backend/api", "qa/tests", "reviewer",
        ]));
        expect(usage.at(-1)).toMatchObject({ cumulativeUsage: 28, incomplete: false });
        const lessons = await learning.scan("default", new Date());
        expect(lessons.find(item => item.state === "pending")).toMatchObject({
          rule: { instruction: "Use a single transaction per import." },
          evidence: { commit, issueKey: taskId, kind: "architecture" },
        });
        expect(await memory.loadPromptRules("default")).toHaveLength(1);
        expect(task.events.filter(e => e.kind === "team_wave_completed").map(e => e.payload?.agents))
          .toEqual([["backend/api", "frontend/ui"], ["qa/tests"]]);
        expect(runGit(["ls-files"], repoPath)).toContain("test.txt");
      } else if (custom) {
        expect(usage.slice(1).map(e => [e?.agent, e?.model])).toEqual([
          ["Lead · lead", "custom-plan"], ["API · api-dev/api", "custom-code"], ["Audit · audit", "custom-review"],
        ]);
        expect(usage.at(-1)).toMatchObject({ cumulativeUsage: 18, incomplete: false });
      } else {
        expect(
          task.events.find(
            (event) =>
              event.kind === "codex_agent_message" &&
              event.payload?.stage === "implementation",
          ),
        ).toMatchObject({
          message: "Applying internal smoke change.",
          payload: expect.objectContaining({
            stage: "implementation",
            mode: mode === "economy" ? "new" : "resume",
            type: "item.completed",
            itemType: "agent_message",
          }),
        });
      }
      expect(mockServer.searchBodies).toEqual([]);
      expect(mockServer.trackerComments).toEqual([]);
      expect(
        task.comments.some((comment) => comment.body?.startsWith("AI MR:")),
      ).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        mockServer.server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 60_000);

  it("processes a Yandex-sourced internal task and exports compact Yandex digests", async () => {
    const workspace = createTempWorkspace();
    cleanupPaths.push(workspace);

    const remotePath = join(workspace, "remote.git");
    const seedPath = join(workspace, "seed");
    const repoPath = join(workspace, "project");
    const codexScriptPath = join(workspace, "codex-yandex-bridge-smoke.js");
    const codexArgsPath = join(workspace, "codex-yandex-bridge-args.jsonl");
    const statusMapFilePath = join(workspace, "trackerStatusMap.json");

    runGit(["init", "--bare", remotePath], workspace);
    runGit(["init", "--initial-branch=main", seedPath], workspace);
    runGit(["config", "user.email", "smoke@example.com"], seedPath);
    runGit(["config", "user.name", "Smoke Worker"], seedPath);
    writeFileSync(join(seedPath, "README.md"), "# seed\n", "utf8");
    runGit(["add", "README.md"], seedPath);
    runGit(["commit", "-m", "seed"], seedPath);
    runGit(["remote", "add", "origin", remotePath], seedPath);
    runGit(["push", "-u", "origin", "main"], seedPath);
    runGit(["symbolic-ref", "HEAD", "refs/heads/main"], remotePath);

    runGit(["clone", "--branch", "main", remotePath, repoPath], workspace);
    runGit(["config", "user.email", "worker@example.com"], repoPath);
    runGit(["config", "user.name", "AI Worker"], repoPath);

    writeFileSync(
      codexScriptPath,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const args = process.argv.slice(2);",
        `const argsLogPath = ${JSON.stringify(codexArgsPath)};`,
        "const imagePaths = args.flatMap((arg, index) => arg === '--image' ? [args[index + 1]] : []);",
        "fs.appendFileSync(argsLogPath, JSON.stringify(args) + '\\n', 'utf8');",
        "if (imagePaths.length === 0 || imagePaths.some((imagePath) => !imagePath || !fs.existsSync(imagePath))) {",
        "  process.stderr.write('expected --image path to exist\\n');",
        "  process.exit(2);",
        "}",
        "const outputIndex = args.indexOf('--output-last-message');",
        "const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : undefined;",
        "const stdin = fs.readFileSync(0, 'utf8');",
        "const isAnalysis = stdin.includes('Mode: analysis-only');",
        "const target = path.join(process.cwd(), 'bridge-output.txt');",
        "if (outputPath) {",
        "  fs.writeFileSync(outputPath, isAnalysis ? 'READY_FOR_IMPLEMENTATION\\n' : 'bridge implementation complete\\n', 'utf8');",
        "}",
        "if (!isAnalysis) {",
        "  fs.writeFileSync(target, 'generated by yandex bridge smoke\\n', 'utf8');",
        "}",
        "process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thread-yandex-bridge-smoke' }) + '\\n');",
        "process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) + '\\n');",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(statusMapFilePath, STATUS_MAP, "utf8");

    const mockServer = await startMockServer();
    try {
      const env = {
        NODE_ENV: "test",
        TASK_TRACKER_PROVIDER: "internal",
        TASK_TRACKER_STORAGE: "memory",
        TASK_INTAKE_MODE: "yandex_integration",
        YANDEX_SYNC_ENABLED: "true",
        TRACKER_TOKEN: "tracker-token",
        TRACKER_ORG_ID: "org-id",
        TRACKER_DEFAULT_QUEUE: "FRONTEND",
        TRACKER_TAG: "ai_dev",
        TRACKER_API_BASE_URL: `http://127.0.0.1:${mockServer.port}/tracker/v3`,
        TRACKER_STATUS_MAP_FILE: statusMapFilePath,
        GITLAB_URL: `http://127.0.0.1:${mockServer.port}/gitlab`,
        GITLAB_TOKEN: "gitlab-token",
        GITLAB_PROJECT_ID: "1",
        REPO_PATH: repoPath,
        BASE_BRANCH: "main",
        POLL_INTERVAL_MINUTES: "30",
        CODEX_CLI_COMMAND: "node",
        CODEX_CLI_ARGS_JSON: JSON.stringify([codexScriptPath]),
        TEST_COMMAND: `node -e "process.exit(0)"`,
        LINT_COMMAND: `node -e "process.exit(0)"`,
        MAX_FIX_ATTEMPTS: "2",
        WORKER_ID: "worker-1",
        WORKER_RUN_ONCE: "true",
      };

      const { orchestrator, taskTracker } = buildApplication(env);
      if (!taskTracker) {
        throw new Error("Expected internal task tracker.");
      }

      const outcome = await orchestrator.runOnce();
      const task = await taskTracker.findTaskByExternalRef("yandex_tracker", "DEV-100");

      expect(outcome).toBe("processed");
      expect(task).toBeDefined();
      expect(task?.status).toBe("review");
      expect(readFileSync(join(repoPath, "bridge-output.txt"), "utf8")).toContain(
        "generated by yandex bridge smoke",
      );
      expect(runGit(["branch", "--show-current"], repoPath)).toBe(
        "feature/ai-task-yt_DEV-100",
      );
      expect(mockServer.searchBodies).toEqual([
        { query: '"Queue": "FRONTEND" AND "Tags": "ai_dev"' },
      ]);
      expect(mockServer.transitions).toEqual(["start", "review"]);
      expect(
        mockServer.trackerComments.some((comment) => comment.text.startsWith("AI DIGEST:")),
      ).toBe(true);
      expect(
        mockServer.trackerComments.some((comment) => comment.text.startsWith("AI LEASE:")),
      ).toBe(false);
      const codexInvocationArgs = readFileSync(codexArgsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(codexInvocationArgs.some((args) => args.includes("--image"))).toBe(true);
      expect(mockServer.attachmentDownloadCount).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        mockServer.server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, SMOKE_TEST_TIMEOUT_MS);
});
