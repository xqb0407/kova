"use client";

import { useEffect, type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import {
  TodoList,
  type TodoItem,
} from "@/components/custom-ui/todo-list";
import { fetchTodoState, useThreadTodos } from "@/lib/pi/pi-todo";
import { useT } from "@/lib/i18n";

/**
 * 计划区块:agent 任务清单(TodoWrite 全量替换驱动,data-todo chunk 实时更新 +
 * 切线程 get_todo_state 水合)。原 composer 上方 TodoPanel 的映射逻辑迁移至此:
 * in_progress 优先显示 activeForm;每项带优先级色点;空清单整块隐藏。
 * composer 浮层的药丸/手动关闭态不再保留,面板折叠即隐藏入口。
 */
export const PlanSection: FC = () => {
  const t = useT();
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const snap = useThreadTodos(threadId ?? undefined);

  useEffect(() => {
    if (threadId) fetchTodoState(threadId);
  }, [threadId]);

  // 清单只有一份快照：TodoWrite 全量替换后没有墓碑态，逐条投影即可
  const visible = snap.tasks;
  if (visible.length === 0) return null;

  const items: TodoItem[] = visible.map((task) => ({
    id: String(task.id),
    title:
      task.status === "in_progress" && task.activeForm
        ? task.activeForm
        : task.subject,
    status:
      task.status === "in_progress"
        ? "in-progress"
        : task.status === "completed"
          ? "completed"
          : "pending",
    priority: task.priority,
  }));

  return (
    <TodoList
      items={items}
      title={t("chat.agentPanel.plan.title")}
      className="bg-card/40"
      maxHeight={320}
    />
  );
};
