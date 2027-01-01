/**
 * 侧栏虚拟化 E2E 数据种子（bun 跑）：
 *   bun apps/electron/scripts/e2e-sidebar-virtual-seed.ts <dataDir> <baseUrl> [count]
 *
 * 造 N 个未分组（cwd 为空 → 进侧栏「任务」区）会话，标题带序号方便断言。
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dataDir, baseUrl, countArg] = process.argv.slice(2);
if (!dataDir || !baseUrl) process.exit(2);
const COUNT = Math.max(1, Number(countArg ?? 500));

mkdirSync(join(dataDir, "sessions"), { recursive: true });
mkdirSync(join(dataDir, "task-workspace"), { recursive: true });
mkdirSync(join(dataDir, "library"), { recursive: true });

const db = new Database(join(dataDir, "state.db"));
db.exec(`
  CREATE TABLE IF NOT EXISTS custom_providers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL,
    models TEXT NOT NULL DEFAULT '[]', api TEXT NOT NULL DEFAULT 'openai-chat',
    enabled INTEGER NOT NULL DEFAULT 1, headers TEXT NOT NULL DEFAULT '{}',
    auto_discover INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS models (
    provider TEXT NOT NULL, model_id TEXT NOT NULL, name TEXT, reasoning INTEGER,
    context_window INTEGER, max_tokens INTEGER, input_json TEXT, cost_json TEXT,
    prompt_cache_json TEXT, enabled INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (provider, model_id)
  );
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', first_message TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '', archived INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, message_count INTEGER,
    kind TEXT NOT NULL DEFAULT '', parent_session TEXT NOT NULL DEFAULT ''
  );
`);

db.prepare(
  `INSERT OR REPLACE INTO custom_providers (id, name, base_url, models, api, enabled, headers, auto_discover)
   VALUES ('mock', 'Mock E2E', ?, '[]', 'openai-chat', 1, '{}', 0)`,
).run(baseUrl);
db.prepare(
  `INSERT OR REPLACE INTO models (provider, model_id, name, reasoning, context_window, max_tokens, input_json, cost_json, prompt_cache_json, enabled)
   VALUES ('mock', 'mock-model', 'Mock Model', 0, 128000, 8192, '["text"]', '{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}', NULL, 1)`,
).run();
const modelKey = JSON.stringify({ provider: "mock", modelId: "mock-model" });
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.model', ?)`).run(modelKey);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.model.lastUsed', ?)`).run(modelKey);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('update.lastCheckAt.stable', ?)`).run(String(Date.now()));
// 标记置顶 3 个，便于测试混合视图
const insSession = db.prepare(
  `INSERT OR REPLACE INTO sessions (id, title, first_message, cwd, archived, created_at, updated_at, message_count)
   VALUES (?, ?, ?, '', 0, ?, ?, 2)`,
);
const tx = db.transaction(() => {
  const now = Date.now();
  for (let i = 0; i < COUNT; i++) {
    const id = `sidebar-virtual-${String(i).padStart(4, "0")}`;
    const title = `虚拟测试会话 ${String(i).padStart(3, "0")}`;
    const ts = new Date(now - i * 1000).toISOString();
    insSession.run(id, title, title, ts, ts);
    if (i < 250) db.prepare("UPDATE sessions SET unread = 1 WHERE id = ?").run(id);
    const lines = [
      JSON.stringify({ type: "header", schema: 1, id, cwd: "" }),
      JSON.stringify({ type: "message", seq: 0, agent: { role: "user", content: title, timestamp: now - i * 1000 } }),
      JSON.stringify({ type: "message", seq: 1, agent: { role: "assistant", content: [{ type: "text", text: `回复 ${i}` }], timestamp: now - i * 1000 } }),
    ];
    writeFileSync(join(dataDir, "sessions", `${id}.jsonl`), lines.join("\n") + "\n");
  }
});
tx();
console.log(JSON.stringify({ seeded: COUNT }));
