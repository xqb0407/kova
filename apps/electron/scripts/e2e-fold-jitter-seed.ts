/**
 * 折叠抖动 E2E 的会话种子（bun 运行，自带 bun:sqlite）：
 *   bun apps/electron/scripts/e2e-fold-jitter-seed.ts <dataDir>
 *
 * 生成一个完全本地、不依赖模型的会话：
 *  - 16 轮 user/assistant；
 *  - 每轮 assistant 带 reasoning + text，形成「轮次摘要 + 过程面」；
 *  - 第 1 轮 user 文本足够长，触发长消息折叠按钮。
 * 传 mockBaseUrl 时同时种一个无凭据的 mock provider，供「AI 正在回复」场景使用。
 * 只建必需表；其余表由 Electron 启动时的 initTables 正常创建。
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.argv[2];
const mockBaseUrl = process.argv[3];
if (!dataDir) {
  console.error("usage: bun e2e-fold-jitter-seed.ts <dataDir> [mockBaseUrl]");
  process.exit(2);
}

const id = "fold-jitter-e2e";
const title = "折叠抖动 E2E";
mkdirSync(join(dataDir, "sessions"), { recursive: true });

const db = new Database(join(dataDir, "state.db"));
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    first_message TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    message_count INTEGER,
    mode TEXT, approval_level TEXT, model_provider TEXT, model_id TEXT,
    design_theme TEXT, thinking_level TEXT, app_mode TEXT,
    goal_max_turns TEXT, sandbox_mode TEXT, goal_acceptance_mode TEXT,
    goal_max_duration TEXT, kind TEXT NOT NULL DEFAULT '',
    parent_session TEXT NOT NULL DEFAULT '', project_id TEXT,
    archived_at TEXT, agent_id TEXT, worktree_id TEXT
  );
  CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project_id);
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
if (mockBaseUrl) {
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
  db.prepare(`INSERT OR REPLACE INTO kv (key,value) VALUES ('pi.model',?)`).run(
    modelKey,
  );
  db.prepare(
    `INSERT OR REPLACE INTO kv (key,value) VALUES ('pi.model.lastUsed',?)`,
  ).run(modelKey);
}
const now = Date.now();
const base = now - 3 * 3600_000;
// 工作区：产物卡与工具行都要真实文件（Host stat 校验存在性/大小）
const workspace = join(dataDir, "e2e-workspace");
mkdirSync(workspace, { recursive: true });
const artifacts = [
  { name: "report.html", body: "<html><body><h1>E2E report</h1></body></html>\n" },
  { name: "notes.md", body: "# E2E notes\n\n折叠与滚动位置验证。\n" },
  { name: "data.json", body: '{"e2e":true,"folds":["artifact","tool"]}\n' },
  { name: "chart.svg", body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>\n' },
];
for (const artifact of artifacts) {
  writeFileSync(join(workspace, artifact.name), artifact.body);
}
db.prepare(
  `INSERT OR REPLACE INTO sessions
   (id,title,first_message,cwd,archived,created_at,updated_at,message_count,
    mode,approval_level,app_mode,model_provider,model_id)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
).run(
  id,
  title,
  "长消息折叠与连续点击节流",
  // 会话自带 workspace：切会话时 workspace store 会同步成该目录，
  // 产物卡的 usePanelCwd 才有值（stat 也按这个目录解析相对路径）。
  workspace,
  0,
  new Date(base).toISOString(),
  new Date(now).toISOString(),
  40,
  "code",
  "full",
  "code",
  mockBaseUrl ? "mock" : null,
  mockBaseUrl ? "mock-model" : null,
);
db.prepare(`INSERT OR REPLACE INTO kv (key,value) VALUES ('workspace',?)`).run(
  workspace,
);
db.prepare(
  `INSERT OR REPLACE INTO kv (key,value) VALUES ('workspace.lastUsed',?)`,
).run(JSON.stringify({ dir: workspace, projectId: null }));
db.prepare(
  `INSERT OR REPLACE INTO kv (key,value) VALUES ('workspace.recents',?)`,
).run(JSON.stringify([workspace]));
db.close();

const longUser = Array.from(
  { length: 90 },
  (_, i) =>
    `第 ${i + 1} 行：这是一条很长的用户消息，用来验证长消息折叠按钮以及连续点击时的节流。`,
).join("\n");
const reasoning = Array.from(
  { length: 20 },
  (_, i) => `步骤 ${i + 1}：检查地图数据、验证自适应布局、记录需要修复的细节。`,
).join("\n");
const answer = Array.from(
  { length: 6 },
  (_, i) =>
    `第 ${i + 1} 段回答：已完成本轮检查，页面结构、交互和滚动位置都保持稳定。`,
).join("\n\n");

const lines: unknown[] = [];
const push = (line: unknown) => lines.push(line);
push({
  type: "header",
  schema: 1,
  id,
  cwd: "",
  created_at: new Date(base).toISOString(),
});

let seq = 0;
for (let i = 1; i <= 16; i += 1) {
  const userText =
    i === 1 ? longUser : `第 ${i} 轮：请检查折叠交互并保持滚动位置稳定。`;
  const userTs = base + i * 60_000;
  push({
    type: "message",
    seq: seq++,
    ui: {
      id: `msg-u${i}`,
      role: "user",
      parts: [{ type: "text", text: userText }],
    },
    agent: { role: "user", content: userText, timestamp: userTs },
  });

  const reasoningText = `${reasoning}\n\n第 ${i} 轮思考结束。`;
  if (i === 1 || i === 2) {
    // 工具段：真实 agent 行（toolCall + toolResult）由前端历史重建出工具部件；
    // 第 1 轮 4 次 write → 产物折叠组（>3 才折叠）；第 2 轮 bash + read →
    // 工作块组头 + 可展开工具行。
    const toolCalls =
      i === 1
        ? artifacts.map((artifact, index) => ({
            id: `call_e2e_w${index + 1}`,
            name: "write",
            args: { file_path: artifact.name, content: artifact.body },
            result: `Wrote ${artifact.body.length} bytes to ${artifact.name}`,
          }))
        : [
            {
              id: "call_e2e_bash1",
              name: "bash",
              args: { command: "printf 'e2e fold output\\n'" },
              result: "e2e fold output\n",
            },
            {
              id: "call_e2e_read1",
              name: "read",
              args: { file_path: "notes.md" },
              result: "# E2E notes\n\n折叠与滚动位置验证。\n",
            },
          ];
    push({
      type: "message",
      seq: seq++,
      ui: null,
      agent: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: reasoningText },
          ...toolCalls.map((call) => ({
            type: "toolCall",
            id: call.id,
            name: call.name,
            arguments: call.args,
          })),
        ],
        timestamp: userTs + 10_000,
      },
    });
    for (const call of toolCalls) {
      push({
        type: "message",
        seq: seq++,
        ui: null,
        agent: {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: call.result }],
          details: { exitCode: 0, truncated: false },
          isError: false,
          durationMs: 12,
          timestamp: userTs + 15_000,
        },
      });
    }
    push({
      type: "message",
      seq: seq++,
      ui: {
        id: `msg-a${i}`,
        role: "assistant",
        parts: [{ type: "text", text: answer }],
      },
      agent: {
        role: "assistant",
        content: [{ type: "text", text: answer }],
        timestamp: userTs + 20_000,
      },
    });
    continue;
  }
  push({
    type: "message",
    seq: seq++,
    ui: {
      id: `msg-a${i}`,
      role: "assistant",
      parts: [
        { type: "reasoning", text: reasoningText, state: "done" },
        { type: "text", text: answer },
      ],
    },
    agent: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: reasoningText },
        { type: "text", text: answer },
      ],
      timestamp: userTs + 20_000,
    },
  });
}
push({ type: "session_info", name: title, timestamp: new Date(now).toISOString() });

writeFileSync(
  join(dataDir, "sessions", `${id}.jsonl`),
  lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
);
console.log(`[seed] ${title} -> ${join(dataDir, "sessions", `${id}.jsonl`)}`);
