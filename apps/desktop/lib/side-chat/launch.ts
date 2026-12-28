"use client";

/**
 * 划词「辅助会话」入口的编排：
 *   选区 → sidecar 创建隐藏子会话 → 右侧面板打开 side-chat tab
 *   → 选区写入 pending quote → 副屏挂载后预填 composer（不自动发送）。
 *
 * 同一父会话 + 同一段选区在请求在飞期间只创建一次（防双击/重复点击），
 * 不同选区各自开新副屏。
 */

import { toast } from "@/components/ui/toast";
import { getPanelTabs, openSideChatTab } from "@/lib/panels/panel-tabs";
import {
  piRequest,
  type PiResponse,
  type PiSessionSummary,
} from "@/lib/pi/pi-bridge";
import { createSideChatSession } from "@/lib/pi/pi-thread-adapter";
import {
  setPendingSideChatQuote,
  type PendingSideChatQuote,
} from "./pending-quote";

const inFlight = new Map<string, Promise<void>>();

export type StartAuxiliarySessionInput = {
  parentSessionId: string;
  /** 选区引用；固定入口（面板 + 菜单）新建时缺省——无引用的空白副屏 */
  quote?: PendingSideChatQuote;
  /** 固定入口置位：跳过「追加到激活副屏」，永远新建
   *  （追加优先只属于划词这一条入口） */
  forceNew?: boolean;
};

/** 当前激活副屏的子会话 id（激活 tab 必须是 side-chat 类型；工具 tab 不算）。
 *  追加语义与 X 对齐：有激活副屏 → 引用并入它的 composer；没有 → 新建。 */
function getActiveSideChatChildSessionId(): string | null {
  const state = getPanelTabs();
  const active = state.tabs.find((tab) => tab.id === state.activeId);
  return active?.type === "side-chat" ? (active.childSessionId ?? null) : null;
}

export function startAuxiliarySession(
  input: StartAuxiliarySessionInput,
): Promise<void> {
  // 追加优先（X SSC27）：当前激活 tab 是辅助会话 → 引用并入它的 composer
  //（草稿与既有引用保留），激活 tab 并展开面板，不新建；连着划多段文字
  // 攒进同一个副屏。没有激活副屏 → 走新建。固定入口（forceNew）绕过本分支。
  const activeChildId = input.forceNew ? null : getActiveSideChatChildSessionId();
  if (activeChildId) {
    if (input.quote) setPendingSideChatQuote(activeChildId, input.quote);
    const tabId = openSideChatTab({
      parentSessionId: input.parentSessionId,
      childSessionId: activeChildId,
    });
    if (!tabId) {
      toast.message({
        title: "无法打开辅助会话",
        description: "当前没有可用的面板会话，请先打开一个任务",
      });
      return Promise.resolve();
    }
    window.dispatchEvent(new Event("agent-panel:open"));
    return Promise.resolve();
  }

  // 新建路径：同一父会话 + 同一段选区在请求在飞期间只创建一次（防双击）
  const key = `${input.parentSessionId}\u0000${input.quote?.text ?? "<new>"}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const task = (async () => {
    try {
      const childSessionId = await createSideChatSession(input.parentSessionId);
      if (input.quote) setPendingSideChatQuote(childSessionId, input.quote);
      const tabId = openSideChatTab({
        parentSessionId: input.parentSessionId,
        childSessionId,
      });
      if (!tabId) {
        toast.message({
          title: "无法打开辅助会话",
          description: "当前没有可用的面板会话，请先打开一个任务",
        });
        return;
      }
      // 面板可能处于收起状态：复用面板类命令的展开事件
      window.dispatchEvent(new Event("agent-panel:open"));
    } catch (error) {
      toast.message({
        title: "创建辅助会话失败",
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, task);
  return task;
}

/** 固定入口（面板 + 菜单/空态）新建：无选区引用的空白副屏。
 *  forceNew——固定入口永远新建，追加优先只属于划词入口。 */
export function openNewAuxiliarySession(parentSessionId: string): Promise<void> {
  return startAuxiliarySession({ parentSessionId, forceNew: true });
}

/** 找回：标签被关掉的辅助会话重新打开成面板标签（面板 + 菜单的列表项） */
export async function reopenAuxiliarySession(
  parentSessionId: string,
  childSessionId: string,
): Promise<void> {
  const tabId = openSideChatTab({ parentSessionId, childSessionId });
  if (!tabId) {
    toast.message({
      title: "无法打开辅助会话",
      description: "当前没有可用的面板会话，请先打开一个任务",
    });
    return;
  }
  window.dispatchEvent(new Event("agent-panel:open"));
}

/**
 * 当前父会话的辅助会话（找回列表；最近更新在前）。
 * 只算「用过」的：发出过至少一条消息（messageCount > 0）——建了没发的空壳
 * 没有可找回的内容，不进列表（sidecar 的 includeSide 仍返回全部，偏好
 * 镜像刷新依赖它，过滤只发生在找回这一层）。
 *
 * 默认排除已归档；includeArchived=true 时把归档项一并返回，供找回菜单的
 * 「已归档」分组使用。
 */
export async function listAuxiliarySessions(
  parentSessionId: string,
  opts: { includeArchived?: boolean } = {},
): Promise<PiSessionSummary[]> {
  const res = await piRequest<
    Extract<PiResponse, { type: "sessions" }>
  >({ type: "list_sessions", includeSide: true });
  return res.sessions
    .filter(
      (s) =>
        s.kind === "side_chat" &&
        s.parentSessionId === parentSessionId &&
        // 已归档项放宽 messageCount：空副屏归档后也要能从「已归档」找回
        (opts.includeArchived === true && s.archived === true
          ? true
          : s.messageCount > 0) &&
        (opts.includeArchived === true || !s.archived),
    )
    .sort((a, b) => (a.modified < b.modified ? 1 : -1));
}

/** 重命名辅助会话（真值走 sidecar：转录 session_info + 索引 title + 广播）。 */
export async function renameAuxiliarySession(
  sessionId: string,
  name: string,
): Promise<void> {
  await piRequest<Extract<PiResponse, { type: "renamed" }>>(
    { type: "rename_session", sessionId, name },
    15_000,
  );
}

/** 归档辅助会话：从找回列表消失，可在「新标签页 → 辅助会话 → 已归档」恢复。 */
export async function archiveAuxiliarySession(
  sessionId: string,
): Promise<void> {
  await piRequest<Extract<PiResponse, { type: "archived" }>>(
    { type: "archive_session", sessionId, archived: true },
    15_000,
  );
}

/** 恢复已归档的辅助会话并重新打开标签。 */
export async function restoreAuxiliarySession(
  parentSessionId: string,
  childSessionId: string,
): Promise<void> {
  await piRequest<Extract<PiResponse, { type: "archived" }>>(
    { type: "archive_session", sessionId: childSessionId, archived: false },
    15_000,
  );
  await reopenAuxiliarySession(parentSessionId, childSessionId);
}

/** 永久删除辅助会话（转录/轨迹/产物由 sidecar 一并清理）。 */
export async function deleteAuxiliarySession(
  sessionId: string,
): Promise<void> {
  await piRequest<Extract<PiResponse, { type: "deleted" }>>(
    { type: "delete_session", sessionId },
    15_000,
  );
}

/**
 * 置顶到侧边栏：把辅助会话提升为普通会话。sessionId 与历史都不变，只是摘掉
 * 辅助会话身份——此后它出现在侧栏、不再挂在父会话名下、不再随父会话级联删除。
 * 空会话（还没发过消息）sidecar 会拒绝；菜单项也对它禁用。
 * 调用方负责关掉面板标签并切到这条会话（关标签要带 stopSideChat=false：
 * 挂起的审批/提问要原样带到主视图，不能被「关闭即停」结算掉）。
 */
export async function promoteAuxiliarySession(
  sessionId: string,
): Promise<void> {
  await piRequest<Extract<PiResponse, { type: "side_session_promoted" }>>(
    { type: "promote_side_session", sessionId },
  );
}
