/**
 * 右侧面板性能 E2E 的数据种子（bun 跑，自带 bun:sqlite）：
 *   bun apps/electron/scripts/e2e-panel-perf-seed.ts <dataDir> <repoDir>
 *
 * 造一个改动很多文件的 git 仓库 + 一条会话（cwd = 仓库），供 e2e-panel-perf.mjs
 * 直接打开「审查」标签做打开/全展开/滚动/全收起的耗时与长任务采样。
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dataDir, repoDir] = process.argv.slice(2);
if (!dataDir || !repoDir) {
  console.error("usage: bun e2e-panel-perf-seed.ts <dataDir> <repoDir>");
  process.exit(2);
}

for (const dir of ["sessions", "task-workspace", "library"]) {
  mkdirSync(join(dataDir, dir), { recursive: true });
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
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    display_name TEXT,
    name_is_custom INTEGER NOT NULL DEFAULT 0,
    appearance_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    show_when_empty INTEGER NOT NULL DEFAULT 0,
    hidden_from_sidebar INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS project_folders (
    project_id TEXT NOT NULL,
    path TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(project_id, path)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    first_message TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    unread INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    message_count INTEGER,
    kind TEXT NOT NULL DEFAULT '',
    parent_session TEXT NOT NULL DEFAULT '',
    project_id TEXT
  );
`);

db.prepare(
  `INSERT OR REPLACE INTO custom_providers (id, name, base_url, models, api, enabled, headers, auto_discover)
   VALUES (?, ?, ?, '[]', 'openai-chat', 1, '{}', 0)`,
).run("mock", "Mock E2E", "http://127.0.0.1:9/v1");
db.prepare(
  `INSERT OR REPLACE INTO models (provider, model_id, name, reasoning, context_window, max_tokens, input_json, cost_json, prompt_cache_json, enabled)
   VALUES ('mock', 'mock-model', 'Mock Model', 0, 128000, 8192, '["text"]', '{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}', NULL, 1)`,
).run();
const modelKey = JSON.stringify({ provider: "mock", modelId: "mock-model" });
for (const [key, value] of [
  ["pi.model", modelKey],
  ["pi.model.lastUsed", modelKey],
  ["update.lastCheckAt.stable", String(Date.now())],
  [
    "pi.projects.migrated.v1",
    JSON.stringify({ version: 1, at: new Date().toISOString(), skipped: true }),
  ],
  ["workspace", repoDir],
  ["workspace.lastUsed", JSON.stringify({ dir: repoDir, projectId: null })],
  ["workspace.recents", JSON.stringify([repoDir])],
] as const) {
  db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)`).run(key, value);
}

const projectId = "e2e-panel-perf-proj";
const now = new Date().toISOString();
db.prepare(
  `INSERT OR REPLACE INTO projects
     (id, display_name, name_is_custom, appearance_json, created_at, updated_at, archived, show_when_empty, hidden_from_sidebar)
   VALUES (?, ?, 1, NULL, ?, ?, 0, 1, 0)`,
).run(projectId, "E2E 面板性能", now, now);
db.prepare(
  `INSERT OR REPLACE INTO project_folders (project_id, path, sort_order, is_primary)
   VALUES (?, ?, 0, 1)`,
).run(projectId, repoDir);

const sessionId = "e2e-panel-perf";
const body = [
  { type: "header", schema: 1, id: sessionId, cwd: repoDir },
  {
    type: "message",
    seq: 0,
    ui: null,
    agent: { role: "user", content: "E2E_PANEL_PERF 审查这些改动", timestamp: Date.now() },
  },
  {
    type: "message",
    seq: 1,
    ui: null,
    agent: {
      role: "assistant",
      content: [{ type: "text", text: "已修改全部文件。" }],
      api: "anthropic-messages",
      provider: "mock",
      model: "mock-model",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    },
  },
];
writeFileSync(
  join(dataDir, "sessions", `${sessionId}.jsonl`),
  `${body.map((row) => JSON.stringify(row)).join("\n")}\n`,
  "utf8",
);
db.prepare(
  `INSERT OR REPLACE INTO sessions
     (id, title, first_message, cwd, archived, created_at, updated_at, message_count, kind, parent_session, project_id)
   VALUES (?, ?, ?, ?, 0, ?, ?, 2, '', '', ?)`,
).run(
  sessionId,
  "E2E 面板性能",
  "E2E_PANEL_PERF 审查这些改动",
  repoDir,
  now,
  now,
  projectId,
);

db.close();
console.log(`[seed] panel perf session -> ${dataDir}`);
