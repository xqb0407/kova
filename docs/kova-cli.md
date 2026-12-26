# kova CLI（统一命令行入口）

状态：已实现 `app-server` / `serve` / `--web` / `provider` / `model` / `token` / headless `-p`。
代码：`packages/kova-cli/`（薄入口，不承载 Agent 逻辑，实际运行时仍是 `kova-worker` /
`packages/pi-harness`）。
底层协议见 [agent-protocol.md](agent-protocol.md)。容器部署见 [docker.md](docker.md)。
单用户云端交付、无桌面配置与独立 Web 客户端见 [kova-cloud-web.md](kova-cloud-web.md)。

```text
kova app-server --stdio [options]        无宿主 NDJSON Agent 服务（stdio）
kova serve [options]                     常驻 WebSocket/HTTP Agent 服务
kova --web [--no-open] [options]         启动 serve 并打开现有远程网页
kova provider list|add|remove [options]  配置模型 provider（无桌面）
kova model list|set [options]            列出/选择默认模型
kova token show|rotate [options]         查看/轮换服务 token
kova -p, --prompt <text> [options]       一次性无头执行
kova --help | --version
```

开发态可直接 `bun packages/kova-cli/src/index.ts <args>`（或 `bun run kova -- <args>`）；
编译分发时 `kova` 与 `kova-worker` 同目录（打包产物在 `resources/binaries/`，由
`build-sidecar.ts` 一并编译并做 `--version/--help/app-server ping` 冒烟），入口优先
`KOVA_WORKER_BIN` → 同目录 `kova-worker` → 源码入口 → 仓内 `apps/electron/binaries`。

## 全局命令（像 `claude` 一样直接敲 `kova`）

```bash
bun run build:sidecar
mkdir -p ~/.local/bin
ln -sf "$PWD/apps/electron/binaries/kova" ~/.local/bin/kova
ln -sf "$PWD/apps/electron/binaries/kova-worker" ~/.local/bin/kova-worker
# 确认 ~/.local/bin 在 PATH 中；然后：
kova -p "..." # headless
```

`kova` 与 `kova-worker` 必须放在同一目录（或把 `apps/electron/binaries` 整体加入 PATH），
因为 `kova` 默认解析同目录 worker。

## app-server / serve / --web

- `kova app-server --stdio`：等价于 `kova-worker --standalone`，stdin/stdout NDJSON，
  供桌面宿主、编辑器适配器、SDK（`StdioTransport`）与脚本拉起。
- `kova serve`：等价于 `kova-worker --serve`，参数完全透传（`--host --port --data-dir
  --token --web-dir --public-url --allow-admin`），默认 `127.0.0.1:8787`、白名单策略。
- `kova --web`：在 `serve` 基础上解析 stderr 的 `listening` JSON，就绪后自动用系统浏览器
  打开配对链接；`--no-open` 关闭自动打开，无桌面会话（如 Linux 无 `DISPLAY` /
  `WAYLAND_DISPLAY`）不会尝试拉起浏览器，只提示手动打开 URL；stderr 原样转发（可直接
  看到配对链接/日志）。`KOVA_BROWSER_OPEN_CMD` 可指定自定义打开命令（参数为 URL，测试用）。

## 无桌面配置：`provider` / `model` / `token`

云端机器通常没有桌面端，这三个命令用于脱离 Electron 完成服务端配置。
provider/model 通过本地 stdio worker 的同一套管理协议读写数据目录；token 直接管理
`<data-dir>/server/token`。

```bash
# 添加 provider；API Key 从环境变量读取，不进入命令行历史
export DEEPSEEK_API_KEY=...
kova provider add \
  --data-dir /data \
  --name DeepSeek \
  --base-url https://api.deepseek.com \
  --api openai-chat \
  --model deepseek-chat \
  --api-key-env DEEPSEEK_API_KEY

kova provider list --data-dir /data
kova model list --data-dir /data
kova model set custom-deepseek/deepseek-chat --data-dir /data
kova provider remove custom-deepseek --data-dir /data
```

参数：

| 命令 | 关键参数 | 说明 |
|---|---|---|
| `provider add` | `--name`, `--base-url`, `--model`（可重复）, `--api`, `--auto-discover`, `--api-key-env`, `--header KEY=VALUE`, `--id` | `--model` 与 `--auto-discover` 至少有一个；不带 `--api-key-env` 时保留已有凭据 |
| `provider list` | `--json` | 只显示是否已配置 Key，不打印密钥 |
| `provider remove` | `<providerId>` | 删除 provider、模型行与凭据 |
| `model list` | `--all`, `--json` | 默认只列已有凭据的模型 |
| `model set` | `<provider>/<modelId>` | 写入全局默认模型并记录最近使用 |
| `token show` | `--reveal`, `--json` | 默认只打印 16 位指纹；`--reveal` 才输出完整 token |
| `token rotate` | `--json` | 生成 256-bit 新 token（0600）；运行中的 `kova serve` 需重启后生效 |

安全约定：

- API Key 只从 `--api-key-env` 指定的环境变量读取，不出现在进程参数里。
- `provider list` / `token show` 默认不输出密钥。
- 修改 token 后，正在运行的 `kova serve` 需要重启；旧 token 在新进程启动后失效。
- 配置命令直接管理本地 dataDir，会跳过桌面凭据的全量镜像，避免每条命令启动新 worker
  时把刚写入的 provider 当作“镜像里不存在”的行删掉。独立/云端 dataDir 不要指向桌面
  的 `KOVA_CREDENTIALS_FILE`；需要桌面模型镜像时由桌面端管理，或让 serve 单独启动。

## headless：`kova -p`

与 Claude Code `-p` / Codex `exec` / Gemini CLI headless 对应的无头一次性入口：
新建（或用 `--resume/--continue` 续接）会话 → 发送 prompt → 输出结果 → 退出。
默认 `approvalLevel=workspace-write`：工作区内 write/edit 可直接执行，bash/越界写与
其它需审批工具在无头模式默认拒绝（不挂起）；需要全部放行时显式传 `--always-approve`
或 `--approval-level auto`。

```bash
kova -p "总结 README" --data-dir ~/.kova/standalone --cwd /path/to/project
kova -p "写一个 demo" --output-format json
kova -p "修复测试" --output-format stream-json --model custom-mock/mock-model
kova -p "继续刚才的任务" --continue
kova -p "接着改这个会话" --resume <sessionId>
```

参数：

| 参数 | 说明 |
|---|---|
| `-p, --prompt <text>` / `--prompt=<text>` | 必填，prompt 文本 |
| `--output-format <fmt>` | `text`（默认）\| `json` \| `stream-json` |
| `--data-dir <dir>` | standalone 数据目录（缺省由 worker 用 `~/.kova/standalone` / env） |
| `--cwd <dir>` | 会话工作目录（默认当前目录，必须已存在） |
| `--model <provider>/<modelId>` | 为新会话指定模型（或 `--resume` 时切换该会话模型）；缺省用数据目录/环境默认模型 |
| `--resume <sessionId>` | 在已有会话上继续（冷恢复转录历史；与 `--continue` 互斥） |
| `--continue` | 继续最近更新的普通会话（跳过 side_chat / archived） |
| `--approval-level <level>` | `ask` \| `workspace-write` \| `auto-edit` \| `auto` \| `review`（新会话默认 `workspace-write`；`--resume/--continue` 未显式指定时保留会话原审批档） |
| `--always-approve` | 工具审批自动批准；提问自动选择推荐项/首项。未开启时审批自动拒绝、提问取消 |

输出格式：

- `text`：只把 assistant 正文增量写到 stdout；错误写 stderr；退出码 0/1。
- `json`：stdout 一行结果 JSON：
  `{"ok":true,"response":"...","sessionId":"...","threadId":"..."}`（失败带 `error`）。
- `stream-json`：stdout 逐行 NDJSON 事件：
  - `{"type":"init","sessionId","threadId","cwd","resumed"?:true}`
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
（含工具调用/结果事件与文件落盘）、`--model`、`--resume/--continue`（含历史落盘与互斥参数）、
审批拒绝/`--always-approve`、`serve` 与 `--web`（`--no-open` 与注入假 opener 验证自动打开路径）、
就绪/healthz/优雅退出。`bun run --filter pi-agent-sidecar build` 同时编译 `kova` 二进制并冒烟。
