/**
 * 审查定位 E2E 的数据种子（bun 跑，自带 bun:sqlite）：
 *   bun apps/electron/scripts/e2e-review-targeting-seed.ts <dataDir> <workspaceRoot> <notesDir>
 *
 * workspaceRoot 下预置好：
 *   alpha/（main 分支）  beta/（feature/beta 分支）
 *   beta-wt/（feature/wt 分支 worktree）  beta-wt2/（feature/wt2 分支 worktree）
 * notesDir 是非 git 目录：写一份 md 交付物 + sidecar 所有权层 manifest/blob，
 * 用于所有权审查卡与交付物预览卡（md 悬浮操作）E2E。
 * 写入 mock provider/模型、项目、会话转录，以及 kv 初始 workspace（beta）。
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dataDir, wsRoot, notesDir] = process.argv.slice(2);
if (!dataDir || !wsRoot || !notesDir) {
  console.error(
    "usage: bun e2e-review-targeting-seed.ts <dataDir> <workspaceRoot> <notesDir>",
  );
  process.exit(2);
}
const alpha = join(wsRoot, "alpha");
const beta = join(wsRoot, "beta");
const wt1 = join(wsRoot, "beta-wt");
const wt2 = join(wsRoot, "beta-wt2");

/* ---- 非 git 目录：md 交付物 + 所有权层快照（所有权审查 / 预览卡） ---- */
const mdName = "app-user-profile-api.md";
const mdBefore = "# User Profile API\n\n## Endpoints\n- GET /profile\n";
const mdAfter =
  "# User Profile API\n\n## Endpoints\n- GET /profile\n- GET /profile/avatar\n- PATCH /profile\n";
mkdirSync(notesDir, { recursive: true });
writeFileSync(join(notesDir, mdName), mdAfter);
// 1x1 PNG：产物卡图片类型的落盘存在性校验与图片查看器需要真实文件
const chartName = "chart.png";
writeFileSync(
  join(notesDir, chartName),
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const ownTurnId = "turn-own";
const ownCpDir = join(dataDir, "checkpoints", "e2e-review-own");
const beforeBlob = join(ownCpDir, "blobs", ownTurnId, mdName);
const afterBlob = join(ownCpDir, "blobs", ownTurnId, "a", mdName);
mkdirSync(join(ownCpDir, "blobs", ownTurnId, "a"), { recursive: true });
writeFileSync(beforeBlob, mdBefore);
writeFileSync(afterBlob, mdAfter);
writeFileSync(
  join(ownCpDir, "manifest.json"),
  JSON.stringify({
    version: 2,
    cwd: notesDir,
    turns: {
      [ownTurnId]: {
        files: {
          [`${notesDir}\u0000${mdName}`]: {
            root: notesDir,
            rel: mdName,
            before: "contents",
            after: "contents",
            ext: false,
          },
        },
        stats: {
          [`${notesDir}\u0000${mdName}`]: { additions: 2, deletions: 0 },
        },
        createdAt: Date.now(),
      },
    },
    turnOrder: [ownTurnId],
  }),
);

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
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.model', ?)`).run(modelKey);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.model.lastUsed', ?)`).run(
  modelKey,
);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('update.lastCheckAt.stable', ?)`).run(
  String(Date.now()),
);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('pi.projects.migrated.v1', ?)`).run(
  JSON.stringify({ version: 1, at: new Date().toISOString(), skipped: true }),
);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('workspace', ?)`).run(beta);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('workspace.lastUsed', ?)`).run(
  JSON.stringify({ dir: beta, projectId: null }),
);
db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('workspace.recents', ?)`).run(
  JSON.stringify([beta, wsRoot, alpha]),
);

const projectId = "e2e-review-proj";
const containerProjectId = "e2e-review-container";
const notesProjectId = "e2e-review-notes-proj";
const now = new Date().toISOString();
const insertProject = db.prepare(
  `INSERT OR REPLACE INTO projects
     (id, display_name, name_is_custom, appearance_json, created_at, updated_at, archived, show_when_empty, hidden_from_sidebar)
   VALUES (?, ?, 1, NULL, ?, ?, 0, 1, 0)`,
);
insertProject.run(projectId, "E2E 项目", now, now);
insertProject.run(containerProjectId, "E2E 容器", now, now);
insertProject.run(notesProjectId, "E2E 笔记", now, now);
const insertFolder = db.prepare(
  `INSERT OR REPLACE INTO project_folders (project_id, path, sort_order, is_primary)
   VALUES (?, ?, ?, ?)`,
);
// 侧栏只露出「有注册项目归属」的会话：beta-wt 也登记为项目 folder，
// worktree 会话才有 boundProject（resolveWorkspaceGitDirs 结果仍是同一组目录）。
insertFolder.run(projectId, alpha, 0, 1);
insertFolder.run(projectId, beta, 1, 0);
insertFolder.run(projectId, wt1, 2, 0);
insertFolder.run(containerProjectId, wsRoot, 0, 1);
insertFolder.run(notesProjectId, notesDir, 0, 1);

const user = (seq: number, text: string) => ({
  type: "message",
  seq,
  ui: null,
  agent: { role: "user", content: text, timestamp: 1_700_000_000_000 + seq * 1000 },
});
const assistant = (
  seq: number,
  content: unknown[],
  stopReason = "stop",
) => ({
  type: "message",
  seq,
  ui: null,
  agent: {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "mock",
    model: "mock-model",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 1_700_000_000_000 + seq * 1000,
  },
});
const toolResult = (seq: number, callId: string, toolName: string, text: string) => ({
  type: "message",
  seq,
  ui: null,
  agent: {
    role: "toolResult",
    toolCallId: callId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    details: {},
    timestamp: 1_700_000_000_000 + seq * 1000,
  },
});

const toolTranscript = (
  sessionId: string,
  cwd: string,
  prompt: string,
  callId: string,
  filePath: string,
) => ({
  sessionId,
  cwd,
  body: [
    { type: "header", schema: 1, id: sessionId, cwd },
    user(0, prompt),
    assistant(
      1,
      [
        {
          type: "toolCall",
          id: callId,
          name: "write",
          arguments: { file_path: filePath, content: "seed\n" },
        },
      ],
      "toolUse",
    ),
    toolResult(2, callId, "write", `Wrote ${filePath}`),
    assistant(3, [{ type: "text", text: "已更新文件。" }]),
  ],
});

const transcripts = [
  {
    sessionId: "e2e-review-ws",
    cwd: wsRoot,
    body: [
      { type: "header", schema: 1, id: "e2e-review-ws", cwd: wsRoot },
      user(0, "多仓库容器会话：改 beta 与 alpha 下的文件"),
      assistant(
        1,
        [
          {
            type: "toolCall",
            id: "call-ws-write-beta",
            name: "write",
            arguments: { file_path: "beta/beta-only.txt", content: "seed\n" },
          },
        ],
        "toolUse",
      ),
      toolResult(2, "call-ws-write-beta", "write", "Wrote beta/beta-only.txt"),
      assistant(
        3,
        [
          {
            type: "toolCall",
            id: "call-ws-write-alpha",
            name: "write",
            arguments: { file_path: "alpha/alpha-only.txt", content: "seed\n" },
          },
        ],
        "toolUse",
      ),
      toolResult(4, "call-ws-write-alpha", "write", "Wrote alpha/alpha-only.txt"),
      assistant(
        5,
        [
          {
            type: "toolCall",
            id: "call-ws-mcp",
            name: "mcp__dbx__dbx_execute_query",
            arguments: { query: "select 1" },
          },
        ],
        "toolUse",
      ),
      toolResult(6, "call-ws-mcp", "mcp__dbx__dbx_execute_query", "1"),
      assistant(7, [{ type: "text", text: "已更新文件。" }]),
    ],
  },
  toolTranscript(
    "e2e-review-proj",
    alpha,
    "项目跨文件夹会话：改 beta 下的文件",
    "call-proj-write",
    join(beta, "beta-only.txt"),
  ),
  toolTranscript(
    "e2e-review-wt",
    wt1,
    "worktree 会话：改 worktree 内的文件",
    "call-wt-write",
    "wt-only.txt",
  ),
  {
    sessionId: "e2e-review-cp",
    cwd: beta,
    body: [
      { type: "header", schema: 1, id: "e2e-review-cp", cwd: beta },
      user(0, "检查点审查会话"),
      assistant(1, [{ type: "text", text: "本轮已完成。" }]),
    ],
  },
  {
    sessionId: "e2e-review-own",
    cwd: notesDir,
    body: [
      { type: "header", schema: 1, id: "e2e-review-own", cwd: notesDir },
      user(
        0,
        [
          "生成用户资料接口文档",
          "[用户附件：sales.html（HTML 文档，1.2KB）位于 /tmp/sales.html，请用文件工具读取处理]",
          "[用户附件：POST http-10.12.18.1-143740.txt（纯文本，1KB）位于 /tmp/POST http-10.12.18.1-143740.txt，请用文件工具读取处理]",
        ].join("\n"),
      ),
      assistant(1, [
        {
          type: "text",
          text: `已生成文档 [${mdName}](${mdName})，补充了头像与资料更新接口，趋势图见 [${chartName}](${chartName})。`,
        },
      ]),
    ],
  },
];

const insertSession = db.prepare(
  `INSERT OR REPLACE INTO sessions
     (id, title, first_message, cwd, archived, created_at, updated_at, message_count, kind, parent_session, project_id)
   VALUES (?, ?, ?, ?, 0, ?, ?, ?, '', '', ?)`,
);
const rows: Array<{
  id: string;
  title: string;
  first: string;
  cwd: string;
  projectId: string | null;
}> = [
  {
    id: "e2e-review-ws",
    title: "E2E 多仓库审查",
    first: "多仓库容器会话",
    cwd: wsRoot,
    projectId: containerProjectId,
  },
  {
    id: "e2e-review-proj",
    title: "E2E 项目跨仓库审查",
    first: "项目跨文件夹会话",
    cwd: alpha,
    projectId,
  },
  {
    id: "e2e-review-wt",
    title: "E2E Worktree审查",
    first: "worktree 会话",
    cwd: wt1,
    projectId,
  },
  {
    id: "e2e-review-cp",
    title: "E2E 检查点审查",
    first: "检查点审查会话",
    cwd: beta,
    projectId,
  },
  {
    id: "e2e-review-own",
    title: "E2E 交付物与所有权审查",
    first: "生成接口文档",
    cwd: notesDir,
    projectId: notesProjectId,
  },
];

for (const t of transcripts) {
  writeFileSync(
    join(dataDir, "sessions", `${t.sessionId}.jsonl`),
    `${t.body.map((row) => JSON.stringify(row)).join("\n")}\n`,
    "utf8",
  );
}
rows.forEach((row, index) => {
  const created = new Date(Date.now() - (rows.length - index) * 60_000).toISOString();
  insertSession.run(
    row.id,
    row.title,
    row.first,
    row.cwd,
    created,
    created,
    transcripts.find((t) => t.sessionId === row.id)?.body.length ?? 0,
    row.projectId,
  );
});

db.close();
console.log(`[seed] review targeting sessions -> ${dataDir}`);
