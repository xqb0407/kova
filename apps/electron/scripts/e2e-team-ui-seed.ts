/**
 * 团队 UI E2E 的数据种子（用 bun 跑，自带 bun:sqlite）：
 *   bun apps/electron/scripts/e2e-team-ui-seed.ts <dataDir> <baseUrl>
 *
 * 造一个 copy 隔离团队：队长会话已打开，成员 api 处于 needs_attention，
 * 转录里有一条未结算的 bash 审批；另带一条共享黑板笔记。真实 Electron +
 * 真实 sidecar 启动后，团队面板直接走 list_pending / tool_confirm / team_retry /
 * team_note_add / team_snapshot 全链，不依赖模型先跑一轮拆活。
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dataDir, baseUrl] = process.argv.slice(2);
if (!dataDir || !baseUrl) {
  console.error("usage: bun e2e-team-ui-seed.ts <dataDir> <baseUrl>");
  process.exit(2);
}

const TEAM_ID = "team-e2e-ui";
const LEAD_SESSION = "e2e-team-lead";
const MEMBER_SESSION = "e2e-team-api";
const now = Date.now();
const createdAt = new Date(now - 60_000).toISOString();
const updatedAt = new Date(now).toISOString();
const memberDir = join(dataDir, "sessions", "teams", TEAM_ID, "members", "api");
const teamDir = join(dataDir, "sessions", "teams", TEAM_ID);
const workspaceDir = join(dataDir, "workspace");
// 队长 cwd 放在项目工作区；copy 模式由项目归属统一校验会话归属
const leadCwd = workspaceDir;
const projectId = "e2e-team-project";

for (const dir of [
  join(dataDir, "sessions"),
  join(dataDir, "task-workspace"),
  join(dataDir, "library"),
  workspaceDir,
  memberDir,
  teamDir,
]) {
  mkdirSync(dir, { recursive: true });
}

const db = new Database(join(dataDir, "state.db"));
db.exec(`
  CREATE TABLE IF NOT EXISTS custom_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    models TEXT NOT NULL DEFAULT '[]',
    api TEXT NOT NULL DEFAULT 'openai-chat',
    enabled INTEGER NOT NULL DEFAULT 1,
    headers TEXT NOT NULL DEFAULT '{}',
    auto_discover INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS models (
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    name TEXT,
    reasoning INTEGER,
    context_window INTEGER,
    max_tokens INTEGER,
    input_json TEXT,
    cost_json TEXT,
    prompt_cache_json TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (provider, model_id)
  );
  CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    first_message TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    message_count INTEGER,
    kind TEXT NOT NULL DEFAULT '',
    parent_session TEXT NOT NULL DEFAULT '',
    project_id TEXT
  );
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    display_name TEXT,
    name_is_custom INTEGER NOT NULL DEFAULT 0,
    appearance_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    show_when_empty INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS project_folders (
    project_id TEXT NOT NULL,
    path TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(project_id, path)
  );
`);

db.prepare(
  `INSERT OR REPLACE INTO custom_providers (id, name, base_url, models, api, enabled, headers, auto_discover)
   VALUES (?, ?, ?, '[]', 'openai-chat', 1, '{}', 0)`,
).run("mock", "Mock E2E", baseUrl);
db.prepare(
  `INSERT OR REPLACE INTO models (provider, model_id, name, reasoning, context_window, max_tokens, input_json, cost_json, prompt_cache_json, enabled)
   VALUES ('mock', 'mock-model', 'Mock Model', 0, 128000, 8192, '["text"]', '{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}', NULL, 1)`,
).run();
const modelKey = JSON.stringify({ provider: "mock", modelId: "mock-model" });
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.model', ?)`).run(modelKey);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.model.lastUsed', ?)`).run(
  modelKey,
);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('update.lastCheckAt.stable', ?)`).run(
  String(Date.now()),
);

db.prepare(
  `INSERT OR REPLACE INTO projects
     (id, display_name, name_is_custom, appearance_json, created_at, updated_at, archived, show_when_empty)
   VALUES (?, ?, 1, NULL, ?, ?, 0, 1)`,
).run(projectId, "E2E 团队项目", createdAt, updatedAt);
db.prepare(
  `INSERT OR REPLACE INTO project_folders (project_id, path, sort_order, is_primary)
   VALUES (?, ?, 0, 1)`,
).run(projectId, workspaceDir);

const insertSession = db.prepare(
  `INSERT OR REPLACE INTO sessions
     (id, title, first_message, cwd, archived, created_at, updated_at, message_count, kind, parent_session, project_id)
   VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
);

const briefText = [
  `<kova-team-brief team="${TEAM_ID}" member="api">`,
  "You are working on a task as part of an Agent Team.",
  "Team goal: E2E 团队 UI 冒烟",
  "Your task #1: 验证成员气泡与审批",
  "Only modify files inside your workspace.",
  "</kova-team-brief>",
].join("\n");

insertSession.run(
  LEAD_SESSION,
  "E2E 团队队长",
  "请把任务拆给团队并行完成",
  leadCwd,
  createdAt,
  updatedAt,
  2,
  "",
  "",
  projectId,
);
insertSession.run(
  MEMBER_SESSION,
  "E2E 团队成员 api",
  briefText,
  memberDir,
  createdAt,
  updatedAt,
  4,
  "delegated",
  LEAD_SESSION,
  projectId,
);

const leaderRows = [
  { type: "header", schema: 1, id: LEAD_SESSION, cwd: leadCwd, created_at: createdAt },
  {
    type: "message",
    seq: 0,
    ui: null,
    agent: {
      role: "user",
      content: [{ type: "text", text: "请把任务拆给团队并行完成" }],
      timestamp: now - 50_000,
    },
  },
  {
    type: "message",
    seq: 1,
    ui: null,
    agent: {
      role: "assistant",
      api: "openai-completions",
      provider: "mock",
      model: "mock-model",
      stopReason: "stop",
      content: [
        { type: "text", text: "已把任务交给成员 api，并在团队面板里跟踪进度。" },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: now - 40_000,
    },
  },
];
writeFileSync(
  join(dataDir, "sessions", `${LEAD_SESSION}.jsonl`),
  `${leaderRows.map((row) => JSON.stringify(row)).join("\n")}\n`,
);

const approvalId = "ap-e2e-bash";
const toolCallId = "tc-e2e-bash";
const memberRows = [
  { type: "header", schema: 1, id: MEMBER_SESSION, cwd: memberDir, created_at: createdAt },
  {
    type: "message",
    seq: 0,
    ui: null,
    agent: {
      role: "user",
      content: [{ type: "text", text: briefText }],
      timestamp: now - 30_000,
    },
  },
  {
    type: "message",
    seq: 1,
    ui: null,
    agent: {
      role: "assistant",
      api: "openai-completions",
      provider: "mock",
      model: "mock-model",
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: toolCallId,
          name: "bash",
          arguments: { command: `cd "${memberDir}" && echo hi` },
        },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: now - 20_000,
    },
  },
  {
    type: "pending_interaction",
    ts: new Date(now - 20_000).toISOString(),
    interaction: {
      interactionId: approvalId,
      kind: "permission",
      anchorToolCallId: toolCallId,
      payload: {
        approvalId,
        toolCallId,
        toolName: "bash",
        input: { command: `cd "${memberDir}" && echo hi` },
      },
      createdAt: new Date(now - 20_000).toISOString(),
    },
  },
];
writeFileSync(
  join(dataDir, "sessions", `${MEMBER_SESSION}.jsonl`),
  `${memberRows.map((row) => JSON.stringify(row)).join("\n")}\n`,
);

const team = {
  version: 1,
  teamId: TEAM_ID,
  goal: "E2E 团队 UI 冒烟",
  status: "active",
  leadSessionId: LEAD_SESSION,
  projectId,
  repoRoot: workspaceDir,
  isolation: "copy",
  base: "snapshot",
  createdAt,
  updatedAt,
  notes: [
    {
      id: "n-seed",
      author: "lead",
      text: "初始黑板笔记：先处理审批再续聊",
      createdAt,
    },
  ],
  members: [
    {
      name: "api",
      sessionId: MEMBER_SESSION,
      threadId: "team-e2e-api-thread",
      taskId: "1",
      status: "needs_attention",
      worktreeId: "",
      worktreePath: memberDir,
      startedAt: createdAt,
    },
  ],
  tasks: [
    {
      id: "1",
      subject: "验证成员气泡与审批",
      description: "在团队面板内联处理审批并续聊",
      owner: "api",
      status: "in_progress",
      createdAt,
      updatedAt,
    },
  ],
};
writeFileSync(join(teamDir, "team.json"), `${JSON.stringify(team, null, 2)}\n`);
writeFileSync(join(memberDir, "README.md"), "team copy snapshot\n");

db.close();
console.log(`[seed] team=${TEAM_ID} lead=${LEAD_SESSION} member=${MEMBER_SESSION}`);
