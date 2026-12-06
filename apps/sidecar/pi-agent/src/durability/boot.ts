/**
 * 本 sidecar 进程的启动时刻（模块加载时采集一次）。
 *
 * run_state 行里的 updatedAt 早于它，说明该行由上一个进程写入，进程中途
 * 崩溃过；用于把 resuming / preparing+resumeOf 这类「恢复已受理但没真正
 * 开跑」的陈旧行降级为可手动重试，而不是永久卡住。
 */
export const DURABILITY_BOOT_AT = Date.now();
