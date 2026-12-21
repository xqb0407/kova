/**
 * Agent Teams 共享契约：团队、成员、任务与验收合并状态。
 *
 * 运行时事实源在 sidecar（<sessionsDir>/teams/<teamId>/team.json），桌面端只做
 * 投影；协议只增不改、schema 一律 loose，未知字段原样透传。
 *
 * 与「子智能体委派」的区别：teammate 是完整会话 + 受管 worktree，拥有自己的
 * 历史、审批与 Git 视图；本契约只描述团队编排层，不承载会话正文。
 */
import { z } from "zod";

export const TEAM_STATUSES = ["active", "paused", "completed", "abandoned"] as const;
export type TeamStatus = (typeof TEAM_STATUSES)[number];

/** 黑板条目：团队内共享的短笔记（队长与成员都可读写）。 */
export const teamNoteSchema = z.looseObject({
  id: z.string(),
  /** 作者：成员名，或 "lead"（队长） */
  author: z.string(),
  text: z.string(),
  createdAt: z.string(),
});
export type TeamNote = z.infer<typeof teamNoteSchema>;

export const TEAM_TASK_STATUSES = ["pending", "in_progress", "completed"] as const;
export type TeamTaskStatus = (typeof TEAM_TASK_STATUSES)[number];

/**
 * 成员运行状态：
 * - starting 已登记、会话/工作树创建中
 * - running 正在跑一轮
 * - needs_attention 等用户审批/提问（队长不能代答）
 * - idle 没有在跑（可能是刚建好尚未派单，或重启后中断）
 * - completed / failed / stopped / interrupted 终态
 */
export const TEAM_MEMBER_STATUSES = [
  "starting",
  "running",
  "needs_attention",
  "idle",
  "paused",
  "completed",
  "failed",
  "stopped",
  "interrupted",
] as const;
export type TeamMemberStatus = (typeof TEAM_MEMBER_STATUSES)[number];

export const teamDiffSummarySchema = z.looseObject({
  /** 改动文件数 */
  files: z.number(),
  /** 增行数 */
  added: z.number(),
  /** 删行数 */
  removed: z.number(),
  /** 改动路径（截断前） */
  paths: z.array(z.string()).optional(),
  /** 路径清单被截断 */
  truncated: z.boolean().optional(),
  /** 取 diff 失败时的可读原因（不影响成员状态） */
  error: z.string().optional(),
});
export type TeamDiffSummary = z.infer<typeof teamDiffSummarySchema>;

/** 成员"当前在干什么"（sidecar 每次 beforeToolCall 更新；快照刷新时带回）。 */
export const teamMemberActivitySchema = z.looseObject({
  /** 最近一次工具调用名 */
  toolName: z.string(),
  /** 单行参数摘要（命令/路径/pattern；没有则缺省） */
  summary: z.string().optional(),
  /** 记录时刻（epoch ms）——前端对陈旧记录降级为"工作中" */
  at: z.number(),
});
export type TeamMemberActivity = z.infer<typeof teamMemberActivitySchema>;

export const teamTaskSchema = z.looseObject({
  /** 团队内稳定短 id（"1"、"2"…），按创建顺序分配 */
  id: z.string(),
  subject: z.string(),
  description: z.string().optional(),
  /** 负责人 = 成员名；未指派为空 */
  owner: z.string().optional(),
  status: z.enum(TEAM_TASK_STATUSES),
  /** 完成/失败结果摘要（由成员报告或队长填写） */
  result: z.string().optional(),
  /** 前置任务 id；全部 completed 之前 spawn/in_progress 会被拒绝 */
  dependsOn: z.array(z.string()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TeamTask = z.infer<typeof teamTaskSchema>;

export const teamMemberSchema = z.looseObject({
  /** 团队内唯一名（ASCII slug：文件名 / 分支名都从它派生） */
  name: z.string(),
  /** teammate 的真实会话 id（点开即普通会话） */
  sessionId: z.string(),
  threadId: z.string().optional(),
  /** 最近一次派发/续聊的 session-control 操作 id（wait/status 用） */
  requestId: z.string().optional(),
  /** 当前负责的任务 id */
  taskId: z.string().optional(),
  status: z.enum(TEAM_MEMBER_STATUSES),
  /** 受管 worktree 元数据（宿主注册表 id 与执行目录） */
  worktreeId: z.string(),
  worktreePath: z.string(),
  branch: z.string().optional(),
  /** 创建 worktree 时的基线 commit */
  baseCommit: z.string().optional(),
  startedAt: z.string(),
  completedAt: z.string().optional(),
  /** 最近一次终态报告（截断后；完整正文在 teammate 会话里） */
  report: z.string().optional(),
  /** 失败/中断原因 */
  error: z.string().optional(),
  /** 当前工具活动（running 时有值；陈旧记录前端按时间降级） */
  activity: teamMemberActivitySchema.optional(),
  /** 当前分支相对基线的改动汇总（验收时刷新） */
  diff: teamDiffSummarySchema.optional(),
  /** 队长已验收（可合并） */
  acceptedAt: z.string().optional(),
  /** 验收时在 teammate 分支上生成的 commit */
  commit: z.string().optional(),
  /** 已合并进目标分支的时刻 */
  mergedAt: z.string().optional(),
  /** 自动 PR 创建结果（`team pr` / merge createPr 写入） */
  prUrl: z.string().optional(),
  prNumber: z.number().optional(),
  /** 合并后自动清理 worktree/快照目录完成的时刻 */
  worktreeCleanedAt: z.string().optional(),
});
export type TeamMember = z.infer<typeof teamMemberSchema>;

export const teamMergedEntrySchema = z.looseObject({
  member: z.string(),
  commit: z.string().optional(),
  branch: z.string().optional(),
});
export type TeamMergedEntry = z.infer<typeof teamMergedEntrySchema>;

export const teamMergeStateSchema = z.looseObject({
  status: z.enum(["idle", "merging", "merged", "conflict", "failed"]),
  targetBranch: z.string().optional(),
  merged: z.array(teamMergedEntrySchema).optional(),
  /** 冲突文件清单（冲突时停下，不自动解决） */
  conflicts: z.array(z.string()).optional(),
  /** 自动解决（-X 或 copy 策略）时发生冲突又被自动处理的文件 */
  resolvedConflicts: z.array(z.string()).optional(),
  /** 本次合并采用的冲突策略（缺省 abort；ours/theirs 自动解决冲突块） */
  conflictStrategy: z.enum(["abort", "ours", "theirs"]).optional(),
  error: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type TeamMergeState = z.infer<typeof teamMergeStateSchema>;

export const teamSchema = z.looseObject({
  version: z.literal(1),
  teamId: z.string(),
  /** 本次团队要达成的整体目标（用户原话/队长摘要） */
  goal: z.string(),
  status: z.enum(TEAM_STATUSES),
  leadSessionId: z.string(),
  projectId: z.string().optional(),
  /** 团队所有 worktree 的来源仓库（主工作区） */
  repoRoot: z.string(),
  /** 隔离方式：worktree（Git 受管 worktree，缺省）| copy（非 Git 工作区快照目录隔离） */
  isolation: z.enum(["worktree", "copy"]).optional(),
  /** 成员完成当前任务后自动认领下一个可认领任务（依赖已满足、无 owner） */
  autoClaim: z.boolean().optional(),
  /** 基线（HEAD/分支名） */
  base: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  members: z.array(teamMemberSchema),
  tasks: z.array(teamTaskSchema),
  /** 共享黑板（按时间追加；截断保留最近条目） */
  notes: z.array(teamNoteSchema).optional(),
  merge: teamMergeStateSchema.optional(),
  /** 创建期告警（例如主工作区不干净） */
  warnings: z.array(z.string()).optional(),
});
export type Team = z.infer<typeof teamSchema>;

/** 团队状态变化通知（无 id 自发帧）：前端收到后按 sessionId 防抖重拉快照。 */
export type TeamChangedFrame = {
  type: "team_changed";
  teamId: string;
  /** 团队发起方会话 id（前端按当前会话过滤） */
  sessionId: string;
  reason: "created" | "updated" | "member" | "task" | "accepted" | "merged" | "done";
  at?: number;
};

/** team_snapshot 命令应答：没有团队时 team=null（不是错误）。 */
export type TeamSnapshotResponse = {
  type: "team_snapshot";
  team: Team | null;
};
