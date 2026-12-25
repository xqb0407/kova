# kova CLI（统一命令行入口）

状态：已实现 `app-server` / `serve` / `--web` / headless `-p`；TUI 默认入口待后续阶段。
代码：`packages/kova-cli/`（薄入口，不承载 Agent 逻辑，实际运行时仍是 `kova-worker` /
`packages/pi-harness`）；底层协议见 [agent-protocol.md](agent-protocol.md)。

```text
kova app-server --stdio [options]        无宿主 NDJSON Agent 服务（stdio）
kova serve [options]                     常驻 WebSocket/HTTP Agent 服务
kova --web [--no-open] [options]         启动 serve 并打开现有远程网页
kova -p, --prompt <text> [options]       一次性无头执行
kova --help | --version
```

开发态可直接 `bun packages/kova-cli/src/index.ts <args>`（或 `bun run kova -- <args>`）；
编译分发时 `kova` 与 `kova-worker` 同目录，入口通过 `KOVA_WORKER_BIN` / 同目录
`kova-worker` / 源码入口解析运行时。

## app-server / serve / --web

- `kova app-server --stdio`：等价于 `kova-worker --standalone`，stdin/stdout NDJSON，
  供桌面宿主、编辑器适配器、SDK（`StdioTransport`）与脚本拉起。
- `kova serve`：等价于 `kova-worker --serve`，参数完全透传（`--host --port --data-dir
  --token --web-dir --public-url --allow-admin`），默认 `127.0.0.1:8787`、白名单策略。
- `kova --web`：在 `serve` 基础上解析 stderr 的 `listening` JSON，就绪后自动用系统浏览器
  打开配对链接；`--no-open` 关闭自动打开。stderr 原样转发（可直接看到配对链接/日志）。

## headless：`kova -p`

与 Claude Code `-p` / Codex `exec` / Gemini CLI headless 对应的无头一次性入口：
创建独立会话 → 发送 prompt → 输出结果 → 退出。默认 `approvalLevel=auto`（直接执行工具）。

```bash
kova -p "总结 README" --data-dir ~/.kova/standalone --cwd /path/to/project
kova -p "写一个 demo" --output-format json
kova -p "修复测试" --output-format stream-json --model custom-mock/mock-model
```

参数：

| 参数 | 说明 |
|---|---|
| `-p, --prompt <text>` / `--prompt=<text>` | 必填，prompt 文本 |
| `--output-format <fmt>` | `text`（默认）\| `json` \| `stream-json` |
| `--data-dir <dir>` | standalone 数据目录（缺省由 worker 用 `~/.kova/standalone` / env） |
| `--cwd <dir>` | 会话工作目录（默认当前目录，必须已存在） |
| `--model <provider>/<modelId>` | 为新会话指定模型；缺省用数据目录/环境默认模型 |
| `--approval-level <level>` | `ask` \| `workspace-write` \| `auto-edit` \| `auto` \| `review`（默认 `auto`） |
| `--always-approve` | 工具审批自动批准；提问自动选择推荐项/首项。未开启时审批自动拒绝、提问取消 |

输出格式：

- `text`：只把 assistant 正文增量写到 stdout；错误写 stderr；退出码 0/1。
- `json`：stdout 一行结果 JSON：
  `{"ok":true,"response":"...","sessionId":"...","threadId":"..."}`（失败带 `error`）。
- `stream-json`：stdout 逐行 NDJSON 事件：
  - `{"type":"init","sessionId","threadId","cwd"}`
  - `{"type":"message","role":"assistant","delta":"..."}`（正文增量）
  - `{"type":"thinking","delta":"..."}`（思考增量）
  - `{"type":"tool_use","toolCallId","name","input"}`
  - `{"type":"tool_result","toolCallId","output"|"errorText","isError":false|true}`
  - `{"type":"approval","approvalId","toolName","approved":false}`
  - `{"type":"error","errorText"}`
  - `{"type":"result","ok":true|false,"response":"...","sessionId","threadId","error"?}`（最后一行）

说明：headless 通过 `packages/kova-client` 的 stdio transport 驱动同一份 standalone worker，
因此事件、审批、提问、模型配置、会话留存与服务端完全同源；worker 日志默认不写入 stdout，
设 `KOVA_CLI_DEBUG=1` 可把 worker stderr 透传到当前 stderr。中断信号会关闭 worker 并以 130 退出。

## 测试

```bash
bun run test:cli
```

覆盖：`--help/--version`、`app-server --stdio` 透传 ping/pong、headless 三种输出格式
（含工具调用/结果事件与文件落盘）、`serve` 与 `--web --no-open` 就绪/healthz/优雅退出。
