/**
 * 并发性能压测的数据种子（bun 跑，自带 bun:sqlite）：
 *   bun apps/electron/scripts/e2e-concurrency-perf-seed.ts <dataDir> <repoDir> <baseUrl>
 *
 * 每个会话预置 SEED_HISTORY_TURNS 轮历史（含 SEED_TOOL_BYTES 工具结果），让
 * thread_snapshot 的全量转录达到 MB 级；会话同属一个项目/cwd，供
 * e2e-concurrency-perf.mjs 在真实 Electron 里并发压测。会话数 / 历史轮数 /
 * 工具结果大小可用环境变量覆盖（50 会话团队压测用短历史，避免种子几百 MB）。
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const envInt = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
};

export const SESSION_COUNT = envInt("SEED_SESSIONS", 4);
export const HISTORY_TURNS = envInt("SEED_HISTORY_TURNS", 400);
const TOOL_TEXT = "x".repeat(envInt("SEED_TOOL_BYTES", 12 * 1024));

const [dataDir, repoDir, baseUrl] = process.argv.slice(2);
if (!dataDir || !repoDir || !baseUrl) {
  console.error("usage: bun e2e-concurrency-perf-seed.ts <dataDir> <repoDir> <baseUrl>");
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
    mode TEXT,
    approval_level TEXT,
    kind TEXT NOT NULL DEFAULT '',
    parent_session TEXT NOT NULL DEFAULT '',
    project_id TEXT
  );
`);

db.prepare(
  `INSERT OR REPLACE INTO custom_providers (id, name, base_url, models, api, enabled, headers, auto_discover)
   VALUES (?, ?, ?, '[]', 'openai-chat', 1, '{}', 0)`,
).run("mock", "Mock E2E", baseUrl);
db.prepare(
  `INSERT OR REPLACE INTO models (provider, model_id, name, reasoning, context_window, max_tokens, input_json, cost_json, prompt_cache_json, enabled)
   VALUES ('mock', 'mock-model', 'Mock Model', 0, 4000000, 8192, '["text"]', '{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}', NULL, 1)`,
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
  ...(process.env.TOOLS === "1"
    ? [
        [
          "pi.mode",
          JSON.stringify({ mode: "agent", approvalLevel: "auto" }),
        ] as const,
      ]
    : []),
] as const) {
  db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)`).run(key, value);
}

const projectId = "e2e-concurrency-perf-proj";
const now = new Date();
db.prepare(
  `INSERT OR REPLACE INTO projects
     (id, display_name, name_is_custom, appearance_json, created_at, updated_at, archived, show_when_empty, hidden_from_sidebar)
   VALUES (?, ?, 1, NULL, ?, ?, 0, 1, 0)`,
).run(projectId, "E2E 并发性能", now.toISOString(), now.toISOString());
db.prepare(
  `INSERT OR REPLACE INTO project_folders (project_id, path, sort_order, is_primary)
   VALUES (?, ?, 0, 1)`,
).run(projectId, repoDir);

const usage = {
  input: 10,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function transcriptFor(sessionId: string, tag: string): { body: unknown[]; count: number } {
  const body: unknown[] = [
    { type: "header", schema: 1, id: sessionId, cwd: repoDir },
  ];
  let seq = 0;
  let ts = Date.now() - HISTORY_TURNS * 4000;
  for (let turn = 0; turn < HISTORY_TURNS; turn += 1) {
    body.push({
      type: "message",
      seq: seq++,
      ui: null,
      agent: { role: "user", content: `${tag} 历史问题 ${turn}`, timestamp: ts++ },
    });
    const callId = `hist_${tag}_${turn}`;
    body.push({
      type: "message",
      seq: seq++,
      ui: null,
      agent: {
        role: "assistant",
        content: [
          { type: "text", text: `检查第 ${turn} 项` },
          {
            type: "toolCall",
            id: callId,
            name: "read",
            arguments: { path: `src/mod-${turn % 40}.ts` },
          },
        ],
        api: "openai-chat",
        provider: "mock",
        model: "mock-model",
        usage,
        stopReason: "toolUse",
        timestamp: ts++,
      },
    });
    body.push({
      type: "message",
      seq: seq++,
      ui: null,
      agent: {
        role: "toolResult",
        toolCallId: callId,
        toolName: "read",
        content: [{ type: "text", text: TOOL_TEXT }],
        isError: false,
        timestamp: ts++,
      },
    });
    body.push({
      type: "message",
      seq: seq++,
      ui: null,
      agent: {
        role: "assistant",
        content: [{ type: "text", text: `第 ${turn} 项完成。` }],
        api: "openai-chat",
        provider: "mock",
        model: "mock-model",
        usage,
        stopReason: "stop",
        timestamp: ts++,
      },
    });
  }
  return { body, count: body.length };
}

const summary: { id: string; title: string; bytes: number; messages: number }[] = [];
for (let i = 0; i < SESSION_COUNT; i += 1) {
  const id = `e2e-concurrency-${i + 1}`;
  const title = `并发性能 ${i + 1}`;
  const { body, count } = transcriptFor(id, `S${i + 1}`);
  const text = `${body.map((row) => JSON.stringify(row)).join("\n")}\n`;
  writeFileSync(join(dataDir, "sessions", `${id}.jsonl`), text, "utf8");
  const createdAt = new Date(now.getTime() - (SESSION_COUNT - i) * 60_000).toISOString();
  db.prepare(
    process.env.TOOLS === "1"
      ? `INSERT OR REPLACE INTO sessions
           (id, title, first_message, cwd, archived, created_at, updated_at, message_count, mode, approval_level, kind, parent_session, project_id)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'agent', 'auto', '', '', ?)`
      : `INSERT OR REPLACE INTO sessions
           (id, title, first_message, cwd, archived, created_at, updated_at, message_count, kind, parent_session, project_id)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, '', '', ?)`,
  ).run(id, title, `${title} 历史问题 0`, repoDir, createdAt, createdAt, count, projectId);
  summary.push({ id, title, bytes: Buffer.byteLength(text), messages: count });
}

db.close();
console.log(`[seed] concurrency perf sessions -> ${dataDir}`);
console.log(JSON.stringify(summary, null, 2));
