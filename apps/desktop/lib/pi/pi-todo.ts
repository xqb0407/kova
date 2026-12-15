"use client";

import { useSyncExternalStore } from "react";
import { piRequest, type PiTodoTask } from "@/lib/pi/pi-bridge";
import {
  piSessionIdForThread,
  piStoreKeyForThread,
} from "@/lib/pi/pi-thread-adapter";

/**
 * 任务清单 store（sidecar todo 工具的 per-thread 快照镜像，形态同 pi-session-mode）：
 * - 事实源在 sidecar（todo.ts 的 per-thread 槽，事件溯源回放恢复）
 * - prompt 流里的 data-todo chunk 经 pi-transport 拦截进来（不进消息流）
 * - 切线程/刷新用 get_todo_state 水合；面板渲染在 components/agent-thread/agent-panel
 *
 * 工具面是 TodoWrite（全量替换）+ TodoRead；清单只有一份快照，UI 只是它的投影。
 */
export type TodoStatus = "pending" | "in_progress" | "completed";

/** 优先级：旧载荷缺该字段时按 medium 归一（迁移口径，见 normalizeTask） */
export type TodoPriority = "high" | "medium" | "low";

/** 归一后的任务项（priority 一定存在；blockedBy/owner/metadata 已随全量替换下线） */
export type TodoTask = {
  id: number;
  subject: string;
  description?: string;
  activeForm?: string;
  status: TodoStatus;
  priority: TodoPriority;
};

export type TodoSnapshot = { tasks: TodoTask[]; nextId: number };

const EMPTY_SNAPSHOT: TodoSnapshot = { tasks: [], nextId: 1 };

/** 每条快照附带内容指纹：data-todo 每个 turn 都会来一帧，清单没变时
 *  保留旧快照引用并跳过通知（指纹与快照同生命周期，不另开一张表） */
type StoredTodoSnapshot = { snapshot: TodoSnapshot; signature: string };

const snapshots = new Map<string, StoredTodoSnapshot>();
const listeners = new Set<() => void>();
/** 水合请求去重（同线程在途只留一个） */
const inflight = new Set<string>();
/** 用户手动关闭过面板的线程：data-todo 实时活动会重新打开（水合不算活动） */
const dismissed = new Set<string>();

function notify() {
  for (const l of listeners) l();
}

/** 模块级订阅函数：hook 内联箭头会让每次渲染都退订/重订一次（Header 热路径） */
function subscribeTodos(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** store 键归一（读写共用；规则见 piStoreKeyForThread）：chunk 按 sessionId 写，
 *  渲染侧给的是 mainThreadId（新建会话恒为 __LOCALID_ 草稿 id）——不归一就会
 *  chunk 写会话键、面板读草稿键，清单在新建会话里永远不动 */
function storeKey(threadId: string): string {
  return piStoreKeyForThread(threadId);
}

function setSnapshot(threadId: string, snap: TodoSnapshot) {
  const key = storeKey(threadId);
  // 内容没变：保留旧快照引用并跳过通知（data-todo 每 turn 都可能重发同一清单）
  const signature = JSON.stringify(snap);
  if (snapshots.get(key)?.signature === signature) return;
  snapshots.set(key, { snapshot: snap, signature });
  notify();
}

const TASK_STATUSES: readonly TodoStatus[] = [
  "pending",
  "in_progress",
  "completed",
];
const TASK_PRIORITIES: readonly TodoPriority[] = ["high", "medium", "low"];

/**
 * 任务项归一：结构不合法的整项丢弃（不猜、不补造）；priority 缺失按 medium
 *  处理（旧载荷没有该字段，迁移也走这个缺省），写了非法值则整项丢弃——
 *  与「未知字段忽略」分开：未知字段照旧忽略，非法枚举值不可解释。
 *  归一后的对象只保留已知字段，blockedBy/owner/metadata 不再向下游透出。
 */
function normalizeTask(raw: unknown): TodoTask | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Partial<PiTodoTask>;
  if (typeof t.id !== "number" || !Number.isFinite(t.id)) return null;
  if (typeof t.subject !== "string") return null;
  if (!TASK_STATUSES.includes(t.status as TodoStatus)) return null;
  const priority = t.priority === undefined ? "medium" : t.priority;
  if (!TASK_PRIORITIES.includes(priority as TodoPriority)) return null;
  return {
    id: t.id,
    subject: t.subject,
    ...(typeof t.description === "string" ? { description: t.description } : {}),
    ...(typeof t.activeForm === "string" ? { activeForm: t.activeForm } : {}),
    status: t.status as TodoStatus,
    priority: priority as TodoPriority,
  };
}

/**
 * 载荷 → 归一快照：外层形状不对（无 tasks / nextId 非数）整帧丢弃。
 * 幂等——已归一的快照再过一次得到同样的结果，拦截层与 store 层各校验一次不冲突。
 */
export function normalizeTodoPayload(data: unknown): TodoSnapshot | null {
  if (!data || typeof data !== "object") return null;
  const d = data as { tasks?: unknown; nextId?: unknown };
  if (!Array.isArray(d.tasks)) return null;
  if (typeof d.nextId !== "number" || !Number.isFinite(d.nextId)) return null;
  return {
    tasks: d.tasks
      .map(normalizeTask)
      .filter((task): task is TodoTask => task !== null),
    nextId: d.nextId,
  };
}

function applyTodoSnapshot(
  threadId: string,
  data: unknown,
  reopen: boolean,
): void {
  const snap = normalizeTodoPayload(data);
  if (!snap) return;
  if (reopen && dismissed.delete(storeKey(threadId))) notify();
  setSnapshot(threadId, snap);
}

/** 消费 prompt 流里的 data-todo chunk（pi-transport 调用）：AI 活动会重新打开面板 */
export function applyTodoChunk(threadId: string, data: unknown): void {
  applyTodoSnapshot(threadId, data, true);
}

/** 订阅当前线程的任务清单快照 */
export function useThreadTodos(threadId: string | undefined): TodoSnapshot {
  return useSyncExternalStore(
    subscribeTodos,
    () =>
      threadId
        ? (snapshots.get(storeKey(threadId))?.snapshot ?? EMPTY_SNAPSHOT)
        : EMPTY_SNAPSHOT,
    () => EMPTY_SNAPSHOT,
  );
}

/** 线程切换/重进时向 sidecar 取水合快照（失败静默：面板只是没有清单）。
 *  水合不算 AI 活动：用户关过的面板回到该线程时保持关闭。
 *  未发送草稿（尚无会话）直接跳过：清单必有会话才有，草稿天然为空，
 *  而 threadId-only 请求会懒建空白会话（污染）。 */
export function fetchTodoState(threadId: string): void {
  const key = storeKey(threadId);
  if (inflight.has(key)) return;
  const sessionId = piSessionIdForThread(threadId);
  if (!sessionId) return;
  inflight.add(key);
  piRequest<{ type: "todo_state"; tasks: PiTodoTask[]; nextId: number }>({
    type: "get_todo_state",
    threadId,
    sessionId,
  })
    .then((res) => {
      applyTodoSnapshot(threadId, { tasks: res.tasks, nextId: res.nextId }, false);
    })
    .catch(() => {})
    .finally(() => inflight.delete(key));
}

/* ------------------------- 手动开合（临时视图态） ------------------------- */

/** 用户关闭面板：清单仍在，只是收敛成药丸 */
export function dismissTodos(threadId: string): void {
  dismissed.add(storeKey(threadId));
  notify();
}

/** 用户点药丸重新展开 */
export function reopenTodos(threadId: string): void {
  if (dismissed.delete(storeKey(threadId))) notify();
}

/** 订阅当前线程面板是否被手动关闭 */
export function useTodosDismissed(threadId: string | undefined): boolean {
  return useSyncExternalStore(
    subscribeTodos,
    () => (threadId ? dismissed.has(storeKey(threadId)) : false),
    () => false,
  );
}

/* ---------------- 测试缝 ---------------- */

/** 测试钩子：直读某线程清单快照 / 关闭态（与 hook 同源数据，绕开渲染器） */
export const todoSnapshotForTest = (threadId: string): TodoSnapshot =>
  snapshots.get(storeKey(threadId))?.snapshot ?? EMPTY_SNAPSHOT;
export const todosDismissedForTest = (threadId: string): boolean =>
  dismissed.has(storeKey(threadId));
