# Agent Inbox：统一收件箱设计

状态：M0–M2 已实施（2026-11-15）；M3 远程/移动端 UI 与 M4 后续项待续
范围：sidecar 事件投影与协议、桌面主区页面、远程/移动端消费
非目标：工作流引擎、团队共享收件箱、AI 自动分诊、外部工作项写操作

> 一句话：把「需要你处理」和「刚完成、等你查看」的异步结果，从各个会话、面板和
> 管理页里收拢成一个**跨会话、跨端、可执行、可持久化**的收件箱。
>
> 本文的 Inbox 指 **agent 运行时事件收件箱**；外部工作项（GitHub / GitLab /
> Jira / Linear）作为另一类 `kind: "external"` source 接入，由
> `docs/inbox-sources.md` 描述，不混入本地会话事件的生命周期。

---

## 0. 结论（先读）

1. **不新建事实源。** 审批/提问的事实源仍是转录里的 `pending_interaction` 行，
   自动化的仍是 `tasks.json` 的 `runHistory`，子代理的仍是活动文件，目标的仍是
   `goal_state` 行。Inbox 只做**投影 + 用户状态覆盖层**。
2. **用 append-only 事件日志做全局索引。** 新增
   `<sessionsDir>/inbox/events.jsonl`，源侧在状态变化时追加一条 `upsert` / `resolve`；
   `list_inbox` 只读这份日志，不扫全部转录。日志损坏或丢失时，源仍然是权威，
   启动对账可以重建「仍打开」的条目。
3. **v1 只收六类**：审批、提问、目标暂停/受阻/待确认标准、自动化失败/完成、
   子代理终态、后台任务终态。**不收**每一轮完成、每一 token、每一次工具调用；
   队列暂停与检查点审阅放到 v1.1 / v2。收件箱「交给 Agent」创建的会话是例外：
   它明确对应一件收件箱事项，每轮收尾回投一条 `task` 完成条目（见 §7.7）。
4. **所有动作回到既有命令/领域函数。** Inbox 不是新的权限通道：批准仍然走
   `tool_confirm` 的领域函数，回答仍然走 `question_answer`，目标恢复仍然走
   `goal_resume`，自动化重跑仍然走 `automation_run_now`。Inbox 不允许「直接放行」。
5. **先桌面，协议天然支持远程/移动。** 新帧 `inbox_changed` 加入远程广播白名单；
   移动端和网页端复用同一份 `list_inbox` / `inbox_action`，不另做一套状态。
6. **ACP 模式不启用。** 编辑器里的 agent 已有自己的权限 UI，Inbox 投影在
   `isAcpMode()` 下 no-op，避免重复提醒与无谓落盘。

---

## 1. 问题：异步工作散落在五个地方

| 来源 | 现在在哪里 | 用户要发现它，必须 | 断掉之后 |
|---|---|---|---|
| 逐工具审批 / Question | 当前会话的 composer 上方卡片；`pi-interactions` 按 thread 存 | 正好打开那个会话 | 选别的会话就看不到；刷新靠 `list_pending` 回拉 |
| 自动化运行结果 | 「自动化 → 运行记录」页；每任务 `runHistory` ≤25 条 | 主动进自动化页翻 | 成功/失败只是历史行，没有「待处理」概念 |
| 子代理报告 | 父会话里的 `[[subagent-report]]` 注入 + 面板「辅助会话」 | 打开父会话或面板 | 父轮结束后报告可能没人看；没有全局列表 |
| 目标暂停 / 受阻 / 待确认标准 | 当前会话的 goal 常驻条 | 打开那个会话 | 没有跨会话提醒；刷新靠 `get_goal_state` |
| 后台 bash 任务 | 当前会话 header 徽标 / 快速查看浮层 | 打开那个会话 | 任务结束后徽标消失，没有「完成待查看」记录 |

另外还有两个结构性问题：

- 未读状态在 `apps/desktop/lib/pi/pi-unread-sessions.ts` 里用 **localStorage** 存，
  只对当前浏览器/窗口有效，移动端和网页端各算各的；
- `agent-events.ts` 的提示音/webhook 是一次性事件，没有可回看的持久记录。用户
  离开电脑十分钟，回来只能靠记忆判断「刚才有没有东西需要我」。

结果：后台 agent 干完活没人知道；一个后台会话卡在审批，用户可能几小时后才发现；
移动端只能处理当前打开的会话，不能做全局分诊。

---

## 2. 目标与非目标

### 2.1 目标

- **一个入口**：所有「需要你」和「刚完成」的异步结果，在侧栏一个徽标里可见。
- **可执行**：审批批准/拒绝、提问作答、目标恢复、自动化重跑、打开报告/会话，
  尽量在 Inbox 内完成，不必先找到原会话。
- **跨端一致**：桌面、网页远程、移动端看到同一份条目和同一份已读/归档状态。
- **可持久化**：重启、刷新、换端后不丢；源已消失的条目能显示「已失效」而不是报错。
- **安静**：只收阻塞与终态，不做每轮/每步通知；同一件事只产生一条，结算后不重复。
- **可审计**：每条动作有来源、时间、结果；不把完整工具输入/密钥写进日志。

### 2.2 非目标

- 不做任务管理/项目看板；不替代会话列表、自动化页、子代理面板。
- 不做工作流编排（见 `docs/workflow-engine-gap.md`）。
- 不做多用户/团队共享收件箱（见 `docs/agents/bot-team.md` 之后再谈）。
- 不做外部工作项聚合（GitHub / Jira / Linear）；不混入 v1 的 Item 模型。
- 不做 AI 自动分诊/自动摘要（v1 的 summary 是确定性截取，不额外调模型）。
- 不做「全部批准」这类批量授权；审批必须逐条。
- 不把 Inbox 内容自动回灌给模型；它只是人的视图。

---

## 3. 设计原则

1. **源权威**：Inbox 的 `state` 永远从源推导；源说已结算，Inbox 不能还显示 pending。
2. **投影，不是复制**：日志只存展示所需的摘要 + 指针；完整载荷按需从源读取。
3. **可执行优先**：没有动作也没有深链的条目不应存在。
4. **稳定 ID + 幂等 upsert**：同一源事件重复到达不会产生重复条目。
5. **动作不绕过边界**：Inbox 的动作必须复用既有领域函数/命令，权限、沙箱、
   会话归属、并发检查全部照旧。
6. **安静默认**：只有「阻塞」和「终态」进入；中间态（running/queued）不进。
7. **失败不拖垮主流程**：日志写失败只记日志，不影响审批/自动化/子代理本身。
8. **本地优先**：日志与用户状态都在本地 sessions 目录；不上传、不做遥测。

---

## 4. 信息模型

### 4.1 Item 类型（v1）

| kind | 何时产生 | 默认优先级 | 需要动作 | 主要动作 | 事实源 |
|---|---|---|---|---|---|
| `approval` | 逐工具审批挂起（含 MCP 网关审批、plan_exit 确认） | P0 | 是 | 批准 / 拒绝 / 允许并记住 / 打开会话 | `pending_interaction` 行 + `pending-interactions.ts` 台账 |
| `question` | `Question` 工具挂起 | P0 | 是 | 作答 / 取消 / 打开会话 | `pending_interaction` 行 + `question-tools.ts` |
| `goal` | 目标暂停、受阻、等待确认验收标准 | P0 / P1 | 是 | 恢复 / 确认或调整标准 / 打开会话 | `goal_state` 行 + `goal.ts` 内存槽 |
| `automation` | 一次自动化运行成功/失败 | P1（失败）/ P2（成功） | 失败=是，成功=否 | 打开运行会话 / 重跑 / 归档 | `tasks.json` 的 `runHistory` + `runner.ts` |
| `subagent` | 子代理进入终态（completed / failed / truncated / stopped / interrupted） | P1（失败/中断）/ P2（完成） | 失败=是，完成=否 | 打开父会话 / 打开报告 / 续聊（后续）/ 归档 | `subagents/<delegationId>.jsonl` + `delegation.ts` |
| `background_task` | 后台 bash 任务退出 | P1（非零退出）/ P2（成功） | 非零=是，成功=否 | 打开会话 / 归档 | sidecar `bg-tasks.ts` 台账 + 宿主 `bgTasks` 表 |
| `task` | 从收件箱「交给 Agent」创建的会话一轮收尾 | P1（失败）/ P2（完成） | 失败=是，完成=否 | 打开会话 / 归档 | 会话转录 + 首条用户消息里的事项芯片 |
| `external` | GitHub/GitLab/Jira/Linear 外部工作项（GitHub/GitLab 的 PR/MR 另有只读 Summary/Code/Checks 评审面与评论/PR 动作） | P1 / P2 | 由 adapter 决定 | 打开外部链接 / 归档 / 交给 Agent / 评论 / PR 动作 | 主进程 inbox-connectors（轮询 + 按需详情；写操作需用户显式触发） |

v1.1 再加入：

- `queue`：用户 Stop 后队列自动暂停（`pauseReason="stopped"`）或手动暂停；动作为恢复队列。
- `checkpoint`：仅当用户显式开启「审阅本轮改动」或一轮改动达到阈值时产生；动作为查看 diff / 回滚。

**外部工作项预留**：`InboxItem.external = { provider, type?, key?, url?, status?, sourceName? }`；
聚合键是 `external:<provider>:<key>`，行标题是外部事项标题，动作先只有「打开外部链接」。
后续 GitHub/Jira/Linear adapter 只需产出 `buildExternalInboxItem()` 的条目，不改 Item/协议主形状。

**刻意不收**：

- 每一轮正常结束（`agent.turn.completed`）——会话列表已经有未读/运行态，收进来会变成第二个会话列表。
- 自动化 running / queued——每次触发都建条目会淹没真正的失败。
- 子代理 running 的中间活动——面板已经流式展示；Inbox 只收终态。
- 普通工具调用、token 用量、心跳。

### 4.2 状态、结果与优先级

```ts
type InboxState = "open" | "done" | "expired";

type InboxOutcome =
  | "needs_action"   // 阻塞：审批/提问/目标暂停
  | "approved" | "denied" | "answered" | "cancelled"
  | "completed"      // 子代理/目标完成
  | "success"        // 自动化/后台任务成功
  | "failed"
  | "stopped"
  | "interrupted";

type InboxPriority = 0 | 1 | 2 | 3; // P0 阻塞 / P1 需关注 / P2 待查看 / P3 FYI
```

- `state` 是**源侧生命周期**：`open`（还没结算）、`done`（已结算）、`expired`
  （源已消失，无法再打开详情）。
- `requiresAction` 是**展示判据**：`open && kind in {approval, question, goal}`，
  以及失败的自动化/子代理/后台任务。侧栏/托盘徽标用 `counts.unreadAttention`
  （待关注列表里可见的未读，不含已归档/未到期 snooze），标已读即清零；
  需处理项仍留在「待关注」列表里。
- 默认排序（「待关注」）：`requiresAction` 优先 → `priority` 升序 → 未读优先 →
  `updatedAt` 降序（最新活动在前）。历史/归档按 `updatedAt` 降序。`updatedAt`
  在源内容变化时刷新，因此老 issue 的新评论会自然上浮。
- 用户状态（已读/归档/稍后提醒）不进 `state`，单独存，见 §4.4。

### 4.3 InboxItem

```ts
type InboxItem = {
  /** 稳定 ID：`${kind}:${sourceId}`，见 §4.4 */
  id: string;
  kind: InboxItemKind;
  state: InboxState;
  outcome?: InboxOutcome;
  priority: InboxPriority;
  requiresAction: boolean;

  title: string;
  /** 单行摘要，已脱敏、已压缩空白，≤ 240 字符 */
  summary?: string;

  /** 源对象 id：approvalId / questionId / goalId / runId / delegationId / taskId */
  sourceId: string;
  sessionId?: string;
  threadId?: string;
  projectId?: string;

  createdAt: string;   // 源事件发生时间（ISO）
  updatedAt: string;   // 最近一次 upsert/resolve 时间

  /** 允许的动作；服务端按 kind 白名单校验，前端只渲染这里的项 */
  actions: InboxAction[];

  /** 打开时需要的定位信息；不保证所有源都有 */
  deepLink?: {
    sessionId?: string;
    threadId?: string;
    /** 转录 seq（打开会话后跳转/highlight）；审批/提问通常没有 */
    seq?: number;
    /** 审批/提问锚定的工具调用 id */
    anchorToolCallId?: string;
    /** 面板 tab：subagents / artifacts / git ... */
    panel?: string;
  };

  /** kind 专属的最小元数据；禁止放完整工具输入、报告全文、命令输出 */
  meta?: Record<string, unknown>;

  /** 是否有可拉取的详情（inbox_item） */
  hasDetail: boolean;
};
```

**ID 规则**：

| kind | ID | 说明 |
|---|---|---|
| approval / question | `approval:<interactionId>` / `question:<interactionId>` | `interactionId` 已由 `beginInteraction` 保证唯一 |
| goal | `goal:<sessionId|threadId>:<goalId>` | 同一目标多次状态变化只更新一条；换目标 = 新 ID，旧条目 resolve |
| automation | `automation:<taskId>:<runId>` | 每次运行独立；重跑产生新 runId |
| subagent | `subagent:<delegationId>:<completedAtMs>` | 每次终态结算一条；resume 后再次 settle = 新条目，旧报告保留 |
| background_task | `bg:<sessionId|threadId>:<taskId>` | 宿主 taskId 可能复用，带会话键防串 |
| external | `external:<provider>:<key>` | 预留：GitHub/Jira/Linear 等按 provider + 外部键聚合；key 缺失时用 URL/标题 |

`sessionId` 缺失时用 `threadId` 兜底（MCP 审批可能发生在会话落库前）；两者都没有
时用 `thread:<threadId>`，并在对账时按 24h 过期。

`sourceId` 只放源主键；不要用标题/哈希做 ID，标题会变。

### 4.4 用户状态

```ts
type InboxItemUserState = {
  readAt?: string;
  archivedAt?: string;
  /** 到点后重新出现在默认列表；null/缺省 = 不 snooze */
  snoozedUntil?: string;
  pinnedAt?: string;
  /** 墓碑删除：仅已结束条目（历史/已归档）；列表/计数/详情永久隐藏，
   *  源再次 upsert 也不复活 */
  deletedAt?: string;
  /** 归档来自会话归档联动；取消会话归档时只恢复这类条目 */
  archivedBySession?: boolean;
};
```

- 存 `<sessionsDir>/inbox/state.json`，key = item ID，value 如上；原子写（临时文件 + rename）。
- **跨端共享**：不是 localStorage。桌面、网页远程、移动端读写同一份。
- 读/归档/稍后都是幂等操作；重复请求不报错。
- **未结算的阻塞项不允许归档**（`open && requiresAction`）：归档会把审批/提问藏起来，
  用户可能忘记。这类条目只允许「稍后提醒」；`inbox_update` 对归档请求返回
  `INBOX_ACTION_NOT_ALLOWED`。结算后（done/expired）才可归档。
- 归档不删除条目；「已归档」Tab 可恢复。历史/已归档里已结束的条目还可以「删除」
  （`deletedAt` 墓碑）：删除后从所有列表/计数/详情消失，且源再次 upsert 也不会复活；
  墓碑不可撤销，因此只允许删除已结束（非 `open`）条目，仍在等处理的阻塞项必须先结算。
- 删除源（会话/任务）时条目标 `expired`，用户状态保留到保留期结束。
- **会话归档联动**：归档会话时，该会话的收件箱条目一并收起（`archivedBySession`），
  取消归档时自动恢复；用户手动归档过的条目不在此列。未结算的阻塞项
  （审批/提问/目标）不跟着收起——归档会话不能把仍在等用户决定的事项藏没。
  项目归档/恢复、会话交接（handoff）走同一套联动。
- **收件箱里「查看对话」不取消会话归档**：打开归档会话只用于查看内容，
  会话在侧栏保持归档态，不会因为看一眼又冒回列表。
- 上限 5000 条：journal 每追加 N 次或超过 2MB 时按「open 全留 + 终态按时间保留」压缩。
- 已删除条目的墓碑不随投影淘汰（否则源用同一 ID 再次上报会复活），数量等于用户显式删除的条目数。

---

## 5. 采集与存储

### 5.1 为什么不是「每次扫描源」或「新建 SQLite 表」

| 方案 | 问题 |
|---|---|
| A. `list_inbox` 每次扫全部源 | 审批/提问分散在每会话转录里，跨会话找要扫所有 JSONL；目标也要扫 `goal_state` 行；会话一多就是 O(n) 启动卡顿 |
| B. 在 `state.db` 新建 `inbox_items` 表 | 生产库的业务表由宿主（`apps/electron/main/data.ts`，对齐 Rust `data.rs`）持有；新增表要两边同步迁移，成本高，且 Inbox 本质是可重建缓存 |
| C. append-only 文件日志 + 源侧 hook（**采用**） | 写入小、读取 O(items)、无需 DB 迁移；日志丢了源仍可对账；与 transcript / activity / automation 的文件纪律一致 |

### 5.2 目录

```
<sessionsDir>/inbox/
├── events.jsonl       # append-only：upsert / resolve，last-wins
├── events.jsonl.tmp   # 压缩时的临时文件（rename 覆盖）
└── state.json         # 用户状态：read / archived / snoozed / pinned / deleted
```

- 目录权限 0700（与 sessions 一致）。
- `events.jsonl` 单行一条 JSON；写失败只 `logErr`，不抛回调用方。
- `state.json` 原子写；写失败保留内存态，下一次变更重试。

### 5.3 日志行

```ts
type InboxJournalRow =
  | {
      v: 1;
      op: "upsert";
      at: string;
      item: InboxItem;
    }
  | {
      v: 1;
      op: "resolve";
      at: string;
      id: string;
      outcome?: InboxOutcome;
      summary?: string;
    };
```

读取时按行顺序 reduce：`upsert` 覆盖同 ID，`resolve` 把 `state` 改为 `done` 并写
`outcome`。不认识的字段/版本跳过（向前兼容，同转录行纪律）。

**写入顺序**：源先落盘（转录行 / tasks.json / 活动文件 / goal_state 行），再写
Inbox 日志，最后广播。Inbox 写失败不回滚源；源是权威。

**压缩**：文件超过 2MB 或累计 500 次追加时，重写为「每个 ID 的最后状态」，
丢弃 90 天前且已 `done/expired` 的条目；仍在 `open` 的条目永不丢。压缩用临时文件
+ rename，失败保留旧文件。

### 5.4 写入点（实现时按这张表接）

| 源 | 文件 / 函数 | 触发 | 写入 |
|---|---|---|---|
| 审批/提问挂起 | `packages/pi-harness/src/sessions/pending-interactions.ts` `beginInteraction()` | 落 `pending_interaction` 行之后 | `upsert`：`approval` / `question`，P0，`requiresAction=true` |
| 审批/提问结算 | 同文件 `settleInteraction()` | 落 `interaction_resolved` 行之后 | `resolve`：`approved/denied/answered/cancelled` |
| 目标状态 | `packages/pi-harness/src/goal/goal.ts` `commitGoal()` | 落 `goal_state` 行之后、`emitGoalState()` 之前 | 按 §7.2 映射；用 fingerprint 去重，progress 变化不写 |
| 自动化运行 | `packages/pi-harness/src/automation/runner.ts` `runAutomationTask()` | 成功返回 / 抛错 / 超时收尾 | `upsert`：成功 P2，失败 P1；带 runId + sessionId |
| 子代理终态 | `packages/pi-harness/src/subagent/delegation.ts` `settleDelegation()` | `pushActivity(status)` 之后 | `upsert`：按状态 P1/P2；带 report 摘要，不写全文 |
| 后台任务退出 | `packages/pi-harness/src/tools/bg-tasks.ts` `observeBgToolResult()` / `refreshBgTasks()` | `running` 从 true → false | `upsert`：exitCode 0 = P2，非零 = P1 |
| 收件箱任务完成 | `packages/pi-harness/src/inbox/session-task.ts` `recordInboxSessionTaskCompletion()`（`prompt-pipeline.ts` 轮次 finally 调用） | 用户轮收尾（非 internal、无目标）；用户消息含 `:inbox[...]` 芯片 | `upsert`：`task:<sessionId>`，完成 P2 / 失败 P1 / 停止 P2 并置读 |
| 队列暂停（v1.1） | `packages/pi-harness/src/sessions/prompt-queue.ts` `pauseQueue()` / `resumeQueue()` | 暂停位变化 | `upsert` / `resolve` |
| 检查点（v2） | `packages/pi-harness/src/checkpoint/store.ts` 的轮次收尾 | 用户开启审阅 / 阈值命中 | `upsert` |

**门控**：所有写入经 `inbox/store.ts` 的 `upsertInboxItem()`；`initInbox({ enabled: !isAcpMode() })`
在 `index.ts` 初始化时调用。ACP 模式下全部 no-op。

**依赖方向**：`inbox/*` 只依赖 `pi-protocol` 类型与 storage；对账需要读 transcript /
delegation / automation 时用 `await import(...)` 懒加载，禁止反向 import
`protocol/handlers`，避免与 `protocol.ts` 的 handler 注册形成模块环（同
`pending-interactions.ts` 的既有纪律）。

**去重**：

- 审批/提问：`interactionId` 天然唯一；重复 `beginInteraction` 防御性覆盖。
- 目标：`goalInboxFingerprint = goalId|status|acceptance.status|pauseReason|completionSummary`；
  相同指纹不写。重启后首次 `commitGoal` 会写一次，无害。
- 自动化：runId 唯一；重跑是新 runId。
- 子代理：每次终态结算用 `subagent:<delegationId>:<completedAtMs>`，resume 后再次
  settle 是**新条目**；旧条目保持 done，历史报告不会被覆盖，也不会因为用户归档过
  旧条目而让新报告消失。
- 后台任务：`taskId` + `sessionId`；状态未变不写。

### 5.5 启动对账

Inbox 日志是缓存，不是权威。`list_inbox` 第一次调用时（懒加载）：

1. 读取 `events.jsonl`，reduce 出内存 `Map<id, InboxItem>`；
2. 异步执行 `reconcileOpenItems()`，只检查 `state === "open"` 的条目：
   - approval/question：有 `sessionId` 时读 `scanTranscript(sessionId).pending`；
     有 `threadId` 时用 `sessionForThread(threadId)`；已经不在 pending 集合 → `resolve`；
     无会话绑定且超过 24h → `expired`。
   - goal：有 `sessionId` 时 `readGoalState(sessionId)`；`active`/`complete`/无目标 →
     `resolve`；仍是 paused/blocked/proposed → 更新摘要与优先级。
   - automation：读 `automation_list` 的任务，按 runId 找 `runHistory`；状态不符 → 更新；
     找不到且超过 7 天 → `expired`（历史被 25 条上限裁掉）。
   - subagent：`findDelegationRecord(delegationId)`；找不到活动文件且超过 7 天 → `expired`。
   - background_task：宿主 `bgTasks` 表/当前台账查不到且超过 24h → `expired`。
3. 对账完成后发一次 `inbox_changed`（带最新 counts），前端刷新。

对账**不得**把已 `done` 的条目翻回 `open`；只有源明确说仍 pending 且日志里没有
对应 resolve 时，才允许 `open`。

### 5.6 保留

- `open`：直到源结算或对账判 `expired`，不按时间清理。
- `done`：默认保留 30 天；`expired` 保留 7 天。
- 用户归档：保留 90 天，之后随压缩丢弃。
- 日志压缩后目标大小 < 2MB；条目上限 5000。

---

## 6. 协议

新增 `packages/pi-protocol/src/inbox.ts`，并从 `index.ts` 导出。所有请求/应答沿用
现有 NDJSON 命令约定：请求带 `id`，应答 `{ id, type: ... }`；错误走
`{ id, type: "error", errorText, error }`。

### 6.1 命令

| 请求 | 应答 | 说明 |
|---|---|---|
| `{ type: "list_inbox", id, filter?, limit?, cursor? }` | `{ id, type: "inbox", items, counts, sources, nextCursor? }` | 只读日志 + 用户状态；`limit` 默认 50、最大 100；`sources` 是全量来源 facets（筛选菜单用，不受分页/筛选影响）；`filter.source` 支持后端来源过滤 |
| `{ type: "inbox_item", id, itemId }` | `{ id, type: "inbox_item", item, detail, stale? }` | 懒加载详情；`stale=true` 表示源已消失 |
| `{ type: "inbox_action", id, itemId, action, payload? }` | `{ id, type: "inbox_action_done", itemId, action, item, counts }` | 执行动作；按 kind 白名单校验 |
| `{ type: "inbox_update", id, itemIds, patch }` | `{ id, type: "inbox_updated", itemIds, counts }` | 已读/归档/稍后；纯用户状态，不碰源 |
| `{ type: "inbox_update", id, all: true, filter?, patch }` | 同上 | 「全部已读」：按筛选条件跨分页更新，不受 100 条 id 上限限制；已处于目标状态的条目跳过。旧 sidecar 不认 `all` 时退化为处理请求里附带的 `itemIds` |

`filter`：

```ts
type InboxFilter = {
  tab?: "action" | "done" | "archived" | "all" | "attention" | "history";
  kinds?: InboxItemKind[];
  source?: string;         // 本地来源或外部 provider
  sessionId?: string;
  sessionIds?: string[];   // 项目下会话集合：无 projectId 的条目按会话兜底
  projectId?: string;
  noProject?: boolean;     // 只看无项目条目（projectId 优先）
  excludeSessionIds?: string[]; // 「无项目」时排除已知归属项目的会话
  time?: "today" | "7d" | "30d"; // 按 updatedAt（最近活动）过滤
  status?: "open" | "closed";
  team?: string;           // external.sourceName
  externalKind?: "issue" | "pr";
  query?: string;          // 标题/摘要/来源名，服务端子串匹配
  includeSnoozed?: boolean;
};
```

`counts`：

```ts
type InboxCounts = {
  needsAction: number;     // requiresAction && !archived && 不在 snooze
  unread: number;          // !readAt && !archived（含 snooze，兼容旧口径）
  attention: number;       // (requiresAction || !readAt) && !archived && 不在 snooze
  unreadAttention: number; // !readAt && !archived && 不在 snooze（侧栏/托盘徽标）
  history: number;         // readAt && !requiresAction && !archived && 不在 snooze
  open: number;            // state === "open"
  done: number;            // state === "done"（不含仍在待处理的失败项）或 "expired"
  archived: number;        // archivedAt 存在
};
```

**Tab 语义**（服务端过滤，不是前端再筛）：

| tab | 条件 | 排序 |
|---|---|---|
| `action` | `requiresAction === true && !archivedAt && !snoozed`（含失败的 done 条目） | `requiresAction` 优先、`priority` 升序、未读优先、`updatedAt` 降序 |
| `done` | `state !== "open" && requiresAction === false && !archivedAt && !snoozed` | `updatedAt` 降序 |
| `attention` | `!archivedAt && !snoozed && (requiresAction || !readAt)`（桌面「待关注」） | `requiresAction` 优先、`priority` 升序、未读优先、`updatedAt` 降序 |
| `history` | `!archivedAt && !snoozed && !requiresAction && readAt`（已读、已结束） | `updatedAt` 降序 |
| `archived` | `archivedAt` 存在（桌面「已归档」，可恢复/删除） | `updatedAt` 降序 |
| `all` | 全部（默认也排除 snoozed；`includeSnoozed=true` 才显示） | `updatedAt` 降序 |

桌面端用 `attention` / `history` / `archived` 三个 Tab 直接取服务端分页：归档条目
从历史和待关注里移出，「加载更多」只在当前 Tab 的集合内推进。旧 sidecar 不识别
这些值时按未过滤处理，前端仍会客户端兜底过滤（渐进降级）。

游标是 base64 的 `${createdAt}|${id}`，服务端只按 `createdAt` 过滤，不依赖索引。

### 6.2 推送

```ts
{ type: "inbox_changed",
  reason: "upsert" | "resolve" | "read" | "archive" | "expire" | "snooze",
  itemId?: string, counts: InboxCounts,
  /** 外部条目 upsert 时附带，供提示音判断来源静音/Issue-PR 分类 */
  itemType?: string, sourceName?: string }
```

- 无 `id` 的自发帧，与 `sessions_changed` / `automation_run_done` 同族。
- 服务端节流 100ms：同一窗口内多次变化合并成一条，`counts` 始终是最新值。
- 前端收到后：立即更新侧栏徽标（用 `counts`），防抖 200ms 重拉当前 Tab 列表。
- `apps/electron/main/remote.ts` 的 `BROADCAST_TYPES` 加入 `inbox_changed`，网页/移动端
  才能收到。
- `REMOTE_DENIED_TYPES` **不加入** `list_inbox` / `inbox_item` / `inbox_update` /
  `inbox_action`：远程端必须能审批/作答；动作本身仍走既有权限闸。
- **但 `inbox_action` 不能成为远程绕过通道**：它把多个动作收进一个命令，远程网关
  必须按 `action` 做二次校验。v1 明确：`retry` 对应桌面专属的
  `automation_run_now`，远程调用直接回 `REMOTE_DENIED`；`approve/deny/answer/
  resume/archive/mark_read` 允许。未来新增动作时，在 `remote.ts` 维护
  `INBOX_REMOTE_DENIED_ACTIONS` 并加测试，不能默认放行。

### 6.3 详情

```ts
type InboxDetail =
  | { kind: "approval"; interaction: PendingInteraction }
  | { kind: "question"; interaction: PendingInteraction }
  | { kind: "goal"; goal: GoalState }
  | {
      kind: "automation";
      task: { id: string; name?: string };
      run: { id: string; status: string; createdAt: string; message?: string };
      sessionId?: string;
    }
  | {
      kind: "subagent";
      record: {
        delegationId: string;
        agentName: string;
        status: SubagentRunStatus;
        startedAt: number;
        completedAt?: number;
        turns: number;
        toolCalls: number;
        canResume: boolean;
      };
      report?: string; // 已截断（boundedReport）
    }
  | {
      kind: "background_task";
      task: { taskId: number; command: string; source: string; startedAt: number; exitCode: number | null };
    };
```

详情**按需**从源读取，不存日志。审批/提问的完整 `input` 来自转录的
`pending_interaction` 行；即使是已结算条目，也按 `interactionId` 读原始行做历史
审阅（需要 `transcript.ts` 暴露一个按 id 查行的 helper）；子代理报告来自活动文件；
自动化来自 `automation_list`；目标来自 `goal_state` 行。读不到时返回
`stale=true`，前端展示「来源已不存在」并只保留归档动作。

### 6.4 动作映射

| kind | action | 底层调用 | 说明 |
|---|---|---|---|
| `approval` | `approve` / `deny` | 既有逐工具审批领域函数（从 `handlers/interactive.ts` 抽出的 `applyToolConfirm()`；MCP 走 `resolveMcpApproval()`） | `payload`: `{ approved, remember?, reason? }`；`remember` 只对 `canRemember` 的条目开放 |
| `question` | `answer` / `cancel` | `resolveQuestionAnswer()` / `cancelQuestionAnswer()` | `payload`: `{ answers?, cancelled? }` |
| `goal` | `resume` | `resume(run)` + `kickGoalLoop` | 只对 paused/blocked |
| `automation` | `retry` | `automationRunNowPayload({ taskId })` | 旧条目保持 done；新运行结算后产生新条目 |
| `subagent` | `open` | 前端打开父会话 + 子代理面板 | 无服务端动作 |
| `background_task` | `open` | 前端打开会话 | 无服务端动作 |
| 任意 | `open` | 前端 `requestOpenSession(sessionId, { seq })` | 无服务端动作 |
| 任意 | `archive` / `unarchive` / `mark_read` / `mark_unread` / `snooze` | `inbox_update` | 只改用户状态 |
| 已结束（非 open） | `delete` | `updateInboxState({ deleted: true })` | 墓碑删除，不可撤销；列表/计数永久隐藏，源再次 upsert 不复活 |

**关键约束**：`inbox_action` 不得直接调用协议 handler（那会以同一个 `id` 再发一条
既有应答帧，前端 `piRequest` 会收到两条）。应把审批 handler 里的结算逻辑抽成
领域函数，由 `handlers/interactive.ts` 和 `handlers/inbox.ts` 共用；其他动作同理。
动作完成后：

1. 领域函数结算源（转录行 / 目标状态 / runHistory）；
2. 源的 hook 写 Inbox `resolve`；
3. `inbox_action` 返回最新的 `item` + `counts`；
4. 服务端广播 `inbox_changed`（其他端刷新）。

### 6.5 错误语义

| code | 场景 | 前端行为 |
|---|---|---|
| `INBOX_ITEM_NOT_FOUND` | itemId 不在日志/已压缩 | 从列表移除，提示已失效 |
| `INBOX_ITEM_STALE` | 源已消失（审批已结算、会话删除） | 标 `expired`，只留归档 |
| `INBOX_ACTION_NOT_ALLOWED` | 该 kind 不支持该 action，或动作不在 `item.actions` | 禁用按钮并刷新 |
| `INBOX_ALREADY_RESOLVED` | 另一端先结算 | 刷新条目，不报红屏 |
| `INBOX_ACTION_IN_PROGRESS` | 同一 item 同一动作正在执行（双击/双端） | 忽略本次，等待前一次结果 |
| `INBOX_ITEM_STALE` | 源对象已不存在（审批已结算、目标已清除） | 标 expired，只留归档 |
| `INBOX_SESSION_BUSY` | 目标会话在跑，不能 resume | 提示稍后重试 |
| `INBOX_FORBIDDEN` | 远程端越权/会话不匹配 | 通用错误文案 |

写操作幂等：`inbox_update` 重复执行成功；`inbox_action` 对已结算条目返回
`INBOX_ALREADY_RESOLVED` + 当前 item，让 UI 收敛而不是留在旧状态。

---

## 7. 来源适配细节

### 7.1 审批 / 提问

- `beginInteraction(threadId, interaction)` 在落 `pending_interaction` 行之后调用
  `upsertInboxItem()`。注意注释里提到的窗口：MCP 审批可能发生在会话落库前，此时
  `sessionId` 为空；条目不因此丢失，`threadId` 仍然可用于深链和结算，24h 无会话则
  对账判 `expired`。
- `title`：
  - approval：`需要批准：<toolName>`；`summary` 取 `note`，否则取输入的安全预览
    （`command` 首行 / `file_path` / JSON 截断），≤240 字符；
  - question：`Agent 提问`；`summary` 取首个问题标题，附 `共 N 个问题`。
- `meta` 只放 `{ approvalId/toolCallId/toolName/canRemember }` 或
  `{ questionId, count }`，不放完整 `input`。
- `deepLink`：`{ threadId, sessionId?, anchorToolCallId }`。前端打开会话后，挂起卡
  本来就会渲染；`anchorToolCallId` 用于可选滚动定位。
- 结算（包括 `tool_confirm` / `question_answer` 的陈旧条目兜底路径）一律
  `resolve`；`outcome` 取 `approved/denied/answered/cancelled`。
- 会话删除时 `dropSessionInteractions()` 调 `expireInboxItemsForSession()`，
  避免留下永远打不开的审批。
- 详情：`inbox_item` 直接返回 `PendingInteraction`；前端把现有的审批/提问卡抽成
  受控展示组件（见 §8.3），避免维护两套卡片。

### 7.2 Goal

`commitGoal()` 是目标的唯一变更出口，在这里按状态映射：

| Goal 状态 / 验收状态 | Inbox |
|---|---|
| `active` + `acceptance.status="proposed"` | `open`，P0，`requiresAction=true`，标题「待确认验收标准」，摘要目标原文 |
| `paused`（time budget / turn limit / no progress / sidecar restarted） | `open`，P1，`requiresAction=true`，摘要 `pauseReason` |
| `paused`（user left goal mode / user takeover） | `open`，P2，`requiresAction=true`（优先级低，但仍在待处理 Tab），摘要说明是用户主动离开 |
| `blocked` | `open`，P0，`requiresAction=true`，摘要 `pauseReason` |
| `complete` | `done`，P2，`outcome=completed`，摘要 `completionSummary`；保留 completionAudit 供详情 |
| `active`（普通续跑） | `resolve` 可能存在的旧条目 |
| 清空目标（`goal_clear`） | `resolve` |
| 换新目标 | 旧 goalId 的条目 `resolve`；新 goalId 新建 |

`meta` 放 `{ goalId, status, acceptanceStatus }`，不放 progress 全量。`deepLink`
带 `sessionId/threadId`，打开后 goal 常驻条会显示同一状态。动作只做 `resume`
（v1）；确认/驳回/调整标准仍引导用户打开会话（避免两处 UI 语义漂移），v1.1 再把
`goal_confirm_criteria` 等接进来。

**不要为 `acceptanceMode="auto"` 的 `proposed` 建条目**：自动模式会在同一轮里立刻
确认，条目只会产生一次闪烁的「待确认标准」；`commitGoal` 里判断
`goal.acceptanceMode === "manual"` 才写 proposal 条目。自动确认后如果目标被暂停，
仍按 paused 条目处理。

### 7.3 Automation

- 在 `runAutomationTask()` 的成功返回处和失败/超时收尾处调用
  `recordAutomationInbox(task, run, outcome)`；不要依赖调度器进程的 hook——生产
  环境的调度器是独立进程（`kova-automation`），sidecar 才是实际执行 turn 的一侧。
- 成功：`done`，P2，`outcome=success`，摘要 `任务名 · 用时/状态`；`deepLink.sessionId`
  用 `getAutomationRunSession(run.historyEntryId)`。
- 失败：`done`，P1，`outcome=failed`，摘要错误文本（≤240 字符）；`requiresAction=true`，
  动作为 `retry` / `open`。
- **用户主动 Stop/取消**（`run aborted by stop request` 等）：`done`，P2，
  `outcome=stopped`，`requiresAction=false`，动作为 `open/mark_read/archive`；
  直接置已读进历史，不留在待关注。旧日志在加载时做一次同款迁移。
- **暂停/删除自动化任务**：该任务仍 `requiresAction` 的失败项自动 resolve 进历史；
  删除运行记录时对应 Inbox 条目**物理移除**（journal 落 `remove` 行），不留 expired 幽灵。
- 超时：按失败处理，摘要「运行超时」。
- 调度器侧取消/未启动（sidecar 崩、锁冲突）：runHistory 可能是 error，但没有真实
  sessionId；条目仍可创建，`deepLink` 只带 taskId，详情提示「未产生会话」。
- `meta`：`{ taskId, runId, ok }`，错误文本只放 `summary`，不放完整日志。
- 详情：从 `automation_list` 按 taskId/runId 读 `runHistory`；找不到则 `stale`。
- 重跑：`automation_run_now` 只接受 taskId；不允许从 Inbox 改任务定义。

### 7.4 Subagent

- `settleDelegation()` 在 `pushActivity(status)` 之后调用 `upsertInboxItem()`：
  - `completed` → `done`，P2，`requiresAction=false`；
  - `failed` / `truncated` / `interrupted` → `done`，P1，`requiresAction=true`；
  - `stopped` → `done`，P2，`requiresAction=false`（用户主动停的）。
- 条目 ID 用 `subagent:<delegationId>:<completedAtMs>`：resume 后再次 settle 会
  产生新条目；旧条目保留，用户归档旧报告不会遮住新报告。
- `title`：`子代理完成：<agentName>`（失败时 `子代理失败：...`）。
- `summary`：`report` 的安全截取（≤240 字符，压空白）；`meta` 放
  `{ delegationId, agentName, status, turns, toolCalls }`。
- `deepLink`：父会话 `record.ownerSession.sessionId` + `threadId`，`panel="subagents"`。
- `reportedToParent` 只表示报告是否注入过**模型上下文**，不能当用户已读；Inbox 的
  已读只看 `readAt`。
- 详情：`getDelegationSnapshot(delegationId)`；报告正文已在快照里（`boundedReport`）。
- v1.1 再接 `send_subagent_message` 做「继续聊」；v1 只打开面板。

### 7.5 Background task

- `observeBgToolResult()` 在 `task_output` / `task_stop` 看到 `running` 从 true 变
  false 时，以及 `refreshBgTasks()` 探测到退出时，调用 `upsertInboxItem()`。
- `title`：`后台命令完成` / `后台命令失败`；`summary` 取命令首行（≤240 字符，脱敏）。
- `meta`：`{ taskId, exitCode, source }`；`deepLink` 带 `sessionId/threadId`。
- 宿主的后台任务表可能跨重启保留；sidecar 台账是内存态。对账时查不到且超过 24h
  标 `expired`。v1 不做「停止运行中的后台任务」动作（那需要宿主工具通道，放到
  v1.1）。
- 详情只给命令/退出码；输出尾巴仍然通过打开会话/快速查看看，避免把大输出塞进
  Inbox 日志。

### 7.6 Queue / Checkpoint（v1.1 / v2）

- Queue：`pauseQueue()` 写 `open` P1，摘要「有 N 条排队消息因停止而暂停」；
  `resumeQueue()` / `queue_clear` 写 `resolve`。动作为 `resume`。
- Checkpoint：默认不写入。用户打开「审阅本轮改动」开关，或一轮 `write/edit` 文件数
  达到阈值时，才写一条 P2 审阅项；动作为打开 diff / 回滚。避免每轮都产生噪音。

### 7.7 收件箱任务（交给 Agent 完成回投）

- 触发：收件箱外部事项经「交给 Agent」创建的新会话，其用户消息里保留
  `:inbox[标题]{name=inbox:<encItemId>}` 事项芯片。`prompt-pipeline.ts` 在每轮
  用户对话 finally 里（非 internal、会话无目标）调用
  `inbox/session-task.ts` 的 `recordInboxSessionTaskCompletion()`。
- 关联：本轮提示文本 → 进程内缓存（按 sessionId/threadId）→ 转录历史用户消息
  依次解析芯片；关联不落盘，重启后从转录找回。
- 条目：`id = task:<sessionId>`，同会话后续轮更新同一条目（不产生重复行）；
  `title`=`任务完成/失败/已停止：<事项标题>`，`summary` 取最终 assistant 回复
  （失败取错误、停止为固定文案）；`meta` 记 `{ inboxItemId, ok, startedAt,
  finishedAt, turnId }`；`deepLink` 带 `sessionId/threadId`。
- 状态：完成 `done/completed` P2；失败 `done/failed` P1 `requiresAction=true`；
  用户停止 `done/stopped` P2 并 `markRead` 直接进历史。详情 `kind="task"` 按需读
  转录最后一条 assistant 文本（≤4000 字符），日志里只留摘要。
- 不重复：internal 轮（后台报告/目标续跑/automation）不参与；会话存在目标时由
  goal 条目覆盖进度与终态，不再写 task 条目；删除会话导致的中止
  （`stopReason="session_delete"`）不为已删除会话补条目；会话准备段/收尾段
  逃逸异常由 `runPromptTurn` 兜底回投 failed 条目。
- 芯片健壮性：桌面构建芯片时清洗 label 中的 `[`/`]`/换行（避免标题如
  `[Bug] xxx` 让整枚芯片不可匹配），解析端惰性匹配兼容旧版未清洗芯片。
- 测试：协议级 `packages/pi-harness/test/e2e/inbox-task.e2e.test.ts`（含
  `source=null` 桌面桥载荷、删除会话不误投）；真机 UI
  `apps/electron/scripts/e2e-inbox-task.mjs`（`bun run --filter kova-electron-main
  e2e:inbox-task`，外部事项 → 交给 Agent → 回投 → 详情 → 打开会话）。

---

## 8. UI

### 8.1 侧栏入口

- `apps/desktop/components/agent-thread/clone-thread-shell.tsx` 的 `menuItems` 增加：

  ```ts
  { id: "inbox", label: t("chat.sidebar.inbox"), icon: InboxIcon }
  ```

  位置放在「自动化」之上；它是比自动化更常用的分诊入口。
- 徽标：用 `counts.unreadAttention`（待关注列表里可见的未读，排除已归档和未到期
  snooze）显示数字（上限 99+），与托盘/Dock 同口径。不要用颜色作为唯一信号：
  数字 + `aria-label`（`收件箱，3 项未读`）。列表为空但还有 snooze 未读时，
  空态里提示「还有 N 条未读在稍后提醒中」。
- `apps/desktop/components/agent-thread/base.tsx`：
  - `activeMenu === "inbox"` 渲染 `<InboxView />`；
  - 加入「全幅管理页时退出面板全屏」的列表（与 automation/usage/files/remote 同组）；
  - 点任意会话行时清空 `activeMenu` 的行为沿用现有 shell 委托。
- 首屏种子：`ensureInboxLoaded()` 在 Base 挂载时调用一次（与 `ensureAutomationsLoaded`
  同款），只拉 counts，不拉全量列表。

- 跨重启对账：第一次 `list_inbox` 前做一次源对账——审批/提问读转录 pending、
  目标读 `goal_state` 行；源已消失的 open 条目转 `expired`，正常推进/完成的
  目标项 resolve。每个 sidecar 进程只跑一次。

### 8.2 页面结构（按任务聚合）

```
┌ 收件箱 ────────────────────────────────────────────────────────────┐
│  处理当下你需要关注的请求、结果与消息                     ⌕   ↻     │
│                                                                    │
│  待关注    历史                                     全部已读      │
│                                                                    │
│  ▢  任务 · 支付重构                          有更新  ⌄  查看任务   │
│  ┌────────────────────────────────────────────────────────────┐    │
│  │ 11月15日 10:00 · 子代理报告                         查看报告│    │
│  │ 发现 3 处越权写入风险，已按文件列出证据。                   │    │
│  └────────────────────────────────────────────────────────────┘    │
│  ▢  自动化 · 每周发布检查                    有更新  ⌄  查看任务   │
└────────────────────────────────────────────────────────────────────┘
```

- 版式：与插件市场/自动化页一致——`max-w-7xl` + `px-8 pt-8` 居中，不使用右侧
  常驻详情面板（详情放 Dialog）。
- 顶部：标题「收件箱」+ 副标题 + 搜索/刷新图标；搜索输入框从图标原位横向
  展开/收起（spring 动画），不另起一行。
- 筛选：右上角滑杆按钮打开二级菜单——每个条件进入独立子菜单（稍后提醒、项目、
  任务类型、状态、时间、团队/仓库、Issue/PR 类型），子菜单入口右侧显示当前值；
  项目/团队子菜单带搜索框，项目多也能快速定位。所有条件直接下发服务端
  `list_inbox`，分页与「加载更多」在筛选后的集合内推进；底部「重置筛选」，
  不再额外显示已生效筛选胶囊。
- Tab：「待关注 / 历史 / 已归档」，文字下划线表示选中。桌面端用服务端
  `tab=attention` / `tab=history` / `tab=archived` 分页（列表只含当前 Tab，
  加载更多不会把历史/归档条目混进待关注；旧 sidecar 不认这些值时退回全量 +
  客户端过滤）。
  - 待关注 = `requiresAction || !readAt`（含审批/提问/目标暂停，以及未读的完成结果）。
  - 历史 = 已读、已结束（不含归档）。
  - 已归档 = 用户归档或随会话归档的条目，可在这里恢复。
- 行 = **任务**，不是事件：
  - 会话事件按 `sessionId/threadId` 聚合；
  - 自动化按 `meta.taskId` 聚合（同一任务多轮运行一行）；
  - 外部工作项按 `external.provider + external.key` 聚合。
  - 行首：类型（任务/自动化/子代理/后台任务/GitHub/Jira...）+ 任务标题 + 「有更新」。
  - 行尾：「查看任务」（有 sessionId 时打开会话）；外部项在展开卡片里「打开」
    外部链接。
- 展开：显示该任务下的更新卡片（时间、类型、摘要），每条按类型给动作：
  批准/拒绝、回答、继续目标、重跑、查看报告、打开外部链接。
- 复杂详情（Question 作答、子代理报告、审批参数、自动化运行记录）放 Dialog，
  复用 `InboxDetailPanel`；不再占页面右栏。
- 分页：「加载更多」按钮；不做无限滚动。
- 空态：`暂时没有需要关注的事项`；搜索无结果 `没有匹配的条目`。

### 8.3 交互与复用

- **审批**：展开行内直接批准/拒绝；「允许并记住」和拒绝理由仍在 Dialog 详情里。
- **提问**：行内「回答」打开 Dialog，复用 `AskUserQuestions`。
- **目标**：行内「继续目标」；验收标准编辑仍引导打开会话。
- **自动化**：失败行内「重跑」；用户 Stop 的运行直接进历史、不显示重跑；成功只展示结果。
- **子代理**：行内「查看报告」打开 Dialog；报告是数据，不自动回灌模型。
- **后台任务**：展示命令/退出码，打开会话看输出。
- **外部工作项**：行内「打开」走 `openExternal(url)`；后续 adapter 可增加 sync/comment
  动作，但当前协议只保留 `open/mark_read/archive`。
- 所有详情都显示来源；已结束条目可归档，**未结算阻塞条目不可归档**。
- **历史 Tab 只读**：保留「查看任务/查看报告/打开外部链接」导航，不渲染批准/
  拒绝/回答/继续/重跑等写入动作。
- 展开不自动已读（列表渲染本身不清未读）；点击聚合行、阅读窗「打开会话」或从系统
  通知打开条目时，把组内未读一起标已读——组内较早事件没有单独入口，只标最新一条
  会让圆点永远清不掉。已归档 Tab 里未读就归档的条目同样在查看后清圆点；
  `requiresAction` 的条目即使已读仍留在待关注，不会把等你决定的事藏掉。

### 8.4 状态

- 加载：骨架行（3–5 条），不阻塞侧栏。
- 错误：顶部条「收件箱加载失败」+ 重试；保留上次缓存列表。
- 离线/远程断线：显示「连接断开，恢复后自动刷新」；不把条目清空。
- 条目失效：详情顶部黄色提示「来源已不存在」，只保留归档/删除。
- 并发结算：动作返回 `INBOX_ALREADY_RESOLVED` 时，静默刷新并提示「已在别处处理」。

### 8.5 键盘与无障碍

- `j` / `k` 上下移动，`Enter` 打开详情，`Esc` 关闭详情。
- `a` 批准、`d` 拒绝（仅在当前条目是 approval 且焦点在列表时生效）；`e` 归档；
  `r` 标记已读；`/` 聚焦搜索。
- 所有图标按钮有 `aria-label`；徽标变化用 `aria-live="polite"` 播报。
- 焦点进入详情后限制在详情内；关闭后回到原行。
- 颜色不是唯一状态信号：图标 + 文案 + 数字。

### 8.6 移动端 / 远程

- 移动端（Expo）新增「收件箱」Tab/入口，复用同一套协议；列表行与详情可以简化，
  但审批/提问必须能作答。
- 网页远程端在侧栏显示同一入口；它本来就有 `piRequest` 与 `wire-bus`，不需要新通道。
- 推送：v1 只做侧栏徽标与现有系统通知（审批/提问），不新增推送类型；v1.1 再评估
  「完成类」推送与免打扰时段。

---

## 9. 通知与未读

- **不重复通知**：审批/提问的提示音/webhook 已由 `agent-events.ts` 的
  `agent.approval.pending` / `agent.question.pending` 发出；Inbox 不新增同义事件。
- **徽标语义**：数字 = `unreadAttention`（待关注列表可见的未读，侧栏与托盘同一口径）。
  打开 Inbox 页面**不清零**；只有逐条已读/归档或「全部已读」才清。
- **自动已读**（客户端规则）：当 `inbox_changed` 到达且条目的 `sessionId` 等于当前
  前台会话、页面可见时，终端类条目（automation/subagent/bg_task）可自动
  `mark_read`；阻塞类不自动已读。这样用户刚看着会话跑完，不会在 Inbox 里再看到
  一个未读。跨端读状态共享，桌面看过即移动端也读过——这是预期行为。
- **稍后提醒**：v1.1 加 `snooze`（1 小时 / 明天 / 下周），到点重新出现在「待处理」，
  但仍受 `requiresAction` 约束。
- **免打扰**：复用现有设置页的提示音/webhook 开关；Inbox 不另造一套通知偏好。

---

## 10. 安全与隐私

- **摘要脱敏**：`safePreview()` 统一处理**所有** title/summary/detail 文本（命令、
  工具输入、目标原文、报告、错误、后台任务命令）：
  - 压空白、去控制字符、截断 240 字符；
  - 打码 `sk-...`、`Bearer ...`、`*_KEY=`、`*_TOKEN=`、长 base64（>80 字符）；
  - 不写完整 `input`、完整报告、完整命令输出；详情需要原文时从源按需读，并沿用
    线程内已有的脱敏/权限面。
- **详情按需读源**：`inbox_item` 从转录/活动文件读完整内容；权限与线程内查看一致。
- **动作授权**：`inbox_action` 按 `itemId` 找到源，校验 `kind` 与允许动作；再调用
  领域函数，后者继续做会话归属、审批档、沙箱、并发检查。Inbox 不是绕过通道。
- **跨会话**：条目带 `sessionId/threadId`，动作必须与源一致；禁止用 itemId 猜
  另一个会话的审批。
- **远程**：`inbox_action` 允许远程调用（移动端要能审批）；但拒绝桌面专属管理命令
  的名单不变；`inbox_item` 不返回超出线程查看范围的内容。
- **不可信内容**：子代理报告、自动化错误、命令输出都是数据；Inbox 只展示，不自动
  执行、不回灌给模型。
- **审计**：`logAt("event", "inbox_action ...")` 记录 itemId/kind/action/结果，
  不记录内容；日志走现有脱敏链路。
- **文件权限**：`inbox/` 目录 0700；`state.json` 不含正文，只有时间戳。

---

## 11. 性能与可靠性

- `list_inbox` 从内存 `Map` 读，O(返回条数)；500 条 p95 < 50ms。
- 启动不阻塞：`initInbox()` 只注册开关；首次 `list_inbox` 懒加载日志。
- 写入：`appendFileSync` 一行，失败只记日志；不 await 磁盘刷新（与 pending row 同纪律）。
- 压缩：异步 idle 执行；压缩期间新写入进内存队列，完成后追加，避免丢行。
- `inbox_changed` 节流 100ms；前端列表重拉防抖 200ms。
- 并发：单 sidecar 写；远程多客户端只读日志 + 写 state.json（sidecar 串行处理命令，
  `inbox_update` 在 mgmtQueue 里天然串行）。
- 崩溃：日志最后一行可能撕裂 → 读取时跳过非法 JSON；源仍是权威，对账修复。
- 多窗口：桌面多窗口共用同一 sidecar；`inbox_changed` 广播到所有窗口，状态一致。

---

## 12. 实施计划

### M0：协议 + 日志 + 审批/提问（最小闭环）

| 文件 | 改动 |
|---|---|
| 新增 `packages/pi-protocol/src/inbox.ts` | Item/State/Outcome/Filter/Action/Counts/请求应答 schema |
| 修改 `packages/pi-protocol/src/index.ts` | 导出 |
| 新增 `packages/pi-harness/src/inbox/store.ts` | 日志读写、内存 reduce、用户状态、压缩、`upsertInboxItem` / `resolveInboxItem` / `expireInboxItemsForSession` |
| 新增 `packages/pi-harness/src/inbox/summary.ts` | `safePreview`、各 kind 的标题/摘要构造 |
| 新增 `packages/pi-harness/src/inbox/index.ts` | `initInbox({enabled})`、`listInbox`、`getInboxDetail`、`applyInboxAction`、`updateInboxState` |
| 新增 `packages/pi-harness/src/protocol/handlers/inbox.ts` | 四个命令 |
| 修改 `packages/pi-harness/src/protocol/protocol.ts` | 注册 handler；协议头补命令说明 |
| 修改 `packages/pi-harness/src/sessions/pending-interactions.ts` | `beginInteraction` / `settleInteraction` 挂钩 |
| 修改 `packages/pi-harness/src/sessions/transcript.ts` | 增加 `findInteractionRow(sessionId, interactionId)`：按 id 读原始 `pending_interaction` 行（已结算也可读） |
| 修改 `packages/pi-harness/src/protocol/handlers/interactive.ts` | 抽出 `applyToolConfirm()` 领域函数，供 inbox 复用 |
| 修改 `packages/pi-harness/src/index.ts` | `initInbox({ enabled: !acpMode })` |
| 新增 `packages/pi-harness/test/inbox/store.test.ts` | reduce/幂等/压缩/状态合并 |
| 修改 `packages/pi-harness/test/protocol/protocol.test.ts` | list/action/update 协议用例 |

验收：审批/提问挂起后 `list_inbox` 能看到；从 Inbox 批准/作答后原卡片与条目同时结算；
重启后仍未结算的条目还在；ACP 模式无日志写入。

### M1：桌面 MVP

| 文件 | 改动 |
|---|---|
| 新增 `apps/desktop/lib/inbox/inbox-store.ts` | 模块级快照 + `useSyncExternalStore`；`refreshInbox` / `ensureInboxLoaded` / `applyInboxUpdate` / `applyInboxCounts` |
| 新增 `apps/desktop/lib/inbox/inbox-actions.ts` | `piRequest({type:"inbox_action"})`、读/归档/稍后；错误归一 |
| 新增 `apps/desktop/components/inbox/inbox-view.tsx` | 页面壳、Tab、筛选、搜索、批量 |
| 新增 `apps/desktop/components/inbox/inbox-row.tsx` | 行、快捷动作、未读/优先级 |
| 新增 `apps/desktop/components/inbox/inbox-detail.tsx` | 按 kind 渲染详情；审批/提问复用受控卡片 |
| 新增 `apps/desktop/components/inbox/inbox-empty.tsx` | 三种空态 |
| 修改 `apps/desktop/components/agent-thread/clone-thread-shell.tsx` | 侧栏入口 + 徽标 |
| 修改 `apps/desktop/components/agent-thread/base.tsx` | `activeMenu="inbox"` 渲染；全幅页退出面板全屏；首屏种子 |
| 修改 `apps/desktop/lib/i18n/locales/zh/chat.ts` / `en/chat.ts` | `sidebar.inbox` 等键 |
| 新增 `apps/desktop/lib/i18n/locales/zh/inbox.ts` / `en/inbox.ts` | 页面文案；在 `zh.ts` / `en.ts` 聚合 |
| 新增 `apps/desktop/lib/inbox/*.test.ts` | store 合并、动作错误、筛选/排序纯函数 |

验收：侧栏徽标实时变化；待处理列表可批准/拒绝/作答；打开会话定位；已读/归档跨刷新。

### M2：目标 / 自动化 / 子代理 / 后台任务

| 文件 | 改动 |
|---|---|
| 修改 `packages/pi-harness/src/goal/goal.ts` | `commitGoal` 挂钩 + fingerprint 去重 |
| 修改 `packages/pi-harness/src/automation/runner.ts` | 成功/失败/超时写 Inbox |
| 修改 `packages/pi-harness/src/subagent/delegation.ts` | `settleDelegation` 写 Inbox |
| 修改 `packages/pi-harness/src/tools/bg-tasks.ts` | 退出转换写 Inbox |
| 修改 `packages/pi-harness/src/inbox/*` | 对应 summary/detail/action |
| 修改桌面 Inbox 组件 | 详情渲染、类型筛选、分组 |
| 新增 `packages/pi-harness/test/inbox/sources.test.ts` | 四类源的映射矩阵 |

验收：四类终态都能出现；失败项可重跑；目标恢复后条目消失；子代理报告可打开；
后台任务退出可见。

### M3：跨端与体感

| 文件 | 改动 |
|---|---|
| 修改 `apps/electron/main/remote.ts` | `BROADCAST_TYPES` 加 `inbox_changed` |
| 修改 `apps/desktop/lib/pi/wire-bus.ts` 消费方 | 订阅 `inbox_changed`（不需要改 bus 本体） |
| 修改 `apps/desktop/components/agent-thread/*` | 快捷键、自动已读、通知点击深链 |
| 修改 `docs/remote-access.md` | 说明收件箱在远程端的可用性 |

验收：桌面批准后网页端徽标同步消失；移动端能处理审批/提问；断线重连后状态一致。

### M4：后续（不在本次实施）

- `queue` 暂停项、`checkpoint` 审阅项。
- snooze / 免打扰 / 完成类推送。
- AI 分诊：按项目/类型排序、自动摘要（需用户显式开启，且不把摘要写回模型）。
- 团队收件箱（Bot Team / 多人会话）。
- 外部工作项（GitHub/Jira/Linear）作为独立 Tab。

---

## 13. 测试计划

### 13.1 单元

- `store.ts`：upsert 幂等、resolve 顺序、last-wins、非法行跳过、压缩保留 open、
  用户状态合并、5000 条淘汰。
- `summary.ts`：脱敏（sk-/Bearer/KEY=/base64）、空白压缩、240 字符截断、各 kind 标题。
- `inbox-actions.ts`：允许动作白名单、already-resolved、stale、session mismatch。
- 前端纯函数：tab/kind/query 过滤、排序、计数（needsAction/unread/unreadAttention/history/archived）。

### 13.2 Sidecar 协议集成

| 场景 | 期望 |
|---|---|
| 审批挂起 → `list_inbox` | 一条 P0 approval，`requiresAction=true`，counts.needsAction=1 |
| 从 Inbox 批准 | 转录 `interaction_resolved` 行；原卡片消失；条目 done/approved；counts 归零 |
| 从线程内批准 | `inbox_changed` 推到 Inbox；条目不重复 |
| 另一个会话的审批 | 不打开该会话也能看到并批准 |
| 审批后重启 | 已结算条目不复活；未结算条目仍在 |
| 源已消失（删会话） | 条目 expired；详情 stale；不报红屏 |
| 自动化失败 | P1 failed；`retry` 后新 run 产生新条目 |
| 子代理完成 | P2 completed；报告摘要 ≤240；详情全文来自活动文件 |
| 目标暂停 | P1/P0；`resume` 后条目 resolve |
| 后台任务退出 | 非零退出 P1；0 退出 P2 |
| ACP 模式 | `inbox/` 不写；命令不出现 |

### 13.3 桌面组件 / E2E

- `apps/desktop` 组件测试：空态、加载、错误、筛选、键盘、动作回调。
- CDP e2e（参考 `apps/electron/scripts/e2e-chat.mjs`）：启动 sidecar → 触发审批 →
  Inbox 徽标出现 → 点击批准 → 原会话继续 → 条目消失。
- 远程 e2e（参考 `e2e-remote.mjs`）：桌面挂起审批 → 网页端看到 → 网页批准 →
  桌面条目消失。
- 性能：500 条日志 `list_inbox` < 50ms；100 次 upsert 不阻塞 turn（手动计时/日志）。

### 13.4 验收标准

1. 后台会话的审批/提问在 200ms 内出现在 Inbox（含徽标）。
2. 从 Inbox 结算后，源会话的挂起卡、Inbox 条目、侧栏计数三处一致。
3. 重启桌面后，未结算条目与已读/归档状态保留。
4. 桌面与网页端看到同一份条目；一端归档，另一端同步消失。
5. 同一件事只产生一条；重复事件不增加计数。
6. 日志写失败不影响审批/自动化/子代理主流程。
7. ACP 模式不产生 Inbox 文件，也不影响编辑器权限 UI。

---

## 14. 开放问题

1. **「已完成」的噪音**：自动化成功是否默认进「已完成」？建议进，但默认筛选只看
   P0/P1；用户可在类型筛选里关掉。若实际使用中觉得吵，再改成默认只收失败。
2. **目标完成是否算「待查看」**：建议 P2 展示一次，读后归档；不放进「待处理」。
3. **审批批量**：不做。批量批准会破坏「逐条点名」的授权语义。
4. **snooze 的默认时长**：1 小时 / 明天 9 点 / 下周一，三档；是否记忆上次选择待定。
5. **是否把「普通轮次完成」做成可选**：默认不做；如果用户强烈需要，可作为
   「关注此会话」的订阅，而不是全局收件箱。
6. **后台任务输出尾巴**：v1 不做；需要时通过 `task_output` 拉取并限制 8KB。
7. **多用户/团队**：等 Bot Team / 房间模型落地后再设计共享收件箱，避免现在把
   `userId` 塞进 item 造成半成品多租户。
8. **SQLite 迁移**：如果日志超过 10k 条或需要复杂查询，再评估把索引迁到宿主表；
   v1 保持文件。

---

## 15. 附录：现有代码地图

| 关注点 | 文件 |
|---|---|
| 挂起交互台账 / 转录行 | `packages/pi-harness/src/sessions/pending-interactions.ts`、`sessions/transcript.ts` |
| 审批/提问结算 | `packages/pi-harness/src/protocol/handlers/interactive.ts`、`agent/modes.ts`、`mcp/mcp-tools.ts`、`tools/question-tools.ts` |
| 挂起交互协议 | `packages/pi-protocol/src/interactions.ts` |
| 目标状态 / 唯一出口 | `packages/pi-harness/src/goal/goal.ts`、`goal/goal-state.ts` |
| 自动化调度 / 运行 | `packages/pi-harness/src/automation/runtime.ts`、`automation/runner.ts`、`packages/automation-core/src/types.ts` |
| 子代理 | `packages/pi-harness/src/subagent/delegation.ts`、`subagent/activity-store.ts` |
| 后台任务 | `packages/pi-harness/src/tools/bg-tasks.ts` |
| 队列 | `packages/pi-harness/src/sessions/prompt-queue.ts` |
| 协议注册 / 流 | `packages/pi-harness/src/protocol/protocol.ts`、`protocol/stream.ts`、`protocol/thread-events.ts` |
| 远程广播白名单 | `apps/electron/main/remote.ts` |
| 桌面交互 store | `apps/desktop/lib/pi/pi-interactions.ts`、`pi-unread-sessions.ts` |
| Inbox 前端镜像 / 聚合 / 筛选 | `apps/desktop/lib/inbox/inbox-store.ts`、`inbox-groups.ts`、`inbox-filters.ts` |
| Inbox 页面 / 任务行 / 详情 | `apps/desktop/components/inbox/inbox-view.tsx`、`inbox-task-row.tsx`、`inbox-detail.tsx` |
| 外部工作项预留 | `packages/pi-harness/src/inbox/items.ts` 的 `buildExternalInboxItem()` |
| 桌面事件总线 | `apps/desktop/lib/pi/agent-events.ts`、`wire-bus.ts` |
| 侧栏菜单 / 主区 | `apps/desktop/components/agent-thread/clone-thread-shell.tsx`、`base.tsx` |
| 会话打开总线 | `apps/desktop/lib/pi/open-session.ts`、`pi-thread-navigate.ts` |
| 设计规范 | `DESIGN.md`（界面 token / 构图 / 无障碍） |

---

## 16. 实施记录（2026-11-15）

已落地（M0–M2）：

- `packages/pi-protocol/src/inbox.ts`：Item/State/Outcome/Filter/Action/Counts、四个请求应答、`inbox_changed` 帧。
- `packages/pi-harness/src/inbox/`：`store.ts`（journal + state + 压缩 + 广播）、`items.ts`（六类源构造器）、`summary.ts`（脱敏/截断）、`index.ts`（列表/详情/动作）。
- 协议 handler：`list_inbox` / `inbox_item` / `inbox_action` / `inbox_update`，已注册到 `protocol.ts`。
- 事件源：审批/提问（含重启回放）、目标 `commitGoal` / `restoreGoal`、自动化成功/失败、
  **用户 Stop 的运行按 stopped 直接进历史**、子代理终态（stopped 同样进历史）、
  后台任务退出（task_stop 进历史）。
- 桌面：侧栏「收件箱」+ 徽标；页面按任务聚合（会话/自动化任务/外部事项），
  「待关注 / 历史」两个 Tab；来源/时间/发起人二级筛选（来源数据驱动，外部
  provider 自动出现）；行内展开更新与动作，复杂详情走 Dialog；搜索框从图标
  原位横向展开；历史 Tab 只读；i18n zh/en。
- 远程：`inbox_changed` 加入 `apps/electron/main/remote.ts` 广播白名单；`inbox_action` 的 `retry` 按 `automation_run_now` 远程拒绝规则拦截；WS/桌面通道均支持订阅。
- 第三轮加固：`list_inbox` 返回全量来源 facets 并支持 `filter.source` 后端过滤；
  删除运行记录时 Inbox 条目物理移除；第一次 `list_inbox` 前做跨重启源对账
  （审批/提问/目标）；任务行拆分展开热区与「查看任务」按钮，修复 ARIA 嵌套。

已预留：

- `kind="external"` + `external.provider/type/key/url/status/sourceName`；聚合键
  `external:<provider>:<key>`，行标题为外部事项标题，动作先只有 `open/mark_read/archive`。
- `buildExternalInboxItem()` 构造器；GitHub/Jira/Linear adapter 后续只需产出该形状，
  不改 Item/协议/页面主结构。

尚未落地：

- 自动化/子代理/后台任务的历史条目不做跨重启回扫（只依赖源侧 hook 与删除清理）。
- 外部工作项的实际采集器/凭据/同步（GitHub/Jira/Linear adapter）。
- 移动端收件箱页面、完成类推送/免打扰、snooze UI、队列/检查点条目、AI 分诊。
- `inbox_action` 的 goal 验收标准确认/驳回动作（v1 只做 `resume`，标准编辑仍引导打开会话）。

验证：

- `bun run --filter pi-agent-sidecar typecheck`、`bun run --filter desktop typecheck`、`bun run --filter kova-electron-main test`、`bun run test:desktop`、`bun run test:protocol`、`bun run test:runtime` 全绿。
- `bun run --filter pi-agent-sidecar test:isolated`：181 个测试文件 0 失败。
- `bun run build:sidecar`、`bun run build:renderer`、`bun run build:main` 通过。
- 真实 Electron 冒烟：侧栏徽标、空态、列表、详情、stale 提示均正常。
