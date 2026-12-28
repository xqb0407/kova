# Kova Native Host（无 Electron 宿主后端）

为 GPUI 原生桌面端提供与 Electron 版**同源、同命令、同数据**的宿主后端。**不走 ACP，不重写 harness**。

- 编译方式：esbuild 直接打包 `src/main-native.ts`（引用 `apps/electron/main/*` 源码），通过 `alias` 把 `electron` → `src/electron-shim.ts`、`electron-updater` → `src/updater-shim.ts`。
- Agent 通信：原生拉起 `kova-worker` 并传 `PI_SESSIONS_DIR`（桌面宿主模式，stdin/stdout NDJSON + `host_query` RPC）。`goal`、权限档、`Question`、队列、steer、worktree、定时任务全部原样可用。
- 命令复用：主进程 `registry.ts` 注册的全部 287 个 `kova-invoke` 命令原样在内存路由表里工作，包括窗口级 `pi_watch_sessions` 流式裁剪、`pty_*` Channel 回推、`theme_agent_result` 回执。

## 构建、测试与启动

需 Node ≥ 22（`node:sqlite` 与 `node-pty` 原生插件）：

```bash
bun run --filter kova-native-host build
bun run --filter kova-native-host test          # 单测（OSCrypt 互解 + 目录独占锁）
bun run --filter kova-native-host smoke         # 沙箱端到端（含真模型流式与跨进程数据共享）
bun run --filter kova-native-host smoke -- --skip-model  # 跳过真模型调用，秒级跑完

# 启动（共享正式数据目录前必须先退出桌面版）
KOVA_DATA_DIR="$HOME/Library/Application Support/com.kova.assistant" \
node --disable-warning=ExperimentalWarning apps/native-host/dist/main-native.cjs
```

dev 数据目录（`com.kova.assistant.dev`）：
- 若沙箱/目录在 `com.kova.assistant.dev` 下，`kovaKeychainServiceCandidates()` 会优先取 `Kova Dev Safe Storage`；若在 `/tmp` 下则从库内容自动同时兼容两把钥匙。

## 数据共享规则（与 Electron 版共用同一份库）

1. **同一数据目录同一时刻只能有一个宿主接管**。`src/instance-lock.ts` 在启动时检查：
   - `<dataDir>/native-host.lock`（是否已有存活的 native-host）；
   - `lsof` 检测 `state.db` / `state.db-wal` 是否已被其它进程（如桌面版 Electron）打开；
   - `sessions/automation/scheduler.lock` 是否被存活的调度器进程持有。
   - 冲突时进程以退出码 `3` 退出并在 stdout 输出 `{"event":"fatal","stage":"data-dir-lock","error":"..."}`。
2. **凭据 100% 互相可解**：`safe-storage.ts` 实现标准 Chromium OSCrypt `v10`（Keychain `<AppName> Safe Storage>` → PBKDF2-HMAC-SHA1(1003) → AES-128-CBC），直接解/写 `master.key.safe`，数据库里的 API Key 仍是 `aes:v1:`，Electron 版原样可解。
3. **默认不在 LAN 暴露网关**：共享库里有桌面版 `remote.enabled=1` 的设置，native-host 默认不自动拉起 8787 远程网关/隧道（设 `KOVA_NATIVE_RESTORE_REMOTE=1` 才恢复）。
4. **应用内自更新已禁用**：`app.isPackaged=false`，防止误下载 Electron 安装包覆盖原生版。

## 端到端验证结果（P0 实测 15/15 通过）

- 真实库 7 个加密 API Key 100% 解密，密文格式保持 `aes:v1:`；
- `pi_request`（`list_sessions`、`list_models` 等管理命令）经 `host_query` 正常应答；
- `pi_prompt` 真模型流式输出经 `pi-chunk-batch` 实时到达 WS 客户端；
- 关闭 native-host 后，新起进程直接读同一 `state.db` 与 `sessions/<id>.jsonl` 能看到完整提问与回复；
- `pty_open`/`pty_write` 经 Channel 实时回推字节数组；
- 同一目录第二个宿主启动被拒（exit code 3）；
- 退出后 sidecar 与 automation 后代进程 100% 清场；`~/.kova/credentials.json` 未被测试改动。

## WS 协议（GPUI Rust 客户端对接说明）

### 发现与鉴权
服务只监听 `127.0.0.1`。
- 若由 GPUI 自己 spawn 后端：解析 stdout 第一行 `{"event":"native-host-listening","port":..., "tokenFile":..., ...}`，读取 `tokenFile` 得到 token。
- 若后端已在跑：读取 `<dataDir>/native-host/endpoint.json`（原子写入，含 `pid`、`port`、`wsUrl`、`tokenFile`）。建议先 `GET http://127.0.0.1:<port>/healthz` 探活，且确认 PID 匹配 `native-host.lock` 里登记的 PID（防 stale endpoint）。
- 连接 URL：`ws://127.0.0.1:<port>/?token=<token>&label=main`（或请求头 `Authorization: Bearer <token>`）。
- 若未带 token 连接，需先发 `{"type":"auth","token":"<token>"}`，收到 `{"type":"authed","accepted":true}` 后通信。

### 消息帧

1. 握手（可选但推荐）：
   - C→S `{"type":"hello","label":"main"}`
   - S→C `{"type":"hello","label":"main","appVersion":"1.3.x","platform":"darwin","capabilities":{...}}`

2. 调用桌面命令（等价于 Electron `window.kovaHost.invoke(cmd, args)`）：
   - C→S `{"type":"invoke","reqId":"r-1","cmd":"pi_request","args":{"payload":{"type":"list_sessions"},"timeoutMs":60000}}`
   - S→C `{"type":"invoke_result","reqId":"r-1","ok":true,"value":...}`（失败时 `ok:false, error:"..."`）

3. 事件流（对应 Electron `kova-event` 广播，原样透传）：
   - S→C `{"type":"ipc","channel":"kova-event","args":[{"event":"pi-chunk-batch","payload":[{"i":0,"l":"<json字符串>"},{"i":1,"l":"..."}]}]}`
   - 流式消费与 `apps/desktop/lib/pi/pi-runtime/desktop-pi-client.ts` 完全一致：
     - 管理命令：`invoke("pi_request", { payload, timeoutMs })`
     - 发送消息：`invoke("pi_prompt", { requestId, text, threadId: sessionId, sessionId, cwd, attachments, steer })`
     - 流式增量：订阅 `channel == "kova-event"` 且 `args[0].event == "pi-chunk-batch"` 的事件，逐条解析 `payload[i].l`（JSON 字符串），格式为 harness 原生事件 / `{id, chunk}` chunk 帧；
     - 流式裁剪：切会话时调 `invoke("pi_watch_sessions", { sessions: [当前会话id...] })`（后端按 WS 连接维度天然隔离）；
     - sidecar 退出：订阅 `event == "pi-exit"`。

4. 终端 Channel（对应 Electron `kova-channel`）：
   - 打开：`invoke("pty_open", { id, cwd, cols, rows, onData: { "__ch__": "ch-xxxx" } })`
   - 数据回推：S→C `{"type":"ipc","channel":"kova-channel","args":[{"id":"ch-xxxx","data":[字节数组]}]}`（空数组 `[]` 表示壳退出）。

5. 后端请求前端做 GUI 交互：
   - S→C `{"type":"ui_request","uiReqId":"u1-...","kind":"dialog_open"|"dialog_save"|"dialog_message"|"win_minimize"|"win_show"|..., "payload":{...}}`
   - C→S `{"type":"ui_reply","uiReqId":"u1-...","value":...}`
     - `dialog_open` 回 `{canceled:false, filePaths:["..."]}`
     - `dialog_save` 回 `{canceled:false, filePath:"..."}`
     - `dialog_message` 回 `{response: 按钮下标, checkboxChecked: false}`
     - 窗口类 action 回 `null` 或 `{}` 即可。

6. 通知与右键菜单（广播事件）：
   - `kova-host-notification`：`args[0]` 含 `{title, body, silent}`（`window.kovaHost` 的 `Notification` 调用转发至此）；
   - `kova-host-context-menu`：`args[0]` 含 `{template, position}`。

7. 退出应用：
   - C→S `{"type":"quit_app","reqId":"q1"}`（走桌面版同款优雅收尾链：停 bash 工具 → 停 automation → 停 sidecar → 停隧道/网关 → 停 PTY → 退库 → 关 WS → 退出进程）。
