# 常驻智能体实现方案（对齐 Monos）

状态：方案稿（2026-12-03），未实现。
范围：`apps/sidecar/pi-agent`、`apps/electron`、`apps/desktop`、`packages/automation-core`、`packages/pi-protocol`。
前置设计：`docs/agents/custom-agent-memory.md`（身份/记忆/习惯）、`docs/agents/bot-team.md`（多 Bot 协作，另行立项）。
参考实现：Monos in MonoCode（本地只读参考，路径见 §0.3；不引入其多 provider harness 与 `app` CLI）。

---

## 0. 结论与边界

### 0.1 一句话

在 kova 现有 harness 上增加**一等常驻会话**：它不属于任何项目，拥有独立的身份目录（SOUL/MEMORY）、可选的定时习惯，并能通过工具面调度普通项目会话；普通会话与子代理运行时保持现状。

### 0.2 不是新 harness

Monos 的常驻体本质是「普通 harness 会话 + 身份外置 + 控制面」，不是新执行引擎：

- 会话本身：`cwd=home`、权限 `auto`、终身一个 session（`monoWorkspace.ts:26-61`）。
- 身份资产：应用数据目录里的 `SOUL.md` / `MEMORY.md` / `habits.json` / `memory/`，不进仓库（`mono.rs:1-15`）。
- 上下文：每轮按 hash 只注入变化段；provider 上下文到 80% 时静默换新会话，用确定性 brief 接上（`monoRotation.ts`）。
- 调度：通过本地 `app` CLI 操作普通项目会话，完成结果分组回投（`agentApp.ts`）。
- 习惯：定时跑在隐藏临时会话，只有值得说的才回投（`monoHabits.ts:338-402`、`useMonoHabits.ts:149`）。

### 0.3 对 kova 的三个不照搬

| Monos 做法 | kova 决定 | 理由 |
|---|---|---|
| `app` 本地 CLI + 环境凭证 | 进程内工具组 `agent_sessions_*` | kova 自己就是 harness，无需子进程、凭证和命令解析；工具调用可审计、可门控 |
| Mono 作为独立 TUI/窗口会话 | 一等 sidecar session（`kind="agent"`） | 复用会话注册表、持久化、审批、压缩、SSE 流；不做第二套生命周期 |
| `cwd=home` + 全盘写权 | 独立 workspace + 项目 allowlist + 沙箱 writeRoots | 常驻体权限最大，必须显式收窄；项目外写操作应被审批或拒绝 |

### 0.3.1 为什么不用「长驻委派」当常驻体

kova 的 `subagent` 已有完整 resume（`docs/agents/subagent-conversation.md`），看起来最省事，但语义不合：

- 委派历史存档上限 100 条 / 约 2MB，且 `ownerSession` 绑定父会话；常驻体是终身对话，不能被父会话生命周期和历史上限约束。
- 委派是「临时工」身份：memory private 在 `<cwd>/.kova/agent-memory/`，没有独立 SOUL/CAS、没有 habits、没有跨项目 workspace。
- UI 上委派在「面板 → 子智能体」里，不是侧栏一等会话；常驻体需要自己的入口、状态和项目范围。

结论：**复用 `SubagentDefinition` 的 schema/能力解析，不复用 delegation 运行时**。常驻体是一等 session，`kind="agent"`。

### 0.4 明确不做（v1）

- 不做常驻 daemon/后台空转；「常驻」= 身份与记忆长期存在 + 有触发器（用户消息/习惯）。
- 不做 Bot 间群聊/接力（见 `bot-team.md`）。
- 不做 agent 自建 agent、agent 间互改身份/记忆（身份完整性硬边界）。
- 不做工作区 `.kova/agents` 定义（防仓库投毒）；常驻定义只在用户层。
- 不新增第二套记忆/定时存储；分别复用 `agent/memory.ts` 语义与 `automation-core`。
- v1 只支持本地项目；`projects` 里的远程/SSH 路径直接报错，不做跨机调度。

### 0.5 第二轮复核修正（2026-12-03，优先于后文）

对照 kova 现有代码逐点复核后，以下细节必须按本节实现；后文相关段落若与本条冲突，以本条为准。

1. **完成回投走 kova 的 prompt 队列，不直接 `dispatchPrompt`**
   Monos 把完成通知作为 `QueuedMessage` 入 UI 队列，等「发起轮结束 + 组内所有目标 settle」后再派发；通知本身是 user 角色消息，带 `monoSessionCompletion` 元数据，UI 在队列里显示「N sessions finished」。kova 对应做法：给 `enqueueTurn` 的 `msg` 增加 `agentCompletion`，扩展 `queueSnapshotSchema` 与 UI 队列行；等 `whenThreadIdle(agentThreadId)` 后再入队。不要在目标的 `onOutcome` 回调里直接对常驻会话 `dispatchPrompt`（重入且会抢在用户消息前）。

2. **常驻工具挂 `buildAgentExtensions`，不是 `buildTools`**
   `sessions/resolve.ts:229-260` 的 `buildAgentExtensions` 才是「主代理专属扩展组」的挂载点；`buildTools` 的 baseTools 会被 `Task` 委托继承，常驻调度工具若进 baseTools，子代理也能拿到会话控制面。记忆/灵魂/习惯/调度工具全部走 extensions，并在 execute 内二次校验 `run.sessionKind`。

3. **`list_sessions` 在 sidecar 侧过滤，不只靠前端**
   现在 `handlers/sessions.ts:760-777` 只过滤 `kind=side_chat`；`agent/agent_run` 会直接混进项目列表。改为默认过滤这两种 kind（保留 `includeAgents` 供设置页/详情使用），并扩展 `packages/pi-protocol/src/payloads.ts` 的 `sessionSummarySchema`：`kind` 枚举增加 `"agent" | "agent_run"`，新增 `agentId?: string`；`sessionSummaryOf` 同步投影。前端 `thread-list` 再做一次分组过滤。

4. **完成/习惯通知必须加 `pi-protocol` 哨兵**
   新增 `AGENT_REPORT_PREFIX = "[[agent-report]] "` 与 `AGENT_POST`（或同前缀）到 `packages/pi-protocol/src/transcript.ts`，并在 `sessions/transcript.ts`（history 投影、标题、搜索）、`search/search-index.ts`、桌面投影适配器统一过滤；否则内部通知会渲染成用户气泡。与现有 `SUBAGENT_REPORT_PREFIX` 同款纪律，不要两端各写一份判定。

5. **记忆不要新造一套读/写/搜索**
   复用 `agent/memory.ts` 的 `scoreLine`、`truncateMiddle`、`listRootMemoryFiles`、文件名校验与写入原子性；新增的是「实例目录解析 + 条目语义 + CAS + archive + 预算反馈」。实例记忆的预算（200 行/24KB）与现有文件注入预算（4K/12K）不同，单独一段 `agentMemory`，不要塞进 `memoryPromptBlock` 的 12K 总预算里。

6. **`mgmtResolveSession` 需要 `agentId`**
   `prompt-pipeline.ts:1572` 的签名目前只有 `(threadId, sessionId, cwd, projectId)`；`resolveSession` 也要加 `agentId`。习惯 runner 与调度工具都经它建会话；不要绕过管理队列直接 `resolveSession`（会破坏「会话准备段串行」的纪律）。工具里调用它时只等「会话已建」就返回，不等目标 turn 完成。

7. **习惯运行会话要有保留/清理策略**
   kova 的 automation run 会话默认持久化；`agent_run` 会话若每次保留会膨胀。约定：`kind="agent_run"`、`parentSession=常驻会话 id`，不进任何列表；每个 habit 只保留最近 20 个 run 会话（或 7 天），报告/`runHistory` 永久保留。删除 run 会话不得影响 habit 记录。

8. **身份文件写保护分两层**
   - 结构化写：`gateToolCall` 在审批前检查 `write/edit` 的 `realpath` 是否落在 `run.agentDir` 的身份文件/目录内，命中直接 block（提示 `agent_soul_update` / `agent_memory_*`）。
   - OS 写：`cwd=agent/workspace`，身份文件在父目录，不在 sandbox `writeRoots`（`externalDirs` 自动成为可写根，见 `pi-sandbox/src/policy.ts:83-88`），bash 默认写不进去；沙箱关闭时只剩提示词纪律，需在设置里明确告知。

9. **agent 模型/热重载**
   新建常驻会话时按 `agent.yml.model` 施加（参照 `automation/runner.ts` 的 `applyTaskModel`）；恢复会话保留用户已选的会话模型，不用 yml 覆盖。模型不可用则回落全局并告警。`agent.yml`/SOUL 变化 → 只对 `agentId` 匹配的 run `syncRunPrompt`；MEMORY 变化 → `queuePromptUpdates` 的 `agentMemory` 段；项目清单变化 → 重建 `externalDirs`、工具表与 sandbox plan（`invalidateSandboxPlans(run)`）。

10. **工具幂等与重入**
    `agent_sessions_start` 用 tool call id（execute 的 `_id`）作为 requestId 去重；同一次调用重试返回同一 sessionId。完成批次以 `run.turnId` 为 key；回调里只登记结果，投递用 `queueMicrotask`/`setTimeout(0)` 离开回调栈。

11. **`dispatchPrompt` 不能 await**
    它返回的 Promise 在目标 turn 结束后才 settle（见 `automation/runner.ts:168-190`）。工具里 `await dispatchPrompt` 会把常驻体这一轮卡到目标完成，完全违背「启动后立即返回」。正确做法：`await mgmtResolveSession(...)` 拿到 sessionId 后，`void dispatchPrompt(...).catch(...)` 后台跑，`onOutcome` 登记完成；工具立即返回 `{sessionId, groupId}`。目标启动被拒绝（队列满/模型错误）时，用失败的 completion 结果回投，而不是让工具抛错等目标。`agent_sessions_send` 同理。

12. **`dispatchPrompt` 需要「已受理」信号**
    队列满（`PROMPT_QUEUE_LIMIT`）时它只发 error chunk 就返回，不会调 `onOutcome`；自动化 runner 依赖 outcome 结算，常驻调度工具也会误以为已启动。给 `dispatchPrompt` 增加可选 `onAccepted`（或在队列满时同步抛错/返回 `{accepted:false,error}`）；`agent_sessions_start` 只在收到 accepted 后返回 sessionId，否则返回错误让模型重试/换目标。`onOutcome` 仍负责终态。

13. **常驻体不得拿到全局 personalization / scheduler / Task**
    `buildAgentExtensions` 现有三组对常驻体是越权的：`personalization_get/update` 改的是全局 `~/.kova/soul.md`、`rules.md`；`scheduler_*` 改的是应用级任务；`Task` 会绕开 `agent_sessions_*` 的边界。常驻体的 extensions 必须替换为：`agent_soul_*`（实例 CAS）、`agent_memory_*`、`agent_habits_*`（实例作用域）、`agent_sessions_*`（projects 范围）；全局组从常驻会话的工具表中移除（不是靠审批拒绝）。

14. **习惯运行的 baseTools 必须收窄，不只靠审批档**
    `toolPolicyProfile` 只把「需审批」的工具即时拒绝；`Task`、`scheduler_*`、`personalization_*`、子代理/技能管理组等并不在 `APPROVAL_REQUIRED_TOOLS` 里，习惯运行仍可能拿到它们。`agent_run` 的 baseTools 必须显式过滤：
    - 保留：`read/glob/grep/WebFetch/WebSearch/see_image` + `agent_memory_*`（记忆写入不受审批档限制）；
    - 移除：`Task` 及其管理组、`scheduler_*`、`personalization_*`、`subagent/skill/plugin` 管理组、`agent_soul_*`、`agent_habits_*`、`agent_sessions_*`；
    - `bash/write/edit` 是否在表里按 `toolPolicyProfile` 决定（read-only 可保留但会被审批档拒绝；更干净的是直接不下发）。
    "未下发"比"下发了再拒绝"更可靠：模型看不到工具就不会尝试，也少一次无效轮次。

15. **常驻会话禁用 app 级 handoff（v1）**
    `sessions/handoff.ts` 会 `sessionInsert` 一个新会话、把旧会话归档；常驻体会因此分裂成两条聊天，且新会话若没带 `agentId/kind` 会变成普通会话。v1 对 `sessionKind="agent"` 直接禁用 handoff（UI 入口隐藏、协议拒绝），上下文收敛只用 compaction（摘要留在同一会话）。若将来要支持「换新会话不丢身份」，必须让 handoff 复制 `agent_id/kind` 并把实例的 `sessionId` 指针改到新会话，且旧会话归档，不能并存。

---

## 1. 产品形态

- **多实例**：用户可创建多个常驻智能体，每个有名字、头像、颜色、SOUL、MEMORY、习惯、项目范围。
- **与项目分开**：常驻体不出现在项目会话列表；侧栏新增「智能体」区，项目区保持原样。
- **长期对话**：每个实例一条持续会话，重启恢复；上下文靠既有 compaction 收敛（不用 app 级 handoff），身份/记忆每轮可用。
- **可调度**：常驻体能列出、启动、续聊、读取、停止、归档其项目范围内的普通会话；完成结果分组回投到常驻聊天。
- **有习惯**：常驻体可创建定时任务；每次运行在隐藏会话，默认只读/工作区写，静默策略由 QUIET 标记控制。

---

## 2. 数据模型

### 2.1 实例目录

```
~/.kova/agents/                      # PI_AGENTS_DIR 可覆盖（测试用）
└── <agentId>/                       # id：^[a-z0-9][a-z0-9-]{0,63}$
    ├── agent.yml                    # 元数据（用户可编辑；UI 保存）
    ├── state.json                   # 应用管理：sessionId、lastSeenPostSeq、最近活动等（agent 不可写）
    ├── SOUL.md                      # 人格与常驻指令（用户可编辑；agent 走 CAS 工具）
    ├── MEMORY.md                    # 条目化主记忆（预算注入）
    ├── memory/
    │   ├── <topic>.md               # 主题笔记（按需 read/search，不注入）
    │   └── archive.md               # 溢出/过期条目（只检索，不注入）
    └── workspace/                   # 常驻会话 cwd（可写；agent 的临时工作区）
```

纪律：

- 身份文件**不放仓库**；`agent.yml` / `SOUL.md` / `MEMORY.md` / `memory/` 只能经 UI 或专用工具写。
- 工具侧只允许枚举路径（`SOUL.md`、`MEMORY.md`、`memory/<name>.md`）；`realpath` 后必须仍在实例目录内；拒绝符号链接逃逸。
- `workspace/` 允许普通 `write/edit`；实例根下其他路径由工具门控拒绝，提示改用 `agent_soul_update` / `agent_memory_*`。
- 原子写：临时文件 + rename；读取返回内容 hash，写必须带 `expectedHash`（CAS）。
- 备份：`apps/electron/main/backup-plan.ts` 当前按白名单收集 `~/.kova`（含 `memory`）；需把 `agents/` 加入收集/恢复清单，否则用户资产不会被 `.kovabk` 带上。

### 2.2 `agent.yml` schema

```yaml
id: release-bot
name: 发布管家
emoji: 🚢
color: "#7c8cf8"
description: 盯发布窗口和回归
enabled: true                  # 停用后不可打开/不跑习惯，但保留身份与历史
resident: true                 # 固定 true；保留字段以便未来与子代理定义合并
model: provider/modelId        # 可选；缺省继承全局默认
thinkingLevel: high            # 可选
projects:                      # 允许操作的绝对路径；可为空
  - /Users/x/repo-a
  - /Users/x/repo-b
tools: []                      # 可选；缺省 = 主代理工具面；列出时按名单收窄
skills: []                     # 可选白名单
mcpServers: []                 # 可选白名单
memory: private                # 常驻体固定 private（实例目录）
habitPolicy: read-only         # read-only | workspace-write | full；习惯默认档
```

- `projects` 是**授权清单**，不是 kova 项目记录；启动会话时要求路径属于已注册 kova 项目（否则报错「先加入项目」），避免侧栏出现游离目录。
- `state.json`（应用写，不进 YAML）：`{ sessionId?, lastSeenPostSeq?, lastActiveAt?, migration? }`。`sessionId` 不在 `agent.yml` 里，避免用户编辑/迁移时手滑改掉终身对话指针。
- 发现层：只扫 `~/.kova/agents/*/agent.yml`；无效条目返回 diagnostics，不阻断启动。签名（文件名+mtime+size）缓存，保存后失效。
- 与子代理定义**不共享发现层**：工作区层不得定义 `resident: true`；未来如需合并，只允许用户层/系统层。

### 2.3 会话绑定

新增 SQLite 列与索引行字段：

- `sessions.agent_id TEXT`（NULL = 普通会话）。
- `sessions.kind` 扩展：`"agent"` = 常驻前台会话；`"agent_run"` = 习惯隐藏运行；`"agent_session"` 不新增（被调度的普通会话仍是普通 kind）。
- `SessionRow` / `list_sessions` / `session_get` 增加 `agentId`、`kind`。
- `list_sessions` 在 sidecar 侧默认过滤 `kind === "agent" | "agent_run"`（参照现有 `side_chat` 过滤，`handlers/sessions.ts:760-777`）；`list_agents` 自己返回常驻会话 id，不依赖主列表。
- `packages/pi-protocol/src/payloads.ts` 的 `sessionSummarySchema`：`kind` 枚举扩展为 `"side_chat" | "agent" | "agent_run"`，新增 `agentId?: string`；`sessionSummaryOf` 同步投影。
- 两套 hostdb 同步：`apps/electron/main/data.ts`（宿主模式）与 `apps/sidecar/pi-agent/src/storage/hostdb/local.ts`（本地/测试）。迁移用已有 `tryRename`/`ALTER TABLE ... ADD COLUMN` 模式，默认 NULL，旧库无损。
- 转录 header 增加加性字段 `agentId`（恢复时以 DB 行为准，header 作为兜底）。

绑定规则：

- `new_session` 增加可选 `agentId`。带 `agentId` 时：忽略请求里的 `cwd/projectId`；cwd 固定为实例 `workspace/`；`projectId=null`；`kind="agent"`；写入 `agent_id`。
- 每个实例一条前台会话：若 `state.json.sessionId` 存在且会话可恢复，`new_session(agentId)` 返回已有会话，不重复创建；指针失效（会话被删）时创建新会话并更新指针。
- 恢复：`agent_id` 命中实例时注入实例上下文；实例已删除时保留会话、降级为普通会话并告警（不静默丢历史）。
- 删除实例：先停掉该 agent 名下正在跑的习惯/委派、禁用其 habit；默认归档前台会话、保留转录与记忆文件；不自动删除历史。删除记忆/目录必须二次确认。

### 2.4 工作区与沙箱

- 常驻会话 cwd = `~/.kova/agents/<id>/workspace`；`workspace/` 不存在时创建。
- `projects` 映射为 `run.externalDirs`（`ExternalDir[]`），用于指令/技能/知识读取与可写根；`configCwd` 仍为实例 workspace，实例记忆由独立段注入。
- `sandboxPlanForRun` 的 `writeRoots` 必须包含实例 workspace + `projects`（`externalDirs` 已自动进 writeRoots，见 `pi-sandbox/src/policy.ts:83-88`）；实例根下的身份文件在 workspace 父目录、天然不在 writeRoots，`bash` 默认写不进去；`write/edit` 由工具门控再拦一层。
- `bash` 仍走审批档；常驻体**不强制 `auto`**，沿用全局新会话默认审批档（默认 `ask`），用户在会话里自行切换。`auto/full` 是显式选择，不是常驻体默认。

---

## 3. 运行时

### 3.1 `resolveSession` 分支

`apps/sidecar/pi-agent/src/sessions/resolve.ts`：

- 增加可选入参 `agentId?: string`（`new_session`、工具、习惯 runner 共用）。
- 新建/恢复时：
  - `run.agentId`、`run.sessionKind="agent"`；
  - `run.cwd = agentWorkspace(agentId)`；`run.persistedCwd` 同值；
  - `run.externalDirs = agent.projects.map(...)`（去重、realpath、缺失路径给出 warning）；
  - `run.projectId = null`；
  - `run.agentFiles` 或 `run.agentContext` 快照（定义 + SOUL/MEMORY 读取结果）。
- `Running` 类型（`types.ts`）增加 `agentId?: string`、`agentDir?: string`、`agentRunKind?: "chat" | "habit"`、`agentContext?: AgentRuntimeContext`。
- `mgmtResolveSession`（`prompt-pipeline.ts:1572`）同步增加 `agentId` 透传；习惯 runner 与调度工具共用，不绕过管理队列。
- `list_sessions` 在 sidecar 侧默认过滤 `kind === "agent" | "agent_run"`（见 §2.3），UI 再做一次分组过滤；`list_agents` 返回常驻会话 id。

### 3.2 系统提示词注入

`agent/modes.ts` 的 `SYSTEM_PROMPT_BLOCK_KEYS` 增加两个段：

```
core → mode → agent → goal → personalization → appMode
     → memory → agentMemory → mcp → skills → instructions
     → designSpec → knowledge → externalDirs → capability
     → git → environment
```

- `agent` 段（稳定，变化时整体重写首条 system）：
  - `<agent_identity>`：名字、描述、项目清单与绝对路径、工作区路径；「你不是任何项目的会话」。
  - `<agent_soul>`：SOUL.md 全文（建议上限 8K 字符，超出截断并提示精简；文件硬上限仍走 CAS 工具的 256KB）+ 自改规则（只在用户明确要求时；先 `agent_soul_read` 拿 hash，再 `agent_soul_update`；冲突重读重放）。
  - `<agent_memory_rules>`：动作清单、主动保存、条目格式、不存密钥。
  - `<agent_habits_rules>`：只建议敢无人值守的习惯；说明会改动什么；添加前需用户同意。
  - `<agent_dispatch_rules>`：只在常驻前台会话可用；何时委派、目标范围、完成回投规则、不要自己重复做已委派的工作。
- `agentMemory` 段（易变，走尾部更新）：`MEMORY.md` 预算内正文 + 主题名目录 + 截断提示；不把主题正文注入。
- 绑定会话的 `personalizationPromptBlock` 只保留：回复风格、用户称呼、自定义风格、全局 `customInstructions`（`rules.md`）；**跳过**全局 `persona`（`~/.kova/soul.md`）与全局 assistantName——人格由实例 SOUL 接管，避免两套身份互相覆盖。全局规则仍生效，实例 SOUL 只补充「我是谁/我的项目/我的习惯」。
- 未绑定会话两个段均为空串，`filter(Boolean)` 后提示词**逐字节不变**（缓存回归测试）。
- `agentMemory` 加入 `VOLATILE_PROMPT_BLOCK_KEYS`，记忆写入只排队尾更新；`agent` 段变化才重写首条 system。
- 常驻会话不启用 goal 的「常驻条」语义？v1 允许 goal 模式，但默认 `agent` 模式；如启用 goal，沿用现有 goal 段。
- 热重载：`agent.yml`/SOUL 变化 → 只对 `agentId` 匹配的 run `syncRunPrompt(run, model)`；MEMORY 变化 → `queuePromptUpdates(run, [{key:"agentMemory", ...}])`；项目清单变化 → 重建 `run.externalDirs`、`reloadToolsForRun(run)`、`invalidateSandboxPlans(run)`。删除/停用实例 → 归档会话，不再注入 agent 段。

### 3.3 上下文收敛

- 不新造 rotation 逻辑。常驻会话走现有 `runCompaction`（**不用 app 级 handoff**，见 §0.5.15）：
  - 默认 `compactionStrategy` 保持现状；实例身份/记忆在系统提示词中，不依赖摘要保留。
  - 达到阈值时在同一会话内压缩；压缩摘要 + 系统提示词的 agent 段共同维持身份。
  - 若将来做「换新 provider 会话」，只允许在 provider/会话内部轮换，不对用户可见地重建 app 会话。
- 不把「每轮变化」的字段（轮次、时间、进度）放进 `agent` 段；全部走尾部提醒。

### 3.4 工具面

挂载点：`sessions/resolve.ts` 的 `buildAgentExtensions(run, baseTools, definitions)`（约 `:229-260`），**不要**进 `buildTools` 的 baseTools——baseTools 会被 `Task` 委托继承，子代理不应拿到会话控制面。新 `agents/tools.ts` 提供 `buildAgentTools(run)` 返回扩展组；双闸（注册时 + execute 时校验）：

| 工具组 | 可用会话 | 工具 |
|---|---|---|
| `agent_memory_*` | 常驻前台 + 习惯运行 | `agent_memory_add` / `replace` / `remove` / `read` / `search` |
| `agent_soul_*` | 仅常驻前台 | `agent_soul_read` / `agent_soul_update`（CAS） |
| `agent_habits_*` | 仅常驻前台 | `agent_habits_list` / `add` / `update` / `run` / `remove` |
| `agent_sessions_*` | 仅常驻前台 | `list` / `start` / `send` / `read` / `stop` / `archive` / `delete` |
| `agent_worktrees_*` | 仅常驻前台（P4） | `create` / `list` |

- 常驻前台判定：`run.agentId && run.sessionKind === "agent"`；习惯运行 `sessionKind === "agent_run"` 只给记忆组（`agentMemory` 段 + `agent_memory_*`），不给 soul/habits/dispatch 工具，也不在系统提示词里注入 habits/dispatch 规则（`agent` 段按 `runKind` 分支，额外注入 `<agent_habit_run>` 规则）。
- 常驻前台**替换**而非叠加现有全局管理组：移除 `buildPersonalizationTools`（改全局 soul/rules 会与实例身份冲突）、移除通用 `buildSchedulerTools`（由 `agent_habits_*` 接管）、默认移除 `buildSubagentTools` 的 Task 组；保留技能/插件/MCP 的只读能力。这样常驻体只能改自己的 SOUL/MEMORY/习惯，不能改全局设置。
- 目标校验：`agent_sessions_*` 目标必须是 `projects` 内的普通项目会话；拒绝 `kind=agent/agent_run/side_chat`、拒绝自己、拒绝当前运行中的同一目标重复删除。
- `tools` 白名单收窄：`agent.yml.tools` 非空时，从主工具面过滤；`Task` 默认关闭（常驻体用 `agent_sessions_*` 调度普通会话，不需要再套子代理）。
- 习惯运行的 baseTools 显式收窄（见 §0.5.14）：只留只读工具 + `agent_memory_*`，移除 Task/管理组/调度/个性化/灵魂/习惯/会话控制。不能只靠 `toolPolicyProfile` 的审批档。
- 工具描述用英文（与现有工具一致），UI 文案中文。

### 3.5 记忆

实现方式：**复用** `agent/memory.ts` 的 `scoreLine` / `truncateMiddle` / `listRootMemoryFiles` / 文件名校验 / 原子写；`agents/memory.ts` 只新增「实例目录解析 + 条目语义 + CAS + archive + 预算反馈」。实例记忆单独注入 `agentMemory` 段（200 行/24KB），不要并进现有 `memoryPromptBlock` 的 4K/12K 总预算。

格式（与 Monos 对齐，兼容普通文本）：

```markdown
- 2026-12-03 · 用户偏好中文回复
- 2026-12-01 · 发布分支冻结，只走 hotfix · until 2026-12-20
- ~~2026-11-20 · 用户偏好英文简报~~ · superseded 2026-12-03
```

- 写入：`- YYYY-MM-DD · fact` + 可选 ` · until YYYY-MM-DD`；一条一个事实，超过 1000 字符拒写。
- `add`：同事实去重；`replace`：子串唯一定位旧条目，划掉旧文并追加新条目；`remove`：删除错误条目（先写 archive 留痕）。
- `search`：跨 `MEMORY.md` + 主题 + `archive.md` 的行检索；支持 `since`（`7d/24h/2w` 或日期）；查询词 >= 3 字符，长查询需命中 2 词。
- 并发：同一 agent 的记忆/灵魂写入走**单一串行队列**（进程内 per-agent mutex，跨进程/窗口靠 `expectedHash` CAS 重试），避免前台聊天与习惯运行同时写丢更新。habit 运行与常驻聊天可能并发，这是必须项，不是优化。
- 预算：注入前 200 行 / 24KB，先到为准；超出部分不注入，尾部提示「N more lines did not load; move older detail into topic files.」
- 程序侧兜底：写入后若超出 400 行，按「已划掉 → 已过期 → 最老」顺序搬 `archive.md`；用户手写无日期行永不自动搬。
- 脱敏：写入前跑密钥/令牌/PEM/`Bearer` 等正则，命中替换为 `«redacted N chars»`；提示 agent 不要存密钥。
- 注入：`agentMemory` 段只放预算内正文 + 主题名单；`agent_memory_search` 按需检索全文。
- 与全局/工作区记忆的关系：常驻体主记忆进实例；项目事实仍可经既有 `memory_*` 写工作区记忆（如果 agent 在项目里工作）。注入时标注来源，避免混淆。

### 3.6 权限与安全边界

- 实例定义只允许用户层创建/删除；agent 工具不能创建/删除 agent，不能改其他 agent。
- `agent_soul_update` 只在 `sessionKind="agent"` 且 `agentId` 匹配时可用；习惯运行只读 SOUL。
- `agent_habits_*` 只在常驻前台；习惯运行不能创建新习惯。
- `agent_sessions_*` 只允许 `projects` 范围；默认不允许指定 `approvalLevel` 提升权限；新会话继承项目默认策略。
- 破坏性控制工具走审批：`agent_sessions_delete`、`agent_habits_remove`、`agent_soul_update` 加入 `APPROVAL_REQUIRED_TOOLS`（`ask`/`workspace-write` 档逐次确认；`auto-edit`/`auto` 按现有语义豁免）；`list/read/start/send/stop/archive` 不经审批（stop/archive 可恢复）。
- `write/edit` 到实例根身份文件被工具体拒绝，提示专用工具；`bash` 仍受审批档/沙箱约束。
- 完成回投、习惯报告都走内部哨兵前缀，UI 隐藏用户气泡，模型可见；不得把报告当作用户原话。

---

## 4. 习惯（Habits）

### 4.1 存储

复用 `packages/automation-core/src/types.ts` 的 `ScheduledTask`，增加：

```ts
agentId?: string;            // 归属常驻体；缺省 = 普通自动化
lastOutcome?: "posted" | "quiet" | "failed";
lastReport?: string;         // 最近一次报告，供下次运行提示词
source?: "user" | "agent";   // 谁创建（agent 创建需用户同意）
```

- 不另起 `habits.json`；`agent_habits_*` 是对 `automation-core` 管理通道的实例作用域封装，按 `agentId` 过滤。
- **权限上限**：`agent_habits_add/update` 只能使用 `agent.yml.habitPolicy` 允许的档位（默认 `read-only`）；agent 不能把习惯提到 `full`，提档必须由用户在设置页操作。否则 agent 可以自建一个无人值守的 full 任务绕过审批。
- 调度器、croner、补跑、单实例锁、并发闸（2）全部沿用；任务上限 30 不变。
- 每个任务仍保留 `workspaceDir`/`projectId`。习惯运行 cwd 默认实例 `workspace/`，项目通过 `projects` 允许访问；需要固定项目时在 habit 里写明路径。
- 数量与保留（对齐 Monos 的可用默认值）：每个 agent 最多 20 条 habit；错过超过 2 小时的触发只跳到下一次，不补跑；单次运行上限 1 小时；每个 habit 保留最近 20 条 run 记录。全局 30 条 automation 任务上限不变，agent habit 计入其中。
- run 会话：`kind="agent_run"`、`parentSession=常驻会话 id`，不进列表；每个 habit 只保留最近 20 个 run 会话（或 7 天），报告与 `runHistory` 永久保留。

### 4.2 运行

`apps/sidecar/pi-agent/src/automation/runner.ts` 增加 `agentId` 分支：

1. 加载 agent 定义、SOUL、MEMORY；不存在则任务失败并记录。
2. threadId 仍为 `automation:<taskId>:<entryId>`；`resolveSession(..., agentId, { runKind: "habit" })`，`kind="agent_run"`、`parentSession=agentSessionId`。
3. 首条 prompt 包一层 `<agent_habit_run>`：
   - 身份/SOUL/记忆摘要（同常驻注入，但省略 habits/dispatch 规则）；
   - 当前时间、上次运行时间与结果（`posted/quiet/failed` 一句话）；
   - 任务名与 instructions；
   - 要求：有值得说的才回复，否则恰好回复 `NOTHING_TO_REPORT`；回复前用 `agent_memory_*` 保存值得记住的事；不要声称自己做了没做的事。
4. `internal: true`（不触发 UserPromptSubmit 钩子）；无人值守审批档 `task.toolPolicyProfile`：
   - 默认 `read-only`；
   - 用户在 habit 上显式选 `workspace-write` / `full`；
   - 需要审批而被自动拒绝时，工具结果按现有 `automationDenyReason` 说明，运行继续收尾。
5. 超时/取消/失败沿用 runner；`lastOutcome` 写回任务；连续失败 3 次自动 disable，并在常驻会话投一条系统提示（新内部块）。

### 4.3 结果判定与回投

- `QUIET` 判定（对齐 Monos）：
  - 纯标记 / 标记被反引号或空白包裹 → quiet；
  - 先叙述后以标记结尾且总长 < 400 → quiet；
  - 其余含正文 → posted，去掉尾部标记。
- `posted`：
  - 写一条 `agent_post` 转录行（不占模型消息 seq，不进模型上下文）：`{ type:"agent_post", id, agentId, habitId, habitName, at, text, launches? }`；
  - `historyToUiMessages` 映射为 `data-agent-post` part；前端渲染成带 habit 名/时间的卡片；
  - 通过现有 `sendSessionsChanged`/SSE 让打开的常驻聊天实时出现。
- `quiet`：不写聊天；只更新任务 `lastOutcome`。
- `failed`：写 runHistory；不刷屏；下次运行提示词带上错误摘要。
- `while_you_were_away`：常驻会话收到下一条用户消息时，收集上次用户消息之后的 `agent_post`，作为前置内部消息注入（`<while_you_were_away>`，每条截 600 字，总数限 6 条）；规则「用户已看到，别复述，接着干」。注入后记录 `lastSeenPostSeq`（实例目录 `state.json` 或转录 meta）。

### 4.4 审批

- v1：习惯运行使用无人值守档位，需审批的动作直接拒绝（现有 `automation/policy.ts`），报告里说明「没做成什么」。
- P4：如需 Monos 式转投，在 `runner` 为 `agentId` 任务注册「审批转投」：pending interaction 复制到常驻会话，带 `relay` 元数据；用户在常驻聊天回答后回写原运行。该能力复杂，先不做。

---

## 5. 调度面（常驻体调度普通会话）

### 5.1 工具 schema

`agent_sessions_start`

```json
{
  "project": "/abs/path or project name",
  "prompt": "完整任务说明",
  "title": "可选；缺省自动",
  "model": "provider/modelId（可选）",
  "worktree": { "branch": "...", "base": "HEAD", "existing": false },
  "notify": true
}
```

- 返回 `{ sessionId, groupId, status: "accepted" }`，**不等待**目标运行完成。`model` 缺省继承常驻体当前模型；显式指定时校验可用。
- 目标会话是普通项目会话；默认出现在项目侧栏（用户可旁观），`hidden` 预留 P4。
- `prompt` 必须包含目标、路径、约束、验收标准；工具描述明确「不传就当作你已经知道」。

`agent_sessions_send`：`{ sessionId, prompt, steer?: boolean, notify?: boolean }`；运行中默认排队，`steer=true` 则并入当前轮。

`agent_sessions_read`：`{ sessionId, before?, limit?: 3, maxChars?: 4000 }`；返回最近若干 user/assistant 交换，不带工具结果全文；游标 `before` 用于翻旧。

`agent_sessions_list`：`{ project? }`；返回 id、title、cwd、busy、hasDraft、archived、lastUpdated。

`agent_sessions_stop|archive|delete`：`{ sessionId }`；先 stop 再 archive/delete；不能作用于常驻/习惯/侧聊会话。

`agent_worktrees_create`（P4）：`{ project, branch, base, existing }`。

### 5.2 实现路径

新增 `agents/dispatch.ts`，复用自动化 runner 的成熟路径：

1. 校验 `project` 在 `agent.projects`，解析为 kova 项目；`cwd` 取项目主目录（或指定 worktree）。
2. `threadId = agent-dispatch:<agentSessionId>:<uuid>`；`reqId = agent-dispatch:<uuid>`。
3. `mgmtResolveSession(threadId, undefined, cwd, projectId, agentId?)` 建会话；写标题；按 `agent.yml.model` 应用模型。`mgmtResolveSession`/`resolveSession` 需新增 `agentId` 透传（见 §0.5.6）。
4. `void dispatchPrompt(reqId, { threadId, sessionId, cwd, text: prompt, internal: false, origin: { kind:"agent", agentId } }, onOutcome).catch(...)`；**不要 await**（它会等目标 turn 结束）。`reqId` 用 tool call id 去重。
5. `onOutcome` 回调进入完成注册表（5.3）；工具立即返回 sessionId。启动被拒时登记一个 failed 结果，回投报告里说明。
6. `send`：按 sessionId 找到运行/空闲会话；运行中 `steer` 或排队；空闲直接 `dispatchPrompt`。
7. `read`：`readTranscript` + `windowTranscriptMessages` + `historyToUiMessages`，只提取文本，截断。
8. `stop`：`findRunBySession` → `dispatch("", { type:"abort", threadId })`；不在运行则 no-op。
9. `archive/delete`：复用 `handlers/sessions.ts` 的逻辑，抽出 session 管理 service，避免工具与协议两套实现。

### 5.3 完成回投（按 Monos 的队列语义，修正见 §0.5.1）

新增 `agents/completion.ts`，对齐 `monoSessionCompletion.ts` / `monoMessaging.ts` 的批次与队列行为：

- 注册表：`Map<targetSessionId, Watch>`，`Watch = { agentSessionId, groupId, targetSessionId, title, cwd, startedAt, reqId }`。
- 分组：同一次常驻 turn 内启动的多个目标共享 `groupId = run.turnId`；一个目标结束只移除自己，组内全部结束才投递。批次在「发起轮已结束」后才 release（`whenThreadIdle(agentThreadId)`），与 Monos 的 `closed` 语义一致。
- 投递：构造 `<agent_session_completion>`，包含每个目标的 title/id/状态/最后一条 assistant 正文（截 2000 字，批次总量 48K 上限）；以 **user 角色**入队，`msg` 增加 `agentCompletion` 元数据，`text` 前加 `AGENT_REPORT_PREFIX`（`pi-protocol` 单源判定），UI 队列行显示「N 个会话已完成」，不显示为用户气泡。
- 走 `enqueueTurn`（或 `dispatchPrompt` 的排队分支），不要从 `onOutcome` 回调里直接调 `dispatchPrompt`：回调中只登记结果；`release` 用 `queueMicrotask`/`setTimeout(0)` 离开回调栈，再由链节/队列在常驻空闲时派发。
- 常驻忙时排队；用户消息优先于完成通知（队列 FIFO；如需要可把 completion 放到队尾，不要插队）。
- 幂等：`groupId` 只投递一次；进程内 `delivered` 集合。P4 落盘 `~/.kova/agents/<id>/dispatches.json`，重启后把未完成目标标记 `unknown` 并投递一次，绝不重放目标任务。
- 目标被用户手动停止/归档：仍投递一次状态；常驻回复里确认，不重复承诺。

### 5.4 防递归与边界

- 工具只注入 `sessionKind="agent"`；习惯运行没有调度工具。
- 目标不能是 `agent`/`agent_run`/`side_chat`；不能是自己启动的同一目标重复 `start`（按 cwd+prompt hash 去重，返回已有 session）。
- 并发闸：每个常驻体同时「在跑 + 排队」的派发目标上限 4（可配置），超限时 `start` 直接报错让模型收敛；不要无限开新会话。
- 常驻体不能通过 `agent_sessions_*` 提升目标权限；目标沿用项目默认审批档。
- 用户消息优先：常驻体发出委派后，本轮结束即停，不轮询、不并行自己做同一任务（提示词纪律 + 工具描述）。
- 被调度会话的 threadId 用 `agent-dispatch:<agentSessionId>:<uuid>` 创建；UI 打开时靠 `findRunBySession` 反查。目标轮仍在跑时，`resolveSession` 只在旧线程静默后改绑，用户可能只看到历史、看不到实时流。v1 接受「完成后可读」，P4 再补按 sessionId 的线程事件/快照订阅，让旁观的会话实时刷新。

---

## 6. 协议与前端

### 6.1 协议消息

`apps/sidecar/pi-agent/src/protocol/protocol.ts` 增加：

```
list_agents                         → { agents: AgentEntry[], diagnostics }
get_agent { agentId }               → { agent: AgentEntry }
create_agent { definition|raw }     → 同款 list_agents 应答
update_agent { agentId, definition|raw, name? } → 同款
delete_agent { agentId, keepSession? } → 同款
agent_open_session { agentId }      → { sessionId, threadId, created }
get_agent_files { agentId }         → { soul, soulHash, memory, memoryHash, topics, ... }
set_agent_file { agentId, file, text, expectedHash } → { hash }
```

- `new_session` 增加 `agentId?`；`session` 应答增加 `agentId`、`kind`。
- `list_sessions` 增加 `agentId`、`kind`，且默认不返回 `agent/agent_run`（`includeAgents` 可选）；前端据此过滤。
- `AgentEntry` 至少包含：`id/name/emoji/color/description/projects/sessionId?/enabled/habitCount/lastActiveAt`，以及运行态 `status: "working" | "needs-you" | "idle"`、`activity?`（由会话 `busy`、pending interaction/审批、usage limit 推导，参照 `monoState`）。
- 事件：`agents_changed`（CRUD/文件变化）、`agent_post_added`（习惯报告）、`agent_dispatch_changed`（可选，P4）。

### 6.2 设置页

`apps/desktop/components/settings/components/` 新增：

- `agents-settings.tsx`：常驻体列表（头像/名字/项目数/习惯数/最近活动），新建/删除/启用。
- `agent-editor-page.tsx`：四个页签
  - SOUL：Markdown 编辑器 + hash 冲突提示；
  - 记忆：条目列表（日期/过期/划掉/来源）+ 新增/编辑/删除 + archive 视图 + 主题文件列表；复用 `memory-settings.tsx` 的组件与交互；
  - 习惯：复用 `automations` 卡片，按 `agentId` 过滤；显示三态与最近运行；
  - 项目：路径清单 + 添加/移除 + 缺失路径警告。
- 复用 `subagent-avatar-picker` 的预设/上传逻辑；头像存 `agent.yml` 或 kv（与子代理同款）。
- 不把常驻体混进「子智能体」页；单独「智能体」页签，避免语义混淆。

### 6.3 侧栏与聊天

- 侧栏新增「智能体」区（项目区之上或之下，默认项目之上）：每项头像 + 名字 + 状态点（working/needs-you/idle）+ 项目数；点击 `agent_open_session`。
- `thread-list` 过滤：`kind === "agent" | "agent_run"` 不进项目分组；`agent_run` 只在智能体详情/活动中出现。
- 常驻聊天页：
  - 头部：头像、名字、项目徽章；无项目归属；
  - 空态：介绍自己能做什么、提示在设置里加项目；
  - 习惯报告：`data-agent-post` 卡片（habit 名、时间、正文、启动的会话链接）；
  - 委派结果：工具结果卡片显示 sessionId/标题/状态；完成报告以普通 assistant 消息出现；
  - 审批/提问：沿用现有卡片；习惯运行被自动拒绝时不弹卡，报告里说明。
- 项目会话侧栏：被调度的会话正常出现；标题可加「由 <agent> 启动」的轻标记（不新增列，工具结果/转录 origin 即可）。

---

## 7. 分期与验收

### P0 基础（身份 + 常驻会话 + 入口）

触及：`agents/` 新模块（store/definitions/prompt）、`sessions/resolve.ts`（含 `buildAgentExtensions`）、`types.ts`、`hostdb.ts` + `data.ts` + `local.ts`、`protocol/handlers/{sessions,agents}.ts`、`protocol.ts`、`agent/modes.ts`、`packages/pi-protocol/src/payloads.ts`、设置页/侧栏。

验收：

- 用户创建 agent → 设置项目 → 打开对话；重启后会话/身份仍在。
- 非绑定会话系统提示词逐字节不变（快照测试）。
- 常驻会话不出现在项目会话列表；项目会话一切照旧。
- agent 目录 traversal/symlink 被拒；直接 `write` SOUL 被拒并提示专用工具。
- `agent_soul_read/update` CAS 冲突返回预期文案。

### P1 记忆条目化

触及：`agents/memory.ts`、`agents/tools.ts`、`agent/modes.ts` 的 `agentMemory` 段、设置页记忆页。

验收：

- add/replace/remove 幂等；`find` 多匹配拒绝；`until` 过期不再注入并搬 archive；预算截断提示出现；密钥写入被脱敏；主题文件可读可搜。
- 记忆写入只触发尾部更新，不重写首条 system（测试断言）。

### P2 习惯

触及：`packages/automation-core/src/types.ts`、`automation/{runner,runtime,mgmt-tools}.ts`、`agents/habits.ts`、`sessions/transcript.ts`、`historyToUiMessages`、前端卡片。

验收：

- 一个每 5 分钟 habit：quiet 不刷屏；posted 出现在常驻聊天；下次运行提示词带上次结果；漏跑补跑只补一次；单实例锁/并发闸不回归。
- 习惯运行不出现在项目会话列表；失败三次自动停用并提示。
- `while_you_were_away` 在用户下一条消息前注入且不重复。

### P3 调度面

触及：`agents/dispatch.ts`、`agents/completion.ts`、`sessions/resolve.ts`（extensions）、`prompt-pipeline.ts`（`mgmtResolveSession` 透传）、`sessions/prompt-queue.ts`（`agentCompletion` 元数据）、`packages/pi-protocol/src/{queue,payloads,transcript}.ts`、前端队列行/工具卡/报告卡。

验收：

- 常驻体启动一个项目会话 → 返回 sessionId；用户在项目侧栏看到会话并旁观。
- 目标完成后，常驻体收到一条分组报告并回复；多目标同轮只回一条；用户手动停止也回一条。
- 目标越界（非 projects/其他 agent/习惯）被拒；常驻体不能停自己。
- 进程重启后不重复投递（P4 落盘前，至少内存去重与明确 limitation）。

### P4 打磨（可选）

- 调度 watcher 落盘与崩溃恢复。
- 习惯审批转投到常驻聊天。
- worktree 工具、artifact/reaction 规则、IM 出口。
- 常驻会话 fork 策略（v1 禁止，避免两条终身对话）。

---

## 8. 测试策略

- **提示词快照**：未绑定会话默认提示词逐字节不变；绑定会话只多 `agent`/`agentMemory` 段；`agentMemory` 变化走尾部更新。
- **目录安全**：`../`、绝对路径、符号链接、`memory/../../` 全部拒绝；大小上限；并发 CAS 冲突。
- **记忆表驱动**：普通行兼容、find 多义、过期搬运幂等、archive 只增不丢、脱敏正则集。
- **习惯判定**：QUIET 三种输入；posted/quiet/failed；补跑；连续失败停用。
- **调度**：创建/发送/读取/停止；目标校验；分组投递一次；常驻忙时排队；重启不重放。
- **数据库迁移**：旧库无 `agent_id` 列 → 启动 ALTER；两套 hostdb 结果一致。
- **UI**：项目列表过滤、智能体区、记忆页、habit 卡、委派结果卡；visual gate。
- 环境变量：`PI_AGENTS_DIR`（临时目录）、`PI_MEMORY_DIR`、`PI_IDENTITY_DIR`；测试不碰真实用户目录。

---

## 9. 风险与对策

| 风险 | 对策 |
|---|---|
| 常驻体权限最大，易越界写 | 独立 workspace + projects allowlist + sandbox writeRoots + 身份文件写拒绝 + 审批档 |
| 仓库投毒定义常驻体 | 只允许 `~/.kova/agents` 用户层；工作区 `.kova/agents` 不参与发现 |
| 提示词缓存被记忆写入打爆 | `agent` 稳定段 + `agentMemory` 尾部更新；未绑定会话字节不变 |
| 台账重复/丢失 | 分组 groupId 幂等；P4 落盘 dispatches.json；重启标记 unknown 不重放 |
| 习惯无人值守改坏东西 | 默认 `read-only`；写档显式选择；报告说明未做项；连续失败停用 |
| 与 `MAX_RESIDENT_SESSIONS`（内存驻留会话）命名混淆 | 代码统一用 `agentId` / `sessionKind="agent"`；文档称「常驻智能体」，不叫 resident session |
| 会话历史无限增长 | 复用 compaction（常驻体禁用 app 级 handoff）；记忆是长期层，转录是短期层 |
| 删除 agent 导致历史孤儿 | 默认归档会话、保留文件；恢复入口；不自动删转录 |
| 被调度会话旁观不实时 | v1 接受完成后可读；P4 补按 sessionId 的线程事件/快照订阅 |
| 完成通知插队/重入 | 走 prompt 队列；批次在发起轮结束 + 目标全 settle 后释放；回调只登记 |

---

## 10. 待确认（已有推荐默认）

1. **定义体系**：独立 `~/.kova/agents` + 复用子代理 schema（推荐），还是直接把 `resident: true` 混进子代理三层发现？（不推荐，工作区可定义有安全风险）
2. **习惯默认档**：`read-only`（推荐）还是 `workspace-write`？`full` 只允许单任务显式选择。
3. **委派会话可见性**：默认出现在项目侧栏（推荐，用户可旁观），还是默认隐藏只在常驻聊天出现？
4. **审批转投**：P2 就做，还是 P4？（推荐 P4；P2 先自动拒绝 + 报告）
5. **常驻体能否使用 `Task` 子代理**：建议默认关闭，统一走 `agent_sessions_*`；需要时在 `agent.yml.tools` 显式打开。

---

## 11. 参考点位

| 主题 | Monos | kova 对应 |
|---|---|---|
| 实例目录合同 | `src-tauri/src/mono.rs:1-15,88` | `agents/store.ts`（新） |
| 身份/记忆注入 | `src/features/monos/model/monoFiles.ts:313-367` | `agent/modes.ts` + `agents/prompt.ts` |
| 上下文轮换 | `src/features/monos/model/monoRotation.ts` | `agent/context.ts`（compaction；常驻体禁用 app 级 handoff） |
| 习惯运行/QUIET | `src/features/monos/model/monoHabits.ts:338-402` | `automation/runner.ts` + `agents/habits.ts` |
| 习惯调度器 | `src/app/hooks/useMonoHabits.ts:149-315` | `automation-core` scheduler + `automation/runtime.ts` |
| 调度 CLI 动作 | `src/features/agent-app/model/agentApp.ts` | `agents/dispatch.ts` + 工具组 |
| 项目会话创建 | `sessions.start` | `mgmtResolveSession` / `resolveSession` |
| 子代理对话/resume | — | `subagent/subagent.ts`、`docs/agents/subagent-conversation.md` |
