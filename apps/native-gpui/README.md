# Kova Native GPUI（原生桌面客户端）

Kova 的原生 GPUI 桌面端（P1 第一屏）。**不走 ACP，不重写 harness**，通过本地 WebSocket 连接 `apps/native-host`，与 Electron 版**共享同一份数据目录**（`state.db`、`sessions/*.jsonl`、`master.key.safe`、模型与凭据）。

## 架构与依赖

- **GPUI**：crates.io 官方 `gpui-pre = 0.3.9` / `gpui-pre-platform = 0.3.9`（未开启 `screen-capture` / `scap` 特性，`Cargo.lock` 中不含 `zed-scap`）。不依赖 monocode 仓库或其 `vendor/` 补丁目录。
- **从 monocode 抽取的组件源码**（MIT 协议，许可证副本见 `vendor-notices/MONOCODE-MIT-LICENSE`），已剥离对 `monocode_core` 的全部依赖，归入本仓库自行维护：
  - `src/components/markdown/model.rs`：流式增量 Markdown 块解析（pulldown-cmark）。
  - `src/components/markdown/mod.rs` + `cache.rs` + `search.rs`：Markdown 行渲染（表格/引用/列表/行内样式/链接）。
  - `src/components/markdown/mermaid*.rs`：基于 `mermaid-rs-renderer` + `SvgRenderer` 的原生 Mermaid 图表渲染。
  - `src/components/syntax.rs`：基于 `syntect` 的代码高亮（内置 `assets/dark-plus.json` 主题）。
  - `src/components/input.rs` + `input/command.rs` + `input/mention.rs`：多行自动换行 + 原生 IME 输入法组合输入框（自带 Undo/Redo 栈）。
  - `src/components/terminal.rs`：基于 `alacritty_terminal` 的终端网格解析与绘制（**字节源为后端 `pty_*` 命令 + WS Channel 推送**，不自己 spawn 本地 PTY，因此支持桌面版的 cwd / worktree / 远程上下文）。
  - `src/components/modal.rs`：弹窗遮罩基础组件。

## 自有核心模块

- `src/bridge.rs`：WS 客户端（独立 std 线程运行同步 `tungstenite`，通过 `crossbeam` channel 与 GPUI 通信，不抢占 GPUI 执行器）。
  - 支持 invoke 请求配对、`kova-event` / `kova-channel` 分发、`ui_request`（原生文件选择框）应答。
  - 自动拉起 `native-host`（读取 stdout `native-host-listening` 帧拿端口和 token），或用 `KOVA_HOST_PORT` 连接已运行的实例。
- `src/chat_state.rs`：会话状态归约（对应桌面版 `pi-client-base.ts` 核心逻辑）。
  - `list_sessions` → 会话列表；
  - `get_history` → `UIMessage.parts` 转为 Text / Reasoning / Tool 块；
  - `pi-chunk-batch` 里的 `thread_event`（`message_start` / `message_update` 的 `text_delta`/`thinking_delta`/`toolcall_*` / `message_end` / `agent_end`）→ 增量拼接实时流消息；
  - `chunk.type == "data-toolApproval"` → 权限审批卡；`tool_confirm` → 结算；
  - `tool-output-available` / `tool-output-error` → 工具结果回填。
- `src/markdown_view.rs`：把消息文本渲染为 GPUI 组件树（标题、列表、表格、代码卡片、Mermaid）。
- `src/app_ui.rs`：第一屏界面（左侧会话列表/搜索/归档开关 + 新建会话、右侧历史/流式渲染 + 工具卡 + 权限审批卡 + 模型与模式选择下拉 + 输入框 + 底部 PTY 终端 Dock）。

## 构建与运行

前置：
1. Rust stable（本机 1.95）。
2. Node ≥ 22（供 `native-host` 使用）。
3. 已构建 `native-host` bundle：
   ```bash
   node apps/native-host/scripts/build.mjs
   ```
   构建脚本会自动把 `kova-worker` / `kova-automation` 链接到 `apps/native-host/dist/binaries/`。

运行（**共享桌面数据时必须先完全退出 Electron 桌面版**，否则互斥锁会拒绝启动）：

```bash
# 方式 A：指向 dev 数据目录（共享 dev 会话）
KOVA_DATA_DIR="$HOME/Library/Application Support/com.kova.assistant.dev" \
KOVA_CREDENTIALS_FILE="$HOME/.kova/credentials.json" \
  apps/native-gpui/target/debug/kova-native-gpui

# 方式 B：沙箱隔离测试（强烈建议开发期使用）
SBX=$(mktemp -d /tmp/kova-gpui-dev.XXXXXX)
SRC="$HOME/Library/Application Support/com.kova.assistant.dev"
mkdir -p "$SBX/data/sessions"
cp "$SRC/state.db" "$SRC/master.key.safe" "$SBX/data/"
ls -t "$SRC/sessions/"*.jsonl | head -50 | xargs -I{} cp {} "$SBX/data/sessions/"
KOVA_DATA_DIR="$SBX/data" KOVA_CREDENTIALS_FILE="$SBX/data/shared-credentials.json" \
  apps/native-gpui/target/debug/kova-native-gpui
```

可选环境变量：
- `KOVA_START_SESSION_INDEX`：启动后默认选中第 N 个会话（默认 0）。
- `KOVA_HOST_PORT` / `KOVA_HOST_TOKEN`：连接外部已启动的 native-host 而不自己拉起。
- `KOVA_HOST_BUNDLE`：指定 `main-native.cjs` 路径。
- `KOVA_NODE_BIN`：指定 Node ≥ 22 路径。

## 测试

```bash
cd apps/native-gpui
cargo test --bin kova-native-gpui              # 单元测试（流式状态归约、Markdown/Mermaid 解析）
cargo test --test bridge_integration -- --nocapture  # 集成测试（真实拉起 native-host，验证历史读取、流式对话与 PTY Channel 字节流）
```

## 进程收尸保证（两层）

1. 正常退出（`⌘Q` 或关窗）：`App::on_app_quit` 钩子调用 `bridge.shutdown()` 发送 `quit_app` 让 native-host 走桌面版同款优雅收尾链（停 bash → 停 automation → 停 sidecar → 停 PTY → 退出）。
2. 异常强杀（`kill -9`）：`native-host` 内置**父进程死亡看门狗**（每 2s 检查 `process.ppid` 是否变化或父进程是否消失），GPUI 被强杀后 2 秒内 native-host 自动执行优雅收尾退出并清理子进程与目录锁。已实测 `kill -9` 后零孤儿进程残留。

## 第一屏已包含与后续待堆叠

P1 已包含：
- 左侧真实会话列表（未读点、项目目录副标题、搜索过滤、归档开关）、新建会话。
- 右侧历史消息加载与实时流式追加、用户气泡、思考块卡片、工具调用卡片（名称/参数摘要/结果摘要/错误态）、Markdown 代码块与 Mermaid 支持。
- 权限审批卡（拒绝 / 允许 / 允许并记住）。
- 模型下拉（`list_models` 已鉴权模型，点击 `set_model`）与模式下拉（`agent` / `plan` / `ask`，`set_mode`）。
- 多行输入框（IME、Enter 发送、Shift+Enter 换行、运行中发送走 `steer` 并入）、停止按钮（`pi_abort`）。
- 底部终端 Dock（`pty_open`/`pty_write`/`pty_resize`/`pty_close` + Channel 字节流实时绘入 alacritty 网格）。

P2 计划（下一块砖）：
- 交互完善：消息队列条（queue）、`Question` 结构化问答卡、`plan_exit` 带意见审批、Goal 目标条、重试/compaction 标记。
- 断线与切换对齐：partial 恢复、seq 水位去重、切回会话补拉 `thread_snapshot`/`get_history` 对齐工具输出。
- 视觉细节：Kova 配色 token 对齐、消息虚拟化（长会话 hundreds 条不掉帧）、代码块复制按钮与行号、文本选区复制。
- 右侧多标签面板：文件树、Git 变更/Diff（从 monocode 继续抽取 `diff_view.rs`）、文件编辑器。
