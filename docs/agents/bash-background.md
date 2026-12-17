# bash 短 yield 自动转后台（方案 B）设计

状态：P0 已实现（2026-12-17）；P1 部分实现（`task_output` `waitMs`）。
范围：`apps/electron/main`、`packages/pi-harness`（`src/local-host`、`src/tools`）。
前置设计：`docs/agents/background-tasks.md`（Task 子代理后台语义，本方案不动）、`docs/harness-alignment-plan.md` §5（旧的「超时转后台」计划——已实现，但只覆盖「等满 timeout」这一条路径）、`docs/agents/shell-write-policy.md`（写入策略，与本方案正交）。

---

## 0. 结论与边界

### 0.1 一句话

前台 bash 默认只同步等待一个**短窗口**（默认 15s）；窗口内没退出就自动转后台，返回 `taskId` + 已收集输出 + `running:true`，**本轮工具调用立刻结束**，进程继续在后台跑。

### 0.2 为什么不是「等满 timeout」

现状：前台 bash 同步等到 `timeout`（默认 120s、上限 600s）才转后台。15s~120s 之间的命令——本仓的 `bun run typecheck`、`bun run test:desktop`、绝大多数构建都在这个区间——会把**整轮**堵死：模型在 tool call 里干等，界面无反馈，agent 在等待期间什么都做不了。

方案 B 把两件事解耦：**同步等待**是本轮的耐心（短），**进程存活**是后台的承诺（长）。等得不够就异步续读，而不是把模型钉在这儿。

### 0.3 三条分支

| 分支 | 条件 | 结果 |
|---|---|---|
| 正常返回 | 进程在 yield 窗口内退出 | 返回输出 + `exitCode`，**无 `taskId`**；与今天完全一致 |
| 自动转后台 | 窗口内没退出、输出未超限 | 返回 `taskId` + 已收集输出 + `running:true`；本轮结束，进程继续跑 |
| 直接杀 | 输出超 10MB 上限 | kill 进程树，返回已收集部分；**不转后台**（进程已经死了，转后台没有意义） |

### 0.4 明确不做

- **不引入「迟到的 toolResult」**：转后台这一轮的工具结果**当场**返回（带 `taskId`），不是过一会儿再补一条结果。理由同 `docs/agents/background-tasks.md` §0.3——provider 要求 toolResult 紧跟 toolCall，迟到的结果无法补成合法序列。
- **不改 Task 子代理的 detached / attached 语义**：本方案只动 bash 的前台路径，`Task` 工具不动。
- **不改 shell 写入策略**（`docs/agents/shell-write-policy.md`）：写入拦截与本方案正交。
- **不改后台任务台账的持久化形态、不新增协议命令、不动前端 UI 结构**：复用现有 Inbox 条目、快速查看浮层、后台任务徽标。
- **不做「前台等待期间并行跑别的工具」**：本仓的工具执行是同步 await 的，yield 窗口内不做并发调度。
- **不改后台任务完成通知的投递语义**：Task 子代理报告仍走「进队列」通道，bash 后台任务仍只进 Inbox；短 yield 只是多一种转后台的来源，不改通知去向（现状与缺口见 §1.5，改进列 P1）。

### 0.5 与既有诊断口径的关系

- **机器可读口径沿用**：`timedOut:true` + `running:true` → `timeout_backgrounded`（`packages/pi-harness/src/agent/tool-diagnostics.ts` 的 `hostDiagnostic`）；台账 `source` 沿用 `"timeout"`（`packages/pi-harness/src/tools/bg-tasks.ts` 的 `BgTaskInfo.source`）。协议与前端零改动。
- **面向模型/用户的文案必须换掉**：现在的 `[timeout after 120s — …]` 在 yield 语义下是假话（没超时，是主动让出）。文案改成 `[still running after 15s — the process was NOT killed; it was converted to background task N …]`。
- 文案与诊断码不一致是可接受的：**诊断码是稳定机器标记**（前端、测试、goal 证据都依赖它），**文案是事实描述**（模型据此决定下一步）。诊断码不动、文案改口径，是本方案「零协议改动」的关键。

---

## 1. 现状与取舍

### 1.1 今天的实现（已逐条核对代码）

| 路径 | 位置 | 同步等待 | 到点行为 |
|---|---|---|---|
| 桌面宿主 | `apps/electron/main/tool-exec.ts` | `DEFAULT_BASH_TIMEOUT_MS = 120_000`（:44）、`MAX_BASH_TIMEOUT_MS = 600_000`（:45） | 转后台 |
| local-host | `packages/pi-harness/src/local-host/tool-exec.ts` | 同上（:63、:64） | 转后台 |
| 远端 SSH/CLI | `packages/pi-harness/src/tools/remote/remote-tool-call.ts` | `clamp(params.timeout ?? 120_000, 1_000, 600_000)`（:100） | **远端侧 kill，无自动转后台** |

桌面宿主的前台路径（`runBash()`，:340）：

- 15ms 步进轮询，判据是 `Date.now() - start >= timeoutMs`（:414）；
- 到点后先看 `killedByOverflow`（输出超限已杀）→ 是则跳出走杀进程路径；否则 `timedOut = true`，走转后台（:414-477）：摘掉 stdout/stderr 的前台 `collect`、换上 `collectBg`、构造 `BgTask{source:"timeout"}`、`registerBgTask`（:455）、`watchBgTaskExit`（:456）、`guard.release()`（:457）、返回 `{taskId, running:true, timedOut:true, exitCode:null, truncated:false, cancelled:false}`；
- `bash.timeout` 解析在 :1707-1712：有限数则 clamp `[1_000, 600_000]`，缺省 `DEFAULT_BASH_TIMEOUT_MS`；
- 显式 `runInBackground:true` → `runBashBackground()`（:661），`source:"explicit"`，立即返回 `taskId`。

其它既有约束（两条实现都有，数值一致）：收集上限 `MAX_BASH_COLLECT_BYTES = 10MB`（electron :40 / local-host :59）、后台输出上限 `MAX_BG_OUTPUT = 256KB`（:52 / :71，丢头保尾）、后台任务表上限 `MAX_BG_TASKS = 32`（:53 / :72）。

台账侧（`packages/pi-harness/src/tools/bg-tasks.ts`）：

- `observeBgToolResult`（:121）按 `params.runInBackground === true ? "explicit" : "timeout"` **推断** source——任何前台 bash 转后台一律记 `"timeout"`。短 yield 沿用同一分支即可，台账**不需要改**。
- `observeBgTaskExit`（:192）/ `reconcileBgTasksWithHost`（:241）按宿主回报的 `source` 回写终态。

### 1.2 今天的问题

- **15s~120s 的命令占满整轮**。本仓的类型检查、桌面端测试、多数构建都在这个区间，模型在 tool call 里干等，界面无反馈，轮内无法并行做任何事。
- **120s 之前没有逃生口**。模型只有两个选择：把命令写得更窄（常常做不到），或者赌它能在 120s 内跑完（常常赌输）。
- **逃生的代价太大**。一旦转后台，模型已经空等了 120s，产出却只有「已转后台 + taskId」，净收益接近零。

### 1.3 方案对比

| 维度 | 方案 A（Claude Code 式：默认长等待 + 超时转后台） | **方案 B（Codex 式：短 yield 自动转后台）← 采纳** |
|---|---|---|
| 默认同步等待 | 120s（或更长） | 15s（可配置） |
| 短命令体验 | 好 | 好（窗口内退出，行为不变） |
| 中长命令（15s~2min） | 本轮被堵死 | 本轮立刻结束，进程继续跑 |
| 模型心智负担 | 每次跑长命令都要预判「会不会超时」 | 不需要预判：没退出就变后台，续读即可 |
| 产出 | 「超时了，转后台」——空等一场 | 「在跑，转后台了」——等待被复用 |
| 改动面 | — | 复用已有后台通道，只换触发条件，不动协议与前端 |

选 B 的理由：

1. **本轮的时间是最贵的资源**。agent-loop 同步 await 工具结果，等 120s 就是本轮什么都不干。
2. **「转后台」从异常路径变成常规路径**。A 方案里模型每次跑长命令都要先猜超时；B 方案里「没退出 → 转后台」是默认行为，不需要模型预判。
3. **失败模式更好**。A 方案下超时 = 空等 + 打折产出；B 方案下「转后台」= 立刻拿到部分输出 + 一个可轮询的句柄。
4. **零协议改动**。复用已有的 `taskId` / `task_output` / `task_stop` / 台账 / Inbox / 快速查看浮层。

A 方案的残余价值不丢：**显式长 `timeout` 仍保留**——`timeout: 600000` 就是「我愿意为这条命令多等」的显式表态（见 §2.2）。

### 1.4 显式 `runInBackground:true` 不变

仍然立即转后台、立即返回 `taskId`，适用于 dev server / watcher / 常驻进程。它与短 yield 的区别只是「立刻」还是「等 15s」——对常驻进程来说等 15s 是纯浪费。**显式路径不受本方案影响。**

### 1.5 后台任务完成通知的去向：Task 报告进队列，bash 任务只进 Inbox

「后台任务结束了，通知却进了队列」是**两条不同通道**的差别，不是同一件事出了 bug：

| 通道 | 完成通知去向 | 入口 | 何时表现为「排队」 |
|---|---|---|---|
| **Task 子代理（detached）** | **进 prompt 队列**，当前轮结束后作为新一轮开跑 | `packages/pi-harness/src/subagent/delivery.ts` `enqueueBatch`（:195 `enqueueTurn`）→ `kickQueueDrain`（:223） | 线程忙 → 排队；空闲 → 立刻续一轮 |
| **派发会话（session_control）** | 同上 | `packages/pi-harness/src/sessions/session-control.ts` `deliverReport`（:545 `enqueueTurn`） | 同上 |
| **bash 后台任务**（`runInBackground:true`、短 yield 转后台） | **只进 Inbox**（「后台命令完成 / 失败 / 已停止」），**不进队列、不打断当前轮** | 宿主 `bg_task_exit` 自发帧 → `packages/pi-harness/src/protocol/protocol.ts:625` → `observeBgTaskExit`（`tools/bg-tasks.ts:192`）→ `recordBgInbox`（:89）→ `upsertInboxItem` | **永远不会** |

全仓 `enqueueTurn` 只有四处调用：`packages/pi-harness/src/subagent/delivery.ts:195`、`packages/pi-harness/src/sessions/session-control.ts:545`、`packages/pi-harness/src/protocol/prompt-pipeline.ts:729`（用户消息排队）与 `:1854`（steer 回收）。**`bg-tasks.ts` 不在其中**——bash 后台任务的完成通知没有进队列这条路。

**「忙则排队」是设计，不是 bug**：

- `enqueueTurn`（`packages/pi-harness/src/sessions/prompt-queue.ts:332`）无条件入队；「空闲立即续一轮 / 忙则排队」的区分由 `kickQueueDrain`（`protocol/prompt-pipeline.ts:873`）补的**链节槽**完成——槽位 await 当前链尾（`runChainSlot`，:774），当前轮收尾后才取队首执行。线程串行（一个线程同时只跑一轮）决定了报告不可能插进正在跑的那一轮。
- 这正是设置项 `pi.backgroundTaskReport` 的 `auto` 档语义：**空闲自动续一轮、忙则排队**（桌面端文案见 `apps/desktop/lib/i18n/locales/zh/settings.ts:994`「任务完成时如何回到对话；手动暂停队列或队列已满时只进收件箱。」）。切到 `inbox` 档（`getBackgroundTaskReportMode()`，`subagent/settings.ts:122`）后报告直接落 Inbox，不再入队。
- 报告**不会丢**：入队时补的链节槽会在当前轮结束后取队首执行。例外是队列被**冻结**时——`runChainSlot` 在 `wasQueued && isQueuePaused(threadId)` 时静默让位（:796），条目留在队列等恢复（用户手动暂停 `manual`、Stop 后的 `stopped`）。

三个真实存在的缺口（改进列 P1，§3.4）：

1. **auto 档缺中间档**：「忙 → Inbox、闲 → 续轮」没有对应选项，只能全局二选一（忙也排队 / 一律只进 Inbox）。
2. ~~**队列行不展示报告正文**~~（已处理）：`source=task` / `session-report` 的内部报告不再出现在队列条，由引擎自动续轮处理（见 `docs/agents/background-tasks.md` §4）。
3. **bash 后台任务完成不通知模型**：只落 Inbox + 广播快照，模型在下一次 `task_output` 之前完全不知道命令跑完了。短 yield 落地后这条更刺眼（模型拿到 `taskId` 后无从判断何时该去读）。

---

## 2. 参数与语义

### 2.1 `bash.timeout` 的含义变了

| 传参 | 语义 |
|---|---|
| 不传 | 本轮最多同步等 **15s**（默认 yield 窗口，常量可配） |
| `timeout: 60000` | 本轮最多同步等 60s；到点仍未退出 → 转后台（**不杀进程**） |
| `timeout: 600000` | 上限 600s（`MAX_BASH_TIMEOUT_MS` 不变） |
| `runInBackground: true` | `timeout` 忽略（现状不变），立即后台 |

关键：**到点一律不杀进程**，统一自动转后台。`timeout` 从「超时即杀」彻底变成「本轮愿意同步等待的上限」。

### 2.2 显式 `timeout` 的两种用途

- **拉长同步等待**：模型知道这条命令大概要 40s → `timeout: 60000` → 本轮等它跑完，直接拿完整输出与 `exitCode`（多一次 `task_output` 往返 vs 多等 25s，取决于模型判断）。
- **默认不传**：模型不确定 → 让 yield 兜底，最坏情况是拿到一个 `taskId`。

工具描述必须把这层意思写清（§3.1），否则模型会把 `timeout` 当成「超时时长」而不是「等待耐心」，导致该拉长时不拉长。

### 2.3 返回形状

短 yield 转后台的返回**与今天的超时转后台完全一致**，不新增字段：

```jsonc
{
  "output": "<已收集输出>\n[still running after 15s — the process was NOT killed; it was converted to background task 7 ...]",
  "taskId": 7,
  "running": true,
  "timedOut": true,   // → 诊断码 timeout_backgrounded
  "exitCode": null,
  "truncated": false,
  "cancelled": false
}
```

- `taskId`：复用现有 `bgTasks` 表的 id 空间（`bgNextId++`），与显式后台**同表同上限**（`MAX_BG_TASKS = 32`）。
- `running: true`：本轮工具调用结束，进程仍在跑。
- `timedOut: true`：诊断码来源（`hostDiagnostic`），复用即零改动。
- 已收集输出：转后台瞬间的输出快照——前台 `chunks` **整体移交**给后台任务，不丢字节。
- 指引文案：`task_output (taskId=N)` 读、`task_stop (taskId=N)` 杀。

### 2.4 边界

| 情形 | 行为 |
|---|---|
| yield 窗口内退出 | 正常返回输出 + `exitCode`，**无 `taskId`**（与今天一致） |
| 窗口内没退出 | 转后台（同 §2.3） |
| 显式 `timeout` 到点 | 同样转后台，**不杀进程** |
| 输出超 10MB（`MAX_BASH_COLLECT_BYTES`） | 直接 kill 进程树，返回已收集部分，**不转后台**（进程已死） |
| 转后台本身抛错 | 兜底回落旧的杀进程路径（保留今天的 `logWarn` + `killTree`），文案写明「转后台失败已杀掉」 |
| 用户在**转后台前**取消（Stop / 线程中止） | 杀进程树，返回 `cancelled: true` |
| 用户在**转后台后** Stop | **不影响后台进程**——`guard.release()` 已把它移出在飞表，线程取消不再误杀；与现有超时转后台、显式后台一致 |
| 转后台后命令跑完 | **不通知模型**——只落 Inbox 条目 + 广播快照；模型要主动 `task_output` 才知道（通道现状见 §1.5） |
| 后台输出超 256KB（`MAX_BG_OUTPUT`） | 丢头保尾（现状行为） |

### 2.5 取消与 in-flight guard

转后台时必须 `guard.release()`（electron :457、local-host :486 现有代码已这么做）：进程已经不在「本轮前台工具」里了，线程取消 / Stop 不该再杀它。短 yield 复用同一段代码即可，不新增取消语义。

### 2.6 默认值与可配置性

- 默认窗口：**15s**（新常量 `DEFAULT_BASH_YIELD_MS`）。
- 常量位置：桌面宿主与 local-host **各一份**（取代原 `DEFAULT_BASH_TIMEOUT_MS`，见 §3.3）。
- 测试缝：环境变量 `PI_BASH_YIELD_MS` 覆盖（整数毫秒，非法值回落默认）——与仓内既有的 `PI_TASK_REPORT_BATCH_MS`、`PI_SUBAGENT_STALL_NOTIFY_MS` 约定一致；生产不设置即默认 15s。
- 是否做成 UI 设置项留待后续评估；本次只有常量 + 环境变量。

---

## 3. 实现范围与分期

### 3.1 P0（已实现）

**改动点三处半**：

1. **`apps/electron/main/tool-exec.ts`**
   - 新增 `DEFAULT_BASH_YIELD_MS = 15_000` + `PI_BASH_YIELD_MS` 覆盖（取代原 `DEFAULT_BASH_TIMEOUT_MS`）。
   - `bash.timeout` 解析处（:1707-1712）：缺省值从 `DEFAULT_BASH_TIMEOUT_MS` 改为「默认 yield 窗口」；显式传值仍 clamp `[1_000, MAX_BASH_TIMEOUT_MS]`。
   - `runBash()` 的等待循环**逻辑基本不用改**：现有超时分支（:414-477）已经是「转后台、不杀进程」，缺的只是把缺省窗口从 120s 换成 15s。真正要改的是两条 kill 路径的文案（见第 4 点）。
   - 文案：转后台的 `[timeout after Ns …]` → `[still running after Ns …]`。
2. **`packages/pi-harness/src/local-host/tool-exec.ts`**
   - 与桌面宿主**逐条镜像**同上改动（保持双实现一致，见 §3.3）。
   - 顺手对齐 `BgTask` 字段差异（见 §3.3）。
3. **`packages/pi-harness/src/tools/tools.ts`**
   - `BASH_TOOL_DESCRIPTION`（:642 起，:646 是要改的那条）改写：「Default timeout 120s — pass a larger timeout (up to 600000ms) …」→ 说明「默认只同步等 15s，没退出就自动转后台并给 `taskId`；要为慢命令多等就显式传 `timeout`（最多 600000ms）」。
   - bash schema 的 `timeout` 描述（:853-855）：「Timeout in ms (default 120000, max 600000); ignored with runInBackground」→「How long this turn is willing to wait for the command (default 15000, max 600000). If the command is still running when the window ends it is NOT killed — it continues as a background task and you get a taskId; ignored with runInBackground」。
   - `task_output` 描述（:884）：现在写的是「started with bash runInBackground:true」，会漏掉自动转后台的任务，要改成同时涵盖两种来源。
4. **两条 kill 路径的文案**（desktop 与 local-host 各一处）：
   - 输出超限 kill：文案已经是「killed: output exceeded the 10MB collection cap …」，**保持不变**。
   - 转后台失败回落的 kill：现在走 `timedOut` 分支，文案是「timeout after Ns — output above is what was collected before the kill」。在 yield 语义下这是假话（不是超时，是转换失败导致的杀），要改成「could not be moved to background — the process was killed」。

5. **实现红线**：短 yield 转后台走的是 **bash 通道**（`bg-tasks.ts` 台账 + Inbox），**不要**把它接到 Task 报告通道（`packages/pi-harness/src/subagent/delivery.ts`）。否则 bash 命令每跑完一次就凭空开一轮对话，模型被自己起的命令反复唤醒。

**不做**：不改 pi-protocol、不新增协议命令、不改前端组件、不改后台任务台账结构、不改后台任务完成通知的投递语义（§1.5）。

### 3.2 复用的既有设施

| 设施 | 位置 | 用途 |
|---|---|---|
| `registerBgTask` / `watchBgTaskExit` | desktop `tool-exec.ts` :644 / :615 | 后台任务表 + 退出回调（sidecar 台账实时回写） |
| `registerBgTask` | local-host `tool-exec.ts` :612 | 同上（local-host 侧） |
| 台账 | `packages/pi-harness/src/tools/bg-tasks.ts` | `observeBgToolResult`（:121）/`observeBgTaskExit`（:192）/`reconcileBgTasksWithHost`（:241）/`recordBgInbox`/`stopBgTasksForSession`（:479）/`armBgTasksIdle` |
| 诊断码 | `packages/pi-harness/src/agent/tool-diagnostics.ts` :76 | `timedOut && running` → `timeout_backgrounded` |
| 桌面 UI | Inbox 条目、快速查看浮层、后台任务徽标 | 全部沿用，零改动 |

### 3.3 双实现镜像（必须保持）

`apps/electron/main/tool-exec.ts` 与 `packages/pi-harness/src/local-host/tool-exec.ts` 是两份**独立实现**（不是共享模块）。本次两条前台 bash 路径都要改，否则桌面端与 ACP / standalone 的行为会分叉。

现状已存在的分叉（本次实现前需对齐或至少记为已知差异）：

- local-host 的 `BgTask` 接口（:596-606）**缺 `source` / `startedAt` 字段**，超时转后台时不带 `source:"timeout"`；桌面宿主有（:567-581）。
- local-host 的退出监听是内联 `child.on("exit")`（:480），桌面宿主是独立 `watchBgTaskExit`（:615）+ `setBgTaskExitListener` 通知 sidecar。

跨形态路径对照：

| 形态 | 走哪条 tool-exec |
|---|---|
| 桌面应用（Electron host） | `apps/electron/main/tool-exec.ts` |
| ACP（`--acp`） | `packages/pi-harness/src/local-host/tool-exec.ts` |
| standalone（`--standalone`） | 同上 |
| 无宿主本地直跑（冒烟 / 旧测试） | 同上 |
| 远端 SSH / CLI | **独立实现**：`packages/pi-harness/src/tools/remote/remote-tool-call.ts`（见 §3.4） |

### 3.4 P1

- **`task_output` 增加可选 `waitMs`（已实现）**：等待窗口内任务结束就立刻返回，减少模型轮询往返；上限 30s，超时不杀任务。宿主 / local-host / 远端 `task_output` 同口径，宿主 RPC 预算随 `waitMs` 放大。
- **远端 bash 补齐同款 yield 语义**：`packages/pi-harness/src/tools/remote/remote-tool-call.ts:99-140` 现在只有显式后台，前台超时由远端 kill，没有自动转后台。共享工具描述已明确区分「本地 15s 自动转后台 / 远端 SSH 120s 超时 kill」，行为对齐留 P1。注意远端的 `RemoteBgTask` 表是**模块内内存表**，与本地 `bgTasks` 是两套 id 空间，补 yield 时 id 不能撞。
- **台账 source 语义细化**：`observeBgToolResult` 现在按 `params.runInBackground` 推断，前台转后台一律记 `"timeout"`。若要让 UI 区分「显式后台 / 超时转后台 / yield 转后台」，需引入第三个 source 值，并同步改 `BgTaskInfo.source`、宿主 `BgTaskExitEvent.source`、UI 文案——属独立改动，本次不做。
- **`auto` 档加中间档**：`忙 → Inbox、闲 → 续一轮`（§1.5 缺口 1）。这是「通知该不该进队列」的总闸，其它两条 P1（报告通道、bash 通道）都受它影响，建议先做。
- **Goal 证据**（已缓解）：自动转后台的 bash 结果带 `timeout_backgrounded`，不计为完成证据；已在 goal 规则/工具描述提示验证命令显式传足 `timeout`，证据失败时给出可操作提示。把 `task_output` 成功与原始命令证据自动关联仍属后续项。
- **bash 后台任务完成时的模型侧通知（可选，与本方案强相关）**：现状只落 Inbox（§1.5 缺口 3）。若要让模型自动知道命令跑完，只能走「内部 user 消息 + 提示队列」这条既有通道（`[[task-report]]` 同款纪律），**不能**做迟到的 toolResult；代价是继承「忙则排队」的同款行为——与上一条是同一个问题，宜一起设计。

### 3.5 协议关系

pi-protocol 不动：bash 的 `timeout` 是既有 schema 字段，语义变化通过**工具描述**传达；返回形状不变（§2.3）；前端无需改。

---

## 4. 测试策略与验收

### 4.1 受影响测试

| 文件 | 关注 |
|---|---|
| `apps/electron/test/tool-exec-affordances.test.ts` | 现有「bash 等待窗口到点自动转后台（兜底：转换失败回落杀进程）」用例（:273 起）用 `timeout: 1_000` **显式**传值触发转后台——新语义下这条路径仍成立（显式 timeout 到点转后台），断言基本可留；但要新增「不传 timeout、走默认 yield 窗口」的用例 |
| `packages/pi-harness/test/local-host/tool-exec.test.ts` | local-host 镜像路径的同样用例（该文件已有 bash 后台与「信号杀死不谎报 timeout」用例） |
| `packages/pi-harness/test/tools/bg-tasks.test.ts` | 台账记账：前台 bash 转后台仍记 `source:"timeout"`；`task_output` / `task_stop` 记账不变 |
| `packages/pi-harness/test/agent/tool-diagnostics.test.ts` | `timedOut && running → timeout_backgrounded` 不变（:45-50） |
| `apps/desktop/lib/pi/pi-bg-tasks.test.ts`、`pi-bg-tasks-stop.test.ts` | 前端台账投影与停止；协议无变化即无需改 |

### 4.2 用可配置阈值做毫秒级测试

**不写「等 15s」的测试**：用 `PI_BASH_YIELD_MS=200`（或直接注入常量）把窗口压到百毫秒级，断言「命令仍在跑 → 立刻返回 `taskId`」。测试结束要复原（参照既有 `setBgIdleStopDelayForTest` 的做法，或改环境变量后还原）。断言用「耗时 ≈ 窗口 + 余量」而不是精确毫秒，避免 CI 抖动。

### 4.3 用例清单

1. 窗口内退出 → 正常返回输出 + `exitCode`，**无 `taskId`**、`timedOut` 不为 true。
2. 窗口内未退出 → 返回 `taskId`、`running:true`、`timedOut:true`，输出里含已收集部分与 `taskId` 指引；本轮调用在窗口结束后立即返回（耗时 ≈ 窗口 + 余量）。
3. 显式 `timeout: 60000` 且命令 5s 结束 → 正常返回（证明显式 timeout **不是**「一定会转后台」）。
4. 显式 `timeout` 到点仍未退出 → 转后台、不杀进程（`task_output` 仍 `running:true`）。
5. 显式 `runInBackground:true` → 立即返回 `taskId`（不受 yield 窗口影响）。
6. 输出超 10MB → 进程被杀，**不返回 `taskId`**，文案是「killed: output exceeded …」。
7. 转后台后 Stop → 后台进程仍活（`task_output` 仍 `running:true`）。
8. 转后台前 Stop → 进程被杀，返回 `cancelled:true`。
9. 台账：前台转后台在快速查看里记 `source:"timeout"`，徽标亮「运行中」。
10. 文案回归：yield 路径不出现「timeout after Ns」；转换失败回落的 kill 文案说清是「转后台失败被杀」。

### 4.4 手工验收

自动真机 e2e：`node apps/electron/scripts/e2e-bash-yield.mjs`（mock 模型 + 真实 Electron / sidecar，验证默认 15s 自动转后台、`task_output`/`task_stop` 链路与短命令正常返回）。

1. `bun run build`（短于窗口）→ 正常返回完整输出与 `exitCode`。
2. 跑一条超过窗口的命令（如 `sleep 30`）→ 本轮立刻拿到 `taskId`，界面不卡；随后 `task_output` 能读到进度、`task_stop` 能杀掉。
3. 显式 `timeout: 600000` 跑慢命令 → 本轮确实多等（同步等到结束或到 600s）。
4. 输出超限命令 → 进程被杀，提示拆小或用后台。
5. 转后台后点 Stop → 后台进程不受影响（仍能 `task_output` 读到）。
6. 桌面端 / ACP / standalone 三种形态各跑一次短命令与一条超窗口命令 → 行为一致（§3.3 的镜像要求）。

### 4.5 门禁

- 改完先跑受影响包的定向测试（`apps/electron` 与 `packages/pi-harness` 两处），再跑 `bun run typecheck`。
- 本方案不涉及协议、发布、打包，**不需要**跑全量 `bun run verify:goal`；若实现阶段动了 `pi-protocol` 或打包路径，再按 `AGENTS.md` 的口径补跑。

---

## 5. 参考点位

| 主题 | 位置 |
|---|---|
| 桌面宿主前台 bash | `apps/electron/main/tool-exec.ts`（`runBash` :340、超时判定 :414、转后台 :414-477、`registerBgTask` :644、`watchBgTaskExit` :615、显式后台 :661、`bash.timeout` 解析 :1707-1712） |
| local-host 前台 bash | `packages/pi-harness/src/local-host/tool-exec.ts`（`runBash` :368、超时判定 :442、转后台 :442-486、`registerBgTask` :612、`BgTask` 接口 :596-606、`bash.timeout` 解析 :1150-1154） |
| 工具描述与 schema | `packages/pi-harness/src/tools/tools.ts`（`BASH_TOOL_DESCRIPTION` :642-650、`timeout` schema :853-855、`task_output` :884、`task_stop` :900） |
| 后台任务台账 | `packages/pi-harness/src/tools/bg-tasks.ts`（`BgTaskInfo.source` :37-41、`observeBgToolResult` :121、`observeBgTaskExit` :192、`reconcileBgTasksWithHost` :241、`stopBgTaskManually` :297、`stopBgTasksForSession` :479） |
| 诊断码 | `packages/pi-harness/src/agent/tool-diagnostics.ts`（`ToolDiagnosticCode` :18-24、`hostDiagnostic` :71-80） |
| 远端 bash | `packages/pi-harness/src/tools/remote/remote-tool-call.ts`（`remoteBash` :89-141、`remoteTaskOutput` :144、`remoteTaskStop` :164） |
| 桌面端测试 | `apps/electron/test/tool-exec-affordances.test.ts`（超时转后台用例 :273）、`apps/electron/test/tool-exec.test.ts` |
| harness 测试 | `packages/pi-harness/test/local-host/tool-exec.test.ts`、`packages/pi-harness/test/tools/bg-tasks.test.ts`、`packages/pi-harness/test/agent/tool-diagnostics.test.ts` |
| 前端台账测试 | `apps/desktop/lib/pi/pi-bg-tasks.test.ts`、`apps/desktop/lib/pi/pi-bg-tasks-stop.test.ts` |
| 完成通知通道 | `packages/pi-harness/src/subagent/delivery.ts`（Task 报告 :195）、`packages/pi-harness/src/sessions/session-control.ts`（派发会话报告 :545）、`packages/pi-harness/src/tools/bg-tasks.ts`（bash 任务 :192 / Inbox :89）、`packages/pi-harness/src/inbox/items.ts`（:507）、`packages/pi-harness/src/sessions/prompt-queue.ts`（:332）、`packages/pi-harness/src/protocol/prompt-pipeline.ts`（:729 / :774 / :796 / :873）、`packages/pi-harness/src/subagent/settings.ts`（:122）、`apps/desktop/components/agent-thread/prompt-queue-bar.tsx`（:782 / :823） |
| 相邻设计文档 | `docs/agents/background-tasks.md`（Task 后台）、`docs/harness-alignment-plan.md` §5（旧超时转后台计划）、`docs/agents/shell-write-policy.md` |
