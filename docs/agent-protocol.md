# Kova Agent Protocol（独立 Agent 公开接入面）

状态：v1 草案（2026-12）。实现入口：`packages/pi-harness`（协议与命令分发）、
`packages/pi-harness/src/server/`（WS 服务）、`packages/kova-client`（TS SDK）。

本文记录 **Kova 独立 Agent 对外可用的 NDJSON 协议子集** 以及两种传输（stdio / WebSocket）
的共同语义。它复用桌面侧车已有的内部协议帧，不另造第二套消息格式；桌面 Electron /
`apps/desktop` 现有协议与远程网关路径保持不变。

> 参考的主流形态（不作为任何单一产品的复刻）：
> - Claude Code：无头 CLI + `stream-json`，官方 TS/Python SDK 本质是运行 CLI 二进制；
> - Codex：TUI/Desktop/IDE/SDK 都是 `codex app-server`（JSON-RPC over stdio/WebSocket）的客户端；
> - OpenCode：共享后台 server 持有会话/权限/工具执行，TUI/CLI/SDK 都连它；
> - ACP：编辑器侧 JSON-RPC 标准，Kova 已有 `--acp` 适配器（见 [acp.md](acp.md)）。
>
> 共性：runtime 是会话/队列/审批/持久化的唯一事实源；UI/SDK 只是薄客户端；
> 同一协议复用于本地进程与网络传输；流式事件 + 快照恢复；凭据不进客户端状态。

## 1. 传输

两种 transport 的载荷完全相同：一行一个 JSON 对象（NDJSON），UTF-8，`\n` 分帧。
stdout / WS 文本帧只走协议；日志一律走 stderr。

| transport | 启动方式 | 适用 |
|---|---|---|
| stdio | `kova-worker --standalone --data-dir <dir>`（主进程 stdin/stdout） | 本地 SDK 子进程 / 脚本 |
| WebSocket | `kova-worker --serve --data-dir <dir> [--port 8787] [--host 127.0.0.1]`，`/ws` | 多客户端、远程、云上、现有远程网页 |

stdio 就绪：启动后先收到一条 `{"type":"pi_restarted"}`（之后命令分发经过模型目录初始化闸门）。
WS 服务就绪：stderr 先输出一行机器可读 JSON：

```json
{"event":"listening","host":"127.0.0.1","port":8787,"pid":123,"httpUrl":"http://127.0.0.1:8787","wsUrl":"ws://127.0.0.1:8787/ws","pairUrl":"http://127.0.0.1:8787/#h=...","dataDir":"/path","webDir":"...","allowAdmin":false,"tokenFile":"/path/server/token"}
```

`GET /healthz` 返回 `{"ok":true,"name":"kova-agent-server"}`（不暴露 pid/连接数）。
`--web-dir` 存在时同端口可托管 `apps/desktop` 静态产物（现有远程网页端可直接连接）。

### WS 鉴权握手（与现有远程网关同语义）

未认证连接只能发两条：
- `{"type":"auth","token":"<token>"}` → `{"type":"authed","accepted":true}`
- `{"type":"pair","code":"<6 位配对码>"}` → `{"type":"paired","token":"<token>"}`

失败回 `{"type":"error","errorText":"...","attemptsLeft":N}`，单连接连续 5 次踢线；10 秒未认证超时；
另有全局限速：60 秒内累计 20 次认证失败后所有来源锁定 30 秒（`too many authentication attempts`）。
认证后所有帧为下面的协议消息；服务端把客户端 `id` 改写为内部唯一 id，回帧时还原。

`--serve` 默认值/开关：
- `--host`（默认 `127.0.0.1`）、`--port`（默认 `8787`，`0` 表示自动选端口）
- `--token` / `KOVA_SERVER_TOKEN`；显式 token 至少 16 字符；未提供时生成 256-bit 随机值并持久化到
  `<dataDir>/server/token`（0600）
- `--web-dir` / `KOVA_WEB_DIR`
- `--public-url` / `KOVA_SERVER_PUBLIC_URL`（反向代理后的对外地址，用于配对链接）
- `--allow-admin` / `KOVA_SERVER_ALLOW_ADMIN=1`（默认关闭；打开后允许管理命令，见 §5）
- 同一 `dataDir` 只允许一个服务进程（`<dataDir>/server.lock`）；退出时清理；上一次异常退出
  留下的 stale lock / `server.json` 会在下次启动时清理。
- 默认未开 `--allow-admin` 时采用**白名单策略**：只放行会话/聊天/交互/队列/模型切换/收件箱/
  只读查询等 `PUBLIC_CLIENT_ALLOWED_TYPES`（定义在 `packages/pi-gateway/src/index.ts`）；新增的
  内部/管理命令默认被拒，需显式加入白名单或加 `--allow-admin`。

### 协议握手（`hello`）

客户端 `start()` 时发送：

```json
{"id":"hello-1","type":"hello","protocolVersion":1,"clientInfo":{"name":"kova-client","version":"0.0.1"}}
```

服务端应答：

```json
{"id":"hello-1","type":"hello","protocolVersion":1,"serverInfo":{"name":"kova","version":"1.3.10"},"capabilities":{"sessions":true,"streaming":true,"permissions":true,"questions":true,"attachments":true,"history":true,"pending":true,"resume":true,"fork":true,"models":true,"modes":true,"steer":true}}
```

- 共享常量/types 在 `pi-protocol/agent-protocol`（`KOVA_AGENT_PROTOCOL_VERSION`、`KOVA_AGENT_CAPABILITIES`）。
- 客户端 `protocolVersion` 高于服务端 → `error.code = "PROTOCOL_VERSION_UNSUPPORTED"`；服务端版本高于
  客户端 → `KovaClient.start()` 拒绝连接。
- 加性字段/能力不升主版本；破坏性变更才递增版本号。

## 2. 消息约定

- 请求：`{ "id": "<client id>", "type": "<command>", ...params }`
- 响应：`{ "id": "<client id>", "type": "<result type>", ... }` 或
  `{ "id": "<client id>", "type": "error", "errorText": "...", "error"?: {...} }`
- 流式 prompt：请求带 `id`；服务端先可以回 `{ "id", "type": "accepted" }`（WS 网关投递确认），
  随后以 `{ "id", "chunk": { ... } }` 连续推送，`chunk.type === "finish"` 或 `"error"` 收尾。
- 自发通知：无 `id` 的帧（如 `sessions_changed`、`session_state`），WS 网关按白名单广播给所有
  已认证连接。
- 幂等：`prompt` 的 `id` 是 requestId；WS 网关记住最近 1024 条，重连重发同 `id` 只回
  `{ "id", "type": "accepted", "duplicate": true }` 不再执行；`KovaClient` 会据此结算重复的
  `PromptRun` 并提示用 `syncSession` 对齐，避免永久等待。其它命令幂等重试也复用原 `id`。
- 错误归因：`error` 字段可选，携带 `{ code, source, retryable, statusCode? }`（见
  `packages/pi-harness/src/agent/agent-errors.ts`）；不把密钥/凭据写进错误或快照。

## 3. 对外子集（v1 已验收）

### 3.1 会话与模型

| 命令 | 关键参数 | 响应 |
|---|---|---|
| `ping` | — | `{ type: "pong" }` |
| `hello` | `protocolVersion?`, `clientInfo?`, `capabilities?` | `{ type: "hello", protocolVersion, serverInfo, capabilities }` |
| `add_custom_provider` | `name`, `baseUrl`, `apiKey?`, `api?`("openai-chat"等), `models:[{id,name?,contextWindow?,maxTokens?}]`, `autoDiscover?`, `headers?` | `{ type: "custom_provider", provider }` |
| `set_model` | `provider`, `modelId`, 可选 `sessionId`, `rememberAsLastUsed?` | `{ type: "model", provider, modelId }` |
| `new_session` | 可选 `threadId`, `cwd`, `projectId`, `model:{provider,modelId}`, `systemPrompt` | `{ type: "session", sessionId, threadId, cwd?, projectId? }` |
| `set_mode` | `threadId`, 可选 `sessionId`, `mode`("agent"\|"plan"\|"ask"\|"goal"), 可选 `approvalLevel`("ask"\|"workspace-write"\|"auto-edit"\|"auto"\|"review") | 模式响应帧 |
| `list_sessions` | 可选 `includeSide`, `workspacePath`（`string`\|`null`）, `hasUnread`, `updatedAfter`（ms epoch）, `includeSessionIds`, `limit`, `offset` | `{ type: "sessions", sessions: [...], nextOffset? }`（摘要含 `hasUnread`；服务端过滤均在分页前，`includeSessionIds` 仅豁免 `updatedAfter`） |
| `mark_session_read` / `mark_session_unread` | `sessionId` | `{ type: "session_read_state", sessionId, hasUnread }`（写 `sessions.unread` 并广播 `sessions_changed`） |
| `thread_snapshot` | `sessionId` | `{ type: "thread_snapshot", snapshot: { metadata, messages, ... } }` |
| `get_history` | `sessionId`, 可选 `tail`, `beforeSeq` | `{ type: "history", messages, pending, firstSeq, lastSeq, hasMore }` |
| `list_pending` | `sessionId` 或 `threadId` | `{ type: "pending", items: PendingInteraction[] }` |
| `abort` | 可选 `threadId`, `discardQueue?`（无应答帧） | — |

`approvalLevel` 决定工具是否需要逐次审批：`auto` 全部直接执行；`ask` 每次需审批；其余见
[permission-modes](../packages/pi-harness/src/agent/modes.ts)。`new_session` 的 `threadId`
缺省由服务端生成，响应里带回；后续 `prompt` / `set_mode` 用它。

### 3.2 prompt 流

请求：

```json
{"id":"p1","type":"prompt","threadId":"t1","sessionId":"s-1","cwd":"/abs/workspace","text":"..."}
```

可选 `attachments`（`[{name,mimeType,data|path}]`）、`steer: true`（并入当前活跃轮）。

`chunk` 事件（`{id, chunk}`）：

| chunk.type | 关键字段 | 含义 |
|---|---|---|
| `text-start` / `text-delta` / `text-end` | `id`, `delta?` | 正文流 |
| `reasoning-start` / `reasoning-delta` / `reasoning-end` | `id`, `delta?` | 思考流 |
| `tool-input-available` | `toolCallId`, `toolName`, `input` | 模型发起工具调用（审批通过后执行） |
| `tool-output-available` | `toolCallId`, `output` | 工具成功结果 |
| `tool-output-error` | `toolCallId`, `errorText` | 工具失败/被拒 |
| `data-toolApproval` | `data: { approvalId, toolCallId?, toolName, input, canRemember?, rememberScopes?, note? }` | 审批请求：挂起等待 `tool_confirm` |
| `data-question` | `data: { questionId, questions, expiresAt? }` | 提问请求：挂起等待 `question_answer` |
| `data-image` | `id`, `data` | 工具图片投影 |
| `data-queue-state` / `data-planningState` / `data-askNeedsWork` 等 | `data` | 其他 UI 数据帧 |
| `finish` | — | 本轮结束（流终止） |
| `error` | `errorText`, `error?` | 本轮失败（流终止） |

工具执行/审批/提问闭环：

1. 收到 `data-toolApproval` → 客户端回
   `{"id":"c1","type":"tool_confirm","approvalId":"...","approved":true,"threadId":"t1","sessionId":"s-1","remember":false?"..."}`；
   响应 `{type:"tool_confirmed", approvalId}`；审批档为 `ask` 等时工具才挂起。
2. 收到 `data-question` → 客户端回
   `{"id":"c2","type":"question_answer","questionId":"...","answers":[{"questionId":"q-0","selectedIds":["o-1"],"otherText"?,"skipped"?}]}`
   （`cancelled:true` 表示关闭不答）；响应 `{type:"question_answered", questionId}`。
3. 流以 `finish` 或 `error` 终止；挂起交互可用 `list_pending` 在任何时刻重建。

### 3.3 自发通知（WS 广播白名单）

`sessions_changed`、`session_state`、`turn_changed`、`subagent_activity`、
`context_changed`、`inbox_changed`、`projects_changed`、`hook_message`、
`automation_fired`、`automation_run_done`、`plugin_op_result`、`mcp_auth_result`、
`design_themes`、`design_theme_set`、`team_changed`、`thread_event`、`pi_restarted`。

## 4. 恢复与对齐

- **runtime 是事实源**：客户端不持久化消息/队列；重连或换 transport 后以
  `thread_snapshot`（整窗消息 + metadata）、`get_history`（分页窗）、`list_pending`
  （挂起审批/提问）重新对齐。
- **stdio 重启**：同一 `--data-dir` 重启后会话索引与 JSONL 转录保留，重新 `list_sessions` /
  `get_history` 即可恢复。
- **WS 重连**：客户端在断开后保留未发送帧（有界队列）并重连鉴权；在飞管理请求以超时兜底；
  重连后通过快照/历史对齐（`packages/kova-client` 的 `WsTransport` 已实现认证、心跳、
  指数退避重连与队列补发）。
- **轮次中断线语义**：连接断开时服务端上的 turn 可能仍在运行，客户端已收不到后续 chunk/交互卡。
  `KovaClient` 会把活动 `PromptRun` 以 `error: "connection lost; call syncSession(sessionId) to recover"`
  结算；重连后用 `client.syncSession(sessionId)` 一次拉取 `thread_snapshot` / `get_history` /
  `list_pending` 重建视图并继续处理挂起审批/提问（不是自动重放旧的流）。
- **幂等重发**：`prompt` 重发必须复用原 `id`；网关 `accepted` 帧表示已接收且去重。

## 5. 安全边界

- 单 owner 模型：拿到 token / 配对码的客户端等价于服务进程用户，可在服务端执行本地工具
  （`bash`/`read`/`write`/`edit` 等）。不要暴露给不可信的人。
- 默认只监听 `127.0.0.1`；公网部署走反向代理/NAT 并启用 TLS（`wss://`），或 Tailscale 等私网。
- token 随机 256-bit、文件 0600；6 位配对码仅内存中、每进程启动轮换。
- `--serve` 默认走**白名单**（`pi-gateway` 的 `PUBLIC_CLIENT_ALLOWED_TYPES`）：只放行会话/聊天/
  交互/队列/模型切换/收件箱/只读查询等命令；凭据读写、MCP/技能/子代理管理、钩子、worktree、
  automation、UHP 等命令只有显式 `--allow-admin`（或同一 dataDir 的本地 stdio）可以调用。
  既有的 Electron 远程网关保持 `denylist` 策略与旧 UI 兼容（共用同一 `pi-gateway` 实现）。
- 认证失败有全局速率限制（60s 内 20 次失败锁定 30s）；显式 `--token` 至少 16 字符；`/healthz`
  不返回 pid/连接数。
- 凭据来源与 standalone 相同：`~/.kova/credentials.json` 共享镜像 / 本地 SQLite / provider
  环境变量；模型与凭据不进客户端状态或错误日志。

## 6. SDK

`packages/kova-client` 是协议的薄客户端：两个 transport 共用同一 `KovaClient` 接口。

```ts
import { KovaClient, StdioTransport, WsTransport } from "kova-client";

const client = new KovaClient({
  transport: new StdioTransport({ dataDir: "/tmp/kova-data" }), // 或 new WsTransport({ url, token, reconnect: true })
});
await client.start(); // 内含 hello 版本/能力握手，校验 client.protocolVersion
const session = await client.createSession({ cwd: "/work/project" });
const run = client.prompt({ sessionId: session.sessionId, threadId: session.threadId, cwd: "/work/project", text: "..." });
for await (const event of run) {
  if (event.type === "approval") await client.confirmTool({ approvalId: event.data.approvalId, approved: true, threadId: session.threadId, sessionId: session.sessionId });
}
await run.final;

// 断线重连后：
const { snapshot, history, pending } = await client.syncSession(session.sessionId);
```

客户端应直接使用 `KovaClient`（而不是直接拼原始帧）；Java/Python SDK 可按同一协议用
`ProcessBuilder`/子进程 stdio 或 WebSocket 实现薄客户端。

## 7. 当前未覆盖 / 后续演进

- 尚无 topic 订阅式 `seq/logEpoch` 增量恢复；当前用 snapshot + 重拉（`thread_snapshot` /
  `get_history` / `list_pending`）。已提供 `hello` 版本/能力握手与 `KovaClient.syncSession()`。
- 桌面专属能力不在 standalone/--serve 中注册（见 [standalone.md](standalone.md)「工具」）：
  browser/computer、screenshot/open_file/panel、plan_* HITL、teams/worktree 等。
- 统一 CLI 入口已提供：`kova app-server --stdio` / `serve` / `--web` / headless
  `-p --output-format text|json|stream-json`，见 [kova-cli.md](kova-cli.md)。
- ACP（`--acp`）保留为编辑器标准适配器；UHP（HTTP+SSE 任务 API）当前仍在 Electron 主进程，
  后续按需迁移到独立服务。
- 多用户/邀请/多 Agent 协作不在独立 Agent 阶段范围内。

## 8. 验收

- `bun test packages/pi-gateway/test`（网关协议单测：握手/路由/幂等/广播/白名单/限速）
- `bun test packages/pi-harness/test/server/serve.e2e.test.ts`（`--serve` 进程生命周期/静态页/拒绝面）
- `bun test packages/kova-client/test/client.e2e.test.ts`（SDK stdio + ws + mid-turn 断线恢复）
- `bun test packages/kova-cli/test`（统一 CLI：app-server/serve/--web/headless 三格式）
- `bun examples/kova-demo/main.ts`（stdio 离线 demo）/ `--transport ws`（需先起 `--serve --allow-admin`）
