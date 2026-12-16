/**
 * todo 工具层：TodoWrite（全量替换）+ TodoRead（只读）。
 *
 * 形态仿 question-tools.ts：工具只做「校验 + 落库 + 回执」，
 * 状态语义在 todo-state.ts（纯函数，便于单测），持久化在 todo-store.ts
 * （单一写入口：转录落盘 + data-todo 广播）。
 *
 * 为什么从「6 action 增量 CRUD」换成「全量替换」：
 * - 建 N 个任务要 N 次 create，开始任务还要再 update——模型漏一次，
 *   计划就跟实际脱节；
 * - 增量 action 要模型记住 id，而 id 从不出现在模型可见的上下文里，
 *   于是 update 经常打错任务；
 * - 全量替换让「计划」成为一个整体：一次调用就是一份当下该成立的计划，
 *   状态永远自洽，不用靠回放增量还原。
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  TODO_READ_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  TodoReadParamsSchema,
  TodoWriteParamsSchema,
  buildTodoReadResult,
  buildTodoWriteResult,
  replaceTodos,
  type TodoItem,
} from "./todo-state";
import { getTodoState, writeTodoState } from "./todo-store";

const TODO_WRITE_DESCRIPTION = [
  "Create or update the task list for the current session.",
  "Submit the COMPLETE list every time: the call replaces the previous list wholesale, so include every task that should still be on the list and omit the ones you want to drop.",
  "Each task has: content (short imperative description), status (pending / in_progress / completed), priority (high / medium / low), and optionally activeForm (present-continuous label shown while the task is in_progress, e.g. 'writing tests') and description (long-form detail).",
  "Several tasks may be in_progress at the same time, but a task must be marked completed the moment that work is actually done - never batch completions, and never mark a task completed while it is partial or failing.",
  "When the user adds work or changes the scope, update the list in the same turn before continuing - the list is the plan the user reads.",
  "Do not create a list for questions, explanations, or work that takes one or two tool calls.",
].join(" ");

const TODO_READ_DESCRIPTION =
  "Read the current task list for this session. Read-only: it never changes the list.";

export function buildTodoWriteTool(
  threadId: string,
  /** 当前会话 id（闭包，运行期解引用）：清单要落进会话转录，重启后还在 */
  getSessionId?: () => string | undefined,
): AgentTool {
  return {
    name: TODO_WRITE_TOOL_NAME,
    label: "TodoWrite",
    description: TODO_WRITE_DESCRIPTION,
    parameters: TodoWriteParamsSchema,
    async execute(_toolCallId, params) {
      const raw = (params ?? {}) as { todos?: unknown };
      // 形状不对（不是数组）也交给 reducer 判：整体拒绝并报错，
      // 不能悄悄当成空列表——那会把用户的计划清空。
      const result = replaceTodos(
        getTodoState(threadId),
        raw.todos as TodoItem[],
      );
      if (!result.ok) {
        // 校验失败：整体拒绝，不产生半份计划。错误走 isError（不是抛错）：
        // 模型看到的是一次失败的工具结果，能自己改对再重试。
        return {
          content: [{ type: "text" as const, text: `Error: ${result.message}` }],
          details: { error: result.message },
          isError: true as const,
        };
      }
      try {
        writeTodoState(threadId, result.state, getSessionId?.());
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error: failed to save the task list: ${text}`,
            },
          ],
          details: { error: text },
          isError: true as const,
        };
      }
      return buildTodoWriteResult(result.state, result.todos, result.summary);
    },
  };
}

export function buildTodoReadTool(threadId: string): AgentTool {
  return {
    name: TODO_READ_TOOL_NAME,
    label: "TodoRead",
    description: TODO_READ_DESCRIPTION,
    parameters: TodoReadParamsSchema,
    async execute() {
      return buildTodoReadResult(getTodoState(threadId));
    },
  };
}
