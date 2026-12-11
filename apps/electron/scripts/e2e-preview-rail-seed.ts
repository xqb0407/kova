/**
 * 轮次刻度条 E2E 的数据种子（用 bun 跑，自带 bun:sqlite）：
 *   bun apps/electron/scripts/e2e-preview-rail-seed.ts <dataDir> <baseUrl>
 *
 * 造 3 个 200 轮的会话（JSONL 转录 + sessions 索引行），并写入 mock provider /
 * 默认模型。标题特意写成「非首条消息兜底串」——addTitleSummarization 的守卫
 * 只在标题仍是兜底串时才总结，E2E 因此可以按标题稳定点选会话。
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dataDir, baseUrl] = process.argv.slice(2);
if (!dataDir || !baseUrl) {
  console.error("usage: bun e2e-preview-rail-seed.ts <dataDir> <baseUrl>");
  process.exit(2);
}

/** 每个会话的轮数（user + assistant 各一条 = 每轮 2 行消息） */
const ROUNDS = 200;
const SESSION_COUNT = 3;
const now = Date.now();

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
    parent_session TEXT NOT NULL DEFAULT ''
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
// 关掉启动自动更新检查：全新数据目录不种这个键会弹「发现新版本」，挡住滚动测试。
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('update.lastCheckAt.stable', ?)`).run(
  String(Date.now()),
);

// 不要把 cwd 放在 task-workspace：桌面启动会把那个目录认成项目，会话被归到
// 「项目」分组（默认折叠），侧栏顶层就看不到会话行。用数据根目录保持未分组。
const cwd = dataDir;
const insertSession = db.prepare(
  `INSERT OR REPLACE INTO sessions
     (id, title, first_message, cwd, archived, created_at, updated_at, message_count, kind, parent_session)
   VALUES (?, ?, ?, ?, 0, ?, ?, ?, '', '')`,
);

for (let n = 1; n <= SESSION_COUNT; n++) {
  const id = `e2e-preview-rail-${n}`;
  const firstMessage = `第 1 轮：请继续第 ${n} 个长会话的讨论（E2E 种子消息）`;
  const createdAt = new Date(now - (SESSION_COUNT - n + 1) * 60_000).toISOString();
  const lines: string[] = [
    JSON.stringify({ type: "header", schema: 1, id, cwd }),
  ];
  let seq = 0;
  for (let round = 1; round <= ROUNDS; round++) {
    lines.push(
      JSON.stringify({
        type: "message",
        seq: seq++,
        ui: null,
        agent: {
          role: "user",
          content: `第 ${round} 轮：请继续第 ${n} 个长会话的讨论（E2E 种子消息）`,
        },
      }),
    );
    lines.push(
      JSON.stringify({
        type: "message",
        seq: seq++,
        ui: null,
        agent: {
          role: "assistant",
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: [
                `第 ${round} 轮回复：这是会话 ${n} 的第 ${round} 段内容。`,
                "",
                "占位要点：",
                "- 用于撑高消息，让刻度条进入可滚动状态",
                "- 同时在视口中心附近提供稳定的命中目标",
                "",
                "```",
                `session ${n} / round ${round}`,
                "```",
              ].join("\n"),
            },
          ],
        },
      }),
    );
  }
  writeFileSync(join(dataDir, "sessions", `${id}.jsonl`), `${lines.join("\n")}\n`, "utf8");
  insertSession.run(
    id,
    `E2E 长会话 ${n}`,
    firstMessage,
    cwd,
    createdAt,
    createdAt,
    ROUNDS * 2,
  );
}
db.close();
console.log(
  `[seed] ${SESSION_COUNT} sessions x ${ROUNDS} rounds; mock provider -> ${baseUrl}`,
);
