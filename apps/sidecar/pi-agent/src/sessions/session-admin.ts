/**
 * 会话管理动作（改名 / 归档），协议 handler 与跨会话工具共用。
 *
 * 只做既有领域动作 + 广播，不新增状态：标题真值是转录 session_info 行，
 * 索引 title 是投影；归档仍由会话索引行与 Inbox 投影共同表达。
 */
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { setInboxItemsArchivedForSession } from "../inbox/store";
import { logErr } from "../log";
import { sendSessionsChanged } from "../protocol/stream";
import { emitThreadEvent } from "../protocol/thread-events";
import { sessionSetArchived, sessionTouch } from "../storage/hostdb";
import { findRunBySession } from "./registry";
import { stripDirectiveTokens } from "./session-title-summarize";
import { setSessionName } from "./transcript";

export async function renameSessionAdmin(sessionId: string, name: string): Promise<void> {
  await setSessionName(sessionId, name);
  // 原生事件通道：reducer 的 metadata.title 由它驱动。
  emitThreadEvent(sessionId, { type: "session_info_changed", name });
  sendSessionsChanged("updated", sessionId);
}

/**
 * 派发会话的即时标题：用户 prompt 首段（剥掉指令芯片、压空白）截到标题兜底
 * 长度。刻意不加任何语言前缀——标题是持久化数据，必须跟用户语言走；来源身份
 * 由侧栏徽标与会话详情条表达。与智能标题的 fallback 同口径（= firstText.slice(0,60)），
 * 所以首轮结束后 AI 标题仍会正常替换它。
 */
export function delegatedSessionTitle(prompt: string): string {
  return stripDirectiveTokens(prompt).replace(/\s+/g, " ").trim().slice(0, 60);
}

/**
 * 建会话后立刻给派发会话一个可辨认的标题（第一轮开始前侧栏就有内容）。
 * 写索引行 title + first_message，并推实时标题事件，不必等整表 reload。
 */
export async function seedDelegatedSessionTitle(
  sessionId: string,
  prompt: string,
): Promise<void> {
  const title = delegatedSessionTitle(prompt);
  if (!title) return;
  await sessionTouch(sessionId, title, prompt, 0);
  emitThreadEvent(sessionId, { type: "session_info_changed", name: title });
  sendSessionsChanged("updated", sessionId);
}

export async function archiveSessionAdmin(
  sessionId: string,
  archived: boolean,
): Promise<void> {
  await sessionSetArchived(sessionId, archived);
  // 归档会话联动收件箱：归档时收起该会话的结果/通知条目，取消归档时恢复。
  // 未结算的阻塞项（审批/提问/目标）不藏，仍留在待关注等用户决定。
  setInboxItemsArchivedForSession(sessionId, archived);
  // 归档即退出活跃集：释放 provider 会话资源。仍在跑的会话不清理，避免打断
  // 在飞请求；取消归档不重建，后续请求按新会话重新建立线程/连接。
  if (archived && !findRunBySession(sessionId)) {
    try {
      cleanupSessionResources(sessionId);
    } catch (error) {
      logErr("archive_session: session resource cleanup failed:", error);
    }
  }
  sendSessionsChanged("updated", sessionId);
}
