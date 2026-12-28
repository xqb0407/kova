# Agent Teams（并行开发团队）

状态：V1 + 协作增强 + GA 加固（2026-12-21：共享黑板、worker 自动认领、peer 消息、自动冲突策略、自动 PR、自动清理 worktree、非 Git 目录快照伪隔离；以及宿主绑定反查、symlink 快照加固、多 Agent 注入边界与真实 Electron UI E2E）。
范围：`packages/pi-protocol`、`packages/pi-harness`、`apps/desktop`、`apps/electron`（仅广播白名单）。
前置阅读：`docs/agents/subagent-conversation.md`（委派/resume）、`docs/agents/background-tasks.md`（回投通道）、`docs/git-worktrees.md`（受管 worktree）、`docs/agents/bot-team.md`（另一套 Bot 群聊协作，别混）。

---

## 0. 结论（先读）

1. **一个 teammate = 一个完整会话 + 一个受管 worktree**。不是 subagent：teammate 要有独立历史、独立审批、独立 Git/diff 与可点开的会话页。
2. 复用 Kova 已有两条链：
   - **建会话/派发/等待/中止**：`sessions/session-control.ts`（`session_create/send/wait/interrupt` 同一套）；
   - **完成回投**：`session-report` 内部消息（空闲自动续轮、忙则排队、暂停只留历史）。
   团队层只补：团队资产、worktree 绑定、任务板、验收/合并与 UI。
3. **队长显式派单，可选自动认领**：队长拆任务 → `delegate` 一次创建任务并 spawn 成员；成员默认只做自己的任务。开启 `autoClaim` 后，成员完成当前任务会自动认领下一个依赖已满足的待开始任务；成员也可用 `team_task` 主动认领，或用 `team_peer` / `team_board` 协作。
4. **验收是显式步骤**：汇总报告 + diff → `accept`（在成员分支上提交；停止/失败/中断成员可带 `force` 验收）→ `merge`（逐支合入队长当前分支；默认冲突即中止，也可显式选 `conflictStrategy: "ours" | "theirs"` 自动处理）→ 队长在合并后跑项目检查并做最终汇总。
5. **并行度有硬上限**：同时最多 4 个 teammate（沿用 session-control 每父会话上限），团队总成员上限 6；超出直接报错，不排队。
6. **只在桌面宿主可用**：worktree 由 Electron 主进程的受管注册表创建/校验；standalone/ACP 没有宿主时 `team` 工具拒绝并给出可读原因。

非目标（仍未做）：
- 不做自动 PR 的仓库平台适配（统一走 `gh pr create`，缺 gh/remote 给出可读错误）；
- 不做非 Git 快照的二进制/目录冲突三方合并（按文件哈希三方比对，冲突默认中止或按显式 ours/theirs 策略处理）；
- 不做远程/ACP 团队（仍依赖桌面宿主；copy 模式同样只在桌面宿主可用）；
- 不做跨 Agent 自然语言语义级防注入隔离（见 8.1：标记中和 + 结构权限边界 + 人工验收，但不是内容沙箱）。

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
- 团队层不直接拼 worktree 路径：git 模式必须经宿主注册表（否则 fs/git/沙箱信任链不认）；copy 模式只允许 `<teamDir>/members/<name>` 目录。
- 成员消息/续聊/验收/合并/PR/清理前，会反查宿主会话索引，校验 `session.cwd === member.worktreePath`、git 模式 `worktreeId` 与宿主返回的 path/branch 一致，防止手改 `team.json` 把操作引到别的目录或会话。
- teammate 的 `controlDepth=1` + `kind=delegated`：拿不到 `session_*`/`team` 工具（重启/驱逐后也按持久化身份兜底），只额外获得 `team_board` / `team_peer` / `team_task` 三个协作工具；`Task` 子代理仍可在成员 worktree 内使用。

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
  "isolation": "worktree",              // worktree | copy（非 Git 工作区目录快照伪隔离）
  "autoClaim": true,                    // 成员完成后自动认领下一个可认领 pending 任务
  "base": "HEAD",                      // 创建时的基线（copy 模式为 "snapshot"）
  "createdAt": "ISO", "updatedAt": "ISO",
  "notes": [{ "id": "n-…", "author": "lead|api", "text": "…", "createdAt": "ISO" }], // 共享黑板（保留最近 100 条）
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
    "acceptedAt": "ISO?", "commit": "sha?", "mergedAt": "ISO?",
    "prUrl": "https://…?", "prNumber": 42?,
    "worktreeCleanedAt": "ISO?"        // 合并后自动清理 worktree/快照目录的时刻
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
    "targetBranch": "main",            // copy 模式为 "workspace"
    "merged": [{ "member": "api", "branch": "…", "commit": "sha" }],
    "conflicts": ["src/a.ts"],
    "resolvedConflicts": ["src/b.ts"], // 自动策略处理掉的冲突文件
    "conflictStrategy": "abort",       // abort（缺省）| ours | theirs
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
  ├─ 校验：agent 模式、controlDepth=0、有 projectId、无进行中团队
  ├─ resolveTeamRepo：Git 仓库 → worktree 隔离；非 Git 项目目录 → copy 快照隔离
  ├─ createTeam（git: repoRoot=git toplevel；copy: repoRoot=项目目录 + 建 <teamDir>/base 基线）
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
- `team message`：普通消息排队；`urgent:true` 走 `steer`（并入当前轮；steer 失败回落队列时由 `pendingUrgent` 记录把成员 requestId 切到回落操作，避免旧轮结束提前结算）。
- `team stop`：abort 该成员当前轮；任务回到 pending 由队长重新指派/续聊。
- 成员之间：`team_peer` 给同团队成员发消息（普通排队 / urgent steer，拒绝 `needs_attention` 目标）；`team_task` 列出/认领 ready 任务；`team_board` 读写黑板与任务板。
- 自动认领：完成当前任务后若团队开启 `autoClaim`，自动认领下一个依赖已满足、无 owner 的 pending 任务并派发新任务书；投递失败回滚认领。

成员完成时 `session-report` 内部消息回到队长：队长空闲则自动续一轮；忙则排队；队列手动暂停时只留历史。`team_wait` 已消费的操作不再重复回投。

### 4.4 accept（验收 + 提交）

```
team { action:"accept", member? }
  ├─ 成员必须已终态且当前不在跑（stopped/failed/interrupted/paused 可用 force；active 成员即使 force 也拒绝）
  ├─ git 模式：在成员 worktree git status -> add -A -> commit -m "team(<id>): <task>"；无改动时 accepted 无 commit
  ├─ copy 模式：按基线/成员快照文件哈希计算 diff 汇总（无分支/提交）
  └─ 写回 member.acceptedAt/commit/diff，task.result=报告摘要；已合并成员拒绝重复验收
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

默认 `conflictStrategy:"abort"`：冲突**不自动解决**，立即中止并将冲突文件回报；显式 `ours/theirs` 时 git 用 `-X ours|theirs`，copy 按文件三方比对保留主工作区/采用成员版本，被自动处理的冲突文件记入 `merge.resolvedConflicts`。已合并的前序成员保留；`dryRun:true` 只做前置校验与成员清单。

### 4.6 summary / done

- `summary`：确定性汇总（目标、成员状态、任务板、每个成员的报告/分支/diff/验收/合并、冲突），报告正文有截断预算。队长据此向用户做最终说明。
- `done`：停止仍在跑的成员，`status=completed`；自动清理已合并成员（`mergedAt`）的受管 worktree（移入 trash）或 copy 快照目录并写 `worktreeCleanedAt`，删除 copy `<teamDir>/base`；未合并成员的目录与分支保留，清理结果写入返回的 `cleaned` / 失败只记日志不阻断 done。需要守卫时模型必须在校验失败后向用户说明；面板用户确认才带 `force`。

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
2. 工作区解析：Git 仓库走受管 worktree；非 Git 的项目目录自动退回 `isolation:"copy"` 目录快照（忽略 `.git`/大目录/生成物/symlink，成员各得独立快照，合并按文件哈希三方比对）；copy 模式无分支/提交，PR 明确拒绝。
3. 成员一个都没起来（宿主拒绝 worktree 等）→ **回滚删除团队目录**；部分成员已启动 → 保留（部分成功比整体回滚更有用）。

面板空态有会话诊断：查 `session_summary`，没绑项目时直接给补救文案（emptyNoProject）。

**审批档继承**：teammate 创建时继承队长当前审批档（并落会话偏好）。队长在这个会话里已经选过信任级别，成员在各自 worktree 里再逐个弹审批会让团队停摆；与 Claude agent teams「teammates inherit the lead's permission mode」一致。needs_attention 仍然只上报，不代答。

**成员工具面**：teammate 是完整编码会话（write/edit/bash 等都在），但结构性拿不到 `team` 与 `session_*`（`controlDepth=1` + 重启后按 `worktreeId` / `sessionKind=delegated` 兜底）；额外只有 `team_board` / `team_peer` / `team_task` 三个团队协作工具。`Task` 子代理允许（共享该成员的 worktree，不影响其他成员）。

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
| `done` | — | 结束团队（停成员、保留资产、自动清理已合并成员的 worktree/快照） |
| `note_add` | `text` | 写共享黑板（author=lead；`text` 复用 message 字段） |
| `note_list` | — | 读共享黑板 |
| `pr` | 可选 `member`/`title`/`body` | 已验收成员分支 push + `gh pr create`，记录 `prUrl` |
| `cleanup` | 可选 `members` | 手动清理已合并成员的 worktree/快照目录 |

`delegate` 额外支持 `autoClaim: true`；`merge` 额外支持 `conflictStrategy: "abort"|"ours"|"theirs"`。
成员侧另有三个只挂给 teammate 会话的工具：`team_board`（黑板读写/任务板）、`team_peer`（给队友发消息）、`team_task`（列任务/认领任务）。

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
  - 成员卡：吉祥物动画、状态药丸、NumberTicker 计时（仅活跃态滚动）、当前活动槽（工具名 + 摘要 + 运行态）、任务、分支、diff/commit、上下文条、报告/错误，底部 **发消息 / 重试（可恢复态）/ 验收改动（停止等终态）/ 停止当前轮**；点「发消息」在该成员卡正下方内联展开磨砂 composer（与主 composer 同款圆角/描边/发送圆钮，Enter 发送 / Shift+Enter 换行，切到任务/黑板视图自动收起）；分支旁 **查看改动** 打开成员 Git 面板；
  - **成员 / 任务 / 黑板视图**：同一 tab 内切换；「黑板」视图列出共享 notes（作者头像 + 文本），底部磨砂 composer 输入框可 Enter 写入 `team_note_add`；任务板只读，按待开始 / 进行中 / 已完成分组，显示任务号、标题、owner、结果、依赖；未满足的依赖显示「等待依赖 #x」，点 owner 打开成员会话；不做拖拽；
  - **验收与合并**：有完成成员时出现反色交付栏，逐成员 commit/merged 状态 + 「验收已完成成员」「合并已验收分支」；合并冲突/失败在栏下就地把原因与冲突文件列出来；
  - **生命周期对账**：成员完成/中断/失败/停止会同步任务状态（完成→completed；中断/失败/停止→pending + 清 owner + 原因）；stop request 落 `stopped` 而不是 `failed`（旧数据快照自愈）；`needs_attention` 重启后若无内存台账/转录 pending 行才降级为 `interrupted`，有转录遗漏审批则保留 `needs_attention`；`team done` / 全部停止会把所有未完成任务收回 pending；已完成团队的快照也会自愈旧数据；结束后 message/retry/stop/task_add/task_update 在协议层拒绝；成员卡「重试该成员」触发 `team_retry`，失败回滚任务归属；
  - **孤儿资源回收**：首轮 dispatch 被拒（admission rejected）或新建 worktree 后 resolveSession 失败时，`discardTeammateSession` 会删除刚创建的会话/转录，再经 `worktree_session_discard` 把 worktree 移入 trash（可恢复）；失败只记日志，不覆盖原始 spawn 错误；
  - **done 守卫**：模型在还有未完成任务/活跃成员/未验收完成成员时调 `team done` 会被拒绝；只有面板里的用户二次确认会带 `force` 结束，确认前显示未完成数量；
  - **审批边界（面板内联审批）**：`needs_attention` 成员不能由队长 message/retry 绕过；成员卡内下方用 `list_pending` 拉取挂起项（3s 刷新，`undefined` 显示正在同步、`[]` 显示没有挂起项），权限审批可直接在卡内点「批准 / 允许并记住 / 拒绝」，写入成员原会话的审批链（`tool_confirm`）；带 `rememberScopes` 的 MCP 审批不给快捷记住，提问项给「去会话作答」；面板不代答成员审批，只把用户点击转发到原会话；
  - **视觉**：tab 底色用 muted 灰托盘，队长/成员/消息是白色圆角卡；分区靠留白和极淡 `--border`；成员树连接线用 `.line-flow` / `.line-flow-y` 细流光（只做连接线，不做卡片 border）；状态药丸始终带文字与圆点，运行态保持中性，语义色只用于完成/需确认/失败；一屏只有一个主操作；
  - **宽屏原型**：`apps/desktop/app/dev-preview/team/page.tsx` 是 mock 视觉稿，640px 演示队长在左、成员在右的横向树 + 焦点运行卡；420px 演示真实缩进树。原型里的步骤时间条需要 per-member step history，当前运行时不记录，真实卡片只展示最近一条 `member.activity` + context 用量；
- 视觉遵循 DESIGN.md「安静工坊」：无渐变/发光/装饰阴影、字号全部走 rem token（中文 ≥12px，11px 仅 mono 元信息）、状态不只靠颜色、一屏只有一个主操作；
- **团队 agent 吉祥物**（Aora Bot，`@aora-bot/react@0.3.0`，MIT）：成员卡与消息团队卡的成员 chip 用按成员名确定性派生的吉祥物头像；动画态跟随成员状态——`running→working`（运行动画）、`needs_attention→alerting`、`completed→happy`、`failed→sad`、`stopped/interrupted→drowsy`。列表小头像只在运行/待确认时播动画，终态用静态帧（不为已完成成员各起一个引擎）；样式随根 layout 一次性引入，离线可用、不走 CDN；
- 面板打开时轮询 `team_snapshot`（2.5s，仅在 mounted 且有 active 团队时），`team_changed` 立即刷新，`context_changed` 推送免轮询更新占用条；
- **验证在 done 之后**：`team done` 会切回 Agent 模式，队长在那里跑项目的 typecheck/test/build 并把结果写进最终汇总；团队 summary 和结束提示都明确这一步；
- 侧栏：worktree 会话只有在 worktree 仍 active 时才按目录分组显示；worktree 删除/回收后不再留下一个以 worktree 目录命名的「项目空间」，搜索仍可找回会话；
- 空态解释「怎么开始」（含项目会话前置条件）；`/team` = 切团队模式（自动开本 tab）；
- 依赖做 start gate（spawn/in_progress 前检查）；开启 `autoClaim` 或成员用 `team_task claim` 时可认领 ready 任务；每成员异构模型/聊天内嵌控制坞留作后续；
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
| 并行写同一目录 | git 模式每个成员一个受管 worktree；非 Git 项目走 copy 独立快照；工具拒绝无项目会话 |
| worktree / 快照路径被伪造 | git 只经宿主 `worktree_session_prepare` 且动作前反查宿主会话索引校验 `cwd`/`worktreeId`/path/branch；copy 仅允许 `<teamDir>/members/<name>` 且校验会话 `cwd` |
| 符号链接/路径穿越 | copy 快照复制跳过源工作区 symlink；合并前逐段 lstat 目标路径拒绝已存在的 symlink（含父目录）；应用前备份、IO 失败回滚 |
| 合并把主工作区弄脏 | 合并前要求干净；默认冲突立即 abort 不自动解决；`ours/theirs` 必须显式指定 |
| 队长代答成员审批 | `needs_attention` 拒绝 message/retry；面板内联审批仅转发用户在原成员会话的 `tool_confirm`，不自动处理 |
| 成员报告提示注入 | 汇总前中和 `<kova-team*>` / `<system-reminder*>` 等协议标记，报告仅作资料；语义级注入边界见 8.1 |
| 远程越权写团队 | remote 网关 `REMOTE_DENIED_TYPES` 拒绝全部团队写命令 |
| 无限套娃 | teammate `controlDepth=1`，拿不到 team/Task/session 工具 |
| 并发过高 | 同时 4、总成员 6；超限报错不排队 |
| 崩溃/重启 | 资产落盘；running 回读为 interrupted，不自动重放；可 `message` 续聊 |
| 删除队长会话 | 中止名下成员并标记团队 abandoned（不留下失控后台轮） |
| 删除成员会话 | 从团队移除/标 stopped，任务收回 pending 并清 owner，清挂起 urgent 记录 |

### 8.1 多 Agent 自然语言提示注入边界

团队协作里有多路**非用户直接输入**会进入模型上下文：成员报告、`team_peer` 队友消息、黑板笔记、任务标题/描述、自动认领/续派提示词。这些文本必须当作**不可信资料**而不是系统指令。

- **结构边界（强约束）**：teammate 仍是独立会话，`controlDepth=1` 且持久化 `kind=delegated`，拿不到 `team` / `session_*` 工具；不能自行创建子团队、不能操作别的会话。文件系统边界由受管 worktree / copy 快照限定，合并写主工作区需要队长显式 `accept` + `merge`，并进入动作审批门。
- **动作边界（强约束）**：成员完成、报告、黑板笔记、peer 消息都不会自动触发 `accept` / `merge` / `pr` / `cleanup` / `done`；这些动作由队长（经审批档）或用户在面板显式触发。成员 `needs_attention` 不能被队长/队友消息绕过；MCP 带作用域审批必须回原会话选择。冲突默认中止；`ours/theirs` 是显式选择。
- **标记中和（弱约束）**：所有团队装配文本（报告、黑板书、任务 subject、dependsOn、repo/branch、peer 消息、自动认领/续派提示）经 `neutralizeTeamMarkers` 中和 `<kova-team-brief*>`、`<system-reminder*>` 等协议标记，防止伪造内部任务书或系统提示边界。
- **不保证语义级防注入**：成员仍可能用自然语言诱导队长执行危险命令、修改敏感文件或把恶意指令带进最终说明；中和标记不阻止语义欺骗。因此：
  - 队长应把成员报告/黑板/peer 消息当成待核实资料，先看 `team diff` / 报告 / 测试再 `accept`/`merge`；
  - 团队模式（`/team`）下队长工具面结构性收窄为只读 + `team`，不会在编排阶段直接写代码；`done` 才退回 agent 档，由队长在用户监督下跑项目检查；
  - 审批档与人工验收仍是最后一道边界：不要对不可信团队放开完全访问审批，合并/PR/清理保留显式确认。

这是多 Agent 协作的固有限制（和任何模型读取不可信文本一样），不是单靠团队层能消除的漏洞；若需要更强隔离，应在工具/沙箱层对每个成员做能力白名单，而不是依赖提示词。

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
- 验收后自动跑项目检查（复用 `/verify` 的那套检查口径）；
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
| 拖拽 kanban | 状态由 agent/队长推进，拖拽会产生假交互 |
| per-member model / cost 视图 | 成员可异构模型，但面板暂不展示按成员成本明细 |
| step history / 时间条 | 需要 harness 逐步记账；当前用 `member.activity` + context |
| 团队历史页 | 本地产品：左侧会话列表 + `team.json` 就是历史 |
| 只读任务运行时拦截 | 靠提示词引导 + delegate 单任务 warning；关键词拦截误伤率高 |
| 自然语言语义防注入 | 见 8.1：标记中和 + 结构边界 + 人工验收，不能阻止语义欺骗 |
| 陈旧普通工具审批 | 重启后批准只结算转录行，不自动重放副作用工具（避免误执行） |
| PR 平台适配 | 只支持 `gh pr create`；copy 隔离不支持 PR |
| copy 快照例外 | 忽略 `.git`/`node_modules` 等目录与 symlink；不做二进制/目录级三方合并 |
| remote / ACP 不支持团队 | 需要桌面宿主受管 worktree/copy 快照；远程团队留后续 |

### 10.4 GA 前验证结果

| 检查 | 结果 |
|------|------|
| `verify:goal`（全量门禁） | 最终结果见 12.3；桌面 CHANGELOG/版本校验随 1.3.9 同步后通过 |
| `test:teams` e2e（脚本化模型 + 真 worktree） | ALL PASS（新增成员工具面断言） |
| team 单测（store / control / git / handlers / copy-isolation） | 见 12.3 |
| desktop tests | 见 12.3 |
| 五包 typecheck | 通过 |
| desktop build / build:main / build:sidecar | 本轮按需重建 main；renderer/sidecar 见 12.3 |
| `check:type`（中文 ≥12px） | 通过 |
| 真机 UI E2E（`e2e-team-ui`，真实 Electron + sidecar + DOM） | ALL PASS：内联批准陈旧审批 → 成员 interrupted → 黑板写入落盘 → 重试续聊完成 → 成员会话任务书/继续任务芯片与浮层 |

### 10.5 GA 前剩余事项

| 事项 | 状态 |
|------|------|
| 提交 / PR | 协作增强与 GA 收口改动提交到当前分支（见最终提交记录） |
| release / changelog / 版本号 | 三处版本已与 v1.3.9 发布提交对齐；后续发版仍走 `scripts/release.mjs`，不手编 |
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
| 非 Git 目录快照伪隔离 | `packages/pi-harness/src/teams/copy-isolation.ts` |
| 团队控制（spawn/status/wait/accept/merge/pr/cleanup） | `packages/pi-harness/src/teams/control.ts` |
| 模型工具（队长 `team` + 成员 `team_board`/`team_peer`/`team_task`） | `packages/pi-harness/src/teams/tools.ts` |
| 团队消息芯片解析 | `apps/desktop/lib/teams/team-message-chip.ts` |
| 会话桥扩展 | `sessions/session-control.ts`、`session-control-bridge.ts`、`protocol/prompt-pipeline.ts` |
| 协议命令 | `packages/pi-harness/src/protocol/handlers/teams.ts` |
| 桌面 store/面板 | `apps/desktop/lib/teams/team-snapshot.ts`、`components/agent-thread/agent-panel/team-tab.tsx` |
| 消息团队卡 | `apps/desktop/components/assistant-ui/elements/team-card.aui.tsx`、`lib/teams/team-card-model.ts` |
| 吉祥物头像 | `apps/desktop/components/teams/team-agent-avatar.tsx`、`team-agent-avatar-lazy.tsx`（按需加载）、`lib/teams/team-avatar.ts`（Aora Bot，MIT） |
| 测试 | `packages/pi-harness/test/teams/`、`apps/desktop/lib/teams/*.test.ts` |
| 行为 E2E | `packages/pi-harness/e2e-behavior/agent-teams.ts`（`bun run test:teams`） |

---

## 12. 协作增强与缺陷修复（2026-12-21）

### 12.1 新能力

- **共享黑板**：`team.notes`（保留最近 100 条，单条 4K 字）。队长 `team action:"note_add" / "note_list"`；成员工具 `team_board`（read/write，read 同时返回任务板与成员状态）。黑板内容进入队长盘面 `formatTeamBoard`、成员任务书与团队 summary；团队 panel 内「成员 / 任务 / 黑板」三个视图切换，黑板视图列出笔记并支持用户直接写入（作者 `lead`），成员/队长用吉祥物头像展示作者。
- **worker 自动认领**：
  - 成员工具 `team_task`：`list` 列出任务；`claim`（可选 `taskId`）原子认领一个依赖已满足、无 owner 的 pending 任务（无 taskId 取第一个可认领任务），把 owner 设为该成员并置 `in_progress`；依赖未完成/任务已完成/owner 冲突会被拒绝。
  - `delegate` 可传 `autoClaim: true`（或 `team` 创建后成员状态）：成员完成当前任务（outcome ok）后自动认领下一个可认领 pending 任务并续发新任务书（新 `requestId`），继续用同一 worktree/快照；投递失败自动回滚认领。
- **peer-to-peer 消息**：成员工具 `team_peer { to, text, urgent? }` 给同团队成员发消息（经队长会话操作台账排队/派发，回投仍归队长；`needs_attention` 目标拒绝，不能绕过审批）。普通消息排队、urgent 并入活跃轮；目标完成后任务可被重新打开。
- **自动冲突解决（显式策略）**：`team merge` 支持 `conflictStrategy: "abort" | "ours" | "theirs"`（缺省 `abort` 保持原安全语义）。`ours/theirs` 在 Git 路径用 `git merge --no-ff --no-edit -X ours|theirs`；在 copy 路径按文件三方比对，`ours` 保留主工作区版本、`theirs` 用成员快照覆盖冲突文件。自动处理的冲突文件记入 `merge.resolvedConflicts`。
- **自动 PR**：`team action:"pr"`（`member` 可选、`title`/`body` 可选）对已验收成员分支执行 `git push -u origin <branch>` 后用 `gh pr create --base <base> --head <branch>` 建 PR；URL/编号写回 `member.prUrl/prNumber`；成员卡展示 PR 链接。需要 `gh` 已登录且仓库有 `origin`；copy 隔离不支持 PR（明确报错）。
- **自动清理 worktree**：`team done` 后自动清理已合并成员（`mergedAt`）的受管 worktree（宿主 `worktree_session_discard` 移入 trash 可恢复）或 copy 快照目录，写 `worktreeCleanedAt` 并返回 `cleaned`；也可显式 `team action:"cleanup"`。未合并成员的目录保留。清理失败只记日志/返回 `failed`，不阻断 done。
- **非 Git 工作区伪隔离**：`delegate` 在非 Git 工作区自动退回 `isolation: "copy"`：团队创建时把工作区复制为 `<teamDir>/base` 基线（忽略 `.git`/`node_modules` 等），每个成员再复制一份独立快照目录并以其为会话 cwd；验收用文件哈希三方 diff（`copyDiffSummary`），合并按基线预检冲突，有冲突整体不落盘并报告冲突文件（或按 `conflictStrategy` 显式处理）。无分支/提交（`branch` 为空，`accept` 的 `commit` 为空，`merge.targetBranch="workspace"`）。警告会写入团队 `warnings`。
- **成员工具面扩展**：teammate 会话新增 `team_board` / `team_peer` / `team_task` 三个工具（只挂给成员会话；队长仍只有 `team`）。仍结构性拿不到 `team` 与 `session_*`（重启/驱逐后按 `worktreeId`/`sessionKind=delegated` 兜底）。
- **团队 panel 内集中审批**：`needs_attention` 成员面板按成员列出 `list_pending` 拉到的挂起项（3s 刷新）；权限审批可直接在 panel 点「批准 / 允许并记住 / 拒绝」（走 `tool_confirm` 写入成员原审批链，不是队长代答），提问项给「去会话作答」入口；不必逐个打开成员会话处理审批。原有 Inbox 聚合同样保留。
- **聊天里的团队消息芯片**：teammate 会话里 `<kova-team-brief ...>` 任务书、`[team …] Continue your assigned task…` 续派、自动认领、队友消息与队长消息渲染为 user 消息同款气泡内的蓝色芯片（图标 + 类型 + 成员/任务号 + 截断摘要），点击芯片弹出完整原文浮层；解析器 `team-message-chip.ts` 纯函数带单测。

### 12.2 状态机与边界修复

- **settle 按 requestId 关联**：`settleMemberByOutcome` 只接受匹配成员当前 `requestId` 的 outcome，修掉「给运行中成员排队消息时旧轮结束提前标 completed」「Stop/Pause 后立刻 Retry/Resume 被迟到 outcome 写成 stopped 且新轮完成被吞」等竞态。
- **部分合并状态**：`teamMerge` 即使整体 `conflict/failed` 也会把 `result.merged` 中已合并的成员写 `mergedAt`，并在 `team.merge.merged` 跨尝试累计，重试只合并剩余成员。
- **4 人满编消息容量**：团队层消息/续跑 `sendToSession` 跳过 session-control 每父会话 4 个在飞操作上限（团队自己已有 4 人并发上限），满编时普通 `team message` 不再必失败。
- **重启后的工具面隔离**：`isSessionControlEligible` 与 `isTeamEligible` 增加 `worktreeId` / `sessionKind="delegated"` 兜底；`controlDepth` 是内存态丢失后 teammate 不会重新拿到 `session_*` 或 `team` 工具（投影 stub 同口径）。
- **停止成员也能并入主分支**：成员 `stopped/failed/interrupted/paused/idle` 时面板成员卡出现「验收改动」（`team_accept` 带 `force:true`）；`team accept` 工具也支持 `force:true`，但仍在 `starting/running/needs_attention` 的成员即使 force 也拒绝（必须先停止/等结束），验收后照常 `team merge` 合入主分支。注意 copy 隔离团队无 Git 分支，走目录 diff 同步。
- **accept/merge 收口**：`completed/abandoned/paused` 团队拒绝 `accept/merge`（结束后面板/协议隐藏/拒绝写动作）；`teamResume` 单成员投递失败不再拖垮其他成员（返回 `failed` 列表并写成员 error）；任务已完成时 resume/retry 不再假报成功。
- **团队结束/暂停与 force**：`team done` 守卫保持（有未完成/在跑/未验收时模型不能绕过，面板用户确认后的 `team_done` 才带 `force`）；`team pr`/`cleanup` 进入动作级审批。
- **复审加固**：copy 隔离忽略 symlink、拒绝 symlink 目标路径/父级并在合并前备份、IO 失败回滚；成员当前任务未完成时拒绝认领新任务；resume 投递失败回滚任务状态；`Running.teamMember` 精确下发成员工具（`session_create` 子会话不再拿成员工具）；已合并成员拒绝重复 accept；显式 PR 已有 `prUrl` 拒绝重复创建；MCP 带作用域的审批不在面板提供快捷记住；`team done` 清理 copy base 并再次清空盘面注入；失联的 `needs_attention`（无挂起交互）对账为 `interrupted` 并收回任务；面板待办区已并入成员卡，审批卡样式对齐消息列表。
- **GA 收口加固（2026-12-21）**：urgent steer 回落队列的 requestId 关联（`pendingUrgentByMember` + `steered` onOutcome，避免旧轮结束提前结算/错把回落消息当新轮）；成员动作前反查宿主会话索引校验 git 成员的 `cwd`/`worktreeId`/path/branch 与 copy 目录归属；copy 快照复制跳过源工作区 symlink（仅保留普通文件/目录）；冷会话陈旧 pending 审批（无活 Promise）从面板 `tool_confirm` 只结算转录行，下一次快照对账为 `interrupted` 后可用「重试该成员」续聊；多 agent 提示注入边界写入 8.1；新增真实 Electron UI E2E（`e2e-team-ui`）覆盖内联审批、黑板写入、重试续聊与成员气泡芯片。

### 12.3 验证

- `bun test packages/pi-harness/test/teams`：71 pass（含黑板/peer/认领/autoClaim/PR/清理/copy 隔离/冲突策略/竞态回归/复审修复/冷会话陈旧审批）。
- `bun test apps/desktop/lib/teams`：12 pass（含团队消息芯片解析）。
- `bun run --filter pi-harness test:teams` 脚本化 E2E ALL PASS（含成员工具面断言）。
- `bun run --filter kova-electron-main e2e:team-ui`（真实 Electron + sidecar + DOM）ALL PASS：内联批准陈旧审批 → 成员 interrupted → 黑板写入落盘 → 重试续聊完成 → 成员会话任务书/继续任务芯片与浮层；`e2e-script-isolation` 守门测试通过。
- `bun test apps/desktop/lib/changelog/parse.test.ts` 7 pass（同步 v1.3.9 后版本校验通过）；`check:versions` 通过。
- `bun run typecheck` 五包全部通过。
