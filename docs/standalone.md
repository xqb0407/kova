# standalone / serve 模式（无宿主直跑与服务化）

Agent 运行时抽成了独立包 `packages/pi-harness`，可以脱离 Electron 桌面壳运行。
`--standalone` 是它的无宿主入口形态：同一个 `kova-worker` 二进制，不需要宿主，
stdin/stdout 走与桌面端相同的 NDJSON 协议，数据落在自己的目录里。
`--serve` 在同一数据层上把同一套 NDJSON 帧经 WebSocket 暴露成常驻服务，供
`packages/kova-client` SDK、现有远程网页或云端部署连接。

对外协议子集、鉴权与恢复语义见 [agent-protocol.md](agent-protocol.md)。
统一 CLI 见 [kova-cli.md](kova-cli.md)；单用户云端交付与独立 Web 客户端方案见
[kova-cloud-web.md](kova-cloud-web.md)。

## 五种运行形态

同一份运行时（`packages/pi-harness`），按下面的优先级选定形态：

| 优先级 | 形态 | 触发条件 | 数据层 | 传输 |
|---|---|---|---|---|
| 1 | ACP | `--acp` / `KOVA_ACP=1` | 本地 SQLite（`~/.kova/acp`） | stdio ACP JSON-RPC 2.0，见 [acp.md](acp.md) |
| 2 | serve | `--serve` / `KOVA_SERVE=1` | 本地 SQLite（`~/.kova/standalone`） | WS `/ws` + 可选静态页（同一 NDJSON 帧） |
| 3 | standalone | `--standalone` | 本地 SQLite（`~/.kova/standalone`） | stdio 内部 NDJSON |
| 4 | 桌面 host | 环境里有 `PI_SESSIONS_DIR` | 宿主持有，经 `host_query` RPC | 内部 NDJSON |
| 5 | 本地直跑 | 以上都没有 | 本地 SQLite（`PI_DB_PATH` 或 `./pi-agent.db`） | 内部 NDJSON |

- 桌面生产走第 4 种，行为与抽取前完全一致。
- 第 5 种是冒烟与旧测试用的兼容形态，工具执行器需要 `PI_LOCAL_TOOLS=1` 才装；
  standalone / serve 无条件安装，不需要这个变量。
- standalone / serve 会**主动清掉** `PI_SESSIONS_DIR`。它是宿主模式开关，一旦从桌面宿主的
  环境里残留下来，自动化等模块会误以为有宿主而改走远程代理，定时任务在没有宿主
  时全部失效。

## 启动

```bash
# 开发态（源码直跑）
cd apps/sidecar/pi-agent
bun run standalone
# 等价于 bun run src/index.ts --standalone

# 编译产物
kova-worker --standalone

# 指定数据目录
kova-worker --standalone --data-dir /path/to/data

# 统一 CLI 入口（app-server / serve / --web / headless -p，见 kova-cli.md）
kova app-server --stdio --data-dir /path/to/data
```

最小冒烟（stdin 关闭后进程自行退出）：

```bash
printf '%s\n' '{"id":"1","type":"ping"}' \
  | kova-worker --standalone --data-dir /tmp/kova-standalone
# {"type":"pi_restarted"}
# {"id":"1","type":"pong"}
```

`apps/sidecar/pi-agent` 只是薄入口（`import "pi-harness/main"`）和编译脚本；
实现全部在 `packages/pi-harness`。

## `--serve` 服务模式（无 Electron）

同一份 `kova-worker` 以常驻服务运行：数据目录、本地 SQLite、`local-host` 工具与
standalone 完全一致，区别只在传输从 stdin/stdout 换成 WebSocket `/ws`。

```bash
# 开发态（源码直跑）
bun packages/pi-harness/src/main.ts --serve --data-dir /tmp/kova-serve --allow-admin
# 编译产物
kova-worker --serve --data-dir /srv/kova/data --port 8787 --host 127.0.0.1
```

参数与环境变量（`--flag` 优先于 env）：

| 参数 | env | 默认 | 说明 |
|---|---|---|---|
| `--host` | `KOVA_SERVER_HOST` | `127.0.0.1` | 监听地址；公网走反向代理/TLS，不建议直接暴露 |
| `--port` | `KOVA_SERVER_PORT` | `8787` | `0` 自动选端口（就绪 JSON 给实际端口） |
| `--data-dir` | `KOVA_STANDALONE_DATA_DIR` / `KOVA_DATA_DIR` | `~/.kova/standalone` | 与 standalone 同布局 |
| `--token` | `KOVA_SERVER_TOKEN` | 自动生成并落 `<dataDir>/server/token`（0600） | WS `auth` 用 |
| `--web-dir` | `KOVA_WEB_DIR` | 自动探测 `renderer-out` / `apps/desktop/out` | 可选托管现有远程网页静态产物 |
| `--public-url` | `KOVA_SERVER_PUBLIC_URL` | — | 反向代理对外地址；用于配对链接 `#h=` |
| `--allow-admin` | `KOVA_SERVER_ALLOW_ADMIN=1` | 关 | 允许已认证客户端调用模型/凭据/MCP 等管理命令 |

- 就绪时向 stderr 输出一行 JSON（`event:"listening"`，含 port/wsUrl/pairUrl）和人类可读提示；
  `GET /healthz` 返回 `{ok:true,name:"kova-agent-server"}`（不暴露 pid/连接数）。
- 鉴权与现有远程网关一致：`{"type":"auth","token"}` 或 `{"type":"pair","code"}`（6 位配对码
  每进程启动轮换；单连接 5 次失败断开 + 全局 60s/20 次失败锁定 30s）。显式 `--token` 至少 16 字符。
- 默认走**白名单**（只放行会话/聊天/交互/队列/模型切换/收件箱/只读查询等
  `PUBLIC_CLIENT_ALLOWED_TYPES`）；桌面管理面命令（凭据/模型配置/MCP/技能/钩子等）需显式
  `--allow-admin`。网关核心在 `packages/pi-gateway`，与 Electron 远程网关共用。
- 同一 `dataDir` 用 `<dataDir>/server.lock` 防多实例；`SIGINT`/`SIGTERM` 走与 standalone
  相同的优雅 shutdown（在飞轮次结算、工具进程收尾、关闭连接）；`shutdown` 命令到达后立即
  停止接收新连接/新命令，仅允许在飞轮次回帧送出。
- 现有 `apps/desktop` 远程网页客户端（`WsPiChannel`）与 `packages/kova-client` 的
  `WsTransport` 使用同一握手与帧格式，因此 `--serve --web-dir apps/electron/renderer-out`
  可直接替换 Electron 远程网关的网页聊天链路（无 Electron）。
- 云端部署示例：`--host 127.0.0.1` + Caddy/nginx 反代 TLS（转发 `/ws` 的 Upgrade）或
  Tailscale，进程放 systemd/Docker 前台托管；不要以多用户方式共享 token。
  Docker 镜像与 Compose 见 [docker.md](docker.md)。

## 数据目录

优先级从高到低：

1. `--data-dir <path>` / `--data-dir=<path>`（程序内调用 `runHarness({ dataDir })` 同级）
2. `KOVA_STANDALONE_DATA_DIR`
3. `KOVA_DATA_DIR`
4. 默认 `~/.kova/standalone`（目录权限 0700）

目录布局（`identity/` `memory/` `checkpoints/` `skills/`、两个 json 清单与
`kova-tool-output/` 按需创建，其余首次启动即建）：

```
<data-dir>/
  state.db          # 本地 SQLite（会话索引/凭据/模型/kv）
  sessions/         # 会话 JSONL 转录（含 traces/ artifacts/ subagents/ automation/）
  task-workspace/   # 无工作目录会话的兜底执行目录
  library/          # 资料库缺省根
  subagents/        # 系统级子智能体定义（跟着数据库路径走）
  identity/         # soul.md / rules.md
  memory/           # 全局记忆
  checkpoints/      # 文件检查点
  skills/           # 系统级技能
  plugins/          # 插件
  design-md/        # 设计主题
  triggers.json     # 事件触发器
  mcp-tasks.json    # MCP 任务记录
  kova-tool-output/ # bash 截断全量落盘
```

逐项覆盖：下面这些变量各自覆盖 `<data-dir>` 下对应的默认位置（与 ACP 口径一致，
显式环境变量优先）。会话目录没有开关，永远是 `<data-dir>/sessions`。

| 环境变量 | 覆盖项 |
|---|---|
| `PI_DB_PATH` | 数据库 |
| `PI_TASK_CWD` | 任务工作区 |
| `PI_LIBRARY_ROOT` | 资料库根 |
| `PI_IDENTITY_DIR` | 身份文件 |
| `PI_MEMORY_DIR` | 全局记忆 |
| `PI_CHECKPOINT_DIR` | 检查点 |
| `PI_TRIGGERS_PATH` | 触发器清单 |
| `PI_MCP_TASKS_PATH` | MCP 任务记录 |
| `PI_SKILLS_DIR` | 系统级技能 |
| `PI_PLUGINS_DIR` | 插件 |
| `PI_DESIGN_MD_DIR` | 设计主题 |

### 哪些不隔离

下面这些**不**收敛进数据目录，继续跟随用户的机器级配置，与桌面端、ACP 同源。
它们是「同一台机器上的同一个用户」的配置，不是某个运行形态的私有数据：

- MCP 配置 / 缓存 / OAuth / 审计：`~/.kova/mcp.json`、`mcp-cache.json`、
  `mcp-oauth.json`、`mcp-audit.jsonl`（各自有 `PI_MCP_*` 变量可改路径）
- 全局指令：`~/.kova/AGENTS.md`，缺失时回退 `~/.claude/CLAUDE.md`
- 全局命令：`~/.kova/commands`；生态技能目录：`~/.agents/skills`
- 桌面导出的共享凭据镜像：`~/.kova/credentials.json`
- 工作区层的 `.kova/`（计划、记忆、附件、子智能体等）跟着会话的工作目录走

云端/容器里没有 `~/.kova` 时这些自然为空；要持久化就把 `HOME` 指到数据卷。

## 模型与凭据

- **装了桌面端**：启动时读 `~/.kova/credentials.json`，把凭据 / 自定义 provider /
  模型条目**全量镜像**进本地 SQLite——桌面端是唯一写入者，镜像里没有的本地行会被
  删除。也就是说装了桌面端时，standalone 里的 `add_custom_provider` 结果会在下次
  启动时被桌面配置覆盖；要加模型请在桌面端加。机制与注意事项见
  [acp.md「与桌面端共享模型与凭据」](acp.md#与桌面端共享模型与凭据)。
- **没装桌面端**：文件不存在按 no-op 处理，自己管理——走 provider 环境变量
  （`ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 等），或经协议 `add_custom_provider` /
  `set_model` 写进本地库。
- 本地 `credentials` 表是明文（本地模式的设计如此）；数据目录已按 0700 创建。
- 共享文件的唯一写入者是桌面端，而且**任何**桌面实例启动时都会整文件重建它——包括用
  `KOVA_DATA_DIR` 沙箱跑的桌面 E2E（它们没有隔离 `KOVA_CREDENTIALS_FILE`）。在本机跑过
  这类 E2E 之后，镜像里是 E2E 种的假模型；要恢复就让正式的桌面端重启一次，**再**重启
  ACP / standalone（全量镜像语义下顺序反了会把本地库里的真实凭据换成假的）。

## 协议与一次会话

与桌面端同一条内部 NDJSON 协议：stdin 一行一条命令，stdout 一行一帧。线协议的
权威说明在 `packages/pi-harness/src/protocol/protocol.ts` 的文件头注释。

- 启动先发 `{"type":"pi_restarted"}`；模型目录就绪前到达的命令会被缓冲，不会丢
- 管理命令应答帧回填同 `id`；出错是 `{ id, type: "error", errorText }`
- `prompt` 是流式的，同一 `id` 连续推 `chunk`，以 `chunk.type === "finish"` 收尾
- **Ctrl-C（SIGINT）/ SIGTERM**：走与 `shutdown` 命令同一条优雅终止路径——在飞轮次
  结算为中止并落盘、清空队列、停调度、退出前收掉后台工具进程，退出码 0。
  再按一次 Ctrl-C 才是强杀（第一次的处理器是一次性的）
- stdin 关闭：等在飞请求处理完再退出，退出前同样收掉后台工具进程
- 想让调用方主动结束：发 `{"type":"shutdown"}`（无应答帧）

一次会话的最小命令序列：

```jsonc
{"id":"1","type":"add_custom_provider","name":"myapi","baseUrl":"https://…/v1","apiKey":"…","api":"openai-chat","models":[{"id":"m","name":"M","contextWindow":200000,"maxTokens":8192}]}
{"id":"2","type":"set_model","provider":"custom-myapi","modelId":"m"}
{"id":"3","type":"new_session","threadId":"t1","cwd":"/abs/workspace"}   // 应答带 sessionId
{"id":"4","type":"set_mode","threadId":"t1","sessionId":"…","mode":"agent","approvalLevel":"auto"}
{"id":"5","type":"prompt","threadId":"t1","sessionId":"…","cwd":"/abs/workspace","text":"你好"}
```

**审批**：standalone 没有审批 UI。`approvalLevel: "auto"` 下工具直接执行；其他档位会
经 prompt 流发 `data-toolApproval` 挂起等客户端回 `tool_confirm`，没人应答就一直
挂着。要么用 `auto`，要么自己实现审批应答。

## 工具

standalone 无条件安装进程内工具执行器（`src/local-host`，与 ACP 同一套）：`bash`、
`read` / `write` / `edit`、WebFetch 的 `http`、`task_output` / `task_stop` 都在本地执行。

没有桌面 UI，下列工具**不注册**（工具表过滤只在 standalone 生效，桌面与 ACP 的
工具表不变）：

| 工具 | 原因 |
|---|---|
| `browser_*` | 需要桌面面板 webview |
| `screenshot` / `open_file` / `open_plugin_panel` | 桌面 UI 专属 |
| `code_comment` | 行级评论由前端按工具参数渲染成行内卡片/汇总卡，standalone 没有这样的界面 |
| `plan_enter` / `plan_write` / `plan_exit` | 计划档的出口 plan_exit 是模式级 HITL，要有人点批准；standalone 没人应答，进去就是挂死 |

保留的 ask 档出口工具：ask 模式下模型可以调 `ask_needs_work`，表示「这个问题需要
改项目，建议切到 Agent 模式」——standalone 里它照常注册，chip
（`data-askNeedsWork`）经 stdout 下发，由调用方决定怎么呈现。

`Question` 保留。全局缺省策略是 `auto`——由模型的 `waitForAnswer` 决定，缺省等待，
无人应答会挂起；standalone 建议在 kv（`pi.question`）里把提问策略设成 `skip`
（见 `packages/pi-harness/src/tools/question-settings.ts`）。

## 自动化与收件箱

- 定时任务走**进程内**调度器（store/锁在 `<data-dir>/sessions/automation/`），随进程
  存亡。ACP 不启动调度器，standalone 启动。
- 收件箱投影开启，挂起/终态经与 `sessions_changed` 同族的自发帧广播。

## 作为库嵌入

```ts
import { runHarness, resolveStandalonePaths, startServeMode } from "pi-harness";

// 形态可显式指定，也可由 argv/env 推导
await runHarness({ mode: "standalone", dataDir: "/srv/kova/data" });
// 或服务形态（同样可走 runHarness({ mode: "serve" }) / --serve）
```

- `runHarness` 会接管 `process.stdin` / `process.stdout`（`--serve` 不读 stdin），一个进程
  只能跑一个运行时
- `mode` 可强制成 `"standalone"`、`"serve"` 或 `"acp"`；桌面 host 形态由 `PI_SESSIONS_DIR`
  决定，嵌入场景先设好这个环境变量再调用
- `dataDir` 等价 `--data-dir`，对 standalone / serve / ACP 都生效，优先于 argv 和环境变量
- standalone / serve 形态会在进程上装一次性的 `SIGINT` / `SIGTERM` 处理并注册退出排空
  （见上面的退出语义）；serve 的退出排空同时关闭 WS/HTTP 网关；嵌入方不要重复安装
- 只接受 `argv` 注入，不接受 `env` 注入：运行时内各模块直接读 `process.env`，
  传自定义 env 对象只会半生效。要改环境就先改 `process.env`
- 进程入口是 `pi-harness/main`（`void runHarness()`），`pi-harness` 也导出
  `startAgentGateway` / `startServeMode` 供嵌入测试；客户端 SDK 见 `packages/kova-client`

## 边界与门禁

`bun run check:boundaries`（已接入 `verify:goal` 与 CI）守住依赖方向：

1. `packages/pi-harness/src` 不得依赖 `apps/*`、`electron`、`react`/`react-dom`、`next`，
   相对导入不得越出包外
2. `apps/sidecar/pi-agent/src` 只能依赖 `pi-harness`（经 package exports）与 Node 内置模块
3. 其余位置不得深链 `packages/pi-harness/` 内部文件，也不得导入 sidecar 壳的源码——
   宿主与 sidecar 之间只有「子进程 + 协议」这一条通道

## 测试

```bash
bun run --filter pi-harness test:standalone   # 协议级 e2e（也在全量 test 里）
bun run test:gateway                          # pi-gateway 网关协议单测
bun run test:client                           # kova-client stdio/ws e2e
bun run test:cli                              # kova CLI app-server/serve/--web/headless e2e
```

`packages/pi-harness/test/e2e/standalone.e2e.test.ts` 用真 sidecar 子进程 + 脚本化
模型端点覆盖：

- 数据目录推导、`write`/`bash` 落盘、会话 JSONL、finish 帧
- 没有桌面 UI 时的工具表（含「非 standalone 仍带桌面工具」的对照）与 ask 档的
  出口工具
- `PI_SESSIONS_DIR` 残留时 standalone 仍优先，且运行前后不写真实 `~/.kova/standalone`
- Ctrl-C 的优雅退出与跨重启持久化（会话、自定义 provider、模型选择都在）
- 退出时收掉后台工具进程
- 库形态 `runHarness({ mode, dataDir })`，standalone 与 ACP 各一条

构建冒烟：`apps/sidecar/pi-agent` 下 `bun run build` 编完会对产物依次跑 NDJSON ping、
ACP initialize 与 `--standalone` ping 等冒烟，standalone 那次还要求
`state.db` 落在 `--data-dir` 下。

## 已知限制

1. NDJSON 对外子集已记录在 [agent-protocol.md](agent-protocol.md)，并提供 `hello` 版本/能力
   握手（`pi-protocol/agent-protocol`）；命令与帧仍可能做加性变化（不做破坏性重命名）。
2. 客户端 SDK 已有 `packages/kova-client`（stdio / ws transport）；一次性无头 CLI
   （`kova -p`）已实现；Java/Python SDK 尚未实现，调用方仍可自行按协议拼帧。
3. 交互式界面为桌面端/远程网页；直接用协议或 `--serve` 时，审批与提问仍需要调用方应答，
   否则挂起。
4. 装了桌面端时模型/凭据以桌面配置为准（全量镜像语义），standalone 不能独立维护。
5. 同一数据目录不要同时跑多个进程操作同一会话：SQLite 能处理并发写，但同一会话的
   并发 turn 没有跨进程锁；`--serve` 用 `<dataDir>/server.lock` 阻止同目录多实例。
6. MCP 配置等机器级文件不在数据目录里（见「哪些不隔离」），多实例共享同一份。
7. 数据目录不要落到**桌面端的应用数据目录**里（如
   `~/Library/Application Support/com.kova.assistant`）：那里面有桌面端自己的
   `state.db`，两个进程会同时写同一个库，而且桌面端的凭据是 Electron 加密的，
   standalone 解不开。要留意 `KOVA_DATA_DIR` 这一级回退——它平时是 Electron 宿主
   传给自己子进程的，在导出了它的 shell 里起 standalone，数据目录就会跟着走。
   这种环境下请显式传 `--data-dir`（与 [acp.md](acp.md) 的排障提示同一条）。
8. `--serve` 默认拒绝桌面管理面命令；需要经网络配置模型/凭据时显式加 `--allow-admin`
   （等价于把服务端管理权限交给已认证客户端）。
