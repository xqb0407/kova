/**
 * 崩溃恢复（run ledger）的跨端契约：设置值域、会话 JSONL 的 run_state 行、
 * 恢复建议与 run_resume 结果。
 *
 * 事实源在每会话 JSONL（last-wins、不占 seq，与 queue_state / goal_state
 * 同款事件溯源）；桌面只读 `thread_snapshot.metadata.pendingRun` 与设置镜像。
 * 协议铁律：只增不改，未知字段透传，旧端忽略。
 */

/** 崩溃恢复模式（设置 → 智能体 → 智能体配置）。
 * - off：不写运行账本，不显示恢复提示，零开销
 * - manual：写账本；中断后只提示「继续」，绝不自动跑
 * - auto：写账本；模型请求中断自动重试（有上限），工具中断仍只提示
 */
export const CRASH_RECOVERY_MODES = ["off", "manual", "auto"] as const;
export type CrashRecoveryMode = (typeof CRASH_RECOVERY_MODES)[number];
export const CRASH_RECOVERY_MODE_DEFAULT: CrashRecoveryMode = "auto";

/** 任意来源（kv JSON / 协议消息 / 设置页）的宽松规整；非法值回落默认 */
export function normalizeCrashRecoveryMode(raw: unknown): CrashRecoveryMode {
	return raw === "off" || raw === "manual" || raw === "auto"
		? raw
		: CRASH_RECOVERY_MODE_DEFAULT;
}

/** 一轮执行所处的相位。只写变化点，不随 token 刷新。 */
export type RunPhase =
	| "preparing"
	| "model_request"
	| "model_stream"
	| "tool_exec"
	| "between_steps"
	| "finishing"
	| "done"
	| "failed"
	| "interrupted";

/** 主动终止的来源；恢复分类据此决定「要不要提示/自动」。 */
export type RunTerminationReason =
	| "user_stop"
	| "app_quit"
	| "superseded"
	| "session_delete"
	| "restart_limit"
	/** 内部防重入标记：恢复请求已受理，正在派发 */
	| "resuming"
	| "error";

/**
 * 会话 JSONL 的一条运行账本行。
 *
 * `runId` 取本轮 prompt 的 reqId；恢复轮用新 reqId，并用 `resumeOf`
 * 指回**被恢复的那一轮**（连续恢复时链式指向上一次恢复轮；累计次数看
 * `restarts`，达到上限后不再自动恢复）。
 */
export type RunStateRow = {
	type: "run_state";
	v: 1;
	runId: string;
	resumeOf?: string;
	sessionId: string;
	phase: RunPhase;
	step: number;
	restarts: number;
	startedAt: number;
	updatedAt: number;
	reason?: RunTerminationReason;
	model?: { provider: string; modelId: string };
	tool?: {
		toolCallId: string;
		name: string;
		replay: "safe" | "unsafe";
	};
	/**
	 * 本轮是否运行过/正在运行 replay=unsafe 的工具。用于 between_steps 的
	 * 恢复判定：即使最后一个工具是 safe 的，只要本步有 unsafe 工具，仍只手动。
	 */
	unsafeTool?: boolean;
	/** 写该行时转录里最大的消息 seq（诊断/排查用） */
	lastSeq?: number;
};

/** 桌面根据它决定「自动恢复 / 显示继续按钮 / 什么都不做」。 */
export type PendingRunInfo = {
	runId: string;
	phase: RunPhase;
	reason?: RunTerminationReason;
	recovery: "auto" | "manual";
	restarts: number;
};

/** `list_recoverable_sessions` 应答项：会话级恢复建议（侧栏「可继续」徽标用）。
 *  与 thread_snapshot.metadata.pendingRun 同源分类，只是批量预取，避免为了
 *  一行提示物化全部会话。 */
export type RecoverableSessionInfo = PendingRunInfo & { sessionId: string };

/** run_resume 的受理结果（sidecar → desktop）。 */
export type RunResumeResult =
	| "started"
	| "already_running"
	| "settled"
	| "disabled"
	| "not_recoverable"
	| "restart_limit";

/** 自动恢复次数上限：按原始 runId 累计。 */
export const RUN_RESTART_LIMIT = 3;
