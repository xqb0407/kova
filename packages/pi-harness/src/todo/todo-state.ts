/**
 * todo 工具纯逻辑层：模型提交完整清单（TodoWrite），会话侧整体替换。
 *
 * 设计取舍：
 * - 模型面只有 content/status/priority/activeForm/description 五个字段，
 *   没有 id、没有增量 action、没有依赖图——一次调用就是一份完整计划；
 * - 内部仍保留自增 id（UI 的 React key），按归一化 content 复用旧 id；
 * - 状态的持久化由 todo-store.ts 负责，这里是纯函数，便于单测。
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { arr, opt, obj, str } from "@earendil-works/pi-schema";

export const TODO_WRITE_TOOL_NAME = "TodoWrite";
export const TODO_READ_TOOL_NAME = "TodoRead";
/** 旧工具名：只用于旧会话迁移/回放，不再下发给模型 */
export const LEGACY_TODO_TOOL_NAME = "todo";
/** @deprecated 兼容旧引用；新代码用 TODO_WRITE_TOOL_NAME */
export const TODO_TOOL_NAME = TODO_WRITE_TOOL_NAME;

/** 单份清单上限：防模型把长文/日志条目塞进来 */
export const MAX_TODO_ITEMS = 50;

/* --------------------------------- 类型 --------------------------------- */

export type TaskStatus = "pending" | "in_progress" | "completed";
export type TaskPriority = "high" | "medium" | "low";

export type Task = {
  id: number;
  /** 内部字段名沿用 subject；模型面叫 content（见 TodoItem） */
  subject: string;
  description?: string;
  /** in_progress 期间面板展示的现在进行时标签（如 "writing tests"） */
  activeForm?: string;
  status: TaskStatus;
  priority: TaskPriority;
};

/** 持久化/回放快照：transcript `todos` 行与旧 toolResult.details 共用 */
export type TaskDetails = {
  action?: string;
  params?: Record<string, unknown>;
  tasks: Task[];
  nextId: number;
  error?: string;
};

export type TaskState = { tasks: Task[]; nextId: number };

export const EMPTY_TODO_STATE: TaskState = { tasks: [], nextId: 1 };

/** 模型面的任务项 */
export type TodoItem = {
  content: string;
  status: TaskStatus;
  priority: TaskPriority;
  activeForm?: string;
  description?: string;
};

export type TodoListSummary = {
  total: number;
  pending: number;
  inProgress: number;
  completed: number;
};

/* ------------------------------- 参数 schema ------------------------------- */

export const TodoWriteParamsSchema = obj({
  todos: arr(
    obj({
      content: str({
        description:
          "Short imperative task description (e.g. 'wire the todo store').",
      }),
      status: StringEnum(["pending", "in_progress", "completed"] as const, {
        description: "Current status of the task.",
      }),
      priority: StringEnum(["high", "medium", "low"] as const, {
        description: "Priority level of the task.",
      }),
      activeForm: opt(
        str({
          description:
            "Present-continuous label shown while status is in_progress (e.g. 'writing tests')",
        }),
      ),
      description: opt(
        str({ description: "Long-form task detail, when the subject is not enough." }),
      ),
    }),
    {
      description:
        "The complete updated todo list. Every call replaces the previous list; omit a task to remove it.",
    },
  ),
});

export const TodoReadParamsSchema = obj({});

/* ------------------------------ 文本消毒 ------------------------------ */

const CHAR_ESC = String.fromCharCode(0x1b);
const CHAR_CSI = String.fromCharCode(0x9b);
const CHAR_OSC = String.fromCharCode(0x9d);
const CHAR_BEL = String.fromCharCode(0x07);
const CHAR_ST = String.fromCharCode(0x9c);

/** 消费从 start 起的整段转义序列（CSI/OSC/双字符 ESC），返回序列末位下标 */
function skipEscapeSequence(s: string, start: number): number {
  const lead = s[start];
  let i = start + 1;
  if (lead === CHAR_CSI || (lead === CHAR_ESC && s[i] === "[")) {
    if (lead === CHAR_ESC) i += 1; // 跳过 [
    while (i < s.length && s.charCodeAt(i) >= 0x30 && s.charCodeAt(i) <= 0x3f) i += 1;
    while (i < s.length && s.charCodeAt(i) >= 0x20 && s.charCodeAt(i) <= 0x2f) i += 1;
    if (i < s.length && s.charCodeAt(i) >= 0x40 && s.charCodeAt(i) <= 0x7e) i += 1;
    return i - 1;
  }
  if (lead === CHAR_OSC || (lead === CHAR_ESC && s[i] === "]")) {
    if (lead === CHAR_ESC) i += 1; // 跳过 ]
    while (i < s.length && s[i] !== CHAR_BEL && s[i] !== CHAR_ST) {
      if (s[i] === CHAR_ESC && s[i + 1] === "\\") {
        i += 2;
        break;
      }
      i += 1;
    }
    if (i < s.length && (s[i] === CHAR_BEL || s[i] === CHAR_ST)) i += 1;
    return i - 1;
  }
  // 双字符 ESC 序列：吞掉下一个字符
  return Math.min(i, s.length - 1);
}

/**
 * 清除模型可控文本里的终端控制序列 / bidi 控制符 / U+2028/9；
 * 换行与制表符换成空格。
 */
export function sanitizeTaskText(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === CHAR_ESC || ch === CHAR_CSI || ch === CHAR_OSC) {
      i = skipEscapeSequence(value, i);
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === "\t") {
      out += " ";
      continue;
    }
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    if (code === 0x2028 || code === 0x2029) {
      out += " ";
      continue;
    }
    // bidi 嵌入/覆写/隔离控制符与 LRM/RLM 标记
    if (code === 0x200e || code === 0x200f) continue;
    if (code >= 0x202a && code <= 0x202e) continue;
    if (code >= 0x2066 && code <= 0x2069) continue;
    out += ch;
  }
  return out;
}

/** content 的归一化比较键：消毒、压空白、去首尾 */
function contentKey(value: string): string {
  return sanitizeTaskText(value).replace(/\s+/g, " ").trim();
}

/* ------------------------------- 转换/摘要 ------------------------------- */

export function taskToTodoItem(task: Task): TodoItem {
  return {
    content: task.subject,
    status: task.status,
    priority: task.priority,
    ...(task.activeForm ? { activeForm: task.activeForm } : {}),
    ...(task.description ? { description: task.description } : {}),
  };
}

export function summarizeTodos(todos: readonly TodoItem[]): TodoListSummary {
  return {
    total: todos.length,
    pending: todos.filter((todo) => todo.status === "pending").length,
    inProgress: todos.filter((todo) => todo.status === "in_progress").length,
    completed: todos.filter((todo) => todo.status === "completed").length,
  };
}

/* ------------------------------- 全量替换 ------------------------------- */

export type ReplaceTodosResult =
  | {
      ok: true;
      state: TaskState;
      oldTodos: TodoItem[];
      todos: TodoItem[];
      summary: TodoListSummary;
      changed: boolean;
    }
  | { ok: false; message: string };

/**
 * 纯 reducer：用模型提交的完整列表替换当前清单。
 * 校验全内联；任何一条非法都整体拒绝，不产生半份计划。
 */
export function replaceTodos(
  state: TaskState,
  items: readonly TodoItem[],
): ReplaceTodosResult {
  if (!Array.isArray(items)) {
    return { ok: false, message: "todos must be an array" };
  }
  if (items.length > MAX_TODO_ITEMS) {
    return {
      ok: false,
      message: `too many todos (${items.length}); the limit is ${MAX_TODO_ITEMS}`,
    };
  }

  const oldTodos = state.tasks.map(taskToTodoItem);
  // 归一化 content -> 旧任务队列：同一条内容在旧清单里可能多次出现
  const reusable = new Map<string, Task[]>();
  for (const task of state.tasks) {
    const key = contentKey(task.subject);
    const bucket = reusable.get(key) ?? [];
    bucket.push(task);
    reusable.set(key, bucket);
  }
  const usedIds = new Set<number>();
  let nextId = state.nextId;
  const tasks: Task[] = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const content = contentKey(String(item?.content ?? ""));
    if (!content) {
      return {
        ok: false,
        message: `todos[${index}].content must not be empty`,
      };
    }
    const status = item?.status;
    if (
      status !== "pending" &&
      status !== "in_progress" &&
      status !== "completed"
    ) {
      return {
        ok: false,
        message: `todos[${index}].status must be pending, in_progress, or completed`,
      };
    }
    const priority = item?.priority;
    if (priority !== "high" && priority !== "medium" && priority !== "low") {
      return {
        ok: false,
        message: `todos[${index}].priority must be high, medium, or low`,
      };
    }

    // 复用同内容旧任务的 id（UI 动画/key 稳定）；重复内容取最早未用的那条
    let id: number | undefined;
    const bucket = reusable.get(content);
    while (bucket && bucket.length > 0) {
      const candidate = bucket.shift()!;
      if (!usedIds.has(candidate.id)) {
        id = candidate.id;
        break;
      }
    }
    if (id === undefined) {
      while (usedIds.has(nextId)) nextId += 1;
      id = nextId;
      nextId += 1;
    }
    usedIds.add(id);

    const activeForm = item.activeForm
      ? sanitizeTaskText(item.activeForm).trim()
      : "";
    const description = item.description
      ? sanitizeTaskText(item.description).trim()
      : "";
    tasks.push({
      id,
      subject: content,
      status,
      priority,
      ...(activeForm ? { activeForm } : {}),
      ...(description ? { description } : {}),
    });
  }

  const todos = tasks.map(taskToTodoItem);
  return {
    ok: true,
    state: { tasks, nextId },
    oldTodos,
    todos,
    summary: summarizeTodos(todos),
    changed: JSON.stringify(oldTodos) !== JSON.stringify(todos),
  };
}

/* ------------------------------ legacy 迁移 ------------------------------ */

/**
 * 旧 `todo` 工具的 details 快照 → 新 TaskState。
 * 只保留 id/content/status/activeForm/description；deleted 丢弃，
 * 旧的 blockedBy/owner/metadata 直接忽略，priority 缺省 medium。
 */
export function normalizeLegacyTaskState(raw: unknown): TaskState | undefined {
  const details = raw as
    | { tasks?: unknown; nextId?: unknown }
    | null
    | undefined;
  if (!Array.isArray(details?.tasks)) return undefined;
  const tasks: Task[] = [];
  for (const item of details.tasks) {
    const task = item as Partial<Task> & { subject?: unknown; content?: unknown };
    if (typeof task?.id !== "number") continue;
    const subject = contentKey(
      typeof task.subject === "string"
        ? task.subject
        : typeof task.content === "string"
          ? task.content
          : "",
    );
    if (!subject) continue;
    // 旧状态机里的 "deleted" 墓碑不在新 TaskStatus 里，按原始字符串比：
    // 迁移时直接丢弃墓碑任务（计划里不该留着已删除的条目）。
    const legacyStatus = task.status as string | undefined;
    if (legacyStatus === "deleted") continue;
    const status: TaskStatus =
      legacyStatus === "in_progress" || legacyStatus === "completed"
        ? legacyStatus
        : "pending";
    const priority: TaskPriority =
      task.priority === "high" || task.priority === "low"
        ? task.priority
        : "medium";
    const activeForm =
      typeof task.activeForm === "string" && task.activeForm.trim()
        ? sanitizeTaskText(task.activeForm).trim()
        : undefined;
    const description =
      typeof task.description === "string" && task.description.trim()
        ? sanitizeTaskText(task.description).trim()
        : undefined;
    tasks.push({
      id: task.id,
      subject,
      status,
      priority,
      ...(activeForm ? { activeForm } : {}),
      ...(description ? { description } : {}),
    });
  }
  const maxId = tasks.reduce((max, task) => Math.max(max, task.id), 0);
  const rawNextId =
    typeof details.nextId === "number" && Number.isFinite(details.nextId)
      ? Math.floor(details.nextId)
      : 1;
  return { tasks, nextId: Math.max(rawNextId, maxId + 1) };
}

/* --------------------------- response envelope --------------------------- */

/** 权威清单的模型可读形式（resume / 提醒共用） */
export function formatTodoStateForModel(tasks: readonly Task[]): string {
  if (tasks.length === 0) return "";
  return [
    "Current session todo state (authoritative):",
    ...tasks.map(
      (task, index) =>
        `${index + 1}. [${task.status}][${task.priority}] ${sanitizeTaskText(task.subject)}`,
    ),
  ].join("\n");
}

/** TodoWrite 的回执：计数 + 当前清单，模型下一轮不必再 TodoRead */
export function formatTodoWriteContent(
  todos: readonly TodoItem[],
  summary: TodoListSummary,
): string {
  if (todos.length === 0) return "Todo list cleared.";
  return [
    `Todo list updated: ${summary.total} tasks (${summary.pending} pending, ${summary.inProgress} in progress, ${summary.completed} completed).`,
    ...todos.map(
      (todo, index) =>
        `${index + 1}. [${todo.status}][${todo.priority}] ${todo.content}`,
    ),
  ].join("\n");
}

export function buildTodoWriteResult(
  state: TaskState,
  todos: readonly TodoItem[],
  summary: TodoListSummary,
): {
  content: Array<{ type: "text"; text: string }>;
  details: TaskDetails;
} {
  return {
    content: [{ type: "text", text: formatTodoWriteContent(todos, summary) }],
    details: { action: "write", tasks: state.tasks, nextId: state.nextId },
  };
}

export function buildTodoReadResult(state: TaskState): {
  content: Array<{ type: "text"; text: string }>;
  details: TaskDetails;
} {
  const text = formatTodoStateForModel(state.tasks);
  return {
    content: [{ type: "text", text: text || "No todos." }],
    details: { tasks: state.tasks, nextId: state.nextId },
  };
}
