/**
 * 会话控制 E2E 的数据目录种子（用 bun 跑，自带 bun:sqlite）：
 *   bun apps/electron/scripts/e2e-session-control-seed.ts <dataDir> <baseUrl>
 *
 * 只建 E2E 需要的四张表并写入 mock provider / 模型 / 默认模型键；其余表由
 * Electron 主进程启动时的 initTables 正常创建（CREATE IF NOT EXISTS + 补列）。
 *
 * 自定义 provider 允许无凭据（KEYLESS_ENDPOINT），所以不需要 credentials 行。
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const [dataDir, baseUrl, crashRecovery, workspace] = process.argv.slice(2);
if (!dataDir || !baseUrl) {
  console.error("usage: bun e2e-session-control-seed.ts <dataDir> <baseUrl> [crashRecovery]");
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
// 崩溃恢复 E2E：默认 auto，与 sidecar durability/settings.ts 的缺省一致；
// 传 manual/off 可覆盖。普通 session-control E2E 不传，走默认。
if (crashRecovery === "auto" || crashRecovery === "manual" || crashRecovery === "off") {
  db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.crashRecovery', ?)`).run(
    JSON.stringify(crashRecovery),
  );
}
// 可选工作区（检查点隔离 E2E）：种子 kv "workspace"，新会话直接在该 git 仓里跑。
if (workspace) {
  db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('workspace', ?)`).run(workspace);
  db.prepare(
    `INSERT OR REPLACE INTO kv (key, value) VALUES ('workspace.lastUsed', ?)`,
  ).run(JSON.stringify({ dir: workspace, projectId: null }));
  db.prepare(
    `INSERT OR REPLACE INTO kv (key, value) VALUES ('workspace.recents', ?)`,
  ).run(JSON.stringify([workspace]));
}
// 关掉启动自动更新检查：E2E 库是全新目录，不种这个键就会在测试过程中弹
// 「发现新版本」对话框，挡住审批卡（实测：Esc 想关弹窗反而停止了本轮）。
// update.ts 的节流是 now - lastCheckAt < 12h，写入当前时间即可跳过。
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('update.lastCheckAt.stable', ?)`).run(
  String(Date.now()),
);
db.close();
console.log(`[seed] mock provider -> ${baseUrl}`);
