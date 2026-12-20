/**
 * 会话级工具活动登记（Agent Teams 成员卡「当前在干什么」的事实源）。
 *
 * gateToolCall（主代理与子代理共用判定核心）每次工具调用前写一条；团队快照
 * 刷新时按成员 sessionId 读最近一条。只保留内存最近值（每会话一条、总量有
 * 上限），不做持久化——断了就显示"工作中"，不值得为它落盘。
 *
 * 放在 sessions/ 而不是 teams/：采集点在 agent/modes.ts，反向 import teams
 * 会成环；本模块零依赖，两端都安全。
 */

export type SessionToolActivity = {
  toolName: string;
  summary?: string;
  at: number;
};

const REGISTRY_LIMIT = 512;

const lastBySession = new Map<string, SessionToolActivity>();

/** 每次工具调用前登记（O(1)；超限整体清空重来——活动是易失状态，宁可丢历史）。 */
export function noteSessionToolActivity(
  sessionId: string,
  toolName: string,
  summary?: string,
): void {
  if (!sessionId || !toolName) return;
  if (lastBySession.size >= REGISTRY_LIMIT) lastBySession.clear();
  lastBySession.set(sessionId, {
    toolName,
    ...(summary ? { summary } : {}),
    at: Date.now(),
  });
}

/** 最近一条工具活动（没有返回 undefined）。 */
export function sessionToolActivity(sessionId: string): SessionToolActivity | undefined {
  return lastBySession.get(sessionId);
}

/** 会话终态/删除时清条目（防长驻进程累积陈旧活动）。 */
export function clearSessionToolActivity(sessionId: string): void {
  lastBySession.delete(sessionId);
}

/** 测试缝。 */
export function resetSessionToolActivityForTest(): void {
  lastBySession.clear();
}
