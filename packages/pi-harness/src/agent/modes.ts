/**
 * 模式系统：
 * - agent：正常执行，工具全集 + plan_enter
 * - plan：只读勘察（read/glob/grep/bash/WebFetch/WebSearch/Question）+ plan_write/plan_exit
 *
 * 计划三件套：
 * - plan_enter：agent → plan，热换 systemPrompt/tools，立即推 planningState 让 UI 跟随
 * - plan_write：把计划 Markdown 写进当前会话计划文件（首写定名，之后整体覆盖；可与其他工具并批）
 * - plan_exit：HITL 退出——execute 内挂起等待用户批准（批准=回 agent 模式同一轮直接实施；
 *   拒绝=留在 plan，有修改意见则同轮修订后再次申请，无意见则停止本轮）。模式级门控：
 *   不受 approvalLevel 影响，"完全访问"也要确认
 *
 * 规则：
 * - plan_enter / plan_exit 必须独占 assistant 消息的 tool call 批次（beforeToolCall 拦截）
 * - plan_enter 仅 agent 模式可用；plan_write / plan_exit 仅 plan 模式可用
 * - 切换不重建 Agent：热替换 agent.state.systemPrompt / agent.state.tools，并同步
 *   beforeToolCall 捕获的活循环上下文（run.loopContext），轮中切换本轮立即生效
 * - plan 模式只读是代码保证：write/edit 在 beforeToolCall 一律拦截（不依赖工具表
 *   新鲜度），计划文件只能由 plan_write 写到系统定好的路径，无需逐工具审批
 * - plan_exit：批准 = 回 agent 同轮实施；用户拒绝且带修改意见 = 留在 plan 修订后
 *   再次申请（计划文件保留、本轮继续）；拒绝但不填意见 = 按停止处理（abort 本轮，
 *   计划文件保留）；Stop/新 prompt 清理（settledBy=clear）= 按拒绝结算，文件保留、
 *   不额外 abort
 *
 * 计划文件持久化：首写落盘 `<cwd>/.kova/plans/<YYYY-MM-DD>-plan-<标题>.md`
 * （选中了工作区 → <工作区>/.kova/plans/；未选 → run.cwd 兜底为用户主目录；
 * 同日同标题已存在时追加 -2/-3，避免不同会话互相覆盖）。
 * 下一轮 plan_enter 重开时路径重置（新文件）；批准后路径保留，实施阶段可回读。
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { configCwdFor, samePath } from "./projects";
import { map, obj, opt, str } from "@earendil-works/pi-schema";
import { randomUUID } from "node:crypto";
import { tagDiagnostic } from "./tool-diagnostics";
import type {
  AgentMessage,
  AgentTool,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from "@earendil-works/pi-agent-core";
import { SYSTEM_PROMPT_CORE, environmentPromptBlock, systemPromptCore } from "../tools/tools";
import { getRunCodeTool } from "../tools/ptc/run-code-tool";
import { ptcParentOf } from "../tools/ptc/child-bridge";
import { fileDate, sanitizeFileName } from "./artifact-naming";
import { kvSet, sessionPrefsSet } from "../storage/hostdb";
import { beginInteraction, settleInteraction } from "../sessions/pending-interactions";
import { noteSessionToolActivity } from "../sessions/session-activity";
import { summarizeToolArgs } from "../subagent/delegation";
import { SUBAGENT_MGMT_TOOL_NAMES } from "../subagent/subagent-mgmt-tools";
import { SKILL_MGMT_TOOL_NAMES } from "../skills/skill-mgmt-tools";
import { DESIGN_THEME_MGMT_TOOL_NAMES } from "../design-md/mgmt-tools";
import { SKILL_USE_TOOL_NAME } from "../skills/skill-use-tool";
import { PLUGIN_MGMT_TOOL_NAMES } from "../plugins/plugin-mgmt-tools";
import { hostCapabilityApprovalRequired, isHostCapabilityToolName } from "../plugins/host-capabilities";
import { PERSONALIZATION_TOOL_NAMES } from "./personalization-tool";
import { getAutomationPolicy, automationDenyReason } from "../automation/policy";
import {
  isPathBearingWrite,
  writeTargetInsideWorkspace,
  writeTargetPath,
} from "./workspace-boundary";
import {
  commandMatchesRules,
  deriveCommandRules,
  displayRoot,
  isWriteRootAllowed,
  loadWriteRoots,
  matchingWriteRoot,
  rememberCommand,
  rememberWriteRoot,
} from "../permissions/write-roots";
import { autoReviewDenyReason, reviewFactsOf, runAutoReview } from "../permissions/auto-review";
import {
  classifyShellCommand,
  isAutoApprovableBashCommand,
  type ShellOperationClass,
} from "../permissions/shell-policy";
import { getSandboxConfig } from "../permissions/sandbox-config";
import { invalidateSandboxPlans } from "../permissions/sandbox-plan";
import { setLeadingSystemMessage } from "./context";
import { logAt, logErr } from "../log";
import { buildHookPayload, fireHookEvent, hookRunOptions, runHooks } from "./hooks";
import { personalizationPromptBlock } from "./personalization";
import { appModePromptBlock, type AppMode } from "./app-mode";
import { gitPromptBlock } from "./git-prompt";
import type { ThemeRef } from "../design-md/store";
import { memoryPromptBlock } from "./memory";
import { cancelPendingMcpApprovals, mcpPromptBlock } from "../mcp/mcp-tools";
import { skillsPromptBlock } from "../skills/skills";
import { instructionsPromptBlock } from "./instructions";
import { designSpecPromptBlock } from "./design-spec";
import { knowledgePromptBlock } from "./docs-index";
import {
  activeExternalDirs,
  externalDirLabel,
  externalDirsPromptBlock,
} from "./external-dirs";
import {
  PROMPT_UPDATE_MARKER,
  isPromptBlockUpdateMessage,
  type ExternalDir,
} from "pi-protocol";
import { sendEventChunk, isPromptActive } from "../protocol/stream";
import { displayPath } from "../tools/open-file-tool";
import { CODE_COMMENT_TOOL } from "../tools/code-comment-tool";
import { hasDesktopUi } from "../runtime-mode";
import {
  GOAL_TOOL_NAMES,
  isContractUnsettled,
  isGoalToolName,
  type Goal,
} from "../goal/goal-state";
import {
  buildGoalTools,
  getGoal,
  markGoalWorkSeen,
  pauseGoalOnModeExit,
  setGoalContextRefresher,
} from "../goal/goal";
import { GOAL_MODE_PROMPT, goalPromptBlock } from "../goal/prompt";
import type {
  ApprovalLevel,
  PlanningState,
  Running,
  SessionMode,
} from "../types";

/** 计划三件套工具名：enter = 进入；write = 写计划文件；exit = 申请退出（HITL） */
export const PLAN_TOOL_NAMES = {
  enter: "plan_enter",
  write: "plan_write",
  exit: "plan_exit",
} as const;

/** 五档字面量的宽松规整：库里的偏好值、协议消息、投影行都经这里收口。
 *  加枚举值时只改这一处——散落各处的 `x === "a" || x === "b"` 白名单是这类
 *  改动最典型的静默漏改点（新值不报错，只是被悄悄丢成旧档） */
export function normalizeSessionMode(raw: unknown): SessionMode {
  return raw === "plan" || raw === "ask" || raw === "goal" || raw === "team" ? raw : "agent";
}

/** 问答档唯一的出口工具：模型调用它只是**提议**切回编码档，不自己切。
 *  切档会当场把系统提示词与工具表一起换重，那正是问答档要避免的事，所以这个
 *  决定权留给人（与 plan_exit 的 HITL 同一路子），前端渲染成 composer 上的一个 chip */
export const ASK_NEEDS_WORK_TOOL_NAME = "ask_needs_work";

/** 必须独占批次的模式切换工具（plan_write 是纯落盘动作，可并批） */
const MODE_EXCLUSIVE_TOOL_NAMES = new Set<string>([
  PLAN_TOOL_NAMES.enter,
  PLAN_TOOL_NAMES.exit,
  ASK_NEEDS_WORK_TOOL_NAME,
  GOAL_TOOL_NAMES.propose,
  GOAL_TOOL_NAMES.complete,
  GOAL_TOOL_NAMES.blocked,
]);

/** 仅 plan 模式可用的工具 */
const PLAN_ONLY_TOOL_NAMES = new Set<string>([
  PLAN_TOOL_NAMES.write,
  PLAN_TOOL_NAMES.exit,
]);

/** 仅 goal 模式可用的出口工具（见 goal/goal.ts） */
const GOAL_ONLY_TOOL_NAMES = new Set<string>([
  GOAL_TOOL_NAMES.propose,
  GOAL_TOOL_NAMES.complete,
  GOAL_TOOL_NAMES.blocked,
]);

/**
 * 目标协商阶段的只读边界：验收标准还没定下来时，这一轮的产出是契约不是代码。
 *
 * 只拦 write/edit 而不拦 bash，与 plan 档同一取舍：「测试跑不跑得起来」这类判断
 * 正是拟定可验证标准的前提，把 bash 一并封掉会让模型只能提出没法验证的标准。
 */
const GOAL_NEGOTIATION_MUTATING_TOOLS = new Set([
  "write",
  "edit",
  "kb_write",
  // 契约没定下来前不派活/复制/改组织态：先把可验收的标准谈清楚。
  "session_create",
  "session_send",
  "session_fork",
  "session_rename",
  "session_archive",
]);

/**
 * 不进「这条目标动过手」台账的工具：它们不改变工作区的任何状态，因此不能作为
 * goal_complete 完成声明的依据。Question 是唯一一个——模型问完用户什么也没做，
 * 下一轮照样得真干活才能标完成。
 */
const GOAL_WORK_EXEMPT_TOOLS = new Set(["Question"]);

/** plan 模式允许的工具：只读（含联网勘察 WebFetch/WebSearch）+ bash（承诺仅用于勘察，靠提示词约束）+ Question（规划正需要澄清提问）+ use_skill（加载技能指令，只读动作）+ kb_search/kb_read（知识检索，只读）+ see_image（视觉辅助看图，只读动作；开关关闭时工具不在 baseTools，本名单对过滤结果无影响）+ code_comment（只读行级评论，不写盘） */
const CONTRACT_TOOL_NAMES = new Set(["read", "glob", "grep", "bash", "WebFetch", "WebSearch", "Question", SKILL_USE_TOOL_NAME, "kb_search", "kb_read", "see_image", CODE_COMMENT_TOOL]);

/** 问答模式允许的工具：CONTRACT 去掉 bash。bash 能写工作区，留着就破了只读边界——
 *  问答档的安全保证是"结构性的"（工具表里根本没有写类工具），不是靠提示词自觉。
 *  保留 read/glob/grep 是因为"这个函数在哪调的""这个报错什么意思"这类问题
 *  必须能读代码才能答（对齐 Cursor 的 Ask / Claude Code 的 Manual 档：只读，非无工具）。
 *  code_comment 同样摘掉：问答档的交付物是文字答案，落评论会在会话里
 *  留下产物（行内卡 + 轮尾汇总卡），而且模型会拿它替代正文回答——"这段代码有没有
 *  问题"该直接答，不该顺手留一串意见。 */
const ASK_TOOL_NAMES = new Set(
  [...CONTRACT_TOOL_NAMES].filter(
    (n) => n !== "bash" && n !== CODE_COMMENT_TOOL,
  ),
);

/** 仅问答模式可用的出口工具（见 buildAskTools） */
const ASK_ONLY_TOOL_NAMES = new Set([ASK_NEEDS_WORK_TOOL_NAME]);

/** 团队档（队长）的 wire 名：teams/tools 的常量不能 import 进来（teams/control →
 *  subagent/delegation 的依赖链与 modes 有成环风险），字面量 + 注释对齐。 */
const TEAM_MODE_TOOL_NAME = "team";

/** 团队档（队长）允许的基础工具：同 ASK 的只读子集（read/glob/grep/WebFetch/
 *  WebSearch/Question/skill_use/kb/see_image），外加 team 工具（subagentTools 过滤）。
 *  队长的产出是编排动作与汇总文本，不落工作区文件；write/edit/bash/Task/
 *  session_* 全部结构性缺席。 */
const TEAM_LEAD_TOOL_NAMES = new Set(ASK_TOOL_NAMES);

/** 团队模式结构性拦截的写类工具：工具表已不下发，这里是第二道闸——
 *  轮中切档前模型可能还带着旧 schema（与 plan/ask 同一理由）。Task 组也拦：
 *  队长用 Task 套娃 = 绕过 worktree 隔离。 */
const TEAM_MODE_MUTATING_TOOLS = new Set([
  "write",
  "edit",
  "bash",
  "kb_write",
  "computer_act",
  "session_create",
  "session_send",
  "session_fork",
  "session_rename",
  "session_archive",
  "session_interrupt",
  // Task / TaskWait / TaskList / TaskStop / SendMessage（见 subagent/delegation.ts）
  "Task",
  "TaskWait",
  "TaskList",
  "TaskStop",
  "SendMessage",
]);

/** 问答模式结构性拦截的写类工具：工具表里已不下发，这里是第二道闸——
 *  轮中切换前模型可能仍带着旧 schema（与 plan 模式同一理由） */
const ASK_MODE_MUTATING_TOOLS = new Set(["write", "edit", "bash", "kb_write"]);

/* ------------------------------- 系统提示词 ------------------------------- */

const PLAN_MODE_PROMPT = [
  "You are operating in Plan mode. The deliverable of this mode is the session plan file, not a chat answer: research with the read-only tools, then call plan_write with the complete implementation plan in Markdown (written in the user's language), then call plan_exit to request approval.",
  "Explore before you ask: read the workspace first, and do not ask the user for facts you can look up yourself. Do not guess when a decision is still open — ask about every open decision in one round, and if you do assume a default, write it into the plan as an explicit assumption.",
  "Do not end a turn by saying you will plan it now — research first, then either ask a question, or write the plan with plan_write and then call plan_exit to request approval.",
  "Project files cannot be modified in Plan mode — write/edit are blocked by the system, and plan_write stores the plan at a system-chosen path (you never pass a file path).",
  "Bash must not modify project files here either — no redirection, heredocs or sed -i.",
  "Include a verification section in the plan: the exact commands to run after implementation, what each covers, and whether a full build is necessary. If the project defines its own verification commands, use those.",
  "If the user approves plan_exit, you are back in Agent mode — start implementing immediately. If the user rejects it with written feedback, stay in Plan mode: revise the plan with plan_write to address that feedback, then call plan_exit again. Never call plan_exit again without revising the plan. If the user dismisses it without feedback, this turn stops; do not continue working.",
].join("\n");

const AGENT_MODE_PROMPT =
  "You are operating in Agent mode: carry out the requested work to completion with the available tools, and report the result clearly when it is done. " +
  "If the request needs several steps, finish them in this run rather than pausing midway to check in; stop only once the job is complete or progress is genuinely blocked. " +
  "When the user asks for comments or annotations on code lines, call code_comment for each comment instead of editing the file to add explanatory comments. " +
  "Parallel teammates: when the user asks to split work across multiple parallel agents/teammates (multi-agent, 并行, 团队), prefer the `team` tool over several Task calls — team delegates each piece to a full conversation in its own managed git worktree (real isolation), then you review, accept, and merge. " +
  "If the `team` tool is absent, or delegate fails because the workspace is not a git repository, say exactly that and how to fix it (agent teams need a git repo: git init + an initial commit, or register the folder as a project, then retry) — and label any shared-workspace Task parallelism you fall back on as `no isolation` in plain words. " +
  "Independent conversations: `session_create` opens a separate persistent conversation in this project and `session_send` continues one. Use them only when the user explicitly asks to create or contact another conversation, or wants work to continue in a separate thread — for work that should return in this turn, use Task instead. `session_wait` is the only completion signal; `needs_attention` means the other conversation is waiting for the user, so report it and never answer for them. A conversation you create cannot create further conversations.";
export { AGENT_MODE_PROMPT };

/**
 * 团队模式（队长档）：与 Claude agent teams 的 delegate mode 同型——队长被
 * 限制为纯编排，不自己改代码/跑命令；活由成员在各自受管 worktree 里干。
 * 工具表结构性收窄（toolsForMode 的 team 分支），这里的提示词只讲纪律与流程。
 */
const TEAM_MODE_PROMPT = [
  "You are operating in Team-lead mode: you coordinate a Kova agent team and do NOT modify code or run commands yourself.",
  "Before creating a team, check that the request needs at least two independent code-changing tasks that can own disjoint files and benefit from separate worktrees. If it is read-only research, an audit, a single small edit, or the tasks overlap, do not delegate: say why and suggest switching back to Agent mode (Task subagents or direct edits are cheaper and faster).",
  "Members work in their own managed git worktrees with their own conversations and approvals; in a non-Git project workspace delegate automatically falls back to directory-snapshot copy isolation (no branches/commits, acceptance syncs file diffs). Split the goal into independent tasks with the `team` tool, delegate, then track progress:",
  "- `team status` / `team wait` to follow progress and read reports; `team message` to correct or unblock a member (urgent only when truly time-sensitive). For dependent work, add tasks with task_add + dependsOn and spawn them only after those dependencies complete; delegate is only for independent parallel tasks.",
  "- Teammates can share a blackboard (team note_add/note_list; teammates use team_board), message each other (team_peer), and claim ready pending tasks (team_task). Pass autoClaim=true to delegate when you want finished teammates to pick up the next ready pending task automatically.",
  "- When a member reports done: review its report and diff summary, then `team accept` (commits on the member's branch) and `team merge` (merges into this workspace's branch). Merge conflicts STOP the merge by default — list the conflicting files and tell the user; only pass conflictStrategy=ours|theirs when the user explicitly approves automatic conflict resolution. Use `team pr` to push an accepted branch and open a PR when gh is available; `team done` auto-cleans merged worktrees.",
  "- A member showing needs_attention is waiting for the USER (approval/question). Never answer for them; tell the user to open that member's session.",
  "- `team done` ends the team after everything is accepted/merged; it also returns you to Agent mode, where you run the project's checks, then summarize: goal, per-member outcomes, merged commits, verification results, and remaining risks.",
  "Rules: do not spawn Task subagents or raw sessions for the team's work; do not edit/write/bash (the toolset is restricted and calls are blocked); keep tasks independent so members never touch the same files; if the user asks for work outside the team, suggest switching back to Agent mode.",
].join(" ");
export { TEAM_MODE_PROMPT };

/** run_code 开启时的执行纪律：讲能力与输出语义，时机只留「调用序列能否预告」这一条边界。 */
const PTC_PROMPT_BLOCK = [
  "## Programmatic tool calling",
  "`run_code` runs a JavaScript async function body in a sandbox; call tools with `await tools.<name>(args)` and output with `text()`, `image()`, `console.log()` or `return`. Only what you output — `text()`, `image()`, `console.log()` or `return` — comes back; child call results never enter the model context, so filter, join and count inside the script.",
  "- `await api(\"<tool-or-namespace>\")` / `await api({ query: \"what you want to do\" })` shows signatures before the first call without calling anything; use it when the tool list you were given is abbreviated or unfamiliar.",
  "- It cannot call edit/write/bash: file changes and commands stay on the direct tools.",
  "- Direct tools are offered alongside this one, so batch into run_code only when the call sequence is known before you see the results — several files or queries in one step, a loop or pagination, a large result you only need part of, or several MCP tools. When each step depends on the previous result, read with a direct call and decide again.",
  "Example — the same read over several files, answered in one call:",
  "```js",
  "const parts = [];",
  'for (const file_path of ["src/a.ts", "src/b.ts", "src/c.ts"]) {',
  "  const r = await tools.read({ file_path });",
  "  parts.push(`## ${file_path}\\n${r.output}`);",
  "}",
  'text(parts.join("\\n\\n"));',
  "```",
].join("\n");

/** 验证策略：通用层只定义"何时验、选什么、怎么如实报告"，具体命令交给项目指令。 */
export const VERIFICATION_POLICY = [
  "Verification:",
  "- Verify before claiming the requested work is complete, not after every edit.",
  "- Pick the cheapest check that actually covers the change - typecheck, lint, a targeted test, then build; use the project's own verification commands when it defines them.",
  "- Do not run a full production build while the user is still iterating or a dev server is running unless the user explicitly asks; if a build is the only meaningful check, say why before running it.",
  "- Report what you ran, what passed, and what you skipped. Never claim verification you did not perform; when something fails, find the root cause before fixing - never blind-patch or hide errors.",
].join("\n");

/** 问答模式的系统提示词：身份段换掉"coding agent"，纪律段只留"读—答—不动手"。
 *  静态核心里剔掉 taskTracking / subagents 两段（见 systemPromptCore）——那六行
 *  子代理说明和多轮委派纪律是"工程味"的主要来源，问答场景整段无意义 */
const ASK_MODE_PROMPT = [
  "You are operating in Ask mode. The user is asking a question and wants an answer, not work performed on their project.",
  "Answer directly. Read files when the answer genuinely depends on them, then reply in prose. Do not run commands, do not modify anything, and do not narrate a plan you are about to carry out.",
  "A question is not a task: never create a plan or todo list, never delegate to a subagent, never treat answering as the first step of a larger job.",
  "Project files cannot be modified in Ask mode — the system blocks it. If the request really does require changing the project, say so in one sentence and call ask_needs_work to offer switching to Agent mode; do not attempt the work yourself.",
].join("\n");

/** 问答/团队档的静态核心取段：身份/纪律/收尾/沟通四段保留（纪律段里的读码与代码风格，
 *  以及收尾段的「任务没做完别停」对团队队长仍然有用），任务追踪与子代理两段整段剔除 */
const ASK_CORE_SEGMENTS = ["identity", "discipline", "finishing", "communication"] as const;

/** 环境事实段只用到模型的这三个字段；pi-ai 的 Model<Api> 结构兼容，调用侧直接传 */
export type PromptModelInfo = { provider: string; id: string; name?: string };

/** 系统提示词段键：数组顺序就是拼接顺序。静态核心在前、宿主事实在后，
 *  是缓存前缀不变式的一部分；改动顺序等于改所有会话的提示词字节。 */
export const SYSTEM_PROMPT_BLOCK_KEYS = [
  "core",
  "mode",
  "goal",
  "personalization",
  "appMode",
  "memory",
  "mcp",
  "skills",
  "instructions",
  "designSpec",
  "knowledge",
  "externalDirs",
  "capability",
  "git",
  "environment",
] as const;
export type SystemPromptBlockKey = (typeof SYSTEM_PROMPT_BLOCK_KEYS)[number];

export type SystemPromptParts = {
  prompt: string;
  blocks: Record<SystemPromptBlockKey, string>;
};

/** 允许尾部更新（隐藏提醒）的段：技能目录、外部目录、项目指令、记忆与 MCP 服务器
 *  清单都是事实/知识清单，变化不影响权限或模式；改写首条 system 会让整段对话
 *  缓存全废。MCP 段只列"启用了哪些服务器"（真正的工具声明在 mcp 网关里），清单
 *  变化走尾部更新即可；真改了工具集时 tools 数组本身会变，缓存本来也会 miss。
 *  其余段（模式/工作模式/目标/模型/cwd/个性化/能力）变化仍整体重写。 */
const VOLATILE_PROMPT_BLOCK_KEYS: ReadonlySet<SystemPromptBlockKey> = new Set([
  "skills",
  "externalDirs",
  "memory",
  "instructions",
  "knowledge",
  "mcp",
]);

const PROMPT_BLOCK_LABELS: Record<SystemPromptBlockKey, string> = {
  core: "core instructions",
  mode: "mode instructions",
  goal: "goal",
  personalization: "personalization",
  appMode: "app mode",
  memory: "memory",
  mcp: "MCP servers",
  skills: "available skills",
  instructions: "project instructions",
  designSpec: "design spec",
  knowledge: "knowledge sources",
  externalDirs: "external directories",
  capability: "capability instructions",
  git: "git status",
  environment: "environment",
};

/** 一段尾部更新（key 用于去重；text 为空串表示该段被清空）。 */
export type PromptUpdate = { key: string; text: string };

/**
 * 各模式完整系统提示分段。顺序与 composeModeSystemPrompt 的拼接顺序完全一致：
 * 静态核心 + 模式附加段 + 目标段 + 个性化段 + 工作模式段 + 记忆段 + MCP 段 +
 * 技能目录段 + 指令段 + 设计规范段 + 知识段 + 外部目录段 + 能力段 + git 段 +
 * 环境事实块（末行是 cwd 行）。
 * 顺序保证缓存命中：静态核心在前（跨会话字节级一致），模式段夹中间（会话内
 * 切换时整段重排不可避免，但同一模式内前缀稳定），个性化/记忆段随设置变更热替换，
 * 工作模式段随会话生效档（appMode 入参 = run.appMode，会话级偏好列 ?? 全局默认，
 * 见 app-mode.ts；code 档为空串；design 段随会话选中的设计主题增减一行主题句，
 * 正文由 use_design_theme 按需加载），MCP 段随服务器配置变更热替换（无启用服务器
 * 时为空串），技能目录段只列生效技能的 name/description/location 三行元数据
 * （正文模型按需 use_skill 加载，开关/遮蔽在缓存合并时裁决；变化走 reloadSkills
 * 的尾部更新，不重写首条 system），指令段读 AGENTS.md（全局 ~/.kova/AGENTS.md + 工作区仓库根；同层
 * AGENTS.md 缺失或为空时回退 CLAUDE.md，每次组装同步读盘，改动随下一次重组生效），
 * 设计规范段只给「工作区有 DESIGN.md、视觉任务前用 read 读」的指针（文件缺失/为空时
 * 为空串，正文按需读，不随文件内容变化而重排系统提示词），
 * git 段仅在 code 档且 cwd 在 git 仓库内时非空（分支/状态/最近提交，事实按仓库
 * 缓存、会话内字节稳定），环境事实块永远在最尾；个性化段全默认、记忆关闭、
 * 无 MCP 服务器、无生效技能、无指令文件时各块为空串（默认提示词与旧版字节级一致）。
 *
 * 分段不是为了改变提示词，而是让会话内能判断“哪一段变了”：只有 skills /
 * externalDirs 允许走尾部更新，其余段变化仍整体重写首条 system（权限/模式相关）。
 */
export function composeModeSystemPromptParts(
  mode: SessionMode,
  cwd: string,
  appMode: AppMode,
  model?: PromptModelInfo | null,
  designTheme?: ThemeRef | null,
  goal?: Goal | null,
  externalDirs: readonly ExternalDir[] = [],
  /** 能力贡献的稳定段（只随能力设置变化；空串/缺省不产生任何字节）。 */
  capabilitySuffix?: string,
  /** 远程会话：不扫本地 cwd 生成项目文档地图（路径可能是远端同名目录） */
  remote = false,
  /** 项目配置根（主目录）；缺省回落 cwd。memory / MCP / skills / 指令 /
   *  knowledge 都从配置根读取，git 与环境段仍用会话实际 cwd。 */
  configCwd = "",
  /** 本次会话是否注入了 run_code（run.ptcEnabled 快照）：true 时在模式段追加
   *  程序化工具调用纪律，引导模型把多步调用收进一个脚本。 */
  ptcEnabled = false,
): SystemPromptParts {
  // 问答档与团队档（队长）换掉静态核心的取段（剔任务追踪与子代理）：全量核心里的
  // Task 委派纪律对这两个档是错误指引。全量拼接与拆分前逐字节相同，缓存不变式不受影响
  const core = mode === "ask" || mode === "team" ? systemPromptCore(ASK_CORE_SEGMENTS) : SYSTEM_PROMPT_CORE;
  const extra =
    mode === "plan"
      ? PLAN_MODE_PROMPT
      : mode === "ask"
        ? ASK_MODE_PROMPT
        : mode === "goal"
          ? GOAL_MODE_PROMPT
          : mode === "team"
            ? TEAM_MODE_PROMPT
            : AGENT_MODE_PROMPT;
  // 执行档只带验证策略；plan 用计划里的 verification section，ask 不能跑命令，
  // team 队长自己不跑验证（成员在各自 worktree 验证，队长汇总其报告）。
  const executionPolicy =
    mode === "agent" || mode === "goal" ? VERIFICATION_POLICY : "";
  const configRoot = configCwd || cwd;
  // 提示词里的「项目文件夹」= 项目内除主目录外的所有目录，而不是“除会话
  // cwd 外”。会话 cwd 在附加目录时要把它补回来（它本身也需要注入 AGENTS/
  // skills），同时把主目录剔掉——主目录的指令/技能已由 configRoot 读取，
  // 再列一次会重复注入。
  const promptExternalDirs = externalDirs.filter(
    (dir) => !samePath(dir.path, configRoot),
  );
  if (
    configRoot &&
    cwd &&
    !samePath(cwd, configRoot) &&
    !promptExternalDirs.some((dir) => samePath(dir.path, cwd))
  ) {
    promptExternalDirs.unshift({ path: cwd, label: externalDirLabel(cwd) });
  }
  const blocks: Record<SystemPromptBlockKey, string> = {
    core,
    mode: [
      extra,
      ptcEnabled && (mode === "agent" || mode === "goal") ? PTC_PROMPT_BLOCK : "",
      executionPolicy,
    ]
      .filter(Boolean)
      .join("\n\n"),
    // 目标块紧贴模式段：它是「当前这一轮为什么要接着干」的动态盘面，跟在模式身份
    // 后面比塞到尾部更贴近模型对该段的归属感。目标文本本身是用户输入，进系统
    // 提示词意味着它与指令同级——见 prompt.ts 的信任边界说明。
    //
    // 纪律：**系统头必须跨轮字节稳定**（服务端前缀缓存以系统消息为界，动一个字节
    // 整段对话缓存全废——goal 档曾把每轮 +1 的轮次计数放进来，实测 439/442 个请求
    // cacheRead=0）。任何每轮会变的字段（计数、时间、进度）一律走尾部注入。
    goal: mode === "goal" ? goalPromptBlock(goal ?? null) : "",
    personalization: personalizationPromptBlock(),
    appMode: appModePromptBlock(appMode, designTheme),
    memory: memoryPromptBlock(configRoot),
    mcp: mcpPromptBlock(configRoot),
    skills: skillsPromptBlock(
      configRoot,
      promptExternalDirs.map((dir) => dir.path),
    ),
    instructions: instructionsPromptBlock(configRoot),
    // 设计规范只给指针：正文由模型按需 read，避免 20KB+ 的 DESIGN.md 常驻；
    // 远程会话不读本地路径（与 docs-index 同口径）
    designSpec: remote ? "" : designSpecPromptBlock(configRoot),
    knowledge: knowledgePromptBlock(
      configRoot,
      remote,
      promptExternalDirs.map((dir) => ({ path: dir.path, label: dir.label })),
    ),
    externalDirs: externalDirsPromptBlock(promptExternalDirs, configRoot),
    // 能力段固定在外部目录之后、git 段之前：git/环境事实必须留在尾部，
    // 能力段只允许稳定内容（每轮变化的事实走回合级提醒）。
    capability: capabilitySuffix ?? "",
    git: gitPromptBlock(cwd, appMode),
    environment: environmentPromptBlock(cwd, model),
  };
  const prompt = SYSTEM_PROMPT_BLOCK_KEYS.map((key) => blocks[key])
    .filter(Boolean)
    .join("\n\n");
  return { prompt, blocks };
}

/** 完整系统提示词字符串（与拆分前逐字节一致）。 */
export function composeModeSystemPrompt(
  mode: SessionMode,
  cwd: string,
  appMode: AppMode,
  model?: PromptModelInfo | null,
  designTheme?: ThemeRef | null,
  goal?: Goal | null,
  externalDirs: readonly ExternalDir[] = [],
  capabilitySuffix?: string,
  remote = false,
  configCwd = "",
  ptcEnabled = false,
): string {
  return composeModeSystemPromptParts(
    mode,
    cwd,
    appMode,
    model,
    designTheme,
    goal,
    externalDirs,
    capabilitySuffix,
    remote,
    configCwd,
    ptcEnabled,
  ).prompt;
}

/** 按 run 重排系统提示词的分段入口（语义同 composeRunPrompt）。 */
export function composeRunPromptParts(
  run: Running,
  model?: PromptModelInfo | null,
): SystemPromptParts {
  // UHP harness systemPrompt is a session-stable suffix. Keeping it next to
  // capabilitySystemSuffix (before git/environment) preserves the prefix-cache
  // invariant: it never changes within a session.
  const stableSuffix = [run.capabilitySystemSuffix, run.harnessSystemPrompt]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n\n");
  return composeModeSystemPromptParts(
    run.mode,
    run.cwd,
    run.appMode,
    model,
    run.designTheme,
    run.mode === "goal" ? getGoal(run.threadId) : undefined,
    run.externalDirs,
    stableSuffix,
    Boolean(run.remoteTarget),
    configCwdFor(run.cwd, run.projectId),
    run.ptcEnabled === true,
  );
}

/**
 * 按 run 重排系统提示词的统一入口。存在的理由是目标块：composeModeSystemPrompt
 * 需要目标盘面入参，若各调用点各写一遍，早晚有一处（换模型、改记忆、设置项热替换
 * ……）忘了传，症状是「目标还在跑但模型突然不知道自己在干什么」——提示词静默少一段，
 * 不报错、只降级。所有基于 run 的重排走这里，漏传就编译不过。
 *
 * model 保持「不传即不写模型段」的函数语义（只读投影/测试用）；但**所有活 run 的
 * 重排/同步调用必须传当前模型**——建会话与每轮请求的环境段都含 Model 行，漏传会
 * 删掉该行，下一次 diff 又把它当 critical 变化整体重写，反而打破缓存前缀。
 */
export function composeRunPrompt(run: Running, model?: PromptModelInfo | null): string {
  return composeRunPromptParts(run, model).prompt;
}

/**
 * 整体重写时清掉旧的“系统段替换”更新（skills/externalDirs/memory/instructions）：它们只对旧
 * system 有意义，新 system 已包含当前分段；留着会在恢复/压缩后和新 system
 * 冲突。日期事实更新保留——日期不在 system 里，删了模型就丢日期。
 * 返回被删除且索引小于 persistedSeq 的条数，供 persistedSeq 同步回退。
 */
function stripPromptUpdates(
  messages: AgentMessage[],
  persistedSeq: number | undefined,
): number {
  let removedBefore = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!isPromptBlockUpdateMessage(messages[i])) continue;
    if (persistedSeq !== undefined && i < persistedSeq) removedBefore += 1;
    messages.splice(i, 1);
  }
  return removedBefore;
}

/** 把分段结果写回首条 system（state + loopContext），并重置同步基线。 */
function applyRunPromptParts(run: Running, parts: SystemPromptParts): void {
  if (run.agent?.state?.messages) {
    const removed = stripPromptUpdates(run.agent.state.messages, run.persistedSeq);
    if (removed > 0) run.persistedSeq = Math.max(0, run.persistedSeq - removed);
    setLeadingSystemMessage(run.agent.state.messages, parts.prompt);
  }
  if (run.loopContext) {
    stripPromptUpdates(run.loopContext.messages, undefined);
    setLeadingSystemMessage(run.loopContext.messages, parts.prompt);
  }
  run.promptBlocks = { ...parts.blocks };
  // 日期不是 system 段：整体重写会把待投递的日期更新一并清掉，必须让下一次
  // 轮初重新补齐，否则 lastEnvDate 会误以为今天已经投递过。
  const droppedDate = run.pendingPromptUpdates?.some((u) => u.key === "environment-date") ?? false;
  run.pendingPromptUpdates = [];
  if (droppedDate) run.lastEnvDate = undefined;
}

/** 强制整体重写（模式/工作模式/模型/cwd/记忆/指令/能力等变化时用）。 */
export function rewriteRunPrompt(run: Running, model?: PromptModelInfo | null): void {
  applyRunPromptParts(run, composeRunPromptParts(run, model));
}

/**
 * 会话内提示词同步：只有 skills / externalDirs / memory / instructions 变化时写尾部更新队列，
 * 不改写首条 system；其余任何段变化都整体重写（权限/模式/记忆/指令相关，
 * 一次性 miss 可接受）。
 *
 * 基线（promptBlocks 未建立）也走整体重写：新物化/恢复的 run 首轮没有可比较的
 * 旧值，先建立字节基线，后续轮才有资格判断“只变了事实清单”。
 */
export function syncRunPrompt(
  run: Running,
  model?: PromptModelInfo | null,
): { changed: SystemPromptBlockKey[]; rewritten: boolean; updates: PromptUpdate[] } {
  const parts = composeRunPromptParts(run, model);
  const prev = run.promptBlocks;
  if (!prev) {
    applyRunPromptParts(run, parts);
    logAt("event", "prompt-sync: baseline rewrite");
    return { changed: [...SYSTEM_PROMPT_BLOCK_KEYS], rewritten: true, updates: [] };
  }
  const changed = SYSTEM_PROMPT_BLOCK_KEYS.filter((key) => prev[key] !== parts.blocks[key]);
  // 待投递队列只保留“当前仍需要更新”的段：如果某段在投递前变回了 system
  // 里已有的值（changed 不含它），旧 pending 必须撤销，否则会把模型带回旧值。
  // 日期不是系统段，单独保留（由 lastEnvDate 控制是否重复）。
  const changedKeys = new Set(changed);
  if (run.pendingPromptUpdates?.length) {
    run.pendingPromptUpdates = run.pendingPromptUpdates.filter(
      (update) =>
        update.key === "environment-date" ||
        changedKeys.has(update.key as SystemPromptBlockKey),
    );
  }
  if (changed.length === 0) return { changed: [], rewritten: false, updates: [] };
  const critical = changed.filter((key) => !VOLATILE_PROMPT_BLOCK_KEYS.has(key));
  if (critical.length > 0) {
    applyRunPromptParts(run, parts);
    logAt(
      "event",
      `prompt-sync: changed=${changed.join(",")} rewrite=full critical=${critical.join(",")}`,
    );
    return { changed, rewritten: true, updates: [] };
  }
  // 不在入队时就标记已应用：只有真正投递（drain）后才更新 promptBlocks。
  // 这样投递失败/轮次中止时，下一次 sync 会继续把这段差异排进队列，而不是
  // 误以为模型已经看到新内容。
  const updates = changed.map((key) => ({ key, text: parts.blocks[key] }));
  queuePromptUpdates(run, updates);
  logAt("event", `prompt-sync: changed=${changed.join(",")} rewrite=tail`);
  return { changed, rewritten: false, updates };
}

/** 把尾部更新按 key 去重入队（同一段变化多次只保留最新内容）。 */
export function queuePromptUpdates(run: Running, updates: readonly PromptUpdate[]): void {
  if (updates.length === 0) return;
  for (const update of updates) {
    const existing = run.pendingPromptUpdates?.findIndex((item) => item.key === update.key) ?? -1;
    if (existing >= 0) run.pendingPromptUpdates![existing] = update;
    else (run.pendingPromptUpdates ??= []).push(update);
  }
}

/** 把一段 prompt 变化渲染成模型可读的“替换”说明。 */
export function renderPromptUpdate(key: string, text: string): string {
  const trimmed = text.trim();
  // 日期不是系统段替换，而是一条当前事实：直接原样投递，避免“替换 date 段”这种
  // 不存在的段落措辞。任务清单/团队盘面同理：它们是当前状态，不是提示词分段。
  if (key === "environment-date" || key === "todo-state" || key === "team-state") {
    return trimmed ? `${PROMPT_UPDATE_MARKER} ${trimmed}` : "";
  }
  const label = PROMPT_BLOCK_LABELS[key as SystemPromptBlockKey] ?? key;
  const body = trimmed
    ? [
        `Updated system prompt section "${label}" (this replaces the earlier "${label}" section):`,
        "",
        trimmed,
      ].join("\n")
    : `Updated system prompt section "${label}": this section is now empty. Ignore its earlier contents.`;
  return `${PROMPT_UPDATE_MARKER} ${body}`;
}

/** 取走尚未投递的尾部更新（返回即清空）。取走即视为投递：把对应分段值写进
 *  promptBlocks，下一次 sync 才不会把同一段再排一遍。 */
export function drainPromptUpdates(run: Running): PromptUpdate[] {
  const queued = run.pendingPromptUpdates ?? [];
  run.pendingPromptUpdates = [];
  for (const update of queued) {
    if ((SYSTEM_PROMPT_BLOCK_KEYS as readonly string[]).includes(update.key)) {
      run.promptBlocks = { ...(run.promptBlocks ?? {}), [update.key]: update.text };
    }
  }
  return queued;
}

/* --------------------------------- 工具集 --------------------------------- */

/** 问答档的出口工具：只发 chunk 提示前端弹 chip，不切模式、不写任何东西 */
function buildAskTools(run: Running): AgentTool[] {
  return [
    {
      name: ASK_NEEDS_WORK_TOOL_NAME,
      label: "Needs agent mode",
      description:
        "Tell the user this question actually requires changing the project, and offer to switch to Agent mode. Use this instead of attempting the work yourself when you are in Ask mode.",
      parameters: obj({
        reason: str({
          description: "One sentence on what the work would require, shown on the switch prompt",
        }),
      }),
      execute: async (args: unknown) => {
        const reason =
          typeof (args as { reason?: unknown })?.reason === "string"
            ? (args as { reason: string }).reason
            : "";
        sendEventChunk(
          run.threadId,
          { type: "data-askNeedsWork", data: { reason } },
          run.sessionId,
        );
        return textResult(
          "Switch prompt shown to the user. Stay in Ask mode and keep answering; do not retry the work.",
        );
      },
    } as unknown as AgentTool,
  ];
}

/** 按模式重建工具目录：agent = 基础 + Task 组 + plan_enter；plan = 只读子集 + plan_write/plan_exit；
 *  ask = 纯只读子集（无 bash）+ 出口工具，不带 plan 三件套与子代理组；
 *  goal = 基础全集 + Task 组 + 按契约阶段给的出口工具，不带 plan 三件套；
 *  team = 队长档：只读检查子集 + team 工具（不给自己 write/edit/bash/Task/session_*） */
export function toolsForMode(run: Running): AgentTool[] {
  if (run.mode === "ask") {
    return [
      ...run.baseTools.filter((t) => ASK_TOOL_NAMES.has(t.name)),
      ...buildAskTools(run),
    ];
  }
  // 团队档（队长）：纯编排——活由成员在各自受管 worktree 里干，队长自己动手
  // （写文件/跑命令/Task 套娃/裸会话）都会绕过隔离，结构性不给。
  // Question 保留：队长可以向用户提问（拆活前澄清目标）。
  if (run.mode === "team") {
    return [
      ...run.baseTools.filter((t) => TEAM_LEAD_TOOL_NAMES.has(t.name)),
      ...run.subagentTools.filter((t) => t.name === TEAM_MODE_TOOL_NAME),
    ];
  }
  // 目标档拿完整工具集（含 write/edit/bash），不含 plan 三件套：目标模式的价值是
  // 「放手做完」，给它只读工具就退化成 plan 了。出口工具挂在工具表上而不是临到收尾
  // 才动态插——模式切换本就是整表重建的既有路径，不必为它另立一套 schema 抖动面。
  //
  // 契约阶段是例外：验收标准没定下来时这一轮只读（buildGoalTools 只给 propose），
  // 写类工具由 modeBeforeToolCall 另外拦一道——工具表是快照，轮中变档时模型手里
  // 可能还带着旧 schema
  if (run.mode === "goal") {
    return [...run.baseTools, ...run.subagentTools, ...buildGoalTools(run), ...ptcToolsFor(run)];
  }
  const planTools = buildPlanTools(run);
  // 计划三件套的出口是模式级 HITL：要有人点批准。standalone 没有桌面交互面，
  // 没人应答 → 进去就是挂死，所以那一档不挂计划工具（入口也不给，模型无从
  // 切进去）。ACP 有编辑器能答，保持原样。
  const planToolsForUi = hasDesktopUi() ? planTools : [];
  if (run.mode === "agent") {
    return [
      ...run.baseTools,
      ...run.subagentTools,
      ...planToolsForUi.filter((t) => t.name === PLAN_TOOL_NAMES.enter),
      ...ptcToolsFor(run),
    ];
  }
  return [
    ...run.baseTools.filter((t) => CONTRACT_TOOL_NAMES.has(t.name)),
    ...planToolsForUi.filter((t) => t.name !== PLAN_TOOL_NAMES.enter),
  ];
}

/** PTC 只挂在执行档（agent/goal）：ask 是只读问答、plan 是计划阶段，都不放开脚本编排。 */
function ptcToolsFor(run: Running): AgentTool[] {
  if (!run.ptcEnabled) {
    logAt(
      "event",
      `ptc: run_code not injected (session snapshot ptcEnabled=false, mode=${run.mode})`,
    );
    return [];
  }
  logAt("event", "ptc: run_code injected into tool catalog");
  return [getRunCodeTool(run)];
}

/**
 * 目标契约阶段变化后重建工具表（建目标 / 提议 / 确认 / 驳回 / 跳过之后）。
 *
 * 存在的理由：`run.agent.state.tools` 只在会话物化、rebind 与几个设置项 reload
 * 时重建，`dispatchPrompt` 全程不碰它。而「用户第一句话就是目标」这条路径是在
 * dispatch 过程里建目标的——不在这里补一次，协商轮拿到的仍是上一阶段的表，
 * goal_propose_criteria 根本不在里面（模型只能空转到协商计数耗尽）。
 *
 * 与 reloadMemoryTools 同款：state 与 loopContext 一起换，轮中经 loopContext
 * 立即生效。非 goal 档直接返回——工具表不由契约阶段决定。
 */
export function refreshGoalToolset(run: Running): void {
  if (run.mode !== "goal") return;
  const tools = toolsForMode(run);
  run.agent.state.tools = tools;
  if (run.loopContext) run.loopContext.tools = tools;
}

/**
 * 目标契约阶段变化后的即时刷新：工具表 + leading system prompt 一起换。
 *
 * 自动确认发生在**同一轮的工具结果之后**，而每轮提示词重排只发生在用户 turn
 * 开头（prompt-pipeline 的 runPromptTurn）。只换工具表的话，模型下一个请求仍会
 * 读到「本轮只读、等用户确认」，然后拿着 write 工具却不敢用/反复撞门。
 * loopContext 也要一起改：轮中请求从它读 prompt 与 tools。
 */
export function refreshGoalContext(run: Running): void {
  if (run.mode !== "goal") return;
  // 测试/只读投影的占位 run 可能没有物化 agent 或工具表；真实 run 一定有。
  // 这里宁可跳过刷新，也不要让一个 fake run 在 confirm 时把整个状态机打崩。
  if (!run.agent?.state) return;
  if (!Array.isArray(run.baseTools) || !Array.isArray(run.subagentTools)) return;
  const tools = toolsForMode(run);
  run.agent.state.tools = tools;
  // 目标契约阶段是行为/只读门控变化：整体重写（goal 块也随之更新）。
  rewriteRunPrompt(run, run.agent.state.model);
  if (run.loopContext) run.loopContext.tools = tools;
}

// goal.ts 不能反向 import modes.ts（会成环）：由这里注册刷新钩子，
// 自动确认/编辑标准后 goal.ts 通过钩子即时刷新上下文。
setGoalContextRefresher(refreshGoalContext);

function textResult(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

/** Markdown 首个标题行做兜底标题（plan_write 未给 title 时） */
function firstHeading(markdown: string): string {
  const line = markdown.split(/\r?\n/).find((l) => /^#{1,6}\s/.test(l));
  return line ? line.replace(/^#+\s*/, "").trim() : "";
}

/**
 * 计划文件落盘：首写定名 `<cwd>/.kova/plans/<YYYY-MM-DD>-plan-<标题>.md`，
 * 之后每次调用整体覆盖同一路径。同日同标题已存在时追加 -2/-3——旧命名带
 * sessionId 与秒级时间戳，文件名太长且难读；这里用日期前缀保留排序与唯一性。
 * run.cwd 由 sessions 解析（未选工作目录时兜底按会话隔离的任务子目录，见
 * sessions.ts taskSessionCwd），两种场景统一处理。失败直接抛出（工具调用失败
 * 对模型可见）。
 *
 * 命名函数（sanitizeFileName / fileDate）落在 artifact-naming.ts：
 * 目标产物要用它们，而从本文件导出会绕成 modes → goal → goal-artifact → modes 的环。
 */
async function writePlanFile(
  run: Running,
  markdown: string,
  titleInput: string | undefined,
): Promise<string> {
  if (!run.planFilePath) {
    const title = (titleInput ?? "").trim() || firstHeading(markdown) || "untitled";
    run.planTitle = title;
    const plansDir = join(run.cwd, ".kova", "plans");
    const base = `${fileDate(new Date())}-plan-${sanitizeFileName(title) || "untitled"}`;
    let path = join(plansDir, `${base}.md`);
    for (let seq = 2; existsSync(path); seq += 1) {
      path = join(plansDir, `${base}-${seq}.md`);
    }
    run.planFilePath = path;
  }
  await mkdir(dirname(run.planFilePath), { recursive: true });
  await writeFile(
    run.planFilePath,
    `# ${run.planTitle || "Plan"}\n\n${markdown}\n`,
    "utf8",
  );
  return run.planFilePath;
}

/**
 * 把计划文件推到用户眼前的右侧面板：复用 open_file 的 data-panelOpen 帧，
 * 「文件」标签走磁盘实时读取（同文件树点击）。计划写完与申请审批两处都发，
 * 保证 plan_exit 挂起等待时用户已能看到计划原文。
 */
function emitPlanPanelOpen(run: Running): void {
  if (!run.planFilePath) return;
  sendEventChunk(
    run.threadId,
    {
      type: "data-panelOpen",
      data: { type: "file", path: displayPath(run.cwd, run.planFilePath), cwd: run.cwd },
    },
    run.sessionId,
  );
}

/** plan_exit 的四种结算结果（live 挂起与重启后的陈旧结算共用，防两套措辞漂移）。
 *  denied 分两种：带修改意见 = 同轮修订后再次申请；不带 = 按停止处理。 */
export type PlanExitOutcome = "approved" | "revision" | "dismissed" | "cleared";

/**
 * plan_exit 结算后的 toolResult 文案。前端 plan-exit-tool-row 按
 * REJECT_PREFIX / "User approved the plan" 等前缀解析，改措辞时要同步核对
 * （live 挂起与重启恢复共用本函数，保证两条路径留痕一致）。
 */
export function planExitResultText(
  outcome: PlanExitOutcome,
  opts: { feedback?: string; filePath?: string } = {},
): string {
  switch (outcome) {
    case "approved": {
      const file = opts.filePath ? ` Plan file: ${opts.filePath}` : "";
      return `User approved the plan. You are back in Agent mode with the full tool set — implement the plan now.${file}`;
    }
    case "revision":
      return `User rejected the plan with this feedback:\n${opts.feedback ?? ""}\n\nRevise the plan file with plan_write to address the feedback, then call plan_exit again for approval. Stay in Plan mode; do not implement anything yet.`;
    case "dismissed":
      return "User dismissed the plan approval without feedback. This turn is stopping; the session stays in Plan mode. The plan file is kept for revision. Do not continue working.";
    case "cleared":
      return "Plan approval was cleared (user stopped or sent a new request). Stay in Plan mode; the plan file is kept for revision.";
  }
}

/** 计划三件套（构建时捕获 run 引用；run.agent 在构造后回填） */
function buildPlanTools(run: Running): AgentTool[] {
  const enterTool: AgentTool = {
    name: PLAN_TOOL_NAMES.enter,
    label: "Enter Plan Mode",
    description:
      "Switch this session into Plan mode: research read-only, write the implementation plan to the session plan file via plan_write, then request user approval with plan_exit. Must be the only tool call in your message. " +
      "Use it before an implementation worth agreeing on first: the change spans several files, several designs would satisfy the request, the request is still ambiguous, or the work would be expensive to redo. " +
      "Skip it for a small change that is already specified, for a question or a search rather than an implementation, and when the user has already given the exact steps. " +
      "In Plan mode project files cannot change: explore, settle the open questions, then write the plan and ask for approval. " +
      "If the task is genuinely ambiguous, prefer planning over starting work: an approved plan is cheaper than redoing it.",
    parameters: obj({}),
    execute: async () => {
      applyMode(run, "plan");
      // 新一轮规划：计划文件重置（首写重新定名）
      run.planFilePath = undefined;
      run.planTitle = undefined;
      emitPlanningState(run);
      return textResult(
        "Entered Plan mode. Inspect the workspace, write the plan with plan_write, then call plan_exit to request approval.",
      );
    },
  };

  const writeTool: AgentTool = {
    name: PLAN_TOOL_NAMES.write,
    label: "Write Plan",
    description:
      "Write the complete implementation plan (Markdown) to the session plan file, replacing any previous content. The first call fixes the file title; call again to revise. Must be in Plan mode before plan_exit can be approved.",
    parameters: obj({
      markdown: str({
        description: "Complete implementation plan in Markdown (files, behavior, validation steps)",
      }),
      title: opt(
        str({ description: "Short plan title (only used when this is the first write)" }),
      ),
    }),
    execute: async (_id, params) => {
      const p = params as { markdown?: string; title?: string };
      const markdown = String(p.markdown ?? "");
      if (!markdown.trim()) throw new Error("markdown is required");
      const filePath = await writePlanFile(run, markdown, p.title);
      // 写完即开面板：用户无需手动点行查看计划（修订覆盖后同样重开/刷新）
      emitPlanPanelOpen(run);
      return textResult(`Plan written to ${filePath}`, {
        filePath,
        title: run.planTitle,
      });
    },
  };

  const exitTool: AgentTool = {
    name: PLAN_TOOL_NAMES.exit,
    label: "Exit Plan Mode",
    description:
      "Request switching back to Agent mode to implement the plan: presents the plan for user approval (HITL) and waits inline. If approved, this session returns to Agent mode — start implementing immediately. If the user rejects it with written feedback, stay in Plan mode and revise the plan with plan_write to address that feedback, then call plan_exit again — never re-request approval without revising the plan first. If the user dismisses it without feedback, this turn stops (the session stays in Plan mode for a follow-up message). Must be the only tool call in your message and plan_write must have been called first.",
    parameters: obj({
      rationale: str({
        description: "Why this plan is ready for approval (short summary shown to the user)",
      }),
    }),
    execute: async (toolCallId, params) => {
      const rationale = String((params as { rationale?: string }).rationale ?? "").trim();
      if (!run.planFilePath) {
        throw new Error(
          "No plan file yet — write the plan with plan_write before calling plan_exit.",
        );
      }
      // 审批卡展示用：以磁盘上的计划文件为准（单一事实源）
      let markdown = "";
      try {
        markdown = await readFile(run.planFilePath, "utf8");
      } catch {
        // 文件被外部删除等：卡片照常展示 rationale，不阻塞审批
      }
      const approvalId = randomUUID();
      const input = {
        rationale,
        title: run.planTitle ?? "",
        markdown,
        filePath: run.planFilePath,
      };
      // Claude Code 式 Notification：计划审批同样需要用户注意
      fireHookEvent(
        "Notification",
        {
          ...buildHookPayload({
            event: "Notification",
            sessionId: run.sessionId,
            threadId: run.threadId,
            turnId: run.turnId,
          }),
          notification: { kind: "permission", message: `${PLAN_TOOL_NAMES.exit} requires approval` },
        },
        hookRunOptions(run),
      );
      // 挂起交互登记落行（§4）：先于推卡，崩溃窗口偏向可恢复一侧；
      // 带 sessionId 的发起帧进事件水印（§3，漏收 → 桌面回拉 list_pending）
      beginInteraction(run.threadId, {
        interactionId: approvalId,
        kind: "permission",
        anchorToolCallId: toolCallId,
        payload: { approvalId, toolCallId, toolName: PLAN_TOOL_NAMES.exit, input },
        createdAt: new Date().toISOString(),
      });
      // 申请审批：先确保面板展示计划原文，再弹审批卡（用户看后决定）
      emitPlanPanelOpen(run);
      sendEventChunk(
        run.threadId,
        {
          type: "data-toolApproval",
          data: { approvalId, toolCallId, toolName: PLAN_TOOL_NAMES.exit, input },
        },
        run.sessionId,
      );
      // plan_exit 没有「记住」可言（计划审批不是路径授权），第三个按钮不出现在这张卡上
      const approval = new Promise<{ approved: boolean; reason?: string }>((resolve) => {
        run.pendingToolApprovals.set(approvalId, {
          toolCallId,
          toolName: PLAN_TOOL_NAMES.exit,
          input,
          resolve,
        });
      });
      const entry = run.pendingToolApprovals.get(approvalId)!;
      const { approved, reason } = await approval;
      if (!approved) {
        const explicit = entry.settledBy === "confirm";
        const feedback = typeof reason === "string" ? reason.trim() : "";
        if (explicit && feedback) {
          // 用户拒绝并留下修改意见：本轮不停止，计划保留，模型按意见修订后
          // 再次 plan_exit。这里不能 abort——abort 会把「继续说」也一起掐掉
          return textResult(planExitResultText("revision", { feedback }), {
            approved: false,
          });
        }
        if (explicit) {
          // 拒绝但没留意见：按停止处理（等价于 composer 的 Stop）。计划文件
          // 保留——用户可能只是想先停下，下一轮还能接着改；只有 plan_enter
          // 开新一轮时才重置路径
          run.agent.abort();
          return textResult(planExitResultText("dismissed"), {
            approved: false,
          });
        }
        return textResult(planExitResultText("cleared"), {
          approved: false,
        });
      }
      applyMode(run, "agent");
      emitPlanningState(run);
      return textResult(
        planExitResultText("approved", { filePath: run.planFilePath }),
        { approved: true, filePath: run.planFilePath },
      );
    },
  };

  return [enterTool, writeTool, exitTool];
}

/* ------------------------------ beforeToolCall ------------------------------ */

/** 需要用户逐次确认的工具（有副作用的写操作）。
 *  子智能体/技能/设计主题管理工具与 write 同级：save/delete 会改变后续会话可用的
 *  能力面（主题还会热换活动会话的提示词），ask 模式逐次确认，auto-edit 模式与 write
 *  一样豁免（AI 本就能用 write 改这些文件，工具化是收紧而非扩权）。list 无副作用，
 *  不进审批。 */
export const APPROVAL_REQUIRED_TOOLS = new Set([
  "bash",
  "write",
  "edit",
  // 操作用户的真实桌面：移动系统光标、抢前台、往别的应用里输入。副作用在
  // 本应用之外且不可撤销，与 bash 同级逐次确认（auto-edit 档豁免，与其它工具一致）。
  // 这里只管"要不要问"，能不能操作还有 computer.foreground 开关在前一道。
  "computer_act",
  // 资料库在 workspace 之外：写笔记与 write/edit 同级逐次确认（auto-edit 档同样豁免）
  "kb_write",
  SUBAGENT_MGMT_TOOL_NAMES.save,
  SUBAGENT_MGMT_TOOL_NAMES.delete,
  SKILL_MGMT_TOOL_NAMES.save,
  SKILL_MGMT_TOOL_NAMES.delete,
  DESIGN_THEME_MGMT_TOOL_NAMES.save,
  DESIGN_THEME_MGMT_TOOL_NAMES.delete,
  PLUGIN_MGMT_TOOL_NAMES.install,
  PLUGIN_MGMT_TOOL_NAMES.scaffold,
  // 改全局称呼/风格/人设/规则是用户可见的持久改动；get 只读不进审批
  PERSONALIZATION_TOOL_NAMES.update,
  // 删除保存的外观主题会丢掉主题里带的壁纸图，不可撤销；创建/应用主题
  // 是可逆的视觉改动，不在这里逐次拦（模型侧仍要先征得用户同意）。
  "theme_delete",
  // 跨会话写：创建/派发会消耗模型调用并让另一个会话执行工具，与 write 同级
  // 逐次确认；读取/等待/停止不进审批（interrupt 是安全阀，不应再要一张卡）。
  "session_create",
  "session_send",
  "session_fork",
  "session_rename",
  "session_archive",
]);

/**
 * 审批判定（含动作级）：`team` 是单工具多动作，只有 accept/merge/pr/cleanup 有
 * 写副作用（在成员分支提交、合并/推送/建 PR、清理目录），其余编排动作不弹卡。
 */
export function approvalRequiredForTool(name: string, args: unknown): boolean {
  if (APPROVAL_REQUIRED_TOOLS.has(name)) return true;
  if (hostCapabilityApprovalRequired(name, args)) return true;
  if (name === "team") {
    const action = (args as { action?: unknown } | undefined)?.action;
    return (
      action === "accept" ||
      action === "merge" ||
      action === "pr" ||
      action === "cleanup"
    );
  }
  return false;
}

/** 团队工具里需要审批的动作（auto-edit 档也不豁免：合并会改主工作区）。 */
function isTeamApprovalAction(name: string, args: unknown): boolean {
  return name === "team" && approvalRequiredForTool(name, args);
}

/** plan 模式下结构性拦截的副作用工具（计划文件由 plan_write 自己落盘，不走这里、无需审批）。
 *  跨会话操作也拦：轮中切模式后模型可能还带着旧 schema，不能靠工具表是否新鲜。 */
const PLAN_MODE_MUTATING_TOOLS = new Set([
  "write",
  "edit",
  "kb_write",
  "session_create",
  "session_send",
  "session_interrupt",
  "session_fork",
  "session_rename",
  "session_archive",
]);

/**
 * 本会话口径的「写目标在工作区内」：cwd + 项目虚拟目录。
 * 项目虚拟目录是用户在项目设置里显式挂载的（多代码工程合并），
 * workspace-write 与 review 档据此免确认；ask 档仍逐次询问。
 *
 * 只算**当前存在**的附加根：目录被删（或路径写错）时配置保留但不授权写入，
 * 否则 agent 可以顺着一个不存在的路径把文件建到任意位置。
 */
function writeInsideSession(
  run: Running,
  toolName: string,
  args: unknown,
): boolean {
  return writeTargetInsideWorkspace(
    toolName,
    args,
    run.cwd,
    activeExternalDirs(run.externalDirs ?? []).map((dir) => dir.path),
  );
}

/** bash 操作分类（只有 bash 有值）；解析器不可用时分类器内部退回保守扫描。 */
function bashOperationFor(
  run: Running,
  context: BeforeToolCallContext,
): ShellOperationClass | undefined {
  if (context.toolCall.name !== "bash") return undefined;
  const raw = (context.args as { command?: unknown } | undefined)?.command;
  if (typeof raw !== "string" || !raw.trim()) return "dynamic";
  return classifyShellCommand(raw, {
    cwd: run.cwd,
    roots: [
      run.cwd,
      ...activeExternalDirs(run.externalDirs ?? []).map((dir) => dir.path),
    ],
  });
}

function isSafeBashOperation(op: ShellOperationClass | undefined): boolean {
  return op === "inspect" || op === "verify";
}

/** 模式切换工具的批次独占与可用性校验（与参考实现一致） */
export function modeBeforeToolCall(
  run: Running,
  context: BeforeToolCallContext,
): BeforeToolCallResult | undefined {
  const toolCalls = (context.assistantMessage.content as Array<{ type?: string; name?: string }>)
    .filter((b) => b.type === "toolCall");
  const name = context.toolCall.name;
  const shellOp = bashOperationFor(run, context);
  const isPlanTool =
    MODE_EXCLUSIVE_TOOL_NAMES.has(name) || PLAN_ONLY_TOOL_NAMES.has(name);
  const isGoalTool = GOAL_ONLY_TOOL_NAMES.has(name);
  const exclusiveInBatch = toolCalls.some((b) =>
    MODE_EXCLUSIVE_TOOL_NAMES.has(b.name ?? ""),
  );
  if (exclusiveInBatch && toolCalls.length !== 1) {
    return {
      block: true,
      reason: `${[...MODE_EXCLUSIVE_TOOL_NAMES].join(", ")} must be the only tool call in the assistant message.`,
    };
  }
  // 宿主能力（Host Binding 网关）涉及浏览器/电脑等副作用：只允许在交互执行档
  // (agent/goal) 使用；plan/ask/team 下即使模型还带着旧 schema 也结构性拒绝。
  if (isHostCapabilityToolName(name) && run.mode !== "agent" && run.mode !== "goal") {
    return {
      block: true,
      reason: tagDiagnostic(
        `Host capability tool "${name}" is only available in Agent/Goal mode.`,
        "policy_denied",
      ),
    };
  }
  // plan 模式只读是结构性保证：不依赖工具表是否新鲜（轮中切换前模型可能还带着
  // 旧 schema），write/edit 一律拦截；计划文件只能经 plan_write 落盘。
  if (run.mode === "plan" && PLAN_MODE_MUTATING_TOOLS.has(name)) {
    return {
      block: true,
      reason: tagDiagnostic(
        "Plan mode cannot modify project files. Save the plan with plan_write (the path is chosen by the system), and implement after plan_exit is approved.",
        "policy_denied",
      ),
    };
  }
  // plan 档的 bash 也必须是只读的：看得懂 inspect/verify，写文件/动态结构一律拒绝。
  // 不依赖工具表新鲜度，轮中切档前模型还带着旧 bash schema 也拦得住。
  if (run.mode === "plan" && shellOp && !isSafeBashOperation(shellOp)) {
    return {
      block: true,
      reason: tagDiagnostic(
        "Plan mode cannot verify this shell command as read-only. Shell writes, in-place editors and redirects are blocked; use read/glob/grep for inspection, run read-only checks, and save the plan with plan_write.",
        "policy_denied",
      ),
    };
  }
  // 问答档只读同样是结构性的：工具表里本就不含写类工具，这里是轮中切换前的兜底
  if (run.mode === "ask" && ASK_MODE_MUTATING_TOOLS.has(name)) {
    return {
      block: true,
      reason: tagDiagnostic(
        "Ask mode is read-only and cannot run commands or modify files. Answer the question with the read-only tools; if the request genuinely needs project changes, call ask_needs_work to offer switching to Agent mode.",
        "policy_denied",
      ),
    };
  }
  // 团队档（队长）只编排：写文件/跑命令/Task 套娃都由成员在自己 worktree 里干。
  // 与 plan/ask 同款第二道闸（轮中切档前的旧 schema 兜底）。
  if (run.mode === "team" && TEAM_MODE_MUTATING_TOOLS.has(name)) {
    return {
      block: true,
      reason: tagDiagnostic(
        "Team-lead mode is coordination-only: delegate the work with the team tool (members work in their own worktrees) instead of editing files, running commands, or spawning Task subagents. Suggest switching back to Agent mode for hands-on work.",
        "policy_denied",
      ),
    };
  }
  // 目标契约还没落定（协商中 / 已提议等用户确认）：这一轮只读。与 plan/ask 同款
  // 结构性保证，不依赖工具表或提示词是否新鲜。只在**目标已存在**时生效——goal 档下
  // 空白消息不建目标（syncGoalOnUserPrompt 跳过），那一轮是普通请求，不该被这条拦住
  //
  // 判据必须覆盖 proposed：模型可以在同一轮里先提交标准（独占批次）再继续用后续
  // 批次动手——只拦 pending 的话，「等用户确认期间不改文件」就只是提示词里的一句话
  const goal = run.mode === "goal" ? getGoal(run.threadId) : undefined;
  if (goal && GOAL_NEGOTIATION_MUTATING_TOOLS.has(name) && isContractUnsettled(goal.acceptance)) {
    return {
      block: true,
      reason: tagDiagnostic(
        "The acceptance criteria for this goal are not settled yet, so this turn is read-only. " +
          "Inspect the workspace, then call goal_propose_criteria with the criteria that define done. " +
          "Implementation starts only after the user confirms them.",
        "policy_denied",
      ),
    };
  }
  // 与 plan 档同一取舍：协商期的 bash 只准 inspect/verify，write/edit 被拦之外，
  // sed -i/重定向/heredoc 也不能从 bash 绕过去。
  if (goal && isContractUnsettled(goal.acceptance) && shellOp && !isSafeBashOperation(shellOp)) {
    return {
      block: true,
      reason: tagDiagnostic(
        "The acceptance criteria for this goal are not settled yet, so this turn is read-only. " +
          "Shell writes and in-place editors are blocked; run read-only checks, then call goal_propose_criteria.",
        "policy_denied",
      ),
    };
  }
  if (name === ASK_NEEDS_WORK_TOOL_NAME && run.mode !== "ask") {
    return {
      block: true,
      reason: `${name} is available only in Ask mode.`,
    };
  }
  // 目标出口工具的档位校验：轮中切档时模型可能还带着 goal 档的旧 schema，
  // agent 档收到 goal_complete 不能当作完成（那轮的语义根本不是目标循环）
  if (isGoalTool && run.mode !== "goal") {
    return {
      block: true,
      reason: `${name} is available only in Goal mode.`,
    };
  }
  // 正常 Agent/Goal 轮：允许 shell 跑命令，但不允许用手写命令改项目文件。
  // 这样所有手工编辑都必须走 write/edit，逐文件 diff/checkpoint 才不会被绕过。
  // 无人值守自动化保持原有策略（不在这一层额外收紧）。
  if (
    !getAutomationPolicy(run.threadId) &&
    (run.mode === "agent" || run.mode === "goal") &&
    shellOp === "inline-edit"
  ) {
    return {
      block: true,
      reason: tagDiagnostic(
        "Shell hand-edits are blocked: this command would modify project files outside write/edit, bypassing the per-file diff and checkpoint. Use edit for partial changes or write for new/full files (write with mode \"append\" to extend a large file in parts). Do not retry the same change through another shell command.",
        "policy_denied",
      ),
    };
  }
  if (!isPlanTool && !isGoalTool) return undefined;
  // 无人值守自动化：plan_exit 的模式级 HITL 会永久挂起，禁止进入 plan 模式，
  // 从结构上让 plan_exit 不可达（agent 直接以当前档位执行）
  if (getAutomationPolicy(run.threadId)) {
    return {
      block: true,
      reason: tagDiagnostic(
        isGoalTool
          ? "Unattended automation run: goal mode is unavailable (its autonomous loop keeps spending tokens with nobody there to stop it). Finish the work directly under the current tool policy."
          : "Unattended automation run: plan mode is unavailable (its HITL approval cannot be answered). Proceed directly under the current tool policy.",
        "policy_denied",
      ),
    };
  }
  if (name === PLAN_TOOL_NAMES.enter && run.mode !== "agent") {
    return { block: true, reason: `${name} is available only in Agent mode.` };
  }
  if (PLAN_ONLY_TOOL_NAMES.has(name) && run.mode !== "plan") {
    return { block: true, reason: `${name} is available only in Plan mode.` };
  }
  return undefined;
}

/**
 * 逐工具审批链的**唯一判定核心**：主代理与子代理共用（sessions.ts 注册的
 * beforeToolCall 与 subagentToolGate 都落到这里）。
 *
 * 为什么不给子代理另写一套：判定一旦分家，两边迟早漂成"子代理更宽松"——
 * 而那个方向正是权限被静默放大的方向。顺序与语义只有这一处：
 * 模式门控 → 目标台账 → 无人值守自动化策略 → 审批级别
 * （ask = 全部确认；workspace-write = 工作区内的 write/edit 免确认、其余确认；
 * auto-edit = 编辑免确认、bash 仍确认；review = 常驻授权命中免审、其余交给模型
 * 逐次判风险，审查失败退回弹卡；auto = 全免）→ PermissionRequest 钩子 →
 * 挂起等待 tool_confirm（挂起项记入 run.pendingToolApprovals，经当前请求流推
 * data-toolApproval chunk，await 到批准/拒绝或清理后才放行/拦截）。
 * 判定细节见 docs/permission-modes.md，审查器本体见 permissions/auto-review.ts。
 *
 * plan_exit 的确认是模式级 HITL，不受审批级别影响，在其 execute 内自行挂起。
 */
export async function gateToolCall(
  run: Running,
  context: BeforeToolCallContext,
  opts: { captureLoopContext?: boolean; delegationId?: string } = {},
): Promise<BeforeToolCallResult | undefined> {
  // 会话级工具活动登记（团队成员卡「当前在干什么」）：O(1) 内存写，
  // 失败绝不影响门控。放在最前面——被拦截的调用也算"正在尝试"。
  try {
    noteSessionToolActivity(
      run.sessionId,
      context.toolCall.name,
      summarizeToolArgs(context.args),
    );
  } catch {
    /* 活动登记是旁路 */
  }
  // 捕获本轮循环的活上下文：applyMode 据此在轮中热换工具表/系统提示词。
  // **子代理的调用绝不能写这里**（captureLoopContext=false）：那会把父会话的
  // 活循环上下文换成子代理自己的，父会话轮中切模式就换不动工具表了
  if (opts.captureLoopContext !== false && context.context) {
    run.loopContext = context.context;
  }
  /** 本次审批若点了「允许并记住」，要写进本机清单的那条根 */
  let rememberRoot: string | undefined;
  /** 同上，但记的是 bash 的命令词前缀规则（`pnpm add *` 那种，不是整串逐字） */
  let rememberCmd: string | undefined;
  /** bash 命令压不出规则时的标记：卡上不给「记住」，说明文字也要换（见 note） */
  let bashNotRememberable: string | undefined;
  /** 项目层声明、且覆盖本次目标的根（只用于卡上那句说明，不参与任何判定） */
  let declaredRoot: string | undefined;
  const gated = modeBeforeToolCall(run, context);
  if (gated) return gated;
  // Claude Code 式 PreToolUse 钩子：放在结构门控之后、审批之前。这里是主代理
  // 与子代理共用的判定核心，下沉到此处后子代理的工具调用同样受钩子约束；
  // block 一律生效，approve 只跳过后续审批，不能绕过模式/自动化门禁。
  const preToolUseDecision = await runHooks(
    "PreToolUse",
    buildHookPayload({
      event: "PreToolUse",
      sessionId: run.sessionId,
      threadId: run.threadId,
      turnId: run.turnId,
      toolName: context.toolCall.name,
      toolArgs: context.args,
    }),
    hookRunOptions(run),
  );
  if (preToolUseDecision?.decision === "block") {
    return {
      block: true,
      reason: tagDiagnostic(preToolUseDecision.reason ?? "Blocked by hook", "policy_denied"),
      // Claude continue:false：本批工具后终止循环（单调用批次即立即停）
      ...(preToolUseDecision.stop ? { terminate: true } : {}),
    };
  }
  const preToolUseApproved = preToolUseDecision?.decision === "approve";
  // 模式门控放行之后才记账：被拦下的调用不算「动过手」。目标模式的这条台账是
  // goal_complete 完成声明的前提（见 goal/goal.ts 的对账硬门）——没有它，模型
  // 可以只靠一段总结就把目标标成完成，而全程没有任何可验证的动作。
  //
  // 问询类工具不算：Question 只是把问题抛回给用户，它本身不产生任何可被验收
  // 标准核对的状态，把它记成「干过活」等于给纯提问的轮次发一张完成许可证
  if (run.mode === "goal" && !isGoalToolName(context.toolCall.name) && !GOAL_WORK_EXEMPT_TOOLS.has(context.toolCall.name)) {
    markGoalWorkSeen(run);
  }
  // 无人值守自动化 turn：需审批的工具按档位即时裁决，永不挂起等待前端 tool_confirm。
  // 顺序与交互式路径一致——**先看用户显式记过的授权**（那是"不会弹卡的东西"，
  // 不是"这次要放行的东西"；MCP 侧的豁免也在自动化判定之前，两条路必须同序，
  // 否则同一个 allow-list 会一边放行一边拒绝），再按档位裁：
  //   full            全放
  //   workspace-write write/edit 仅落在工作区内或本机可写根清单内放行；bash 与配置类拒绝
  //   read-only       一律拒绝
  // 档位名承诺的边界在这里是真的：以前 workspace-write 只把 bash 拒掉，write/edit
  // 与配置类工具（子代理/技能/主题/插件增删）一律放行——写得到工作区外，
  // 与交互式同名档位的语义差着一整条边界
  const autoPolicy = getAutomationPolicy(run.threadId);
  // Bash 窄白名单只读命令免审批：仅单条本地纯查看命令（ls/cat/head/tail(非-f)/grep/
  // rg(--no-config)/git status|diff|log 等），无管道/重定向/变量展开/网络请求/分页器/提权。
  // 注意不能直接用 plan 的 inspect 分类（inspect 含 curl GET、sudo ls 等外部副作用形态）。
  // modeBeforeToolCall 与 PreToolUse 拦截已在上方生效；无人值守自动化档不豁免。
  if (
    !autoPolicy &&
    context.toolCall.name === "bash" &&
    typeof (context.args as { command?: unknown })?.command === "string" &&
    isAutoApprovableBashCommand(String((context.args as { command: string }).command))
  ) {
    return undefined;
  }
  if (autoPolicy && approvalRequiredForTool(context.toolCall.name, context.args)) {
    if (autoPolicy === "full") return undefined;
    if (
      context.toolCall.name === "bash" &&
      typeof (context.args as { command?: unknown })?.command === "string"
    ) {
      const command = String((context.args as { command?: unknown }).command).trim();
      if (command) {
        const { commands } = await loadWriteRoots(run.cwd);
        if (commandMatchesRules(command, commands)) return undefined;
      }
    }
    if (autoPolicy === "workspace-write" && isPathBearingWrite(context.toolCall.name)) {
      if (writeInsideSession(run, context.toolCall.name, context.args)) {
        return undefined;
      }
      const target = writeTargetPath(context.toolCall.name, context.args, run.cwd);
      if (target) {
        const roots = await loadWriteRoots(run.cwd);
        if (isWriteRootAllowed(target, roots.effective)) return undefined;
      }
    }
    return {
      block: true,
      reason: tagDiagnostic(
        automationDenyReason(
          autoPolicy,
          context.toolCall.name,
          // 越界写被拒不是"缺一个人点确认"：这条路径本来就不允许写到那儿，说清才有用
          autoPolicy === "workspace-write" && isPathBearingWrite(context.toolCall.name)
            ? "The write target is outside the workspace and the configured write roots."
            : undefined,
        ),
        "policy_denied",
      ),
    };
  }
  if (run.approvalLevel === "auto") return undefined;
  if (!approvalRequiredForTool(context.toolCall.name, context.args)) return undefined;
  // workspace-write：工作区内 + 清单内的 write/edit 免确认。
  // 判不了就是不放行——bash 与配置类工具在这里一律落到下面的挂起审批
  if (run.approvalLevel === "workspace-write" && isPathBearingWrite(context.toolCall.name)) {
    if (writeInsideSession(run, context.toolCall.name, context.args)) {
      return undefined;
    }
    const target = writeTargetPath(context.toolCall.name, context.args, run.cwd);
    if (target) {
      const roots = await loadWriteRoots(run.cwd);
      if (isWriteRootAllowed(target, roots.effective)) return undefined;
      // 「允许并记住」要记哪条根：目标落在项目声明的根里就记那一条（正是该项目
      // 请求的、也够宽），否则记目标文件所在目录（与用户看到的写入路径一致）
      declaredRoot = matchingWriteRoot(target, roots.declared);
      rememberRoot = declaredRoot ?? dirname(target);
    }
  }
  // bash：参数里判不出写目标，只能用「记住命令前缀」这一条路（与 Claude Code 的
  // `Bash(pnpm add *)` 同形态）。命中即免确认；没命中照常问，卡上给「允许并记住这条命令」。
  // 前缀的安全性靠 commandMatchesRules 里的逐段校验 + 反重定向/命令替换守卫兜住
  if (
    run.approvalLevel === "workspace-write" &&
    context.toolCall.name === "bash" &&
    typeof (context.args as { command?: unknown })?.command === "string"
  ) {
    const command = String((context.args as { command?: unknown }).command).trim();
    if (command) {
      const { commands } = await loadWriteRoots(run.cwd);
      if (commandMatchesRules(command, commands)) return undefined;
      // 只有能压出规则时才给「记住」：解析不可信（引号不闭合 / `$'…'`）或没有
      // 可压缩的段（悬空运算符、循环体）时按不下任何东西——按钮承诺的
      // "这类命令以后不问了"兑现不了，等于骗人
      if (deriveCommandRules(command).length) rememberCmd = command;
      else bashNotRememberable = command;
    }
  }
  if (
    run.approvalLevel === "auto-edit" &&
    context.toolCall.name !== "bash" &&
    // 改全局人设/规则是持续注入系统提示词，不能随「编辑免确认」静默写入；
    // 团队验收/合并会写成员分支与当前工作区，同样不随 auto-edit 豁免
    context.toolCall.name !== PERSONALIZATION_TOOL_NAMES.update &&
    !isTeamApprovalAction(context.toolCall.name, context.args)
  ) {
    return undefined;
  }
  // PreToolUse 钩子 approve = 跳过后续 AI 审查 / PermissionRequest / 人工审批卡，
  // 但模式与无人值守策略已经在上方判定过，不受影响。
  if (preToolUseApproved) return undefined;
  // AI 审查档（review）：先认用户记过的常驻授权——命中的免审放行。
  // 与无人值守档同一条原则：那些是"已授权的东西"，不是"这次要放行的东西"，
  // 收回去只会让同一份 allow-list 在两条路径上语义相反；顺带也省一次模型调用。
  //
  // **工作区内的写入不在此列**：review 档的承诺是「每次调用都判」——项目内的写
  // 同样能改构建脚本、CI 配置、包清单这些可执行面（loadWriteRoots 的 effective
  // 含工作区自身，那是 workspace-write 档"工作区内免确认"的语义，不能直接照搬）
  //
  // 工作区外的写入目标、以及未被常驻规则放行的 bash 命令提前记一次：审查器拒绝
  // 时要用它们转人工审批卡（见下方）。bash 覆盖删除/清理这类不可逆动作——那是
  // 用户最该亲自拍板的一类，不能退化成让模型去问一次 Question。
  let reviewOutsideWrite: { target: string; declared: string[] } | undefined;
  let reviewBash = false;
  if (run.approvalLevel === "review") {
    if (
      isPathBearingWrite(context.toolCall.name) &&
      !writeInsideSession(run, context.toolCall.name, context.args)
    ) {
      const target = writeTargetPath(context.toolCall.name, context.args, run.cwd);
      if (target) {
        const roots = await loadWriteRoots(run.cwd);
        if (isWriteRootAllowed(target, roots.effective)) return undefined;
        reviewOutsideWrite = { target, declared: roots.declared };
      }
    }
    if (
      context.toolCall.name === "bash" &&
      typeof (context.args as { command?: unknown })?.command === "string"
    ) {
      const command = String((context.args as { command?: unknown }).command).trim();
      if (command) {
        const { commands } = await loadWriteRoots(run.cwd);
        if (commandMatchesRules(command, commands)) return undefined;
        reviewBash = true;
      }
    }
  }

  // Claude Code 式 PermissionRequest 钩子：即将向用户弹审批，先给外部命令
  // 一次自动裁决机会（block → 拒绝并把 reason 回给模型；approve → 放行不弹窗）
  const hookDecision = await runHooks(
    "PermissionRequest",
    buildHookPayload({
      event: "PermissionRequest",
      sessionId: run.sessionId,
      threadId: run.threadId,
      turnId: run.turnId,
      toolName: context.toolCall.name,
      toolArgs: context.args,
    }),
    hookRunOptions(run),
  );
  if (hookDecision?.decision === "block") {
    return {
      block: true,
      reason: tagDiagnostic(hookDecision.reason ?? "Denied by hook", "policy_denied"),
      ...(hookDecision.stop ? { terminate: true } : {}),
    };
  }
  if (hookDecision?.decision === "approve") return undefined;

  // AI 审查：放在钩子之后——用户自己的确定性规则（含"直接放行"）优先，也省一次
  // 模型调用。三种去向：allow → 放行；deny → 普通动作拦截（理由回给模型，可自我
  // 纠正）；审查失败 → 落到下面的挂起审批，由用户裁决（fail to human：失败既不
  // 静默放行，也不替用户拒绝）。
  //
  // medium deny 不把球踢回给模型：审查器只认「最近用户消息里的明确授权」，而
  // Question 的答案不产生授权效力——放模型去追问，用户只会先答一次、随后仍被拒。
  // 真正能授权的只有审批卡，所以两类可逆性风险转人工：
  // - 跨目录写入：只有「允许并记住」能把它记进本机可写清单；
  // - bash：删除/清理/force push 这类命令，让用户看着原命令拍板一次。
  // high deny 仍是硬拦截（敏感数据外发不接受人工覆盖）。
  let reviewFallbackNote: string | undefined;
  if (run.approvalLevel === "review") {
    const outcome = await runAutoReview(
      reviewFactsOf(run),
      {
        cwd: run.cwd,
        action: { tool: context.toolCall.name, arguments: context.args ?? null },
      },
    );
    if (outcome.ok) {
      if (outcome.decision.decision === "allow") return undefined;
      logAt(
        "event",
        `auto-review denied: thread=${run.threadId} tool=${context.toolCall.name} ` +
          `risk=${outcome.decision.risk}` +
          (outcome.decision.reason ? ` reason=${outcome.decision.reason}` : ""),
      );
      if (outcome.decision.risk === "medium" && reviewOutsideWrite) {
        declaredRoot = matchingWriteRoot(reviewOutsideWrite.target, reviewOutsideWrite.declared);
        rememberRoot = declaredRoot ?? dirname(reviewOutsideWrite.target);
        reviewFallbackNote =
          `AI 审查没有确认这次跨目录写入（${outcome.decision.reason ?? "未找到明确授权"}），` +
          "改由你确认；点「允许并记住」会把这个目录写进本机可写清单，之后不再询问。";
      } else if (outcome.decision.risk === "medium" && reviewBash) {
        reviewFallbackNote =
          `AI 审查没有确认这条命令（${outcome.decision.reason ?? "未找到明确授权"}），` +
          "改由你确认这一次执行；批准只对这一次有效。";
      } else {
        return {
          block: true,
          reason: tagDiagnostic(autoReviewDenyReason(context.toolCall.name, outcome.decision), "policy_denied"),
        };
      }
    } else {
      logErr("auto-review unavailable, falling back to the approval card:", outcome.error);
      reviewFallbackNote = `AI 审查这次没跑起来（${outcome.error}），这一步改由你确认。`;
    }
  }

  const approvalId = randomUUID();
  // 子代理在后台跑，父会话可能已经没有活跃请求：这时 sendEventChunk 直接丢弃
  // （protocol/stream.ts），卡片只能靠台账行 + 前端 attach 时的 list_pending 回拉
  // 才现身。留一行日志，别让"卡片没出现、子代理卡住"变成无从排查的悬案
  if (opts.delegationId && !isPromptActive(run.threadId)) {
    logAt(
      "event",
      `subagent approval pending with no active request: thread=${run.threadId} ` +
        `delegation=${opts.delegationId} approval=${approvalId} (card appears on next attach)`,
    );
  }
  // 说明只讲「项目请求了什么」；记不记由用户按哪个按钮决定
  const baseNote = declaredRoot
    ? `这个项目在 .kova/permissions.json 里请求放行 ${displayRoot(declaredRoot, run.cwd)}；点「允许并记住」会把它写进你的 .kova/permissions.local.json`
    : // bash 在 workspace-write 档下每次都问（参数里判不出写到哪），这行是回答
      // "为什么又问 / 点了记住能不能少问"——能不能记有两种，文案必须分开：
      // 记不下却写着「点记住以后不问」，用户点完发现还问，只会认为功能坏了
      run.approvalLevel === "workspace-write" && context.toolCall.name === "bash"
      ? bashNotRememberable
        ? "命令写到哪判不出来，所以这一档下每条命令都要确认；这条命令压不出安全的前缀规则（解释器类命令如 node/npx/bash、循环/条件体、引号不闭合或含 `$'…'`），只能这一次放行。"
        : "命令写到哪判不出来，所以这一档下每条命令都要确认。点「允许并记住这类命令」记下命令词前缀（如 pnpm add *），换参数也命中；带重定向或命令替换的仍会问。"
      : undefined;
  // 沙箱开着时，工作区外的写入只靠「允许并记住」扩根；只点「允许」这一次
  // 仍会被宿主拒绝。把这句话放在卡上，避免用户批准后看到莫名其妙的失败。
  const sandboxEnabled =
    process.env.KOVA_SANDBOX === "workspace" ||
    (process.env.KOVA_SANDBOX !== "off" && getSandboxConfig().tier !== "off");
  const sandboxOutsideWrite =
    sandboxEnabled &&
    isPathBearingWrite(context.toolCall.name) &&
    !writeInsideSession(run, context.toolCall.name, context.args);
  const sandboxNote = sandboxOutsideWrite
    ? "沙箱已开启：越界写入需要先加入工作区/项目外部目录/本机 write roots。点「允许」这一次不会绕过沙箱；请用「允许并记住」或在设置里添加目录。"
    : undefined;
  // AI 审查失败退回时，把"为什么这次要问你"顶在前面——否则用户只看到一张
  // 莫名其妙的卡，会以为档位没生效
  const note =
    [reviewFallbackNote, baseNote, sandboxNote].filter(Boolean).join("\n") || undefined;
  // PTC 子调用：审批卡显示「来自 run_code · <description>」（见 tools/ptc/child-bridge.ts）
  const ptcParent = ptcParentOf(context.toolCall.id);
  const ptcParentFields = ptcParent
    ? {
        parentToolCallId: ptcParent.parentToolCallId,
        ...(ptcParent.parentDescription
          ? { parentDescription: ptcParent.parentDescription }
          : {}),
      }
    : {};
  // Claude Code 式 Notification：即将向用户弹审批卡时通知（permission）。
  fireHookEvent(
    "Notification",
    {
      ...buildHookPayload({
        event: "Notification",
        sessionId: run.sessionId,
        threadId: run.threadId,
        turnId: run.turnId,
      }),
      notification: {
        kind: "permission",
        message: `${context.toolCall.name} requires approval`,
      },
    },
    hookRunOptions(run),
  );
  // 挂起交互登记落行 + 发起帧水印（同 plan_exit 审批，§3/§4）
  beginInteraction(run.threadId, {
    interactionId: approvalId,
    kind: "permission",
    anchorToolCallId: context.toolCall.id,
    payload: {
      approvalId,
      toolCallId: context.toolCall.id,
      toolName: context.toolCall.name,
      input: context.args ?? null,
      ...(note ? { note } : {}),
      ...(rememberRoot || rememberCmd ? { canRemember: true } : {}),
      ...ptcParentFields,
    },
    createdAt: new Date().toISOString(),
  });
  sendEventChunk(
    run.threadId,
    {
      type: "data-toolApproval",
      data: {
        approvalId,
        toolCallId: context.toolCall.id,
        toolName: context.toolCall.name,
        input: context.args ?? null,
        ...(note ? { note } : {}),
        ...(rememberRoot || rememberCmd ? { canRemember: true } : {}),
        ...ptcParentFields,
      },
    },
    run.sessionId,
  );
  // 三个按钮：拒绝 / 允许 / 允许并记住。前两者只影响这一次，第三个才会落清单
  const { approved, remember, reason } = await new Promise<{
    approved: boolean;
    remember: boolean;
    reason?: string;
  }>((resolve) => {
    run.pendingToolApprovals.set(approvalId, {
      toolCallId: context.toolCall.id,
      toolName: context.toolCall.name,
      input: context.args ?? null,
      resolve,
      ...(opts.delegationId ? { delegationId: opts.delegationId } : {}),
      // PTC 子调用：脚本 finalize（tools/ptc/child-bridge.ts）按这个标记把
      // 无人等待的挂起卡按拒绝结算
      ...(ptcParent ? { parentToolCallId: ptcParent.parentToolCallId } : {}),
      ...(rememberRoot ? { rememberRoot, cwd: run.cwd } : {}),
      ...(rememberCmd ? { rememberCommand: rememberCmd, cwd: run.cwd } : {}),
    });
  });
  if (!approved) {
    const feedback = typeof reason === "string" ? reason.trim() : "";
    return {
      block: true,
      reason: tagDiagnostic(
        feedback
          ? `User rejected this tool call with feedback: ${feedback} Ask how to proceed or adjust the approach.`
          : "User rejected this tool call. Ask how to proceed or adjust the approach.",
        "approval_rejected",
      ),
    };
  }
  // 记在「同意之后」：拒绝或单纯允许都不该在盘上留下任何东西。
  // 落盘失败**不能让这次调用失败**——用户批准的是"执行"，记住只是附带的账；
  // 因为记不上而拦住执行是本末倒置（而且卡片已经消失，用户只会看到工具莫名报错）。
  // 所以这里吞掉异常并记日志：症状退化为"下次还会问"，日志里有原因
  try {
    if (remember && rememberRoot) await rememberWriteRoot(run.cwd, rememberRoot);
    if (remember && rememberCmd) await rememberCommand(run.cwd, rememberCmd);
    if (remember && (rememberRoot || rememberCmd)) invalidateSandboxPlans(run);
  } catch (err) {
    logErr("permissions: failed to remember the approved rule:", err);
  }
  return undefined;
}

/**
 * 结算一条挂起审批（protocol 的 tool_confirm 调用）；返回是否存在。
 * remember = 用户点的是「允许并记住」（只对带可写根上下文的审批有意义）；
 * reason = 拒绝时填写的修改意见（plan_exit 用它区分「同轮修订」与「停止」）。
 */
export function resolveToolApproval(
  run: Running,
  approvalId: string,
  approved: boolean,
  remember = false,
  reason?: string,
): boolean {
  const pending = run.pendingToolApprovals.get(approvalId);
  if (!pending) return false;
  run.pendingToolApprovals.delete(approvalId);
  settleInteraction(approvalId, approved ? "approved" : "denied");
  pending.settledBy = "confirm";
  pending.resolve({
    approved,
    remember: approved && remember,
    ...(typeof reason === "string" && reason.trim() ? { reason: reason.trim() } : {}),
  });
  return true;
}

/** 清理全部挂起审批（按拒绝结算）：用户 Stop / 新 prompt 前的兜底（含 plan_exit） */
export function clearPendingToolApprovals(run: Running): void {
  for (const [approvalId, pending] of run.pendingToolApprovals) {
    settleInteraction(approvalId, "cancelled");
    pending.settledBy = "clear";
    pending.resolve({ approved: false, remember: false });
  }
  run.pendingToolApprovals.clear();
}

/**
 * 主代理的逐工具审批钩子（sessions.ts 注册的 beforeToolCall）：
 * 判定核心 + 捕获活循环上下文（默认行为）。
 */
export function approvalBeforeToolCall(
  run: Running,
  context: BeforeToolCallContext,
): Promise<BeforeToolCallResult | undefined> {
  return gateToolCall(run, context);
}

/**
 * 子代理的工具闸门：把子代理的每次工具调用接回**父会话**的审批链。
 *
 * 为什么必须接回来：子代理用的是独立 pi Agent，钩子不接的话它整条链都在审批之外
 * ——ask 档承诺的"每次写都问"、workspace-write 承诺的工作区边界、配置类工具的
 * 逐次确认、以及无人值守的 read-only 策略全部形同虚设。而 `Task` 本身**不在**
 * APPROVAL_REQUIRED_TOOLS 里（委派不写盘、无副作用），于是"把活交给 Fixer"=
 * 把权限放大一档，全程零确认。默认的 Fixer 定义就带 write/edit/bash。
 *
 * 与主代理的两点差异：
 * - 不捕获活循环上下文（子代理的 context 不是父会话的，见 gateToolCall 的 opts）；
 * - 挂起项带 delegationId：委派被 Stop / 结算时要按 id 清理（见
 *   clearApprovalsForDelegation）。
 */
export function subagentToolGate(
  run: Running,
  delegationId: string,
): (context: BeforeToolCallContext) => Promise<BeforeToolCallResult | undefined> {
  return (context) => gateToolCall(run, context, { captureLoopContext: false, delegationId });
}

/**
 * 清理某次委派名下的挂起审批（按拒绝结算）。
 *
 * 必需而不是可选：子代理的 await 挂在工具调用里，而 abort 断不了它
 * （BeforeToolCallContext 不带 signal）。TaskStop / 委派结算不结算掉这些挂起项，
 * 那个子代理就永远不返回（卡上也没人点），委派停在一半、**条上还写着在跑**。
 */
export function clearApprovalsForDelegation(run: Running, delegationId: string): void {
  for (const [approvalId, pending] of [...run.pendingToolApprovals]) {
    if (pending.delegationId !== delegationId) continue;
    run.pendingToolApprovals.delete(approvalId);
    settleInteraction(approvalId, "cancelled");
    pending.settledBy = "clear";
    pending.resolve({ approved: false, remember: false });
  }
}

/* ------------------------------ 模式切换与状态推送 ------------------------------ */

/**
 * 模式偏好落库（applyMode 末尾调用，覆盖 set_mode / plan_enter / plan_exit
 * 批准全部切换路径）：写会话偏好行 + kv「最近一次使用」（新会话初始模式取这份）。
 * 同步函数内 fire-and-forget：落库失败不影响模式切换本身。
 *
 * kv 只记可作新会话默认的档（agent/ask）：plan/goal 是绑定单会话的工作态，不是
 * 用户偏好——模型自主调 plan_enter 也走这里，照写 kv 等于把模型的一次规划决定
 * 放大成所有新会话的默认档；而 plan 只有批准 plan_exit / 手动切档才写回 agent
 * （拒绝/停止/新 prompt 都留在 plan），kv 一旦被写成 plan 就没人纠正，之后每个
 * 新会话都从 plan 起步（实测症状）。goal 同理：新会话没有目标，goal 档无从谈起。
 * 读取侧的同一口径兜底见 resolve.ts（旧版本落进 kv 的 plan/goal 在那里被忽略，
 * 顺带自愈）。会话偏好行照写：驱逐/重启后恢复该会话仍应停在原档（计划/目标还没
 * 收尾）。
 *
 * 导出给目标验收标准确认那条路径复用（确认契约时一并改这条目标的权限档）：
 * 偏好只有这一个写入口，多开一条早晚漂。
 */
export function persistModePrefs(
  run: Running,
  options: { persistGlobal?: boolean } = {},
): void {
  const prefs = { mode: run.mode, approvalLevel: run.approvalLevel };
  // 落库失败必须留痕：这份偏好是"重新物化 run 时读回哪一档"的唯一依据，写不进去
  // 就意味着「用户切了完全访问、下次重建却回到旧档」——而 .catch(() => {}) 让这种
  // 症状看起来像"模式自己变了"，无从排查
  void sessionPrefsSet(run.sessionId, prefs).catch((err) => {
    logErr(`mode prefs persist failed (session=${run.sessionId}):`, err);
  });
  if (run.mode === "plan" || run.mode === "goal") return;
  // 程序化创建的受控会话不应改写用户「新会话默认档位」的全局最近使用；
  // 会话自身的偏好列仍照写（重开时保持 agent）。
  if (options.persistGlobal === false) return;
  void kvSet("pi.mode", JSON.stringify(prefs)).catch((err) => {
    logErr("mode prefs kv persist failed:", err);
  });
}

/** 计划状态只属于 plan 档：其余三档都是 inactive。写成显式映射而不是
 *  `mode === "agent" ? ...`，否则新增的第四档会静默继承 planning 态、被前端
 *  渲染成"正在计划"（枚举扩容最典型的塌陷点） */
const PLANNING_BY_MODE: Record<SessionMode, PlanningState> = {
  agent: "inactive",
  plan: "planning",
  ask: "inactive",
  goal: "inactive",
  team: "inactive",
};

/**
 * 切换模式：热替换 systemPrompt/tools 并推进计划状态（plan_write 的计划文件路径跨切换保留）。
 *
 * 离开 goal 档时顺手暂停目标：自治循环的续跑判定被 run.mode === "goal" 门着
 * （stream.ts 的 turn_end 分支），切走之后循环既不会续、也走不到任何兜底停机逻辑，
 * 目标会永远挂在 active 上——条上写着「进行中」，实际没有任何东西在跑。放在这里
 * 而不是 set_mode handler，理由同 composeRunPrompt：模式变更的单一收口点，
 * 将来多一条改模式的路径也不会漏。
 */
export function applyMode(
  run: Running,
  mode: SessionMode,
  options: { persistGlobal?: boolean } = {},
): void {
  if (run.mode === "goal" && mode !== "goal") pauseGoalOnModeExit(run);
  // 团队档也是"只读编排"：切进去时把切换前的写授权一并清掉（同 ask/plan 理由）
  const enteringReadOnly = mode === "ask" || mode === "plan" || mode === "team";
  run.mode = mode;
  run.planning = PLANNING_BY_MODE[mode];
  if (enteringReadOnly) {
    // 只读档不能继承切换前发出的写授权：已挂起的 approve 一旦点下去，工具会
    // 直接执行（审批在 modeBeforeToolCall 之后，不会重跑模式门控）。普通工具
    // 与 MCP 两张挂起表都在这里按拒绝结算；PTC 脚本里的在途调用随之返回失败。
    clearPendingToolApprovals(run);
    cancelPendingMcpApprovals(run.threadId);
  }
  const tools = toolsForMode(run);
  // 模式是权限/行为段：整体重写首条 system，state 与 loopContext 同步。
  // 轮中切换（plan_enter / plan_exit 批准）本轮下一次请求即用新模式。
  // 必须带当前模型：建会话与每轮请求的环境段都含 Model 行，漏传会把它删掉，
  // 下一次 sync 又当 critical 变化整体重写。
  rewriteRunPrompt(run, run.agent.state.model);
  run.agent.state.tools = tools;
  if (run.loopContext) run.loopContext.tools = tools;
  persistModePrefs(run, options);
}

/**
 * 把档位扶正到 goal——「让这条目标继续跑」这个动作的前提。
 *
 * 目标只能在 goal 档跑：续跑判定被 `run.mode === "goal"` 门着（stream.ts 的 turn_end
 * 分支），工具表与系统提示词也由档位决定。所以任何「继续这条目标」的入口都得先保证
 * 档位对——否则补起的那一轮是个**没有目标工具**的普通对话，跑完不会有任何东西再续，
 * 而条上写着「进行中」：明明有 active 目标却没人驱动它，是这套机制里最难查的一类谎报
 * （没有异常、没有报错，只有一条永远不动的呼吸绿点）。
 *
 * 走到这里的都是用户明确要求「继续这个目标」的动作（常驻条的继续、确认标准、
 * 驳回重谈、改目标），所以扶正档位是他们要的，不是替他做主。
 *
 * @returns 是否发生了档位切换——调用方据此通知对端刷新模式胶囊
 *          （applyMode 自己只推 data-planningState，那条帧需要活跃请求才送得出去）
 */
export function ensureGoalMode(run: Running): boolean {
  if (run.mode === "goal") return false;
  applyMode(run, "goal");
  return true;
}

/** 当前模式状态的对外快照（响应/chunk 共用） */
export function planningPayload(run: Running): {
  mode: SessionMode;
  approvalLevel: ApprovalLevel;
  planning: PlanningState;
} {
  return {
    mode: run.mode,
    approvalLevel: run.approvalLevel,
    planning: run.planning,
  };
}

/** 经当前活跃请求流把模式状态推给前端（data-planningState chunk）；无活跃请求时丢弃 */
export function emitPlanningState(run: Running): void {
  // 带事件水印（设计文档 §3）：缺口回拉 get_planning_state
  sendEventChunk(
    run.threadId,
    { type: "data-planningState", data: planningPayload(run) },
    run.sessionId,
  );
}
