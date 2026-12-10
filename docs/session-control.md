# 跨会话调度（Session Control）

状态：Phase 1 + Phase 2 已实现（2026-12）。参考成熟 Agent 项目的通用会话控制实践，
不绑定任何具体产品。

## 是什么

让主会话的模型可以**创建/驱动另一个独立会话**：新会话有自己的历史、标题、
权限和侧栏位置，可以后台运行、稍后继续，也能被列出、读取、分叉、改名和归档。
它不是子代理：`Task` 的结果回到当前 turn，`session_*` 操作的是一个持久的独立对话。

## 工具面

| 工具 | 参数 | 行为 |
|---|---|---|
| `session_list` | `query?`, `archived?`, `limit?` | 列出同项目/同工作目录的普通会话 |
| `session_read` | `sessionId`, `limit?`, `afterSeq?` | 读可见 user/assistant 文本，返回 `seq` |
| `session_create` | `prompt`, `retryOf?` | 创建独立会话并提交首条输入，立即返回 `sessionId + requestId` |
| `session_send` | `sessionId`, `prompt`, `retryOf?` | 向已有会话提交输入；忙时进入该线程 FIFO |
| `session_wait` | `operations[{sessionId,requestId}]`, `mode`, `timeoutMs?` | 等待操作结束或需要处理；0 = 立即快照 |
| `session_interrupt` | `sessionId`, `requestId` | 只停止指定操作对应的执行，保留历史 |
| `session_fork` | `sessionId`, `upToSeq?`, `retryOf?` | 从稳定消息边界复制出新会话，不自动发 prompt；源会话仍在跑时拒绝 |
| `session_rename` | `sessionId`, `title`, `retryOf?` | 改标题 |
| `session_archive` | `sessionId`, `archived`, `retryOf?` | 归档/恢复，不停止执行 |

状态：`accepted | queued | running | completed | failed | interrupted | needs_attention | unknown`。
`session_wait` 的 `status="completed"` 只表示等待条件满足；单个 operation 仍可能是
`needs_attention`，模型必须如实转告用户，不能代答。

## 架构

```text
主会话模型
  └─ session_* 工具（packages/pi-harness/src/tools/session-tools.ts）
      └─ SessionControlService（sessions/session-control.ts）
          ├─ 操作登记 / 幂等回执 / 深度表
          ├─ 同项目/同 cwd 访问校验
          └─ SessionControlBridge（prompt-pipeline 注入）
              ├─ createControlledSession → resolveSession + applyMode("agent")
              ├─ resolveExistingSession → findRunBySession / resolveSession
              ├─ dispatchPrompt
              └─ abortRun
```

- 不新建第二套会话存储或执行队列；创建、派发、中止都走既有运行时。
- `resolve.ts` 构建工具表，`prompt-pipeline.ts` 依赖 `resolve.ts`；bridge 是叶子
  模块，打断模块环，桥缺席时工具不注册（fail closed）。
- 侧栏列表走 `sessions_changed`，运行态走 `thread_event`，审批走现有会话卡与 Inbox。

## 安全与边界

- 工具只在 **agent / goal** 模式注册（`run.subagentTools`）；plan/ask 没有。
- 子会话 `controlDepth=1`，不再注册 `session_*`，禁止套娃。
- 只在本地、交互式、非 IM / 非 ACP / 非 automation / 非 UHP 会话注册；远程 SSH
  会话不注册。
- 访问目标必须是同项目（`projectId` 相同）或同 `persistedCwd` 的普通会话；
  `side_chat`、远程会话、已删除会话拒绝。无项目/无 cwd 时只允许访问本主会话
  创建的操作目标。
- `session_send` / `session_wait` / `session_interrupt` / `session_archive` 拒绝
  指向自身；读取/分叉/改名允许自身（分叉当前对话是合法用法）。
- 新会话固定 `agent` 模式，不继承父会话的 yolo/审批档位；模型不能指定
  cwd/projectId/model，默认继承父会话当前模型。
- 每个父会话最多 4 个在途 session 操作；操作登记与回执保留 512 条 / 1 小时。
- 写类工具进入 `APPROVAL_REQUIRED_TOOLS`；`session_interrupt` 是安全阀，不要审批。
- 父会话不能替子会话批准工具；子会话审批仍走它自己的卡片和 Inbox。

## 幂等

- 工具层 `requestId = retryOf ?? toolCallId`；所有写结果返回 `requestId`。
- 重试时把回执里的 `requestId` 放进 `retryOf`，返回首次结果，不重复建会话/发消息。
- `retryOf` 在本进程找不到回执时明确拒绝，避免盲目新建第二个会话。
- 派发在回合收尾才 settle；若 settle 时仍无 outcome（队列满被拒、排队项被取消），
  操作记为 `failed`，`session_wait` 不会停在 `accepted` 一直等到超时。

## 子会话的可见性（标题 / 标识 / 来源提示）

派发创建的子会话有三处可见标识，全部由数据事实驱动、不进模型上下文：

1. **标题**：创建时立刻用用户 prompt 的首段（剥指令芯片、压空白、截 60 字）写进
   索引行 title；不写任何语言前缀（持久化标题必须跟用户语言走）。该值等于智能
   标题的 fallback 口径，所以首轮结束后 AI 标题照常替换它。
2. **归属**：索引行 `kind = "delegated"`、`parent_session = 发起方 sessionId`
   （与 fork 的溯源区分：fork 不带 kind）。`list_sessions` 投影出
   `spawnedBySessionId`，侧栏行首据此显示 ↳ 徽标（tooltip 文案走 i18n）。
3. **来源提示**：thread 快照 metadata 带 `spawnedBySessionId`，会话内首条用户
   气泡上方渲染「由会话 X 派发 · 完成后结果会回到该会话」+「查看来源会话」
   （与「已并入当前回复」提示同位置；点击跳回发起方）。提示只在 UI 渲染，
   不写转录、不进模型上下文，刷新/重启后由快照重建。

i18n：徽标与提示文案在 `chat.threadList.delegatedBadge`、
`chat.composer.delegatedFrom`、`chat.composer.delegatedViewSource`（zh/en 同键）。
侧栏镜像在 `piSessionSpawnedByMap`（`pi-thread-adapter.ts`），随 list_sessions 快照刷新。

## 完成通知与自动回投

子会话结果有两条回到父会话的通道，按「父会话是否在等」择一，不会重复：

1. **wait 在观察**：`session_wait` 直接返回快照（completed/failed/interrupted/
   needs_attention + finalText），父模型在同一轮拿到结果。观察计数 > 0 期间
   不投递。
2. **没有 wait（或 wait 超时/取消后才完成）**：终态结算 300ms 后，把结果合成
   一条 `[[subagent-report]]` 内部消息投进父会话队列并 kick 开一轮（内部注入、
   UI 隐藏，与后台子代理报告同一哨兵与纪律）。成功的报告带最后一段 assistant
   文本；失败/中断的报告带 `status` 与 `Reason:`，父模型能判断重试还是向用户
   报告，不会静默丢掉失败。父会话忙时报告会在队列条等待派发：队列项带
   `source=session-report`，行内只显示「派发会话 `<短 id>` · 已完成/失败/已中断」
   摘要与「立即发送/删除」操作，不显示给模型看的哨兵正文。

边界（全部按「不制造意外」处理）：

| 情况 | 行为 |
|---|---|
| 父会话已通过 wait 拿到终态 | 标记 consumed；若回投已排队但未开跑，撤回该队列项 |
| 父会话手动暂停队列 | 不投递；结果仍可 `session_read` 读 |
| 父会话已归档或删除 | 不投递，不替归档会话开后台轮 |
| 父会话显式 `session_interrupt` | 不回投（调用方已知情） |
| 子会话 `needs_attention`（等审批/提问） | 不是终态，不投递；由 wait/侧栏/Inbox 呈现 |
| 回投入队失败（队列满） | 静默跳过；结果仍可 `session_read` |
| 同一操作重复结算 | `reportScheduled`/`delivered` 双重防重 |

侧栏运行态（`thread_event`）不依赖以上任一通道，始终实时。

## 验证

### sidecar 级（脚本化模型）

```bash
cd apps/sidecar/pi-agent
bun test test/sessions/session-control.test.ts
bun run e2e-behavior/session-control.ts   # 或 bun run test:session-control
```

用脚本化 provider 驱动真实 agent 循环：父会话 `session_create` → 子会话返回
确定性结果 → 父会话 `session_wait`；同时断言 `sessions_changed` / `thread_event`
广播、子会话 transcript、`controlDepth=1` 无会话工具，以及 read/fork/rename/archive。

### UI 级（mock OpenAI + 真实 Electron + 真实 DOM）

```bash
bun run --filter kova-electron-main e2e:session-control
```

脚本自己起一个本地 OpenAI 兼容 mock 服务（确定性返回 `session_create` /
`session_wait` / 子会话结果 / 标题），种子独立数据目录的 provider 与默认模型，
拉起真实 Electron + 源码 sidecar，然后用 Playwright 驱动真实 DOM：

1. 发送 prompt → 出现审批卡，摘要为「新会话：…」（不是裸 JSON）；点「批准」
2. 展开两层折叠组，看到「新建会话」「等待会话」工具行与「已完成」
3. 子会话进侧栏（标题由标题请求生成），行首带 ↳ 派发徽标
4. 点子会话工具行的「打开」→ 主区切到子会话，顶部出现「由会话 X 派发 …」提示，
   正文含子会话 prompt 与结果 `42`
5. 父会话最终回复 `parent done`

隔离细节：专用 next dev 端口（3107，绝不复用 3000，避免测到别的工作区的渲染层）；
预置 `changelog.seenVersion.v1` 关闭「本次更新内容」弹窗（它的 overlay 会拦截点击）；
种子 `update.lastCheckAt.stable` 跳过启动自动更新检查。

## 非目标

- 不跨项目、不让模型指定 cwd/projectId/model。
- 不支持嵌套派发（depth=1），不支持 ACP/IM/automation/UHP/远程 SSH 会话。
- 操作登记只在 sidecar 进程内；重启后旧 `requestId` 返回 `unknown`，可用
  `session_read` 查看子会话历史。
- 不新增 Inbox 完成通知；子会话完成只在父会话和侧栏体现。
- 同一 cwd 并发编辑沿用现有 checkpoint 的 `shared` 降级逻辑，不新增文件锁。
