/**
 * 子智能体并发设置的值域契约（桌面设置页与 sidecar 共用）。
 *
 * 默认 8 与旧的硬编码上限一致；上限 16 防止设置页把单会话同时拉起的
 * 模型请求推到不可控的量级。sidecar 写入前会再 clamp 一次，桌面端只做
 * 输入体验上的同一套钳制。
 */
export const SUBAGENT_MAX_CONCURRENCY_DEFAULT = 8;
export const SUBAGENT_MAX_CONCURRENCY_MIN = 1;
export const SUBAGENT_MAX_CONCURRENCY_MAX = 16;

/* ---------------------- 后台任务设置 ---------------------- */

/** 后台任务总开关默认值：默认开启（只下发参数，是否后台仍由模型按任务决定）。
 *  sidecar 判定与桌面设置页镜像共用这一份，避免两端各自硬编码后漂移。 */
export const BACKGROUND_TASKS_ENABLED_DEFAULT = true;

/**
 * 后台任务（Task runInBackground）完成回投方式：
 * - auto：owner 线程的会话在空闲时自动续一轮，把报告送进对话流（消耗一次
 *   模型调用）；忙则排队，绝不打断当前轮。
 * - inbox：只写 Inbox，不自动消耗模型轮次；用户下次发言时由模型按需查看。
 * 两端共用同一份值域；非法值回落 auto（sidecar 写入前会再规整一次）。
 */
export const BACKGROUND_TASK_REPORT_MODES = ["auto", "inbox"] as const;
export type BackgroundTaskReportMode = (typeof BACKGROUND_TASK_REPORT_MODES)[number];
export const BACKGROUND_TASK_REPORT_MODE_DEFAULT: BackgroundTaskReportMode = "auto";

/** 任意来源（kv JSON / 协议消息 / 设置页）的宽松规整；非法值回落默认 */
export function normalizeBackgroundTaskReportMode(raw: unknown): BackgroundTaskReportMode {
  return raw === "inbox" ? "inbox" : raw === "auto" ? "auto" : BACKGROUND_TASK_REPORT_MODE_DEFAULT;
}
