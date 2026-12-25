# 电脑控制（computer use）方案：面板投屏 + 零焦点操作

状态：M1 只读投屏 + M2 观察/操作（**前台档**）已落地；零焦点通道（原生 helper）仍为方案稿。
目标读者：要动这块代码的人。

## 0. 一句话

给 agent 一套「看窗口 / 点窗口」的能力，**默认不移动系统光标、不抢用户前台**；
画面投在右侧面板里（不是模型独占的截图），用户始终看得见 agent 在干什么；
需要真前台的应用走**显式审批档**，且随时可停。

## 1. 目标与非目标

### 1.1 目标

1. **零焦点默认**：观察与操作都优先走「不抢光标、不改前台」的通道（语义 API / 窗口消息 / 进程内投递事件）。
2. **画面在面板里**：被控窗口的实时画面渲染在 `computer` 标签页，用户能看见 agent 的鼠标位置与动作。
3. **模型与用户看同一份状态**：面板的窗口/元素引用与模型拿到的 `stateId` / `@eN` 同源，坐标可反算。
4. **双端**：Windows 与 macOS 同时首发，共用一份工具契约与结果形状（`worked / didnt / unknown`）。
5. **可授权、可审计、可停止**：默认关；动作走既有审批链；全局 kill switch；动作流水落库。

### 1.2 非目标（本方案不做）

- 不做「无限桌面控制」：无人值守形态（IM 频道、ACP、standalone）一律无后端。
- 不做游戏/反作弊对抗、不做提权（UIPI 挡住的窗口直接报错，不绕过）。
- 不做录像回放（`docs/mcp-connectors-acp-plan.md` 的录制/回放属于后续阶段）。
- 不改插件面板的沙箱模型（面板仍是 iframe；这次是**宿主内置面板**，不是插件面板）。

## 2. 为什么不是「插件」

调研结论（`pi-computer-use`、Codex Computer Use、`claude-pc-control` 三条线）对齐后的硬约束：

| 约束 | 影响 |
| --- | --- |
| 面板是 `blob:` + `<iframe sandbox="allow-scripts">`（不透明源），只有 `document/export/agent/notify` 四个权限位（`packages/pi-harness/src/plugins/manifest.ts`） | 拿不到 OS 能力，也没有「宿主 → 面板」的二进制/帧通道 |
| 插件 MCP 进程懒连接，空闲 10 分钟回收（`packages/pi-harness/src/mcp/mcp-manager.ts`） | 当不了面板的常驻后端 |
| 帧流需要 ≤8fps 的二进制推送 | 现有宿主→面板只有文本 `doc.open` |

**结论**：`computer use` 必须是宿主能力（主进程 + 原生 helper + 内置面板 + harness 工具）。
插件层留给「某个 app 的操作配方 / 技能」，不承载能力。

## 3. 分层与职责

```
┌──────────────────────────── 渲染层 apps/desktop ────────────────────────────┐
│ computer 标签页（canvas）: 帧渲染 / 点击反算 / 键盘捕获 / 活动态横幅 / 停止键   │
└───────────────▲──────────────────────────────┬──────────────────────────────┘
        computer:frame（推送）           invoke("cu_*")（命令）
┌───────────────┴──────────────────────────────▼──────────────────────────────┐
│ 主进程 apps/electron/main/computer/                                          │
│  roots / states / actions / frames / policy / audit / helper-client          │
└───────────────▲──────────────────────────────┬──────────────────────────────┘
      JSON-lines（stdio，带 protocolVersion）   │
┌───────────────┴──────────────────────────────▼──────────────────────────────┐
│ 原生 helper（随包分发）                                                      │
│  Windows: UIA + PrintWindow/WGC + PostMessage/InjectSyntheticPointerInput    │
│  macOS:   AX + ScreenCaptureKit + CGEventPostToPid                          │
└─────────────────────────────────────────────────────────────────────────────┘
┌─────────────────────────────────────────────────────────────────────────────┐
│ harness packages/pi-harness: computer_* 工具（经 hostdb 转发宿主，同 screenshot）│
└─────────────────────────────────────────────────────────────────────────────┘
```

职责切分（与 `pi-computer-use` 的 `platform/*` 同构，便于将来对齐契约测试）：

| 层 | 拥有 |
| --- | --- |
| 渲染层 | 帧显示、坐标反算、本地键盘映射、活动态 UI、停止 |
| 主进程 | 状态存储（`stateId`/`@eN`）、资源串行、策略裁决、审计、帧限流 |
| helper | 根枚举、UI 树抽取、抓图、元素解析与投递、投递后的证据 |
| harness | 工具 schema、参数归一、门控与审批、结果整形 |

**状态归属**：`stateId` 与 `@eN` 由主进程持有（不是 helper 的 lookId，也不是前端的 DOM）。
每次 `observe` 存一份不可变快照（内存上限 8 份，LRU），`@eN` 只在该 `stateId` 下有效；
根上带单调 `epoch`，写入前校验 epoch，过期直接拒绝（不重放）。

## 4. 平台能力矩阵与默认策略

### 4.1 通道分层

| 档 | Windows | macOS | 动光标 | 改前台 |
| --- | --- | --- | --- | --- |
| **语义**（默认首选） | UIA `Invoke/Toggle/Value/SelectionItem/Scroll`、`BM_CLICK`、`EM_REPLACESEL` | `AXPress`、`AXSetAttributeValue`、`AXScrollToVisible` | 否 | 否 |
| **窗口消息**（默认兜底） | `PostMessage(WM_MOUSEMOVE/WM_LBUTTONDOWN/WM_KEYDOWN/WM_CHAR)` | `CGEventPostToPid(pid, event)` | 否 | 否 |
| **控件注入**（期中验证） | UIA `InjectSyntheticPointerInput`（Win10 1809+） | 无对应能力 | 否 | 否 |
| **前台档**（需审批） | `SendInput` + `SetCursorPos` + `SetForegroundWindow` | `CGEventPost` + 激活 app | **是** | **是** |
| **隔离档**（后续实验） | `CreateDesktop` 私有桌面内 `CreateProcess` | 无（只剩 VM） | 否 | 否 |

默认 `policy: "zero-focus"`：只允许前三档；任何需要第四档的动作返回
`foreground_required`（明确文案 + 提示用户批准前台档），**不静默降级**。

### 4.2 抓图通道

| 平台 | 首选 | 兜底 | 已知坑 |
| --- | --- | --- | --- |
| Windows | `PrintWindow(PW_RENDERFULLCONTENT)` + `GetDIBits` | DXGI 桌面复制（整屏裁剪） | GPU 合成应用可能全黑（`pi-computer-use` 同样问题） |
| macOS | `ScreenCaptureKit` 单窗 `SCContentFilter`，关光标与阴影 | `screencapture -x -l <windowId>` | 需 macOS 14+；需屏幕录制授权 |

**排除自身窗口**：`win.setContentProtection(true)`（Windows 走 `WDA_EXCLUDEFROMCAPTURE`；M1 未启用——会让 DWM 走排除捕获路径导致整窗发卡，见 §12.2）；
macOS 走 `SCContentFilter` 排除本 app 的窗口（Electron 的 `setContentProtection` 在 SCK 下是否生效需实测，实测前用 filter 排除代替）。不排除会出现面板里套面板的镜像递归。

## 5. 契约

### 5.1 主进程命令（`register()` 进 `apps/electron/main/ipc.ts` 的命令表）

| 命令 | 入参 | 返回 |
| --- | --- | --- |
| `cu_status` | — | `{ helperVersion, helperReady, permissions: { accessibility, screenRecording }, activeTurn, policy }` |
| `cu_roots_list` | `{ text?, pid?, kind? }` | `{ roots: Root[] }`（`Root = { rootId, pid, app, title, kind, frame, scale, elevated, capturable }`） |
| `cu_observe` | `{ rootId, mode: "semantic"\|"visual"\|"fused" }` | `{ stateId, rootId, epoch, controls: Control[], image?: { base64, mime, width, height } }` |
| `cu_search` | `{ stateId, text?, role?, capability?, limit? }` | `{ matches: Control[] }`（纯缓存查询，不触 OS） |
| `cu_expand` | `{ stateId, ref, depth }` | `{ nodes: Node[] }` |
| `cu_inspect` | `{ stateId, ref }` | `{ control, evidence }` |
| `cu_act` | `{ stateId, actions: Action[], expect?, policy? }` | `ActResult` |
| `cu_wait` | `{ stateId, condition, timeoutMs }` | `ActResult` |
| `cu_frame_start` | `{ rootId, maxDim, fps, quality }` | `{ streamId, width, height, fps }` |
| `cu_frame_stop` | `{ streamId }` | `{ ok }` |
| `cu_session` | `{ active, policy? }` | `{ ok, policy }`（进入/退出"agent 正在控制"的活动态） |
| `cu_kill` | — | `{ ok }`（全局中止：杀掉在飞的 PowerShell 注入、停流、清状态、退出活动态；后续模型侧 act 被拒，用户重新投屏/在面板点一下即解禁） |

`ActResult = { outcome: "worked" | "didnt" | "unknown", stoppedAt?, steps: StepResult[], delta?: Delta, nextStateId? }`。

### 5.2 动作（`Action`）

```ts
type Action =
  | { action: "press"; ref: string }
  | { action: "click"; ref?: string; x?: number; y?: number; button?: "left"|"right"|"middle"; count?: 1|2|3 }
  | { action: "setText"; ref: string; text: string }
  | { action: "typeText"; text: string }            // 继承上一次 click 建立的焦点
  | { action: "keypress"; keys: string[] }          // 如 ["Control","C"]
  | { action: "scroll"; ref?: string; dx?: number; dy?: number }
  | { action: "drag"; path: Array<{ x: number; y: number }> }
  | { action: "invoke"; ref: string; pattern?: string };  // 显式指定 UIA/AX pattern
```

约束（与 `pi-computer-use` 保持一致，减少模型学习成本）：

- 单动作也是长度 1 的数组；多动作只在「中间不需要观察」时合并；
- 坐标必须来自同一 `stateId` 的图（`image` 存在才允许坐标动作）；
- 遇到第一个失败/失效步骤立刻停，返回 `stoppedAt`，调用方必须重新 observe；
- 事务带 `expect` 后置条件（文本/角色出现或消失）才算 `worked`，事件投递成功不等于语义成功。

### 5.3 帧推送

```
主进程 → 渲染端: webContents.send("kova-event", {
  event: "computer:frame",
  payload: { streamId, seq, width, height, ts, scale, jpegBase64 }
})
```

- 限流：`fps ≤ 8`、`maxDim ≤ 1920`、`quality ≤ 90`；上一帧未消费则丢弃（不排队）；
  M1 的 `desktopCapturer` 帧源默认更保守（流畅 3fps / 清晰 6fps），见 §12.2；
- 渲染端 `createImageBitmap(blob)` → `canvas.drawImage`，`seq` 乱序丢弃；
- 坐标反算：`screenX = rect.left + clientX * (frame.width / canvas.clientWidth)`；
- 二进制优化（二期）：改用 `MessagePortMain` 传 `ArrayBuffer`，避免 base64 的 33% 膨胀与主线程拷贝。

### 5.4 面板

新增 `PanelTabType = "computer"`（`apps/desktop/lib/panels/panel-tabs.ts` + `tab-registry.tsx`）：

- 标签记录：`rootId`、`streamId`（只活当前进程，不落 localStorage）；
- 顶部条：窗口切换下拉、策略徽标（`零焦点` / `前台（已授权）`）、暂停/停止；
- 画面区：`<canvas>`，点击 → `cu_act({ action:"click", x, y })`，键盘事件 → `keypress`；
- 活动态：agent 正在驱动时边框呼吸 + 「agent 正在操作此窗口」文案（对应 `pi-computer-use` 的 activity glow，但改为面板内提示，不做全屏边框）；
- 空态：无窗口 / helper 未就绪 / 权限缺失（给授权引导按钮）。

入口：面板「+」菜单、`@` 提及、agent 调 `computer_*` 时自动聚焦（复用 `data-panelOpen` 通道）。

## 6. harness 工具

沿用 `screenshot` 的路径（`packages/pi-harness/src/tools/screenshot-tool.ts` + `hostdb` 转发宿主），
不新增协议帧类型；工具名 4 个，避免与 `browser_*` 混淆：

| 工具 | 说明 | 门控 |
| --- | --- | --- |
| `computer_windows` | 列可控制窗口（pid/app/标题/几何/是否可抓图） | 总开关 |
| `computer_observe` | 观察一个窗口，返回控件清单 + 可选图 | 总开关；`mode=visual` 额外受「看图」子开关 |
| `computer_act` | 执行动作数组（默认 `zero-focus`） | 总开关 + 逐动作审批（见 §7） |
| `computer_wait` | 等条件出现/消失 | 总开关 |

设计纪律（照抄 `browser-tools` 的既有约定）：

- 工具**不直接进模型工具表**的例外：与 `browser_*` 一致，按开关条件注册、开关翻转经 `reloadCapabilityTools` 重建工具表；
- 执行面保留第二道实时门控（配置可能两轮之间被改）；
- 结果体积封顶：控件清单 ≤ 200 条、返回文本 ≤ 20k 字符、图 ≤ 1.8MB（与 `SCREENSHOT_INLINE_BUDGET_BYTES` 同口径）；
- `computer_observe` 默认不发图（`semantic`），模型要图必须显式 `visual`/`fused`——**面板里看得见 ≠ 进模型上下文**。

## 7. 授权、策略与审计

| 层 | 规则 |
| --- | --- |
| 设置开关 | 「智能体 → 电脑控制」新增 `computerUse`（总开关，默认关）、`computerUseForeground`（前台档，默认关）、`computerObserveImage`（允许发图，默认关）。配置走 `pi.browser` 同族 kv，形状见 `browser-config.ts` |
| 会话档 | `cu_session({active:true})` 才允许注入；agent 回合结束/用户按停止/超时自动退出 |
| 逐动作审批 | `zero-focus` 动作在 `review` 档走审批卡；`foreground` 动作**永远**审批（不受 `auto` 档豁免），一次性授权 |
| 敏感窗口 | 密码管理器、银行/支付、登录标题特征 → 强制审批并显示完整目标；终端类窗口单独一档（输入命令等同执行） |
| kill switch | 面板停止按钮 + 工具超时（默认 20s/动作）；触发后**杀掉在飞的注入进程**、停流、清状态。只停投屏不停注入是假中止（M2 实测补齐） |
| 审计 | 每次 `cu_act` 落一行：`ts / source / threadId / rootId / title / actions / outcome / policy`，只存元数据（typeText 只记字符数、keypress 只记修饰键与键数），不存画面与键入内容 |

**默认关闭是硬要求**：仓库现有立场是「应用自己操作自己、不动用户的电脑」（见 `screenshot-tool.ts` 注释），
电脑控制是对这条立场的例外，必须由用户显式开启并可见其运行。

## 8. 原生 helper

### 8.1 协议

stdio JSON-lines，带 `protocolVersion`；请求 `{ protocolVersion, id, cmd, args }`，响应
`{ protocolVersion, id, ok, result | error }`；`cmd ∈ { diagnostics, listRoots, look, act, readText, waitFor, frameStart, frameStop, setActivity }`。
版本不匹配 → 启动失败并提示重装（不做兼容层）。

### 8.2 Windows（Rust：`uiautomation` + `windows` crate）

- 启动声明 per-monitor-v2 DPI；`scale = GetDpiForWindow/96`；
- `listRoots`：顶层 HWND 元数据（class `#32768` 菜单、`#32770` 对话框、owned popup）；
- `look`：UIA 树（有界深度/数量 + `truncated` 标记）+ `PrintWindow` 抓图；
- `act`：UIA pattern → `BM_CLICK`/`EM_REPLACESEL` → `PostMessage`，每步回执
  `{ delivery: "ax"|"msg"|"hid", grounding, evidence }`；
- **focus guard**：仅在「别的窗口抢了前台」时用 `SetForegroundWindow` 还给用户，且代码里有静态检查禁止新增 `SendInput`/`SetCursorPos` 调用点（`zero-focus` 档）。

### 8.3 macOS（Swift）

- AX：`AXUIElementCopyAttributeValue` 抽树，`AXUIElementPerformAction`/`AXSetAttributeValue` 操作；
- 抓图：`SCScreenshotManager.captureImage` + 单窗 `SCContentFilter`（macOS 14+）；
- 零焦点坐标：`CGEventPostToPid(pid, event)`（**必须先做覆盖率实测**，读全局鼠标位置的 app 会失效）；
- TCC：`AXIsProcessTrusted` / `CGPreflightScreenCaptureAccess`，未授权时 helper 回
  `permission_required: "accessibility" | "screen_recording"`，由面板给引导。

### 8.4 分发

- 产物随包 `extraResources`，路径按平台/arch/版本；
- Windows 需代码签名（否则杀软误报率高）；macOS 需 notarize + hardened runtime 与
  `com.apple.security.automation.apple-events`、屏幕录制描述；
- helper 崩溃：主进程重启一次，置 `helperReady=false`，进行中的动作回 `unknown`（不重放）。

## 9. 验证

| 层 | 手段 |
| --- | --- |
| 契约 | TS 侧 fake helper 单测：请求/响应形状、超时、版本不匹配、崩溃重连 |
| 状态 | `stateId`/`@eN`/epoch：过期写拒绝、LRU 淘汰后 ref 报错不静默命中 |
| 策略 | `zero-focus` 下 `typeText`/坐标动作转 `foreground_required`；审批拒绝不执行 |
| 面板 | e2e（CDP + `KOVA_DATA_DIR` 隔离）：开标签、收帧、点画布、停止键、helper 掉线降级 |
| 覆盖率矩阵（手工） | 记事本 / Explorer / Edge / VS Code / Excel / 微信 / 一个 canvas 类应用，逐项记录 `semantic / msg / foreground / 失败` |

覆盖率矩阵是本方案的核心产出：**它决定 `zero-focus` 能不能当默认档**。若前 5 类里语义+窗口消息覆盖率 < 60%，需重新评估默认策略。

## 10. 里程碑

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **M0 可行性**（不接产品） | Windows 脚本版：`PrintWindow` 抓帧 + `BM_CLICK`/`EM_REPLACESEL` 操作记事本与一个 Electron app；macOS 脚本版：AX 操作 + `CGEventPostToPid` 点击 | 产出覆盖率矩阵 v0；确认哪些 app 必须前台档 |
| **M1 只读投屏** | 主进程 `computer/`（`desktopCapturer` 临时帧源，不写原生 helper）+ `computer` 面板 + `cu_frame_*`（已落地，见 §12.2） | 面板内 4–8fps 看到目标窗口，Kova 自身不出现镜像 |
| **M2 零焦点操作** | `cu_observe/search/act`（语义 + 窗口消息）+ `computer_*` 工具 + 审批门 | 改一个文本框并读回验证通过；`zero-focus` 拒绝前台动作 |
| **M3 macOS 对齐** | Swift helper + 同一份契约测试 + 覆盖率矩阵 | 双端同一工具调用语义一致；差异写进本文档 |
| **M4 前台档与安全** | `foreground` 策略、活动态、kill switch、审计落库、敏感窗口分级 | 未审批不能进前台档；快捷键可中止；审计可查 |
| **M5 插件与隔离档** | 插件承载 app 配方（技能 + 面板声明）；Windows 私有桌面实验 | 一个真实 app 的端到端配方；隔离桌面里跑通一个 app |

## 11. 风险

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| 语义/窗口消息覆盖率不足 | 默认档体验差，退化成"必须抢鼠标" | M0 先量化；面板显式提示"该窗口需要前台档" |
| `PrintWindow` 对 GPU 应用全黑 | 面板黑屏 | 降级到 DXGI 桌面复制裁剪；或提示用户用前台档 |
| macOS `CGEventPostToPid` 不可靠 | mac 端零焦点坐标不可用 | 语义优先 + 明确失败；不为它开后门 |
| Electron 主进程被同步调用冻死 | 全应用卡死（历史事故） | helper 一律异步/子进程；命令走 `noteMainOp` 留痕；禁止 `spawnSync` |
| 提权窗口（UIPI） | 部分窗口打不了 | 明确报错，不自动提权 |
| 隐私/合规 | 屏幕内容进模型或泄漏 | 默认不发图；审计只存元数据；企业环境由开关关闭 |
| 原生二进制分发 | 签名/公证/误报 | 复用现有打包链；签名缺失时功能自禁用而不是裸奔 |

## 12. M0 探针（已落地，可跑）

| 平台 | 脚本 | 动作 |
| --- | --- | --- |
| Windows | `scripts/computer-use-probe/windows/probe.ps1` | `list` / `shot -Id` / `tree -Id` / `matrix -MaxWindows N` / `act -Id -Name -Kind [-Apply]` |
| macOS | `scripts/computer-use-probe/macos/probe.swift` | `list` / `shot <windowId>` / `tree <pid>` / `act <pid> <role> <name>` / `click <pid> <x> <y>` / `matrix` |

纪律：默认只读；`act` 必须 `-Apply`；Windows 侧只用 UIA 语义，代码里不出现
`SendInput`/`SetCursorPos`/`SetForegroundWindow`（出现就不算零焦点验证）。
macOS 侧 `click` 会打印「系统光标 before/after」，位移即失败。

### 12.1 Windows 首轮实测（本机，2026-12-18）

| 窗口 | UIA 节点（首测） | Invoke | Value | PrintWindow | 结论 |
| --- | --- | --- | --- | --- | --- |
| Kova（Electron） | 14 | 0 | 1 | 127 KB 正常 | 首测偏少，见下 |
| Trae CN（Electron） | 17 | 4 | 0 | 139 KB 正常 | 同上 |
| GameViewer 主窗（Qt） | 45 | 45 | 35 | 1.2 MB 正常 | 语义覆盖好 |
| GameViewer 投屏窗（Qt） | 9 | 9 | 1 | 2 KB，85% 黑 | 抓图不可用（GPU 直绘） |

两条必须写进实现的结论：

1. **Chromium/Electron 的 UIA 树是懒启用的**：第一次遍历只拿到外壳（14 个节点），
   第二次才出现 `Button[Invoke] 后退/前进/搜索对话`。helper 必须做「首轮预热 +
   短重试」，否则会把 Electron 应用误判成 `visual-only`。
2. **Qt/GPU 直绘窗口抓图会黑**：`PrintWindow` 返回成功但 85% 像素为黑。
   面板投屏必须带黑屏检测（本探针已实现 `blackRatio`），超阈值时降级到
   DXGI 桌面复制裁剪，并在面板上明确标注「该窗口只能前台档」。

macOS 侧脚本尚未编译验证（当前机器无 macOS 环境），M3 前需在真机跑一遍。

### 12.2 M1 只读投屏实现记录

| 文件 | 职责 |
| --- | --- |
| `apps/electron/main/computer/roots.ts` | `desktopCapturer` 枚举顶层窗口；按 `BrowserWindow.getMediaSourceId()` 精确剔除自身窗口 |
| `apps/electron/main/computer/frames.ts` | 定时取目标窗口缩略图 → JPEG → `computer:frame`；ack 背压、窗口消失/连续失败收尾 |
| `apps/electron/main/computer/index.ts` | `cu_status / cu_roots_list / cu_frame_start / cu_frame_stop / cu_frame_ack / cu_session / cu_kill` |
| `apps/desktop/lib/computer/computer.ts` | 渲染层命令/事件客户端（类型与主进程同源） |
| `apps/desktop/components/agent-thread/agent-panel/computer-view.tsx` | 窗口选择 + canvas 渲染 + 坐标反算日志 + 停止/中止 |
| `apps/desktop/lib/settings/computer-use-config.ts` | 总开关镜像（主进程 kv `computer.use`，默认关） |

与本文原方案的差异（M1 刻意简化，M2 补齐）：

1. **帧源不是 helper**：主路径是**渲染端直采**——`cu_frame_start` 只做门控并返回授权，
   渲染端用 `getUserMedia({ video: { mandatory: { chromeMediaSource: "desktop",
   chromeMediaSourceId } } })` 拿原生桌面流（WGC/DXGI 视频管线，`maxFrameRate`
   流畅 15 / 清晰 30），解码到隐藏 `<video>` 后统一画到面板 `<canvas>`：canvas
   位图按**设备像素**设（`apps/desktop/lib/computer/stage-layout.ts`：fit 缩进
   面板可用设备像素、actual 按 `srcPx / dpr` 折算 CSS 尺寸），避免高 DPI 下
   `<video>` 被 CSS 缩放或「原始大小」被放大 2× 发糊。
   直采失败（老内核/权限/平台限制）才回退主进程 `desktopCapturer` 抓 JPEG 帧：
   它每 tick 抓一遍所有顶层窗口（不支持单窗），默认 `3fps / quality 72`，
   抓帧尺寸按面板物理像素宽的 2× 超采样取 `1280–1920`，并按单帧耗时自适应降频（上限 2s/帧）。
2. **背压是 ack 制**：渲染端每消费一帧回 `cu_frame_ack`；上一帧未 ack 就跳过这一帧（不排队），
   ack 丢失超过 2s 自动恢复发帧。
3. **帧走二进制**：`computer:frame` 的 `jpeg` 是 JPEG 原始字节（ArrayBuffer；经 contextBridge
   可能是 Uint8Array），不走 base64——省掉 33% 体积与渲染端 atob，是"面板卡、整窗跟着卡"的主因之一。
4. **自身窗口只靠 id 剔除**：清单用 `getMediaSourceId()` 精确排除，**不再**在流期间开
   `setContentProtection(true)`——它会让 Windows DWM 走排除捕获的合成路径，投屏期间整窗发卡；
   M1 只抓单窗、清单里已没有自身窗口，用不上它（整屏抓图/helper 阶段再议）。
5. **无输入注入**：面板点击只做坐标反算 + 日志，不产生任何系统输入；
   `cu_act` / `cu_observe` 属 M2，未注册。
6. **不向模型发图**：harness 侧没有任何 `computer_*` 工具入口，帧只到渲染层面板。

面板控件（M1）：窗口搜索（面板内选择器，↑↓/回车/中文输入法）+ 窗口下拉、刷新、
流畅·清晰切换、暂停·继续、停止、全部中止、适应面板 / 原始大小、坐标显示。
总开关关闭时「电脑」入口整个隐藏（空态卡片 / + 菜单），已打开的电脑标签
随配置水合后自动关闭（同 Git 标签的自动关闭口径，未水合前不动以免误关）。

**性能约束（M1 实测反馈后补）**：`document.hidden`（窗口最小化/切走）时自动停流，
回到前台重建；回退路径的 canvas 2D 上下文缓存复用；窗口清单在主进程缓存 1s
（手动刷新 `force` 绕过）；直采降级为 JPEG 回退时面板显式提示「兼容模式」，
不再静默变糊；`cu_kill` 广播 `computer:kill`，让渲染端停掉自己的 MediaStream。

待办（M2 入口）：`cu_frame_*` 契约保持不变，把 `frames.ts` 换成 helper 单窗抓图即可；
`cu_roots_list` 的 `app/pid/frame/scale` 目前是占位（null / 1），由 helper 补齐。

### 12.3 M2 观察与操作实现记录（闭环最小集）

闭环 = 模型能看见（observe）、能动手（act）、动手要审批、动完可查（审计）。
这一版只做「前台档」，因为零焦点那三档（UIA / PostMessage / CGEventPostToPid）
必须靠原生 helper，helper 还没落地——所以**不假装有零焦点**：没开前台开关就
明确回 `foreground-required`，不静默降级。

| 文件 | 职责 |
| --- | --- |
| `apps/electron/main/computer/config.ts` | 单一配置源：kv `pi.computer` 整包（enabled / foreground / observeImage），默认全关 |
| `apps/electron/main/computer/observe.ts` | 单帧抓图：`desktopCapturer` 取目标窗口 → JPEG（≥640、≤1920，超 1.8MB 先降质再缩尺寸） |
| `apps/electron/main/computer/act.ts` | 动作归一 + 纯函数坐标换算/键位映射 + **Windows 专属**注入（PowerShell）；macOS 明确拒绝 |
| `apps/electron/main/computer/tools.ts` | 门控执行面（总开关 → 前台档 → 发图）+ 审计 + `computer:action` 广播 |
| `apps/electron/main/computer/audit.ts` | `computer-audit.jsonl`（只存元数据，typeText 只记字符数；2MB 轮转） |
| `packages/pi-harness/src/tools/computer-config.ts` | 开关镜像（同一行 kv），`set_computer` 写入 |
| `packages/pi-harness/src/tools/computer-tools.ts` | `computer_windows` / `computer_observe` / `computer_act` 三工具 |
| `packages/pi-harness/src/tools/computer-skill.ts` | 触发门：内置 `computer-use` 技能生效且已 `use_skill` 才放行工具（回退规则同 browser-skill.ts） |
| `packages/pi-harness/builtin-skills/computer-use/SKILL.md` | 技能源：何时用/不用、前置开关、坐标契约、安全边界（构建进 builtin.generated.ts 随应用打包） |
| `apps/desktop/lib/settings/computer-use-config.ts` | 设置页镜像（get/set_computer） |

门控与授权（四道，缺一不可）：

1. 总开关 `enabled` —— 关掉时 `computer_*` 不进工具表、`cu_*` 全部拒绝；
2. 内置技能 `computer-use` —— 总开关其上的**触发门**（与 browser_* 的
   `control-browser` 同款机制，见 `src/tools/computer-skill.ts`；浏览器侧自
   2026-12-25 起只对扩展组生效、驱动组常驻，见 `browser-panel-plan.md` 第九节）：
   技能生效但本线程还没 `use_skill` 加载时，`computer_*` 不进工具表——模型没有常驻
   诱发面，"任务提到某个应用"不会再变成投屏；只有用户明确要求看/操作窗口、
   模型主动加载技能后工具才出现。技能缺失/被禁用/被同名工作区技能遮蔽时
   回退旧行为（总开关开着工具就常驻，兼容未 seed 的环境）。子代理工具面按
   定义白名单从 baseTools 挑选，不会经委派链意外拿到 `computer_*`；
3. 前台档 `foreground` —— `computer_act` 专用；没开就回 `foreground-required`；
4. 发图 `observeImage` —— 关掉时 `computer_observe` 只回标题/尺寸，画面进不了上下文；
   即便打开，模型读不了图（`imagesReadable=false`）时工具结果仍降级成纯文本。

审批：`computer_act` 进了 `APPROVAL_REQUIRED_TOOLS`（`packages/pi-harness/src/agent/modes.ts`），
ask / review / workspace-write 档逐次确认，auto / auto-edit 档按既有语义豁免。

坐标契约：`computer_observe` 返回 `image.width/height`，`computer_act` 的 click 就按
**这张图的像素坐标系**给 `x/y` + 同一次 observe 的 `frameWidth/frameHeight`；
换算用窗口内容区（DWM 扩展边界，不含阴影）按轴独立缩放（`frameToScreen`，有单测）。

发布前必须补的（坦白写在这里，别让它悄悄漂）：

- 零焦点档（helper）：`cu_observe`/`cu_act` 的 `mode: semantic|fused`、`@eN` 引用、
  `cu_search/expand/inspect/wait` 全部依赖 helper；
- macOS 侧 `act.ts` 的坐标目前按窗口内像素直接喂 `click at`，真机上会偏——
  M3 要改成「helper 给窗口全局边界 + 动作按边界换算」，并跑覆盖率矩阵；
- 敏感窗口分级（密码管理器/支付/终端）尚未实现，现在只靠前台开关 + 逐次审批。

### 12.4 Windows 真机验证（2026-12-18，本机）

验证方式：一次性脚本打开记事本 → `click`（窗口中心）→ `typeText` →
`keypress Control+A / Control+C` → 读剪贴板，输入内容能读回（**PASS**）。
过程中踩到并已修掉的两个真问题：

1. **后台进程抢前台会被静默拒绝**：`SetForegroundWindow` 返回 false 而不报错，
   接着发键就会打进用户当前那个窗口。现在脚本在注入前校验
   `GetForegroundWindow() == 目标`，失败先补两次（空敲 Alt 满足前台锁、
   `AttachThreadInput` 挂输入队列），仍失败就整批放弃并回 `foreground-refused`。
2. **每个动作前后都要重新校验前台**：一次落偏的点击会把焦点交给别的窗口，
   紧跟其后的 `SendKeys`/粘贴就打进了那个窗口。现在循环里每步前
   `Assert-Foreground`，点击后 120ms 再校验一次，变了就停。
3. **光标回读校验**：混合 DPI 的多显示器上 `SetCursorPos` 的坐标空间与窗口
   边界可能不一致（实测差 16/25 px）。现在设完光标立刻 `GetCursorPos` 比对，
   偏差 >2px 直接报 `cursor-mismatch` 并且**不点击**。

仍待真机覆盖：GPU 直绘窗口（抓图全黑）、macOS 全链路。

DPI 这条踩了三次才定下来（写清楚，别再走回头路）：

1. 进程/线程声明 per-monitor-v2 → 窗口边界是物理像素，副屏上 `SetCursorPos` 却按
   逻辑像素解释，回读偏差 7~330px；
2. 用 `SendInput` 绝对坐标（VIRTUALDESK）替代 `SetCursorPos` → 偏差降到 7~11px，
   但跨屏时仍会突然放大；
3. 按实测误差再补一发 → 误差不是常数，补偿把光标甩到另一块屏（偏 330px）。

现在统一成**整个脚本用 DPI-unaware 虚拟化坐标**（`SetThreadDpiAwarenessContext(-1)`）：
窗口边界、光标读写、光标移动都在同一个空间里，换算自洽；代价是拿不到物理像素级
定位，不影响"点 UI 元素"。另加两道保险：移动后回读光标，偏差 >3px 直接
`cursor-mismatch` 不点击；回执里的点击坐标由 Node 侧 `frameToScreen` 复算比对。

审查后补的三处（同一轮修）：
- `computer_*` 注册与执行都看 `imagesReadable`：模型读不了图时 `computer_observe`
  只回文本，别把 image 块塞给看不懂图的模型；
- macOS 的 `act` 整条改为抛 `computer-action-unsupported`：osascript 只有帧内坐标、
  没有回执也无法校验前台，真跑就是"点偏了还报成功"。等 helper 落地再补这一支；
- typeText 的剪贴板按类型快照/还原（文本 / 文件列表 / 位图），旧实现对图片剪贴板
  会把它清空；
- 脚本回传窗口边界，Node 侧用 `frameToScreen` 复算点击坐标并与脚本结果比对，
  不一致只降级为 `unknown` 并写进回执（点击已经发生了，不能谎称"没执行"）。

## 13. 与既有文档的关系

- `docs/mcp-connectors-acp-plan.md` §8.6 的 Computer use 阶段（macOS 先行、Windows 后续）与本方案的**双端并行 + 零焦点默认**不一致，落实施时需要同步修订；
- `docs/browser-panel-model.md` 是「外部画面进面板」的既有范式，`computer` 面板的 tab 生命周期、跨会话保活照它的口径实现；
- `docs/plugin-development.md` 的插件权限表**不变**（本文不改插件桥）。
