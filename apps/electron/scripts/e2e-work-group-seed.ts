/**
 * 工作块运行态 E2E 的种子（bun 运行，自带 bun:sqlite）：
 *   bun apps/electron/scripts/e2e-work-group-seed.ts <dataDir> <mockBaseUrl>
 *
 * 只准备「能对着 mock 发消息」的最小面：
 *  - 种一个无凭据的 mock provider，并把默认模型指向它；
 *  - 准备一个工作区（bash 在会话 cwd 下执行）。
 * 会话本身由 E2E 里点「新对话」创建，走与真实发送完全一致的链路。
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.argv[2];
const mockBaseUrl = process.argv[3];
if (!dataDir || !mockBaseUrl) {
  console.error("usage: bun e2e-work-group-seed.ts <dataDir> <mockBaseUrl>");
  process.exit(2);
}
mkdirSync(dataDir, { recursive: true });
const workspace = join(dataDir, "e2e-workspace");
mkdirSync(workspace, { recursive: true });

const db = new Database(join(dataDir, "state.db"));
// 只建必需表；其余表由 Electron 启动时的 initTables 正常创建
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
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
db.prepare(
  `INSERT OR REPLACE INTO custom_providers
   (id,name,base_url,models,api,enabled,headers,auto_discover)
   VALUES (?,?,?,'[]','openai-chat',1,'{}',0)`,
).run("mock", "Mock E2E", mockBaseUrl);
db.prepare(
  `INSERT OR REPLACE INTO models
   (provider,model_id,name,reasoning,context_window,max_tokens,input_json,cost_json,prompt_cache_json,enabled)
   VALUES ('mock','mock-model','Mock Model',0,128000,8192,'["text"]',
           '{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}',NULL,1)`,
).run();
const modelKey = JSON.stringify({ provider: "mock", modelId: "mock-model" });
db.prepare(`INSERT OR REPLACE INTO kv (key,value) VALUES ('pi.model',?)`).run(modelKey);
db.prepare(
  `INSERT OR REPLACE INTO kv (key,value) VALUES ('pi.model.lastUsed',?)`,
).run(modelKey);
db.prepare(`INSERT OR REPLACE INTO kv (key,value) VALUES ('workspace',?)`).run(
  workspace,
);
db.prepare(
  `INSERT OR REPLACE INTO kv (key,value) VALUES ('workspace.lastUsed',?)`,
).run(JSON.stringify({ dir: workspace, projectId: null }));
db.prepare(
  `INSERT OR REPLACE INTO kv (key,value) VALUES ('workspace.recents',?)`,
).run(JSON.stringify([workspace]));
// 默认档位改成自动执行：E2E 跑的是多步工具流，停在审批弹窗上就没有可采样的
// 运行窗口了（审批本身不在本用例的断言范围里）
db.prepare(`INSERT OR REPLACE INTO kv (key,value) VALUES ('pi.mode',?)`).run(
  JSON.stringify({ mode: "agent", approvalLevel: "auto" }),
);
db.close();

console.log(`[seed] work-group dataDir=${dataDir} workspace=${workspace}`);
