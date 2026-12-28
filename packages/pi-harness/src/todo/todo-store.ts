/**
 * todo 状态的单一事实源：内存 per-thread 缓存 + 会话转录持久化。
 *
 * 为什么单独一层（而不是都塞在 todo.ts）：
 * - 工具层只管「校验 + 替换」，不该知道磁盘；
 * - 写入必须只有一处（appendTodoRow）。这次重构要消灭的正是「面板水合走
 *   全量回放、恢复走事件回放」两条源，压缩后各说各话——多一个写入口，
 *   单一事实源就又漏了。
 *
 * 三处读同一份状态：模型（TodoWrite/TodoRead 工具）、UI（data-todo 事件 +
 * get_todo_state 水合）、恢复/压缩（转录 todos 行）。
 */
import { logErr } from "../log";
import { sendEventChunk } from "../protocol/stream";
import { appendTodoRow, readTodoState, readTranscript } from "../sessions/transcript";
import {
  EMPTY_TODO_STATE,
  LEGACY_TODO_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  normalizeLegacyTaskState,
  type TaskState,
} from "./todo-state";

/** threadId → 当前清单（会话内权威；转录是它的持久化副本） */
const states = new Map<string, TaskState>();

/** 当前清单（无则空清单） */
export function getTodoState(threadId: string): TaskState {
  return states.get(threadId) ?? EMPTY_TODO_STATE;
}

/**
 * 该线程内存里是否已有清单快照。
 * 水合是无条件覆写：内存快照比转录新时不能回灌（会把活清单回滚/清空）。
 */
export function hasTodoState(threadId: string): boolean {
  return states.has(threadId);
}

/**
 * 写成功后落三处：转录行（重启/压缩后还在）→ 内存缓存（会话内权威）→
 * data-todo 事件（面板即时刷新）。
 *
 * 落盘失败要抛：写盘失败却让缓存生效，等于骗模型「计划已保存」——重启后
 * 计划就没了。调用方（工具层）把失败转成 isError。
 *
 * sessionId 缺省时只落内存与事件：还没绑定会话的线程（如本地草稿）没有
 * 转录文件可写，此时清单只活在本次进程里。
 */
export function writeTodoState(
  threadId: string,
  state: TaskState,
  sessionId?: string,
): void {
  if (sessionId) appendTodoRow(sessionId, state);
  states.set(threadId, state);
  // 事件行必须盖 sessionId：渲染层新链路按帧上的 `sessionId` 分发 data-* 旁路
  // （不盖 = 落在无人消费的 legacy {id,chunk} 线形，面板实时刷新失效），与
  // goal-state / askNeedsWork / interactionResolved 的盖章口径一致
  sendEventChunk(
    threadId,
    { type: "data-todo", data: { tasks: state.tasks, nextId: state.nextId } },
    sessionId,
  );
}

/**
 * 从转录水合清单（恢复会话 / 面板水合）：
 * 1. 有 todos 行 → 那是权威快照，直接用；
 * 2. 没有 → 老会话（用的是 6 action 的 todo 工具）：扫最后一条 todo 快照，
 *    归一化成新形状（subject→content、priority 缺省 medium、丢掉 deleted/
 *    blockedBy/owner/metadata），并补一条 todos 行——迁移只做一次，之后走路径 1。
 *
 * 辅助会话（side_chat）的转录含继承的父历史，回放会把父会话的计划复活到
 * 副屏——调用方要自己跳过。
 */
export function hydrateTodoState(
  sessionId: string,
  threadId: string,
  /**
   * 调用方已经扫过转录时把它带进来（恢复路径）：清单快照与 legacy 迁移都从
   * 同一遍扫描里取，不必把整份转录再解析一次。
   */
  scan?: { todos: TaskState | null; legacyTodos: TaskState | null },
): TaskState {
  const persisted = scan ? scan.todos : readTodoState(sessionId);
  if (persisted) {
    states.set(threadId, persisted);
    return persisted;
  }
  const migrated = scan ? scan.legacyTodos : migrateLegacyTodoState(sessionId);
  if (migrated) {
    states.set(threadId, migrated);
    try {
      appendTodoRow(sessionId, migrated);
    } catch (error) {
      // 迁移行写不进去不影响本次会话（内存已是新形状），下次恢复再试
      logErr("todo-store: legacy migration row append failed:", error);
    }
    return migrated;
  }
  states.set(threadId, EMPTY_TODO_STATE);
  return EMPTY_TODO_STATE;
}

/** 老会话迁移：扫最后一条旧 todo 工具快照（旧 todo 工具 / 新 TodoWrite 都认） */
function migrateLegacyTodoState(sessionId: string): TaskState | undefined {
  let restored: TaskState | undefined;
  for (const row of readTranscript(sessionId)) {
    // 继承的 hidden 父历史（辅助会话，以及提升为普通会话后的它）里的快照
    // 不是本会话的计划
    if (row.hidden === true) continue;
    const msg = row.agent as {
      role?: string;
      toolName?: string;
      details?: unknown;
    };
    if (msg?.role !== "toolResult") continue;
    if (
      msg.toolName !== LEGACY_TODO_TOOL_NAME &&
      msg.toolName !== TODO_WRITE_TOOL_NAME
    ) {
      continue;
    }
    const state = normalizeLegacyTaskState(msg.details);
    if (state) restored = state;
  }
  return restored;
}

/** 线程走了就清缓存（转录行保留，会话删除时随文件一起消失） */
export function clearTodoState(threadId: string): void {
  states.delete(threadId);
}

/** 线程键迁移（刷新后 run 改绑新 threadId）：清单原样挪过去 */
export function migrateTodoState(oldThreadId: string, newThreadId: string): void {
  const state = states.get(oldThreadId);
  if (!state) return;
  states.set(newThreadId, state);
  states.delete(oldThreadId);
}
