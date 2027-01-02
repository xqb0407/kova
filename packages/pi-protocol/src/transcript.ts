/**
 * 转录上下文设定行契约（设计文档 §6，M4 上游对齐）。
 * 与上游 coding-agent session-format v3 同名同字段（model_change /
 * thinking_level_change / session_info / header.parentSession），但取
 * **线性子集**：不采纳树位的 id/parentId 链（§11 决策 4——字段名抄上游，
 * 未来换 AgentHarness 底盘时转录可读；链由 seq 文件序天然给出）。
 * 行事件溯源、不占 seq 号段（queue_state / pending_interaction 同款机制），
 * 读端单遍 last-wins，未识别行跳过（向前兼容）。
 */
import { z } from "zod";

/** JSONL 首行（元数据，不参与回放）。parentSession = fork 溯源（上游同名
 * 字段；本项目值为源 sessionId 而非文件路径——我们的会话身份是 id）。 */
export const transcriptHeaderSchema = z.looseObject({
  type: z.literal("header"),
  schema: z.number().int(),
  id: z.string(),
  cwd: z.string(),
  created_at: z.string().optional(),
  /** fork 系：源会话 id（§6；文件复制行为不变，这里只留溯源） */
  parentSession: z.string().optional(),
});

/** 换模型行：会话恢复的模型真值（替代 SQLite 偏好镜像；偏好退为投影）。
 * last-wins 回放的取值字段名与上游逐字一致（provider/modelId）。 */
export const modelChangeRowSchema = z.looseObject({
  type: z.literal("model_change"),
  provider: z.string(),
  modelId: z.string(),
  /** 上游条目必带 timestamp；线性子集可选（旧行没有） */
  timestamp: z.string().optional(),
});

/** 思考档位变更行："思考等级重放"用行历史回答（§6，上游同名同字段）。
 * 本项目档位集合见 sidecar THINKING_LEVELS；契约保持 string 不锁枚举，
 * 读端自行校验（未知档位跳过而非报错 = 向前兼容）。 */
export const thinkingLevelChangeRowSchema = z.looseObject({
  type: z.literal("thinking_level_change"),
  thinkingLevel: z.string(),
  timestamp: z.string().optional(),
});

/** 会话命名行：rename/智能标题都落本行，索引 title 列退为投影（§6）。
 * 上游 SessionInfoEntry 的 name 字段（"display name"）。 */
export const sessionInfoRowSchema = z.looseObject({
  type: z.literal("session_info"),
  name: z.string(),
  timestamp: z.string().optional(),
});

/**
 * 项目虚拟目录条目：项目主目录之外的附加根目录（多个代码工程合并成一个项目）。
 * 注意它是**项目级**配置（用户本机 kv），不是会话级状态。
 */
export const externalDirSchema = z.looseObject({
  path: z.string(),
  label: z.string(),
});
export type ExternalDir = z.infer<typeof externalDirSchema>;

export type TranscriptHeader = z.infer<typeof transcriptHeaderSchema>;
export type ModelChangeRow = z.infer<typeof modelChangeRowSchema>;
export type ThinkingLevelChangeRow = z.infer<typeof thinkingLevelChangeRowSchema>;
export type SessionInfoRow = z.infer<typeof sessionInfoRowSchema>;

/* -------------------- 长度截断自动续跑哨兵 -------------------- */

/**
 * 长度截断自动续跑注入消息的哨兵前缀（sidecar context.makeAutoContinueMessage
 * 构造，user 角色落转录；模型上下文里保留作续跑指令，UI 各路径按前缀隐藏）。
 * 放契约层单源：sidecar 的 toUiMessage/historyToUiMessages 与 thread_snapshot
 * 直出、桌面的投影层过滤必须同口径——快照契约「原生行直出（前端投影层消费）」
 * 不经过 sidecar 的 UI 投影，两端各写一份前缀判定就会漏（steer 前缀曾因镜像
 * 吃过亏，见桌面 messageProjection STEER_PREFIX 注释）。
 */
export const AUTO_CONTINUE_PREFIX = "[[auto-continue]] ";

/**
 * 历史遗留前缀：autoVerify（编辑后自动验证）已下线，生产侧不再写入这类消息。
 * 保留仅用于展示过滤——旧会话里已落盘的注入行只靠文本前缀识别，判定里少了
 * 它，这些行就会重新渲染成用户提问（气泡、搜索索引、ACP 历史同口径）。
 * 不对外导出：避免被当成仍在使用的写入侧哨兵。
 */
const LEGACY_AUTO_VERIFY_PREFIX = "[[auto-verify]] ";

/** 消息文本是否为系统注入的隐藏消息（含已下线功能的遗留前缀） */
export function isAutoContinueText(text: string): boolean {
  return (
    text.startsWith(AUTO_CONTINUE_PREFIX) ||
    text.startsWith(LEGACY_AUTO_VERIFY_PREFIX)
  );
}

/** user 消息（role/content 宽松结构，content 为 string 或块数组）是否为
 *  长度截断续跑注入——sidecar 的 thread_snapshot 跳行、isTruncationStoppedRow
 *  的下一行判定与桌面投影层过滤共用，避免三处各写一遍文本拼接。 */
export function isAutoContinueMessage(msg: unknown): boolean {
  const m = msg as { role?: string; content?: unknown } | undefined;
  if (!m || m.role !== "user") return false;
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[])
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("")
        : "";
  return isAutoContinueText(text);
}

/* ---------------------- goal 模式自动续跑哨兵 ---------------------- */

/**
 * goal 模式跨轮自动续跑注入消息的哨兵前缀（sidecar
 * goal-continuation.makeGoalContinueMessage 构造，user 角色落转录）。
 * 与 AUTO_CONTINUE_PREFIX 同款处理：模型上下文里保留作续跑指令，UI 各路径按前缀隐藏。
 * 同样放契约层单源——sidecar 的 toUiMessage/historyToUiMessages、thread_snapshot
 * 直出与桌面投影层过滤必须同口径，两端各写一份判定就会漏。
 */
export const GOAL_CONTINUE_PREFIX = "[[goal-continue]] ";

/** 消息文本是否为目标模式自动续跑注入（按前缀识别） */
export function isGoalContinueText(text: string): boolean {
  return text.startsWith(GOAL_CONTINUE_PREFIX);
}

/** 目标模式全部内部注入前缀（UI 隐藏判定共用一个入口） */
export const GOAL_INTERNAL_PREFIXES = [GOAL_CONTINUE_PREFIX] as const;

export function isGoalInternalText(text: string): boolean {
  return GOAL_INTERNAL_PREFIXES.some((p) => text.startsWith(p));
}

/** user 消息是否为 goal 模式的内部注入（续跑）——判定口径同 isAutoContinueMessage */
export function isGoalInternalMessage(msg: unknown): boolean {
  const m = msg as { role?: string; content?: unknown } | undefined;
  if (!m || m.role !== "user") return false;
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[])
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("")
        : "";
  return isGoalInternalText(text);
}

/* ---------------------- 能力装配收尾提醒哨兵 ---------------------- */

/**
 * 能力装配层（sidecar agent/assembly）经 prepareNextTurn 注入的收尾提醒
 * 哨兵前缀（reminderMessages 构造，user 角色落转录，正文为 <system-reminder>
 * 块）。与 AUTO_CONTINUE_PREFIX 同款处理：模型上下文里保留作指令，UI 各路径
 * 按前缀隐藏。放契约层单源的理由同上——sidecar 投影 / thread_snapshot 直出
 * 与桌面/移动投影层过滤必须同口径，两端各写一份判定就会漏。
 */
export const CAPABILITY_REMINDER_PREFIX = "[[capability-reminder]] ";

/** 消息文本是否为能力收尾提醒注入（按前缀识别） */
export function isCapabilityReminderText(text: string): boolean {
  return text.startsWith(CAPABILITY_REMINDER_PREFIX);
}

/** user 消息是否为能力收尾提醒注入——判定口径同 isAutoContinueMessage */
export function isCapabilityReminderMessage(msg: unknown): boolean {
  const m = msg as { role?: string; content?: unknown } | undefined;
  if (!m || m.role !== "user") return false;
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[])
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("")
        : "";
  return isCapabilityReminderText(text);
}

/* ---------------------- 子代理后台报告哨兵 ---------------------- */

/**
 * 子代理后台报告注入消息的哨兵前缀（sidecar subagent/delegation.ts
 * delegationResumeText 构造，父 turn 结束后收敛循环经 runStepWithRecovery 以
 * user 角色落转录）。与 AUTO_CONTINUE_PREFIX 同款处理：模型上下文里保留作
 * 续跑指令，UI 各路径按前缀隐藏。放契约层单源的理由同上——sidecar 投影 /
 * thread_snapshot 直出与桌面/移动投影层过滤必须同口径，两端各写一份判定就会漏。
 */
export const SUBAGENT_REPORT_PREFIX = "[[subagent-report]] ";

/**
 * 哨兵普及前（无前缀时代）落盘的裸导语：判定兼认它，存量泄漏行（刷新后
 * 渲染成用户气泡的报告全文）无需迁移脚本一并隐藏。
 */
const LEGACY_SUBAGENT_REPORT_PREFIX =
  "Background subagents you started with Task have finished";

/** 消息文本是否为子代理后台报告注入（前缀或旧版裸导语开头） */
export function isSubagentReportText(text: string): boolean {
  return (
    text.startsWith(SUBAGENT_REPORT_PREFIX) ||
    text.startsWith(LEGACY_SUBAGENT_REPORT_PREFIX)
  );
}

/** user 消息是否为子代理后台报告注入——判定口径同 isCapabilityReminderMessage */
export function isSubagentReportMessage(msg: unknown): boolean {
  const m = msg as { role?: string; content?: unknown } | undefined;
  if (!m || m.role !== "user") return false;
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[])
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("")
        : "";
  return isSubagentReportText(text);
}

/* ---------------------- 后台任务完成报告哨兵 ---------------------- */

/**
 * 后台任务（Task runInBackground）完成报告注入消息的哨兵前缀（sidecar
 * subagent/delivery.ts enqueueDetachedReport 构造：委派 settle 后经 prompt
 * 队列以 user 角色落转录，owner 线程空闲时自动开一轮）。与
 * SUBAGENT_REPORT_PREFIX 同款处理：模型上下文里保留作续跑输入，UI 各路径
 * 按前缀隐藏。放契约层单源的理由同上——sidecar 投影 / thread_snapshot 直出
 * 与桌面投影层过滤必须同口径，两端各写一份判定就会漏。
 */
export const TASK_REPORT_PREFIX = "[[task-report]] ";

/** 消息文本是否为后台任务完成报告注入 */
export function isTaskReportText(text: string): boolean {
  return text.startsWith(TASK_REPORT_PREFIX);
}

/** user 消息是否为后台任务完成报告注入——判定口径同 isSubagentReportMessage */
export function isTaskReportMessage(msg: unknown): boolean {
  const m = msg as { role?: string; content?: unknown } | undefined;
  if (!m || m.role !== "user") return false;
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[])
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("")
        : "";
  return isTaskReportText(text);
}

/**
 * 统一判定：模型可见、UI 各路径按前缀隐藏的「agent 后台报告」类内部消息
 * （子代理收敛报告 + 后台任务完成报告）。标题/锚点/搜索/草稿等派生文本与
 * 两端投影都用它；新增同类哨兵只改这里，不要在调用点各写一份并集。
 */
export function isInternalAgentReportText(text: string): boolean {
  return isSubagentReportText(text) || isTaskReportText(text);
}

/** user 消息统一判定——判定口径同 isSubagentReportMessage */
export function isInternalAgentReportMessage(msg: unknown): boolean {
  return isSubagentReportMessage(msg) || isTaskReportMessage(msg);
}

/* ---------------------- 子代理停滞提醒哨兵 ---------------------- */

/**
 * 子代理「长时间无进展」提醒注入消息的哨兵前缀（sidecar subagent/stall.ts
 * 构造，父会话空闲时收敛循环 / 正忙时回合内 steer 以 user 角色落转录）。
 * 与子代理报告注入同款处理：模型上下文里保留作状态报告，UI 各路径按前缀隐藏。
 * 放契约层单源的理由同 SUBAGENT_REPORT_PREFIX——sidecar 投影 / thread_snapshot
 * 直出与桌面/移动投影层过滤必须同口径。
 */
export const SUBAGENT_ALERT_PREFIX = "[[subagent-alert]] ";

/** 消息文本是否为子代理停滞提醒注入 */
export function isSubagentAlertText(text: string): boolean {
  return text.startsWith(SUBAGENT_ALERT_PREFIX);
}

/** user 消息是否为子代理停滞提醒注入——判定口径同 isSubagentReportMessage */
export function isSubagentAlertMessage(msg: unknown): boolean {
  const m = msg as { role?: string; content?: unknown } | undefined;
  if (!m || m.role !== "user") return false;
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[])
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("")
        : "";
  return isSubagentAlertText(text);
}

/* ---------------------- 隐藏注入 user 消息统一门禁 ---------------------- */

/**
 * 展示侧统一门禁：这些 user 行是系统写给模型的注入（续跑/提醒/报告），不是
 * 用户说过的话。模型上下文照常保留，UI 各路径一律隐藏——不出用户气泡、不进
 * 搜索索引/标题/轮锚点。
 *
 * 为什么必须单源：每个哨兵各自成段，调用点手抄并集时漏一项就是一次气泡泄漏。
 * goal 续跑正是这样漏的：契约层早有 isGoalInternalMessage，桌面投影层却只枚举
 * 了 auto-continue / 能力提醒 / 子代理报告 / 停滞提醒，`<goal_objective>` 整段
 * 落进用户气泡。新增同类哨兵只改这里，调用点不要再写并集。
 */
export function isHiddenInjectedUserText(text: string): boolean {
  return (
    isAutoContinueText(text) ||
    isGoalInternalText(text) ||
    isCapabilityReminderText(text) ||
    isInternalAgentReportText(text) ||
    isSubagentAlertText(text)
  );
}

/** user 消息版统一门禁——判定口径同 isSubagentAlertMessage */
export function isHiddenInjectedUserMessage(msg: unknown): boolean {
  const m = msg as { role?: string; content?: unknown } | undefined;
  if (!m || m.role !== "user") return false;
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[])
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("")
        : "";
  return isHiddenInjectedUserText(text);
}

/* ---------------------- IM 群聊发言人哨兵 ---------------------- */

/**
 * IM 群聊 prompt 的发言人哨兵：`[[im-group:张三]] 正文`。
 *
 * 群聊是「一个群 = 一个共享会话」，模型需要知道当前这句是谁说的；但这层
 * 信息只服务于模型上下文，不是用户原文。哨兵随 user 行落转录（刷新后模型
 * 仍能区分发言人），sidecar 投影与桌面投影在展示前剥掉，标题/搜索等派生
 * 文本同口径清洗——令牌放契约层单源，避免两端各写一份正则漂移。
 */
export const IM_GROUP_PROMPT_PREFIX = "[[im-group:";

/** 哨兵 + 发言人 + 一个分隔空格；发言人已在 IM 路由侧去掉方括号/换行 */
const IM_GROUP_PROMPT_RE = /^\[\[im-group:([^\[\]\r\n]{1,140})\]\] ?/u;

/** 旧版群聊前缀（哨兵上线前落盘的存量行）：`[群聊 · 张三] 正文`。
 *  仅用于展示/派生文本兼容，新消息一律走 [[im-group:...]] 哨兵。 */
const IM_GROUP_LEGACY_RE = /^\[群聊 · ([^\[\]\r\n]{1,40})\] ?/u;

/** 构造群聊 prompt（与 parseImGroupPrompt 配对）。发言人做与 IM 侧一致的
 *  展示名清洗：方括号/换行会破坏哨兵边界，统一折叠成空格并限长。 */
export function formatImGroupPrompt(sender: string, text: string): string {
  const safe =
    sender
      .replace(/[\[\]\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 40) || "成员";
  return `${IM_GROUP_PROMPT_PREFIX}${safe}]] ${text}`;
}

/** 解析群聊 prompt：非群聊前缀返回 null */
export function parseImGroupPrompt(
  text: string,
): { sender: string; body: string } | null {
  const match = IM_GROUP_PROMPT_RE.exec(text) ?? IM_GROUP_LEGACY_RE.exec(text);
  if (!match) return null;
  return { sender: match[1] ?? "", body: text.slice(match[0].length) };
}

/** 展示/派生文本清洗：剥掉群聊发言人哨兵，普通文本原样返回 */
export function stripImGroupPrompt(text: string): string {
  return parseImGroupPrompt(text)?.body ?? text;
}

/** 文本是否带群聊发言人哨兵（含旧版前缀） */
export function isImGroupPromptText(text: string): boolean {
  return IM_GROUP_PROMPT_RE.test(text) || IM_GROUP_LEGACY_RE.test(text);
}

/* ---------------------- 提示词尾部更新哨兵 ---------------------- */

/**
 * 提示词尾部更新的内层标记：与能力收尾提醒共用 CAPABILITY_REMINDER_PREFIX
 * （UI 隐藏口径不变），但恢复上下文时必须丢掉这些一次性更新——system 提示词
 * 会按当前技能/目录重新组装，旧更新留着会和新的 system 段冲突。
 * 同时用于把"日期/技能更新"与 turn-end 钩子的能力提醒区分开（后者恢复时保留）。
 */
export const PROMPT_UPDATE_MARKER = "[[prompt-update]]";

/** 消息文本是否为提示词尾部更新注入 */
export function isPromptUpdateText(text: string): boolean {
  return isCapabilityReminderText(text) && text.includes(PROMPT_UPDATE_MARKER);
}

/** user 消息是否为提示词尾部更新注入（恢复上下文时过滤用） */
export function isPromptUpdateMessage(msg: unknown): boolean {
  const m = msg as { role?: string; content?: unknown } | undefined;
  if (!m || m.role !== "user") return false;
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[])
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("")
        : "";
  return isPromptUpdateText(text);
}

/** 文本是否为“系统段替换”更新（skills/externalDirs）；日期这类事实更新不算。 */
export function isPromptBlockUpdateText(text: string): boolean {
  return isPromptUpdateText(text) && text.includes('Updated system prompt section "');
}

/** user 消息是否为“系统段替换”更新（整体重写时清掉旧段，日期更新保留）。 */
export function isPromptBlockUpdateMessage(msg: unknown): boolean {
  const m = msg as { role?: string; content?: unknown } | undefined;
  if (!m || m.role !== "user") return false;
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[])
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("")
        : "";
  return isPromptBlockUpdateText(text);
}
