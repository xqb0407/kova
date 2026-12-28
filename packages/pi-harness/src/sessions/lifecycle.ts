/**
 * 单任务重启（reload_session / 桌面 /reload）：
 *
 * 语义（对齐成熟 Agent 实现）：
 * - 释放当前驻留 Agent 实例，从持久转录重建（沿用 resolveSession 冷恢复链）；
 * - 保留 sessionId、持久历史、会话配置（模型/模式/审批档位/cwd/remote/项目/标题/
 *   goal/todo/计划文件；这些都以转录 header / DB 偏好 / 转录行为事实源）；
 * - 若当前轮在跑：先按 Stop 语义中止（审问/审批取消、子代理停止），等待线程空闲；
 * - 不重发上一条用户指令、不改渲染层草稿；
 * - 同一会话并发重载合并为一次；重载窗口内其他 resolve/prompt 等待其完成。
 */
import { logAt } from "../log";
import { abortRun } from "../protocol/prompt-pipeline";
import {
  dropRun,
  findRunBySession,
  forgetThreadStates,
  lookupSessionReload,
  running,
  threadQuiescent,
  trackSessionReload,
  untrackSessionReload,
  whenThreadIdle,
  withSessionReloadBypass,
  type SessionReloadResult,
} from "./registry";
import { resolveSession } from "./resolve";

export type ReloadSessionInput = {
  threadId?: string;
  sessionId?: string;
};

/** 单任务重启：返回恢复后的 threadId/sessionId（与请求键可能因反查/改绑变化） */
export async function reloadSession(
  input: ReloadSessionInput,
): Promise<SessionReloadResult> {
  const rawThreadId =
    typeof input.threadId === "string" ? input.threadId.trim() : "";
  const rawSessionId =
    typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (!rawThreadId && !rawSessionId) {
    throw new Error("reload_session: threadId or sessionId is required");
  }

  const liveByThread = rawThreadId ? running.get(rawThreadId) : undefined;
  const liveBySession =
    !liveByThread && rawSessionId ? findRunBySession(rawSessionId)?.run : undefined;
  const live = liveByThread ?? liveBySession;
  const threadId = live?.threadId || rawThreadId || rawSessionId;
  const sessionId = live?.sessionId || rawSessionId;
  if (!sessionId) {
    throw new Error(
      "reload_session: sessionId is required when the session is not resident",
    );
  }

  const keys = [...new Set([rawThreadId, rawSessionId, threadId, sessionId].filter(Boolean))];
  const existing = lookupSessionReload(keys);
  if (existing) return existing;

  const task = (async (): Promise<SessionReloadResult> => {
    // 再次解析当前实例：查询与执行之间状态可能已变化（例如上一步刚被驱逐/改绑）
    const current =
      running.get(threadId) ?? findRunBySession(sessionId)?.run ?? undefined;
    const liveThreadId = current?.threadId || threadId;
    if (current) {
      if (!threadQuiescent(liveThreadId)) {
        // 与用户 Stop 同一条中止链：结算审批/提问、停委派、中止压缩与流
        abortRun(current, liveThreadId);
        await whenThreadIdle(liveThreadId);
      }
      dropRun(liveThreadId, { skipSessionEndHook: true });
      forgetThreadStates(liveThreadId);
    }
    const restored = await withSessionReloadBypass(() =>
      resolveSession(liveThreadId, sessionId),
    );
    logAt(
      "event",
      `session reloaded: ${restored.sessionId} (thread=${restored.threadId})`,
    );
    return { threadId: restored.threadId, sessionId: restored.sessionId };
  })();

  let tracked: Promise<SessionReloadResult>;
  tracked = task.finally(() => untrackSessionReload(keys, tracked));
  trackSessionReload(keys, tracked);
  return tracked;
}
