/**
 * 思考档位显示 E2E 的数据目录种子（用 bun 跑，自带 bun:sqlite）：
 *   bun apps/electron/scripts/e2e-thinking-level-seed.ts <dataDir>
 *
 * 只建 E2E 需要的三张表：keyless 自定义 provider + 两个模型 + 默认模型/档位。
 * 模型 id 借用内置目录同名模型的 thinkingLevelMap（gpt-5 最高 high；
 * gpt-5.6-sol 支持 max），因此不需要真实网络或凭据。
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.argv[2];
if (!dataDir) {
  console.error("usage: bun e2e-thinking-level-seed.ts <dataDir>");
  process.exit(2);
}
mkdirSync(join(dataDir, "sessions"), { recursive: true });
mkdirSync(join(dataDir, "task-workspace"), { recursive: true });
mkdirSync(join(dataDir, "library"), { recursive: true });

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
`);

db.prepare(
  `INSERT OR REPLACE INTO custom_providers (id, name, base_url, models, api, enabled, headers, auto_discover)
   VALUES ('mock', 'Mock E2E', 'http://127.0.0.1:9/v1', '[]', 'openai-chat', 1, '{}', 0)`,
).run();
const insertModel = db.prepare(
  `INSERT OR REPLACE INTO models (provider, model_id, name, reasoning, context_window, max_tokens, input_json, cost_json, prompt_cache_json, enabled)
   VALUES ('mock', ?, ?, 1, NULL, NULL, NULL, NULL, NULL, 1)`,
);
insertModel.run("gpt-5", "GPT-5 (capped)");
insertModel.run("gpt-5.6-sol", "GPT-5.6 Sol (max)");

const modelKey = JSON.stringify({ provider: "mock", modelId: "gpt-5" });
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.model', ?)`).run(modelKey);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.model.lastUsed', ?)`).run(modelKey);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.thinking', 'max')`).run();
// 关掉启动更新检查（隔离库没有该键时会在测试过程中弹「发现新版本」）
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('update.lastCheckAt.stable', ?)`).run(
  String(Date.now()),
);
db.close();
console.log("[seed] mock provider + gpt-5/gpt-5.6-sol, default thinking=max");
