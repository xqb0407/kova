# Agent Teams（并行开发团队）

状态：实现中（2026-12-19，V1）。
范围：`packages/pi-protocol`、`packages/pi-harness`、`apps/desktop`、`apps/electron`（仅广播白名单）。
前置阅读：`docs/agents/subagent-conversation.md`（委派/resume）、`docs/agents/background-tasks.md`（回投通道）、`docs/git-worktrees.md`（受管 worktree）、`docs/agents/bot-team.md`（另一套 Bot 群聊协作，别混）。

---

## 0. 结论（先读）

1. **一个 teammate = 一个完整会话 + 一个受管 worktree**。不是 subagent：teammate 要有独立历史、独立审批、独立 Git/diff 与可点开的会话页。
2. 复用 Kova 已有两条链：
   - **建会话/派发/等待/中止**：`sessions/session-control.ts`（`session_create/send/wait/interrupt` 同一套）；
   - **完成回投**：`session-report` 内部消息（空闲自动续轮、忙则排队、暂停只留历史）。
   团队层只补：团队资产、worktree 绑定、任务板、验收/合并与 UI。
3. **队长显式派单**：V1 不做 worker 自动认领。队长拆任务 → `delegate` 一次创建任务并 spawn 成员；成员只做自己的任务。
4. **验收是显式步骤**：汇总报告 + diff → `accept`（在成员分支上提交）→ `merge`（逐支合入队长当前分支，冲突立即中止，绝不自动解决）→ 队长在合并后跑项目检查并做最终汇总。
5. **并行度有硬上限**：同时最多 4 个 teammate（沿用 session-control 每父会话上限），团队总成员上限 6；超出直接报错，不排队。
6. **只在桌面宿主可用**：worktree 由 Electron 主进程的受管注册表创建/校验；standalone/ACP 没有宿主时 `team` 工具拒绝并给出可读原因。

非目标（V1）：
- 不做 worker 空闲自动认领、peer-to-peer 消息、共享黑板外的群聊；
- 不做自动解决冲突、自动 PR、自动删除 worktree（验收后可留给用户/Git 面板或既有 worktree 自动清理）；
- 不做非 Git 工作区的「伪隔离」——没有 Git 就直接拒绝，不用共享目录冒充隔离。

---

## 1. 为什么不是 subagent

| 维度 | subagent（Task 委派） | teammate（本方案） |
| --- | --- | --- |
| 身份 | 父会话下的一次委派 | 独立会话（侧栏可见，带「派发」徽标） |
| 工作目录 | 继承父会话 cwd | 独立受管 worktree（分支 `kova/...`） |
| Git/diff | 无独立视图 | 原生 Git 面板/工作树快速查看可用 |
| 审批 | 接回父会话审批链 | 自己的会话审批；队长不能代答 |
| 历史 | 委派活动存档（上限 100 条/约 2MB） | 完整会话 JSONL，可随时打开 |
| 适合 | 一次性的探索/修复/审查 | 多文件、长时间、互不干扰的并行实现 |

结论：并行改代码 + 统一验收，用完整会话才成立；subagent 继续承担「轮内/后台一次性任务」。

---

## 2. 架构

```
队长会话 (leader)
  ├─ team 工具 ──> 团队资产 <sessionsDir>/teams/<teamId>/team.json
  │      └─ spawnTeammate ──> session-control ──> bridge.createTeammateSession
  │                                                    ├─ host worktree_session_prepare（注册表/信任/分支）
  │                                                    └─ resolveSession（kind=delegated, controlDepth=1）
  ├─ 派发首轮 prompt ──> teammate 会话（独立 worktree、独立 Agent 循环）
  ├─ 完成 ──> session-report 内部消息回到队长（或 team_wait 直接消费）
  ├─ accept ──> 在 teammate worktree 里 git add/commit（只动成员分支）
  └─ merge ──> 逐支合入队长当前分支；冲突 -> git merge --abort + 冲突清单
```

关键边界：
- 团队层不新造执行引擎、不持有第二份队列；所有会话操作走 `session-control`。
- 团队层不直接拼 worktree 路径：必须经宿主注册表（否则 fs/git/沙箱信任链不认）。
- teammate 的 `controlDepth=1`：拿不到 `Task`/`session_*`/`team` 工具，避免无限套娃与越权调度。

---

## 3. 数据模型与存储

```
<sessionsDir>/teams/<teamId>/team.json
```

`PI_TEAMS_DIR` 可覆盖根目录（测试用）；缺省跟随会话根，因此 `KOVA_DATA_DIR` / standalone dataDir 隔离自动生效。

```jsonc
{
  "version": 1,
  "teamId": "team-auth-refactor-a1b2c3",
  "goal": "用户原话/队长摘要",
  "status": "active",                  // active | paused | completed | abandoned
  "leadSessionId": "…",
  "projectId": "…",                    // 必有：worktree 需要项目信任面
  "repoRoot": "/path/to/repo",
  "base": "HEAD",                      // 创建时的基线
  "createdAt": "ISO", "updatedAt": "ISO",
  "members": [{
    "name": "api",                     // ASCII slug（文件名/分支名来源）
    "sessionId": "…", "threadId": "…",
    "requestId": "…",                  // 最近一次派发/续聊的 session-control 操作
    "taskId": "1",
    "status": "running",               // starting|running|needs_attention|idle|paused|completed|failed|stopped|interrupted
    "worktreeId": "…", "worktreePath": "/…/worktrees/…",
    "branch": "kova/team-auth-refactor-api",
    "baseCommit": "abc…",
    "startedAt": "ISO", "completedAt": "ISO?",
    "report": "终态报告（截断）", "error": "失败原因?",
    "diff": { "files": 3, "added": 120, "removed": 8, "paths": ["…"] },
    "acceptedAt": "ISO?", "commit": "sha?", "mergedAt": "ISO?"
  }],
  "tasks": [{
    "id": "1", "subject": "…", "description": "…",
    "owner": "api",
    "status": "in_progress",           // pending|in_progress|completed
    "result": "完成摘要?",
    "createdAt": "ISO", "updatedAt": "ISO"
  }],
  "merge": {
    "status": "idle",                  // idle|merging|merged|conflict|failed
    "targetBranch": "main",
    "merged": [{ "member": "api", "branch": "…", "commit": "sha" }],
    "conflicts": ["src/a.ts"],
    "updatedAt": "ISO"
  },
  "warnings": ["主工作区有未提交改动…"]
}
```

写入纪律：同目录 tmp + `fsync` + `rename` 原子写；模块内按 teamId 串行；`updatedAt` 由 store 统一刷新。单进程 sidecar，无需文件锁。

---

## 4. 生命周期

### 4.1 delegate（一键拆活）

```
team { action:"delegate", goal, tasks:[{subject, description?}], base? }
  ├─ 校验：agent 模式、controlDepth=0、有 projectId、仓库是 Git、无进行中团队
  ├─ createTeam（repoRoot=父 cwd 的 git toplevel）
  ├─ 对每个 task:
  │    ├─ addTask
  │    ├─ allocate member 名（agent1..N，或显式 ASCII name）
  │    ├─ spawnTeammate(worktree requestId = team:<id>:<name>:<n>)
  │    │    ├─ host prepare worktree（默认从 HEAD，不复制未提交改动）
  │    │    ├─ resolveSession(cwd=worktree, kind=delegated, controlDepth=1)
  │    │    ├─ host commit worktree 绑定
  │    │    └─ dispatch 首轮任务书 + registerOperation
  │    └─ addMember（sessionId/requestId/worktree/branch）
  └─ 返回成员清单（名字、会话 id、分支、状态）
```

约束：一次最多 4 个 task；团队总成员最多 6；同一会话只允许一个 active 团队。主工作区不干净时在 `warnings` 里提示「worktree 基于 HEAD，不含未提交改动」，但不阻断（除非用户显式 `includeUncommitted:true`）。

### 4.2 teammate 任务书

首轮用户消息（自包含，teammate 看不到队长历史）包含：
- 团队 id/目标、成员名、任务 #id/标题/详情；
- worktree 路径、分支、基线；
- 只改本 worktree、不切分支/不 commit/不 merge、完成后按「摘要/改动文件/验证命令与结果/风险」报告。

### 4.3 运行期

- `team pause`：中止仍在跑的成员轮次（会话历史保留），成员记 `paused`、团队记 `paused`；任务**不打回 pending**。
- `team resume`：团队回到 active，并给所有未完成成员发“从断点继续”的指令（恢复任务 owner、重新登记 requestId）；`team retry <member>` 单独重试失败/停止/暂停成员。
- `team status`：读团队资产 + 实时会话态（running/needs_attention/idle/unknown），不消费报告。
- `team wait`：等成员当前 `requestId` 的 session-control 终态（completed/failed/interrupted/needs_attention），返回每个成员的最终正文；超时不是失败，成员继续跑。
- `team message`：普通消息排队；`urgent:true` 走 `steer`（并入当前轮，不产生可等待操作）。
- `team stop`：abort 该成员当前轮；任务回到 pending 由队长重新指派/续聊。

成员完成时 `session-report` 内部消息回到队长：队长空闲则自动续一轮；忙则排队；队列手动暂停时只留历史。`team_wait` 已消费的操作不再重复回投。

### 4.4 accept（验收 + 提交）

```
team { action:"accept", member? }
  ├─ 成员必须已终态且当前不在跑
  ├─ 在成员 worktree: git status -> add -A -> commit -m "team(<id>): <task>"
  ├─ 无改动：accepted，无 commit，merge 时跳过
  ├─ diff --numstat <baseCommit> HEAD -> 文件数/增删行/路径
  └─ 写回 member.acceptedAt/commit/diff，task.result=报告摘要
```

只提交到成员自己的分支，不碰主工作区。Git 身份缺失时用 `Kova Team <team@kova.local>` 兜底，避免验收卡在环境配置。

### 4.5 merge（统一收口）

```
team { action:"merge", members?, dryRun? }
  ├─ 目标 = 队长 run.cwd；必须是 Git 仓库且工作区干净、非 detached HEAD
  ├─ 逐支 git merge --no-ff --no-edit <branch>
  │    ├─ 成功：记录 merged commit
  │    └─ 冲突：git diff --name-only --diff-filter=U -> git merge --abort -> 停
  └─ 写回 team.merge（merged/conflict/failed + targetBranch + conflicts）
```

冲突**绝不自动解决**；已合并的前序成员保留，结果里明确列出。`dryRun:true` 只做前置校验与成员清单，不执行合并。

### 4.6 summary / done

- `summary`：确定性汇总（目标、成员状态、任务板、每个成员的报告/分支/diff/验收/合并、冲突），报告正文有截断预算。队长据此向用户做最终说明。
- `done`：停止仍在跑的成员，`status=completed`，保留全部资产与 worktree 供用户检查；不删除目录、不删分支。清理交给既有 worktree 设置页/自动清理。

---

## 5. 团队模式与工具面

### 5.1 团队模式（SessionMode = "team"）

`/team` 是**模式切换**（与 /ask、/plan、/goal 同级的能力档），不是面板开关：

- 队长被限制为**纯编排**：工具表结构性收窄到只读检查子集（read/glob/grep/WebFetch/WebSearch/Question/kb/see_image/skill）+ `team` 工具；write/edit/bash/Task 组/session_* 全部缺席，且 `modeBeforeToolCall` 有第二道闸（轮中切档前的旧 schema 兜底）；
- 系统提示词换 `TEAM_MODE_PROMPT`（编排纪律：拆活→wait→review→accept→merge→done，冲突停手交给用户，needs_attention 不代答），静态核心用问答档同款子集（剔 Task 纪律段）；
- 切入时清掉切换前的写授权（同 ask/plan）；`team_done` 收尾后**自动退回 agent 档**（恢复完整工具面）；
- 桌面入口：`/team` 命令、composer「+」菜单模式组、模式胶囊——切档即自动打开团队面板 tab；
- agent 档也能用 team 工具（不切模式），但提示词会引导「多 agent 并行」请求优先切团队模式。

### 5.2 下发条件与失败语义（2026-12-20 真机修正）

`team` 工具的**下发**只要求：agent/team 档 + 主会话（controlDepth=0）+ 非远程 + 桌面宿主。工具始终可见，模型不会因为"工具缺席"去瞎猜。

`delegate` 的**执行前提**（在建任何团队资产之前校验）：

1. **必须绑定项目**：受管 worktree 只在宿主受信根（kv workspace / 项目 folders）里创建；任务会话的兜底目录（`task-workspace/<sessionId>`）不在其列。无项目会话直接报可读错误并提示"把目录注册为项目后重试"——**不会留下 0 成员的空团队面板**（真机反馈的幽灵面板）。
2. 工作区必须是 git 仓库：否则报 "git init + 初始提交后重试"，模型必须把原因与补救讲给用户；退回普通 Task 并行时要**明说"无隔离"**。
3. 成员一个都没起来（宿主拒绝 worktree 等）→ **回滚删除团队目录**；部分成员已启动 → 保留（部分成功比整体回滚更有用）。

面板空态有会话诊断：查 `session_summary`，没绑项目时直接给补救文案（emptyNoProject）。

**审批档继承**：teammate 创建时继承队长当前审批档（并落会话偏好）。队长在这个会话里已经选过信任级别，成员在各自 worktree 里再逐个弹审批会让团队停摆；与 Claude agent teams「teammates inherit the lead's permission mode」一致。needs_attention 仍然只上报，不代答。

**成员工具面**：teammate 是完整编码会话（write/edit/bash 等都在），但结构性拿不到 `team` 与 `session_*`（`controlDepth=1`）；`Task` 子代理允许（共享该成员的 worktree，不影响其他成员）。

### 5.3 `team` 工具（队长专属）

单个 `team` 工具 + `action` 枚举（减少工具表膨胀）：

| action | 必填 | 说明 |
| --- | --- | --- |
| `delegate` | `goal`, `tasks[]` | 创建团队、任务并并行 spawn 成员 |
| `spawn` | `teamId`, `taskId`（或 `subject`） | 给现有团队追加一个成员/任务；taskId 的依赖未完成时拒绝 |
| `task_add` | `teamId`, `subject` | 只加任务不 spawn；可带 `dependsOn`（前置任务 id） |
| `task_update` | `teamId`, `taskId` | 改 owner/status/result/dependsOn |
| `status` | — | 团队 + 成员实时状态（默认当前会话 active 团队） |
| `wait` | — | 等成员终态，返回报告 |
| `message` | `member`, `text` | 私聊；`urgent` 走 steer |
| `pause` | — | 暂停团队：中止在跑轮次、保留上下文与任务 |
| `resume` | — | 继续团队：给未完成成员发延续指令 |
| `retry` | `member` | 重试单个失败/停止/暂停成员 |
| `stop` | `member` | 停止当前轮（任务回 pending） |
| `accept` | `member`（缺省全部终态成员） | 提交成员分支 + diff 汇总 |
| `merge` | — | 顺序合并已验收成员；支持 `dryRun` |
| `summary` | — | 统一验收汇总 |
| `done` | — | 结束团队（停成员、保留资产） |

注册：`sessions/resolve.ts` 的 `buildAgentExtensions`（与 `session_*` 同组，子代理/teammate 结构性拿不到）。`team accept/merge` 进入审批门（ask/workspace-write 下逐次确认；auto-edit 不豁免合并）。

---

## 6. 协议与 UI

新增命令：
- `team_snapshot { sessionId? | teamId? }` → `{ type:"team_snapshot", team: Team|null }`（含实时成员状态；无团队不是错误）；
- `team_message { teamId, member, text, urgent? }`；
- `team_stop { teamId, member }`。

新增无 id 通知：`team_changed { teamId, sessionId, reason }`。前端按当前会话防抖重拉快照；桌面 `wire-bus` 订阅，远程网关白名单同步放行。

桌面：
- 右侧 Agent 面板新增「团队」tab（`PanelTabType = "team"`，桌面端可见），**灰托盘 + 白卡版**（参照 Agent Monitor / Agent Tree 的形态，V1 用现有数据实现）：
  - **队长卡**：吉祥物 + 目标 / 仓库与基线 / 状态药丸；任务、活跃成员、成员上下文三列统计；执行 → 验收 → 合并 → 完成流程条；**暂停团队 / 继续团队 / 结束团队**（结束需二次确认）；
  - **成员缩进树**：420px 面板里成员卡缩进挂在左侧主干 + 短枝上（星型编排，不是任务依赖 DAG；任务依赖在任务板里用 `dependsOn` 表达，spawn 前检查）；每张卡是独立的运行卡；
  - 成员卡：吉祥物动画、状态药丸、当前活动槽（工具名 + 摘要 + 运行态）、任务、分支、diff/commit、上下文条、报告/错误，底部 **消息 / 重试 / 停止**；分支旁有 **查看改动**，直接打开该成员会话的 Git 面板；团队结束后隐藏写动作但保留只读的改动入口；
  - **成员 / 任务视图**：同一 tab 内切换；任务板只读，按待开始 / 进行中 / 已完成分组，显示任务号、标题、owner、结果、依赖；未满足的依赖显示「等待依赖 #x」，点 owner 打开成员会话；不做拖拽（状态由成员/队长推进）；
  - **验收与合并**：有完成成员时出现反色交付栏，逐成员 commit/merged 状态 + 「验收已完成成员」「合并已验收分支」；合并冲突/失败在栏下就地把原因与冲突文件列出来；
  - **生命周期对账**：成员完成/中断/失败/停止会同步任务状态（完成→completed；中断/失败/停止→pending + 清 owner + 原因）；stop request 落 `stopped` 而不是 `failed`（旧数据快照自愈）；`team done` / 全部停止会把所有未完成任务收回 pending；已完成团队的快照也会自愈旧数据；结束后 message/retry/stop/task_add/task_update 在协议层拒绝；
  - **孤儿资源回收**：首轮 dispatch 被拒（admission rejected）或新建 worktree 后 resolveSession 失败时，`discardTeammateSession` 会删除刚创建的会话/转录，再经 `worktree_session_discard` 把 worktree 移入 trash（可恢复）；失败只记日志，不覆盖原始 spawn 错误；
  - **done 守卫**：模型在还有未完成任务/活跃成员/未验收完成成员时调 `team done` 会被拒绝；只有面板里的用户二次确认会带 `force` 结束，确认前显示未完成数量；
  - **审批边界**：`needs_attention` 成员不能从团队面板/队长 message 或 retry 绕过；面板和团队卡只显示「N 个成员待审批」并跳转成员会话/收件箱，批准动作留在原会话；
  - **视觉**：tab 底色用 muted 灰托盘，队长/成员/消息是白色圆角卡；分区靠留白和极淡 `--border`，不再用满屏细线；状态药丸始终带文字与圆点，运行态保持中性，语义色只用于完成/需确认/失败；一屏只有一个主操作；
  - **宽屏原型**：`apps/desktop/app/dev-preview/team/page.tsx` 是 mock 视觉稿，640px 演示队长在左、成员在右的横向树 + 焦点运行卡；420px 演示真实缩进树。原型里的步骤时间条需要 per-member step history，当前运行时不记录，真实卡片只展示最近一条 `member.activity` + context 用量；
- 视觉遵循 DESIGN.md「安静工坊」：无渐变/发光/装饰阴影、字号全部走 rem token（中文 ≥12px，11px 仅 mono 元信息）、状态不只靠颜色、一屏只有一个主操作；
- **团队 agent 吉祥物**（Aora Bot，`@aora-bot/react@0.3.0`，MIT）：成员卡与消息团队卡的成员 chip 用按成员名确定性派生的吉祥物头像；动画态跟随成员状态——`running→working`（运行动画）、`needs_attention→alerting`、`completed→happy`、`failed→sad`、`stopped/interrupted→drowsy`。列表小头像只在运行/待确认时播动画，终态用静态帧（不为已完成成员各起一个引擎）；样式随根 layout 一次性引入，离线可用、不走 CDN；
- 面板打开时轮询 `team_snapshot`（2.5s，仅在 mounted 且有 active 团队时），`team_changed` 立即刷新，`context_changed` 推送免轮询更新占用条；
- **验证在 done 之后**：`team done` 会切回 Agent 模式，队长在那里跑项目的 typecheck/test/build 并把结果写进最终汇总；团队 summary 和结束提示都明确这一步；
- 侧栏：worktree 会话只有在 worktree 仍 active 时才按目录分组显示；worktree 删除/回收后不再留下一个以 worktree 目录命名的「项目空间」，搜索仍可找回会话；
- 空态解释「怎么开始」（含项目会话前置条件）；`/team` = 切团队模式（自动开本 tab）；
- 依赖只做 start gate（spawn/in_progress 前检查），不做自动调度/worker 认领；每成员异构模型、聊天内嵌控制坞留作后续；
- 文案走 i18n（zh/en）。

sidecar 配套：
- `sessions/session-activity.ts`：会话级工具活动登记表（`gateToolCall` 每次 beforeToolCall 写最近一条，O(1) 内存、512 上限、不落盘）；团队快照刷新时把 running 成员的活动并进 `member.activity`（变化才写盘，防轮询反馈环）；
- `TeamMemberActivity` 契约在 `pi-protocol/src/teams.ts` 单源。

---

## 7. 参考与实现边界

- **架构参考**：Claude Code Agent Teams（独立会话 / 共享任务列表 / mailbox / lead 固定、不能嵌套）、Cursor 的 per-agent worktree、Affect UI 的 Agent Monitor / Agent Tree 视觉构图（白卡浮在灰托盘、运行详情、时间条）。
- **本仓实现**：团队层代码按 Kova 现有 `session-control` + 受管 worktree + `pi-protocol` 重写，没有把参考项目的源码复制进仓库；参考只用于确认边界和交互形态。
- **第三方依赖**：Aora Bot（`@aora-bot/react`，MIT）作为 npm 依赖使用，已在 `THIRD-PARTY-NOTICES.md` 登记；Affect UI 仅阅读公开文档，没有引入其组件代码。
- **后续约束**：任何直接复用的第三方代码/组件必须单独登记 license 与来源，不能以“参考”为名直接粘贴。

---

## 8. 安全与可靠性

| 风险 | 对策 |
| --- | --- |
| 并行写同一目录 | 每个成员一个受管 worktree；工具拒绝非 Git/无项目会话 |
| worktree 被伪造/越权 | 只经宿主 `worktree_session_prepare`；不用模型给的任意路径 |
| 合并把主工作区弄脏 | 合并前要求干净；冲突立即 abort；不自动解决 |
| 队长代答成员审批 | `needs_attention` 只上报，不自动处理；UI 引导打开成员会话 |
| 成员报告提示注入 | 汇总时中和 `<kova-team*>` / `<system-reminder*>` 标记；报告仅作资料 |
| 无限套娃 | teammate `controlDepth=1`，拿不到 team/Task/session 工具 |
| 并发过高 | 同时 4、总成员 6；超限报错不排队 |
| 崩溃/重启 | 资产落盘；running 回读为 interrupted，不自动重放；可 `message` 续聊 |
| 删除队长会话 | 中止名下成员并标记团队 abandoned（不留下失控后台轮） |

---

## 9. 分期与验收

V1（本次）：
1. 协议类型 + 团队 store（原子写、成员/任务、事件）；
2. worktree 会话桥 + `spawnTeammate` + 状态/消息/停止；
3. `team` 工具全动作；
4. 协议 handler + 桌面团队 tab + `/team` 入口；
5. 单测（store/工具/合并/桌面 store）+ 文档。

验收：
- **脚本化模型 E2E**（`bun run test:teams`，真 agent 循环 + 真 git worktree + 桩宿主 RPC）：队长 4 次 team 调用（delegate/wait/accept/merge）全链 ALL PASS——两成员真跑、真写文件、报告回投、accept 各产生 commit、merge 进 main 且文件落盘、工作区干净、`team_changed` 广播、成员工具面无 team/session_*；
- **单测**：delegate 无项目 → 建资产前拒绝；spawn 全失败 → 回滚删团队目录（无幽灵面板）；
- 手动：`delegate` 2 个任务 → 两个独立会话/worktree/分支；`done` 后成员停止、资产保留；重启 sidecar 后 running 显示 interrupted、`message` 可续聊。

> 2026-12-20 真机反馈修正：任务会话（无项目）里 delegate 曾留下「1 任务、0 成员」的幽灵团队——现在 delegate 在建资产前要求项目归属，且全失败时回滚；teammate 改为继承队长审批档（否则每个 write 都会卡审批），Task 子代理保留（共享该成员 worktree）。

后续（不在本次）：
- worker 自动认领与依赖调度；
- 验收后自动跑项目检查（复用 verify-run）；
- 团队 tab 直接触发 accept/merge 的按钮流；
- 侧栏按团队聚合；
- PR 创建/远程团队。

---

## 10. 审计与已知边界（2026-12-20 GA 前审查）

### 10.1 已修复的业务逻辑错误

| # | 问题 | 修复 | 涉及 |
|---|------|------|------|
| 1 | 中止请求记成 `failed` + 英文错误 | 映射为 `stopped`，清 error；旧数据快照自愈 | `control.ts` |
| 2 | `team done` 可在成员运行/任务未完成时直接结束 | 加守卫：未完成/活跃/未验收 → 拒绝；只有面板用户确认才 force | `control.ts` + `TeamTab` |
| 3 | 部分成员 spawn 失败后任务留指向不存在成员的 owner | 失败任务回 pending + 清 owner + 写原因 | `control.ts` |
| 4 | `teamMessage` 投递失败静默返回 `delivery:"none"` | 改为 throw；UI toast + 模型工具结果都能看到 | `control.ts` + `TeamTab` |
| 5 | 跟进消息发给已完成成员时任务不重开 | 消息接受后重开任务到 `in_progress`，清旧 result | `control.ts` |
| 6 | `needs_attention` 成员可被 message/retry 绕过审批 | 协议层拒绝 + UI 只显示"打开会话" | `control.ts` + `TeamTab` |
| 7 | 已结束团队可被 `task_add/task_update` 修改 | 协议层拒绝 | `control.ts` |
| 8 | merge 显式指定未知/已合并成员 | 加校验，未知/已合并报错 | `control.ts` |
| 9 | merge 目标用队长当前 cwd 而不是创建时的 repoRoot | 改为 `team.repoRoot` | `control.ts` |
| 10 | `team wait` 等 paused/idle/settled 成员直到超时 | 只等活跃成员；无活跃直接返回盘面 | `control.ts` |
| 11 | 团队盘面任务 subject 可注入协议标记 | `formatTeamBoard` / brief 中和 `dependsOn` / repo / branch / 冲突路径 | `prompt.ts` |
| 12 | 只拆一个任务没并行收益 | 建队时写 warnings，面板显示 | `control.ts` + `TeamTab` |

### 10.2 已修复的 UI / 基础设施错误

| # | 问题 | 修复 | 涉及 |
|---|------|------|------|
| 13 | `--hairline` 是线宽不是颜色，`border-(--hairline)` 回落黑色 | 全部改为 `border-border` / `bg-border` | TeamTab + 团队卡 + 原型 |
| 14 | 成员树连接线断开（最后一张卡上方没接上） | 加了 `top-0 → top-7` 上段 | `TeamTab` |
| 15 | 消息团队卡铺完整 goal / 分支名 | 收敛为紧凑卡：头部一行 + 成员 chip + 摘要 | `team-card.aui.tsx` + `team-card-model.ts` |
| 16 | 成员空闲时 elapsed 持续走（显示 11 小时） | 只在 running/starting/needs_attention 用 `now` | `TeamTab` |
| 17 | 流程条按 `team.status` 跳"完成" | 按真实任务/验收/合并进度计算 | `TeamTab` |
| 18 | 纯浏览器 `pi_request` 等 15s 超时 | 快速失败：无宿主立即返回 | `pi-channel.ts` |
| 19 | `lib/i18n.tsx` 覆盖 `lib/i18n/index.ts` 导致全项目挂 | 移到 `locale-provider.tsx` + 更新引用 | `lib/i18n/` + treemap + number-ticker |
| 20 | worktree 删除后侧栏残留空项目卡 | 迁移跳过 + 启动清扫 + 删除时清理 | `legacy-migration.ts` + `worktrees.ts` + `projects-db.ts` |
| 21 | 内部英文原因在任务板露出 | 按模式映射为中文（真实报告保持原文） | `TeamTab` |
| 22 | 0% 上下文条画一条空灰线 | `used <= 0` 时隐藏 | `TeamTab` |

### 10.3 已知边界（有意的设计选择，不是 bug）

| 边界 | 原因 |
|------|------|
| peer message / 共享 notes | V2：会改拓扑（星型 → 网状）和权限模型 |
| 自动依赖调度 / worker 认领 | V2：当前依赖只做 spawn 前的 start gate |
| 拖拽 kanban | 状态由 agent 自动推进，拖拽会产生假交互 |
| per-member model/cost | 有价值但不是闭环阻塞 |
| step history / 时间条 | 需要 harness 记录每一步；V1 用 `member.activity` + context |
| 团队历史页 | 本地产品：左侧会话列表 + `team.json` 就是历史 |
| 团队级清理按钮 | 全局 Worktree 设置已覆盖；团队面板不重复造 |
| 只读任务运行时拦截 | 靠提示词引导 + delegate 单任务 warning；关键词拦截误伤率高 |
| 团队卡硬编码中文 | 待 i18n 统一迁移 |
| remote / ACP 不支持团队 | 需要桌面宿主 managed worktree；远程团队留 V2 |

### 10.4 GA 前验证结果

| 检查 | 结果 |
|------|------|
| `verify:goal`（全量门禁） | EXIT=0 |
| `test:teams` e2e（脚本化模型 + 真 worktree） | ALL PASS（22 项断言） |
| team 单测（store / control / git / handlers） | 38 pass |
| desktop tests | 2076 pass |
| 五包 typecheck | 通过 |
| desktop build / build:main / build:sidecar | 通过 |
| `check:type`（中文 ≥12px） | 通过 |
| 真机 UI 冒烟（沙箱 Electron + CDP） | 通过：TeamTab 渲染 / 任务板 blocked / 待审批 / 暂停 / 结束态 / 侧栏清理 / 无 Beta / 无控制台 error |

### 10.5 GA 前剩余事项

| 事项 | 状态 |
|------|------|
| 提交 / PR | 待用户确认：工作区有并发改动，需隔离团队文件 |
| release / changelog / 版本号 | 走 `scripts/release.mjs`，不手编 |
| Beta 标识 | 已移除（tab / mode picker / slash command） |
| 真实模型端到端（用户自己的 API key 跑一次完整团队） | 建议发版后人工验证 |


---

## 11. 代码地图

| 主题 | 位置 |
| --- | --- |
| 协议类型 | `packages/pi-protocol/src/teams.ts` |
| 团队资产/任务/成员 | `packages/pi-harness/src/teams/store.ts` |
| 队长盘面/任务书 | `packages/pi-harness/src/teams/prompt.ts` |
| 验收 Git（commit/diff/merge） | `packages/pi-harness/src/teams/git.ts` |
| 团队控制（spawn/status/wait/accept/merge） | `packages/pi-harness/src/teams/control.ts` |
| 模型工具 | `packages/pi-harness/src/teams/tools.ts` |
| 会话桥扩展 | `sessions/session-control.ts`、`session-control-bridge.ts`、`protocol/prompt-pipeline.ts` |
| 协议命令 | `packages/pi-harness/src/protocol/handlers/teams.ts` |
| 桌面 store/面板 | `apps/desktop/lib/teams/team-snapshot.ts`、`components/agent-thread/agent-panel/team-tab.tsx` |
| 消息团队卡 | `apps/desktop/components/assistant-ui/elements/team-card.aui.tsx`、`lib/teams/team-card-model.ts` |
| 吉祥物头像 | `apps/desktop/components/teams/team-agent-avatar.tsx`、`team-agent-avatar-lazy.tsx`（按需加载）、`lib/teams/team-avatar.ts`（Aora Bot，MIT） |
| 测试 | `packages/pi-harness/test/teams/`、`apps/desktop/lib/teams/*.test.ts` |
| 行为 E2E | `packages/pi-harness/e2e-behavior/agent-teams.ts`（`bun run test:teams`） |
