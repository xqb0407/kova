# 后台任务（Task runInBackground）实现方案

状态：P0 已实现（2026-12-04）；默认开启与同 groupId 合批已实现（2026-12）。P1/P2 其余项未实现。
范围：`packages/pi-protocol`、`apps/sidecar/pi-agent`、`packages/pi-runtime`、`apps/desktop`。
前置设计：`docs/agents/subagent-conversation.md`（委派/resume 语义）、`docs/agents/resident-agent-implementation.md`（完成回投队列语义的来源，其 P3 调度面复用本通道）。

---

## 0. 结论与边界

### 0.1 一句话

给 `Task` 增加 `runInBackground` 模式：委派脱离父轮生命周期，完成后由统一投递通道（`subagent/delivery.ts`）把报告作为 `[[task-report]]` 内部消息投回 owner 会话——空闲自动续一轮、忙则排队、关闭/暂停/队列满则只进 Inbox。

### 0.2 异步工具契约（为什么这样设计）

agent-loop 的工具执行是同步的（`agent-loop.ts` await 全部工具结果才有下一轮），框架层没有"挂起稍后回结果"的原生机制。所有异步工具都是同一个约定：**工具 execute 立即返回句柄，真实结果晚点回来**。kova 已有的三条路径都符合该约定，但各有缺口：

| 执行器 | 启动句柄 | 跨轮注册表 | 监听 | 完成回投 |
|---|---|---|---|---|
| bash `runInBackground` | ✅ taskId | ✅ 宿主进程表 | ✅ `bg_task_exit` 推送 | ❌ 只进 Inbox |
| Task 子代理 | ✅ delegationId | ✅（会话内） | ✅ settle | ❌ 轮末收敛绑死 |
| 定时任务 | ✅ | ✅ 持久化 | ✅ cron | ❌ 不回投 |

三者缺的是**同一个东西**：`settle/exit/timer → 内部消息 → 队列 → 空闲唤醒`。P0 只把 Task detached 接上通道；bash/定时任务的接入留作 P1（换执行器，不换通道）。

### 0.3 为什么不做「迟到的 toolResult」

provider 要求 toolResult 紧跟 toolCall；用户消息插队后无法再补出合法序列。`agent/context.ts` 的 `repairDanglingToolCalls` 对悬空调用一律补 interrupted 结果——transcript 模型已经选择了「不允许迟到」。所以回投只能是**内部 user 消息 + prompt 队列**，与 `[[subagent-report]]` 收敛注入同款纪律。

### 0.4 明确不做（P0）

- bash 后台退出、定时任务结果不接投递通道（P1）。
- 不做自动重放：崩溃后 running 记录读回为 `interrupted`，允许手动 resume，绝不自动重跑（避免重复副作用）。
- detached 与 attached 共用并发名额（工具描述已写明；拆分配置留 P1）。
- ~~同 `groupId` 合批投递~~（已实现：300ms 窗口内合并为一条，见 §3.3）。
- 无人值守审批转投（P2）：ask 档的 detached 任务会卡在第一笔审批直到超时，工具描述已提示。

---

## 1. 设置（默认开）

`设置 → 智能体 → 智能体配置`，事实源在 SQLite kv，判定见 `subagent/settings.ts`：

| 键 | 默认 | 语义 |
|---|---|---|
| `pi.backgroundTasksEnabled` | `true` | 总开关。开 = Task 工具下发 `runInBackground/notify/timeoutMs` 参数，**是否后台仍由模型按任务决定**；关 = 整体不下发（"未下发优于下发了再拒绝"）。显式关过的老用户保留 `false`。翻转经 `set_subagent_settings` 触发整表重建工具（browser 同款理由） |
| `pi.backgroundTaskReport` | `"auto"` | 完成回投方式：`auto` = 空闲自动续一轮；`inbox` = 只进 Inbox。值域常量 `BACKGROUND_TASK_REPORT_MODES` 在 pi-protocol 单源 |

协议：扩展 `get/set_subagent_settings` 载荷（`backgroundTasksEnabled` / `backgroundTaskReport`），不加新命令。

## 2. 数据模型（DelegationRecord 扩展）

`packages/pi-harness/src/types.ts`：

- `mode: "attached" | "detached"`（缺省 attached——老记录/磁盘回读不迁移）；
- `groupId?`（= 父轮 turnId，P1 合批用）、`notify?`（缺省 true）、`timeoutMs?`（默认 30 分钟、上限 1 小时）、`stopReason?: "timeout"`；
- `delivery: "pending" | "queued" | "delivered" | "inbox"`。

活动文件（`<sessionsDir>/subagents/<id>.jsonl`）不迁移：磁盘回读的记录视为 attached/interrupted。新增追加行 `{t:"owner"}` 供线程改绑后覆盖归属（`activity-store.rebindDelegationOwner`），重启后 resume/回读按最新归属物化父会话。meta 行持久化 `mode/groupId/notify`：detached 任务跨重启/裁剪后仍保留后台徽标与快照 `mode`，不回退成 attached。

## 3. 运行时

### 3.1 启动（`subagent/tools.ts`）

- `Task` 参数条件下发；`detached = 开关 && runInBackground===true`（execute 内再兜一层，防旧端绕过 schema）。
- detached 启动：`mode/groupId/notify/timeoutMs/delivery="pending"` 落 record；`launchSubagentRun`（两个后端）内 `armDetachedTimeout(record)` 武装墙钟定时器——到点置 `stopRequested + stopReason="timeout"` 并中止；settle/resume 清理。
- resume（原位重置同 id）：保留 mode，清 `stopReason`/定时器，`delivery` 重置 `"pending"`（新一轮完成后需要重新投递）。
- `stopDelegationById(idOrPrefix, ownerRun?)`：全局索引寻址的急停（协议/UI 共用），已终态幂等；abort 断不了挂在审批 await 里的子代理，所以调用方拿得到 owner run 时同时 `clearApprovalsForDelegation`（否则任务会停在 running），随后由既有 settle 链结算 stopped、跳过投递。
- `TaskWait` 默认目标改为**仅 attached**：detached 明确"不阻塞父轮"，模型真要等它必须显式传 delegationId；否则一个后台任务会意外把本轮挂住。

### 3.2 生命周期切分（`prompt-pipeline.ts` / `delegation.ts`）

- 收敛循环、`delegationResumeText`、停滞提醒只看 `attachedDelegations(run)`——detached 在这里也等的话"后台"就退化回轮内并行。
- `abortRun`（用户 Stop）跳过 detached：Stop 只停当前轮，不连带取消后台任务；取消走 `TaskStop` / `stop_subagent` / 面板停止按钮；删除会话走 `stopDelegationsForSession`（先记墓碑再中止）。
- 墓碑（`closedOwnerSessions`，镜像 `tools/bg-tasks.ts` 的 `closedThreads`）：已删会话的迟到 settle 跳过投递、不补 Inbox 行（行里的 sessionId 已无人能打开）。
- 超时结算：`stopReason="timeout"` → `failed` + `error.code="TASK_TIMEOUT"`，报告改写为超时说明（不用 `stopped`——Inbox 文案"已停止"会误导，被时限收掉 ≠ 用户停止）。用户主动停止（TaskStop/stop_subagent）→ `stopped`，**不投递**（是谁停的他知道，只留 Inbox 历史）。

### 3.3 投递通道（新文件 `subagent/delivery.ts`）

`enqueueDetachedReport(record)`（settle 对 detached 且 `reportedToParent=false` 且非 stopped 非墓碑时 fire-and-forget 调用），分支顺序：

1. `owner` 缺失 → 退出（无法寻址）。
2. `delivery` 已离开 `pending` → 幂等退出。
3. 保守值 `delivery="inbox"` 先行（任何失败路径都停留在 inbox，不漏成"无投递也无收据"）。
4. `notify === false` 或全局 `report === "inbox"` → 退出（Inbox 已在 settle 落好）。
5. `sessionGet` 查无会话 → 退出。
6. `queuePauseReason === "manual"`（用户显式暂停）→ 退出；`"stopped"`（Stop 后自动冻结）→ 正常入队，恢复后随队列派发。
7. `enqueueTurn("task-report:<id>:<completedAt>", thread, { type:"prompt", text:"[[task-report]] …", internal:true, source:"task" })` + `void kickQueueDrain(thread)`；队列满（`PROMPT_QUEUE_LIMIT=5`）→ 退出（保持 inbox）。
8. 成功 → `delivery="delivered"`。

**同 `groupId` 合批**：detached 记录带 `groupId`（父轮 turnId）时先进入 300ms 缓冲（`PI_TASK_REPORT_BATCH_MS` 可覆盖，0 = 关闭）。flush 时逐条重校验（pending/同一轮/reportedToParent/会话存在/手动暂停），按当前 owner 线程分组；同组多条合成一条内部消息，`taskCount=N`，正文按任务分节（单节与总量都有截断预算）；单条仍走原 `task-report:<id>:<completedAt>` 格式。队列满时整批回落 Inbox。

**await 期间的状态复核**（审查修正）：进入时捕获 `completedAt` 作为本轮身份；`sessionGet` 与动态 import 之后各复核一次——若已 resume（completedAt 变化/回到 running）则退出，不覆盖新一轮的 `delivery`；若 TaskWait 已消费（`reportedToParent` 置位）也退出，否则同一报告会被 TaskWait 与投递通道各消费一次。

**幂等不落标记文件**：resume 后同 id 二次 settle 需要重新投递，按 delegationId 落标记会把新报告挡在门外。三层替代：同进程靠 `record.delivery`；父代理已消费靠 `reportedToParent`；跨重启靠 `restoreDelegation` 回读置 `reportedToParent=true`（永不重放）。

**reqId 带 `completedAt`**：resume 后二次投递不撞号（链节按 reqId 配对）。

### 3.4 报告轮的 internal 短路（`prompt-pipeline.ts`）

`msg.internal === true` 时跳过 `syncGoalOnUserPrompt` / `recordUserLibraryRefs`——否则一条后台报告会暂停进行中的目标、把报告正文记成用户兴趣。UserPromptSubmit 钩子的同款短路已有（`internal` 判定处）；标题/锚点/搜索/草稿由哨兵过滤覆盖（§4）。

## 4. 哨兵与队列元数据（pi-protocol 单源）

- `TASK_REPORT_PREFIX = "[[task-report]] "` + `isTaskReportText/Message`；`isInternalAgentReportText/Message` = subagent-report ∪ task-report 的统一判定。派生文本与两端投影（历史 `toUiMessage`/`historyToUiMessages`、thread_snapshot、标题、搜索、复制、desktop `messageProjection`/`pi-client-base`）全部换用统一判定，新增同类哨兵只改 pi-protocol。
- `queueSnapshotItemSchema` 增加 `source: "user"|"task"` 与 `taskCount`（loose）；sidecar `snapshotOf` / `queue_update` followUp / `adoptRestoredQueue` 三处随行；pi-runtime `PiQueueEntry` 同形透传（frame→event 是整帧展开，天然保留）。
- 队列条（`prompt-queue-bar.tsx`）：`source==="task"` 的后台报告（以及 `session-report` 派发会话回投）是内部自动续轮条目，**不在队列条/目标条里作为用户排队消息展示**（`withoutInternalReportEntries` 过滤；引擎仍照常入队与自动续轮，不改变调度/恢复链）。用户队列容量只计用户消息（`enqueueTurn` 按 source 过滤，内部报告仍按总条数限流）。若队列暂停（如 Stop 后冻结）且只剩内部报告，队列条保留一个最小「后台任务/派发会话待继续 · 已暂停」继续入口（按来源显示），避免报告卡在不可见队列里。普通用户消息的队列展示、容量守卫与恢复逻辑保持不变。
- **队列恢复链**（审查修正）：`thread_snapshot` 的 `queuedMessages` 与 `queue_pop` 出队载荷都带 `source/taskCount`；前端 `queuePop` 映射进 `PiQueueEntry`，`queueResend` 据此恢复 `internal`；sidecar `adoptRestoredQueue` 对 `source=task` 的恢复项也补 `internal:true`。少了任一处，重启后排队中的报告会被当成用户发言（goal/library 污染）且在队列条显示哨兵正文。
- **报告轮边界**（真机修正）：隐藏的 task-report user 行不能整行丢掉——AUI 按 user 行分轮，丢掉后父轮与报告轮并成一轮，父轮正文会被收进新轮的「本轮过程」（真机截图实测）。sidecar 快照为 task-report 下落一条无正文边界消息 `{role:"user", content:[data taskReport]}`（哨兵文本不进快照），投影把直播哨兵行同款转换为该 data part；`UserMessage` 渲染成「后台任务已结束」分隔线。父轮正文留在上一轮，报告轮单独成组，哨兵不泄漏。

## 5. 协议与前端

- `stop_subagent { delegationId } → { type:"subagent_stop_result", ok }`：路由在急停区（`stop_bg_task` 旁，不进管理串行队列——被悬挂命令堵住等于后台任务停不下来）；handler 在 `handlers/sessions.ts`，已终态幂等 ok。
- 快照 `getDelegationSnapshot` record 增加 `mode`（缺省 attached）。
- 子代理面板（`subagent-tab.tsx`）：detached 徽标「后台」+ running 态停止按钮（`stopSubagent` → 复位 hydrated 强制补拉快照）。这是 detached 任务的常规停止入口，必须与 Stop 语义变化同批交付。
- 子智能体面板视觉对齐主对话（真机反馈改造）：对话区与主 thread 同宽（`max-w-(--thread-max-width)`）+ 主对话同款组间距；派活说明用主对话 user 气泡（`rounded-xl rounded-br-sm`、右对齐）；输入 Composer 抽成独立组件 `agent-panel/subagent-composer.tsx`（不复用主 Composer——它绑死主 thread 的 AUI runtime/model/审批/附件/队列语义），视觉同壳：底部灰带 + 卡片 + 左提示（「发送后将在下一步送达 / 以此会话的上下文继续运行」）+ 右圆形发送键。停止提示用顶部居中单行 message（右下角 notice 会压住面板 Composer）。
- 停止入口的可发现性（真机反馈补）：① 快捷查看「子智能体」列表每行运行中直接出 ▪ 停止按钮（不用先开面板）；② Composer 停止按钮 tooltip 改为「停止当前回复（后台任务不受影响）」；③ 点 Stop 时若仍有 detached 任务在跑，toast 提示「还有 N 个后台任务在运行，去面板停止」。detached 模式随 `data-subagentDelegation` 绑定 chunk 下发，无需打开面板即可计数。
- Inbox：复用现有 `subagent` kind 条目（stopped 已读进历史；failed/completed 待关注）。

## 6. 分期

- **P0（本次）**：Task 后台化 + 投递通道 + 设置 + 停止入口 + 全部护栏。见 §7 验收。
- **已完成（2026-12）**：总开关默认开；同 `groupId` 合批（`subagent/delivery.ts`，300ms 窗口，单条保持原格式）。
- **P1（剩余）**：统一 `tasks/` 台账（`AsyncTaskRecord`，`<sessionsDir>/tasks/<id>.jsonl`）；bash 后台退出与定时任务结果接同一通道；detached/attached 并发拆分；`task_settled` toast 帧；tasks 面板 tab；常驻 agent 的 `agent_sessions_*` 调度面（resident-agent P3）复用本通道。
- **P2**：崩溃恢复（仅声明幂等的任务自动重试）；无人值守审批转投 Inbox `needs_you`；投递状态落盘（tasks JSONL meta）；MCP 长调用异步化（包一层 Task Hub）。

## 7. 测试策略与验收

### 单元（sidecar）

- `test/subagent/background-task.test.ts`：attached/detached 过滤、超时结算（failed+TASK_TIMEOUT、清定时器）、投递触发条件（reportedToParent/stopped/墓碑互斥）、心跳 `[background]` 标记、恢复 prompt 不收敛 detached、快照 mode。
- `test/subagent/background-delivery.test.ts`：入队+kick（以捕获的 queue_update 帧断言，不和派发竞速）、正文超限保头尾、队列满回退、manual 暂停不入队、notify=false/全局 inbox、会话不存在、幂等、reqId 防撞、快照 source 透传。
- `test/subagent/settings.test.ts`：两项设置的默认/规整/落 kv/启动恢复。

### 协议级 e2e（mock 模型真实调用，无额度）

`test/e2e/background-task.e2e.test.ts`，五条链路：

1. **主链路**：父轮 finish 时任务仍 running（真的不等）；报告以 `[[task-report]]` 开一轮且含报告原文；`get_history` 无哨兵气泡、有回执；Inbox 计数含 done。
2. **忙时不插队**：父模型耗时工具期间子代理完成；报告请求发生在父轮请求之后（FIFO）。注意断言要 `waitForRequest`，派发在 finish 后异步发生。
3. **stop_subagent**：急停 → activity stopped；窗口内无报告轮。
4. **超时**：`timeoutMs=3000` → failed；报告含 timeout 说明。
5. **排队报告跨重启**：父轮忙时报告入队 → SIGKILL → 重启后 `get_queue_state`/`queue_pop` 都保留 `source=task` 与哨兵文本。
6. **崩溃恢复**：SIGKILL → 重启 interrupted；无重放；会话可继续。

### 真机 e2e（真实 Electron + 渲染层 + sidecar）

`apps/electron/scripts/e2e-background-task.mjs`（Playwright `_electron`，隔离数据目录 + mock 模型，无额度）：

1. 协议层开启后台任务总开关；
2. 真实 UI 输入 → mock 调 `Task(runInBackground)` → 父轮先结束；
3. 子代理完成 → 报告轮自动续跑（回执可见）；
4. `[[task-report]]` 哨兵不渲染、父轮正文不被收进「本轮过程」、报告轮有独立分隔线；
5. 第二阶段：再派一个后台任务并让父轮保持运行 → 点 Composer 停止 → 出现「还有 1 个后台任务在运行」toast，且任务不被杀、报告仍回投（BG-ACK2）；
6. 截图留存（`KEEP=1` 保留数据目录）。

### 桌面单测

- `messageProjection.test.ts`：`[[task-report]]` 行整体隐藏、两侧 assistant 轮并入同组。
- `threadState.test.ts`：queue_update 的 `source/taskCount` 透传。
- `subagent-runs.test.ts`：快照 mode 水合（老快照缺省不炸）、`stopSubagent` 协议接线 + 强制补拉。

### 真机验收清单

1. 开启设置后发起 10 分钟后台任务 → 父轮立刻结束 → 切别的会话继续聊 → 完成后原会话自动出现报告轮/Inbox；关闭设置后 Task 不再带 `runInBackground` 参数。
2. 回投方式切「只进收件箱」→ 完成只进 Inbox，不开新一轮。
3. 用户 Stop 不杀 detached 任务；面板「后台」徽标行可停止；停止后无报告轮。
4. 手动暂停队列时完成 → 只进 Inbox；Stop 后自动冻结（stopped）→ 恢复后随队列派发。
5. 删除会话 → 名下任务被停，无孤儿 Inbox 行。
6. 刷新应用（线程改绑）后完成的任务，报告仍投到正确会话。
7. sidecar 崩溃重启 → 面板显示「已中断」，可手动 resume，不自动重放。

### 回归基线（2026-12-05）

sidecar 3159 pass / 0 fail（干净全量跑）、build smoke ✓；subagent+e2e 定向 292 pass；pi-protocol 56 ✓；pi-runtime typecheck+7 ✓；electron typecheck+508 ✓；desktop `bun run test`（`--isolate`）**1813 pass / 0 fail**；真机 e2e 通过。注意：全量并行跑时 `test/tools/remote-fs-handlers.test.ts` 偶发 `Malformed OpenSSH private key`（ssh2 `generateKeyPairSync` 在负载下的既有 flake，单跑 3/3 通过），与本功能无关。

## 8. 风险与对策

| 风险 | 对策 |
|---|---|
| Stop 语义变化让人困惑（Stop 不再杀后台任务） | 面板徽标 + 常显停止按钮同批交付；工具描述写明 |
| 报告轮污染目标/标题/草稿 | `internal` 短路 + 哨兵统一过滤，单测钉死 |
| detached 卡在审批直到超时 | ask 档启动提示；超时兜底；P2 审批转投 |
| 会话驻留无上界（detached 期间不可 LRU 驱逐，`enforceResidency` 软上限） | 并发帽兜底；P2 台账移出 `Running` 生命周期 |
| 自动续轮消耗额度 | 总开关默认开但模型按需选择；`notify:false`；全局 inbox 档；同 groupId 合批减少模型轮数 |
| 队列满丢报告 | 回退 Inbox（永不静默丢） |
| 重启重放副作用 | 不自动重放（interrupted + 手动 resume） |

## 9. 参考点位

| 主题 | 位置 |
|---|---|
| 投递通道 | `packages/pi-harness/src/subagent/delivery.ts` |
| 生命周期（mode/超时/墓碑/按会话停止） | `subagent/tools.ts`、`subagent/delegation.ts` |
| 收敛/Stop/internal 短路 | `protocol/prompt-pipeline.ts`（收敛循环、`abortRun`、`msg.internal`） |
| 急停命令 | `protocol/protocol.ts`（`stop_subagent` 急停区）、`protocol/handlers/sessions.ts` |
| 哨兵单源 | `packages/pi-protocol/src/transcript.ts`（`isInternalAgentReport*`） |
| 队列元数据 | `packages/pi-protocol/src/queue.ts`、`sessions/prompt-queue.ts` |
| 设置 | `subagent/settings.ts`、`handlers/preferences.ts`、desktop `lib/pi/subagent-settings.ts` + `components/settings/components/background-tasks-settings.tsx`（独立区块，与并发设置分文件） |
| 面板 | desktop `lib/subagent/subagent-runs.ts`、`components/agent-thread/agent-panel/subagent-tab.tsx`、`prompt-queue-bar.tsx` |
| 线程改绑归属 | `sessions/resolve.ts` `rebindRunThread` + `subagent/activity-store.ts` `rebindDelegationOwner` |
| e2e | `test/e2e/background-task.e2e.test.ts`（模板：`subagent-stall.e2e.test.ts` + `test/e2e/harness.ts`） |

## 10. 审查修正（2026-12-05）

首轮实现后的代码审查发现并修复：

1. **超时竞态**：定时器可能在「已完成、settle 未执行」窗口置位 `stopReason`，把 completed 错判成 failed——settle 只在 `result.status === "aborted"` 时认超时。
2. **重复投递**：`TaskWait` 消费报告与 settle 自动投递并发时，同一报告会被消费两次——`delivery` 在 await 后复核 `reportedToParent`。
3. **resume 覆盖投递状态**：旧一轮异步投递可能把新一轮的 `delivery` 置成 delivered——用 `completedAt` 身份 + await 后复核。
4. **detached 停滞提醒泄漏**：`delegationAlertRequestMessage` 仍遍历全部 running 委派——改为 attached-only；`delegationResumeText` 的「Still running」同改。
5. **急停不清审批**：`stop_subagent` 只 abort，挂在审批 await 里的任务停不下来——handler 按 ownerSession 找 run 并 `clearApprovalsForDelegation`。
6. **队列恢复丢 internal/source**：`thread_snapshot`、`queue_pop`、`adoptRestoredQueue` 三处都补 `source`，前端 `queuePop → queueResend` 据此恢复 `internal`；否则重启后排队中的报告走用户发言路径。
7. **TaskWait 默认等待 detached**：改为默认 attached-only，显式 id 才等后台任务。
8. **重启丢 mode**：活动文件 meta 持久化 `mode/groupId/notify`，回读/快照不再回退成 attached。
9. **停止按钮未处理 rejection**：面板停止失败 catch + toast，不再产生未处理拒绝。
10. **设置页结构**：后台任务从「子智能体并发」卡片拆成独立区块（`background-tasks-settings.tsx`），与页面其他配置区块同构；多行卡片用 `divide-none`（与 question/auto-review 一致），去掉错误的白线分隔。
11. **启动失败会永久 running**：`launchSubagentRun` 同步抛错（构造 Agent 失败）时 record 停在 running、定时器空转——Task execute 捕获后结算 failed（`SUBAGENT_LAUNCH_FAILED`），错误随工具结果返回，不再走投递。
12. **投递前归属再读**：`sessionGet`/动态 import 期间线程可能改绑，入队按 `record.ownerSession` 的最新 `threadId` 投递，不投旧线程键；resume 竞态下旧报告仍 kick（队列项有效）但不覆盖新一轮 `delivery`。
13. **队列行文案**：报告可能是 failed/timeout，队列条改用中性「后台任务已结束」，不再把失败说成「已完成」。
14. **新增 e2e**：排队中的报告跨 SIGKILL 重启后，`get_queue_state`/`queue_pop` 仍保留 `source=task` 与哨兵文本（队列恢复链回归）。
15. **真机 UI 粘连**：真实 Electron e2e 发现父轮回复与报告轮回复粘成一段、随后父轮正文被收进「本轮过程」——改为报告轮边界消息 + 「后台任务已结束」分隔线（见 §4），新增 `apps/electron/scripts/e2e-background-task.mjs` 纳入真机回归。
16. **测试基线纠偏**：desktop 的 28 个失败是跑测试命令漏了 `--isolate`，且 `plugins-refresh.test.ts` 的 workspace-store mock 缺 `getProjectId`（分支 WIP 新增依赖）——用 `bun run test` 并补 mock 后 1814 pass / 0 fail。
17. **停止入口可发现性**（真机反馈）：快捷查看子智能体行内直接加 ▪ 停止；Composer 停止按钮文案明确「后台任务不受影响」；点 Stop 时若有 detached 任务在跑，toast 提示数量与去面板停止。绑定 chunk 携带 `mode`，前端无需打开面板即可计数。
