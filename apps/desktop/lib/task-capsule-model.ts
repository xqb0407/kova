/**
 * 输入框上方状态胶囊（进度 / 后台）的展示模型（纯函数，不碰 store/hook）：
 * 行映射从 quick-view-model 迁来（2026-12 胶囊化：原浮层「进度 / 后台任务 /
 * 子智能体」三个分区收进 composer 上方的两个胶囊），胶囊的可见性与文案
 * 状态也在这里推导，让规则可以脱离 React 单测。
 */

import type { TodoPriority, TodoTask } from "@/lib/pi/pi-todo";

/* ------------------------------ 进度胶囊 ------------------------------ */

export type CapsuleTodoRow = {
  id: string;
  /** 徽标序号 = 任务自身 id（TodoWrite 全量替换后是 1-based 递增序） */
  badge: number;
  text: string;
  state: "done" | "active" | "pending";
  /** 优先级（store 已归一，旧载荷缺省 medium） */
  priority: TodoPriority;
};

/** 任务快照 → 渲染行：进行中优先显示 activeForm；保留快照原序（计划区块同款：
 *  按状态重排会让清单在完成时跳位） */
export function todoCapsuleRows(tasks: readonly TodoTask[]): CapsuleTodoRow[] {
  const rows: CapsuleTodoRow[] = [];
  for (const task of tasks) {
    rows.push({
      id: String(task.id),
      badge: task.id,
      text:
        task.status === "in_progress" && task.activeForm
          ? task.activeForm
          : task.subject,
      state:
        task.status === "completed"
          ? "done"
          : task.status === "in_progress"
            ? "active"
            : "pending",
      priority: task.priority ?? "medium",
    });
  }
  return rows;
}

/** 进度胶囊的汇总态：null = 清单为空（胶囊隐藏）。
 *  全部完成 → done（勾 + 「已完成」）；其余 → run（转圈 + 「进度」） */
export type TodoCapsuleState = {
  kind: "run" | "done";
  done: number;
  total: number;
};

export function todoCapsuleState(
  rows: readonly CapsuleTodoRow[],
): TodoCapsuleState | null {
  if (rows.length === 0) return null;
  const done = rows.filter((row) => row.state === "done").length;
  return { kind: done === rows.length ? "done" : "run", done, total: rows.length };
}

/* ------------------------------ 历史子智能体委派 ------------------------------ */

/** 消息 part 的最小结构面（assistant-ui 的 ThreadMessage 可结构化赋值） */
export type CapsuleMessagePart = {
  type?: string;
  toolName?: string;
  toolCallId?: string;
  args?: unknown;
  result?: unknown;
};
export type CapsuleMessage = {
  role?: string;
  content?: readonly CapsuleMessagePart[];
};

/** 历史 Task 委派行（从消息流提取）：实时 run store 只跟踪本进程的活跃/刚
 *  结束条目，旧会话历史委派没有绑定 chunk，靠消息里的 Task tool-call 兜底
 *  ——与迁移前快速查看的「子智能体」分区同口径（结果文本可解析短 id 时
 *  显示「已结束」并可点开面板，反之「未启动」）。 */
export type CapsuleDelegationRow = {
  toolCallId: string;
  agentName: string;
  description: string;
  /** Task 工具原始结果：历史重建（无绑定 chunk）时据此解析 delegationId */
  result: unknown;
};

function strArg(args: unknown, key: string): string {
  if (!args || typeof args !== "object") return "";
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

/** 消息流 → Task 委派行（按出现序、按 toolCallId 去重）：流式早期 args 未成形
 *  时用空串占位，组件侧优先用 run store 的元信息补齐 */
export function taskDelegations(
  messages: readonly CapsuleMessage[],
): CapsuleDelegationRow[] {
  const rows: CapsuleDelegationRow[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content ?? []) {
      if (part?.type !== "tool-call" || part.toolName !== "Task") continue;
      if (!part.toolCallId || seen.has(part.toolCallId)) continue;
      seen.add(part.toolCallId);
      rows.push({
        toolCallId: part.toolCallId,
        agentName: strArg(part.args, "agent"),
        description: strArg(part.args, "description"),
        result: part.result,
      });
    }
  }
  return rows;
}

/* ------------------------------ 历史后台命令 ------------------------------ */

/** 后台命令行（胶囊的最小读取面；BgTaskInfo 结构上可直接赋值） */
export type CapsuleBackgroundCommandRow = {
  taskId: number;
  command: string;
  running: boolean;
  exitCode: number | null;
};

const BG_TASK_ID_PATTERNS: readonly RegExp[] = [
  /taskId=(\d+)/,
  /background task (\d+)/i,
  /\(task (\d+)\)/i,
];

function resultTextOf(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object") {
    const r = result as { output?: unknown; error?: unknown };
    if (typeof r.output === "string") return r.output;
    if (typeof r.error === "string") return r.error;
    try {
      return JSON.stringify(result);
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * 消息流 → 历史后台命令行（重启后重建用）：bash 结果文本里带 taskId 的调用
 * （显式 runInBackground 的「Started in background (task N)」/ 等待窗口到点
 * 自动转后台的「converted to background task N ... taskId=N」）提出来，统一
 * 当作已结束行（进程随应用重启已不在；运行中的状态仍以来 session 快照为准）。
 */
export function backgroundCommandRows(
  messages: readonly CapsuleMessage[],
): CapsuleBackgroundCommandRow[] {
  const rows: CapsuleBackgroundCommandRow[] = [];
  const seen = new Set<number>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content ?? []) {
      if (part?.type !== "tool-call" || part.toolName !== "bash") continue;
      const text = resultTextOf(part.result);
      if (!text) continue;
      let taskId: number | null = null;
      for (const re of BG_TASK_ID_PATTERNS) {
        const match = re.exec(text);
        if (match) {
          const parsed = Number.parseInt(match[1]!, 10);
          if (Number.isFinite(parsed)) taskId = parsed;
          break;
        }
      }
      if (taskId === null || seen.has(taskId)) continue;
      seen.add(taskId);
      rows.push({
        taskId,
        command: strArg(part.args, "command"),
        running: false,
        exitCode: null,
      });
    }
  }
  return rows;
}

/** 合并实时快照与历史重建行：实时行状态为准，历史只补快照里没有的 id */
export function mergeBackgroundCommands(
  live: readonly CapsuleBackgroundCommandRow[],
  history: readonly CapsuleBackgroundCommandRow[],
): CapsuleBackgroundCommandRow[] {
  const seen = new Set(live.map((task) => task.taskId));
  const merged = [...live];
  for (const row of history) {
    if (seen.has(row.taskId)) continue;
    seen.add(row.taskId);
    merged.push(row);
  }
  return merged.sort((a, b) => a.taskId - b.taskId);
}

/* ------------------------------ 后台胶囊 ------------------------------ */

/** 子代理汇总（subagent-runs 的按会话 summary）与后台命令的最小读取面 */
export type BackgroundCapsuleInput = {
  subagents: { total: number; running: number };
  /** 消息流里提取的历史委派数（旧会话没有会话索引条目时的显示兜底） */
  historySubagents?: number;
  /** 后台命令快照（只取 running 字段） */
  commands: readonly { running: boolean }[];
};

/** 后台胶囊的汇总态：null = 两类都没有（胶囊隐藏）。
 *  有运行项 → run（转圈 + 运行数）；全终态 → done（勾 + 「已结束」） */
export type BackgroundCapsuleState = {
  kind: "run" | "done";
  running: number;
  subagents: number;
  subRunning: number;
  commands: number;
  cmdRunning: number;
};

export function backgroundCapsuleState(
  input: BackgroundCapsuleInput,
): BackgroundCapsuleState | null {
  const commands = input.commands.length;
  const cmdRunning = input.commands.filter((task) => task.running).length;
  // 历史委派与会话索引取大值：索引含本进程活跃条目（可能尚未落进消息），
  // 消息含旧会话历史（索引没有）；同一批 Task 两者重叠，取大避免双算
  const subagents = Math.max(input.subagents.total, input.historySubagents ?? 0);
  const subRunning = input.subagents.running;
  const total = subagents + commands;
  if (total === 0) return null;
  return {
    kind: subRunning + cmdRunning > 0 ? "run" : "done",
    running: subRunning + cmdRunning,
    subagents,
    subRunning,
    commands,
    cmdRunning,
  };
}
