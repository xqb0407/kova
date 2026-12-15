import { describe, expect, test } from "bun:test";
import {
  EMPTY_TODO_STATE,
  MAX_TODO_ITEMS,
  buildTodoReadResult,
  buildTodoWriteResult,
  formatTodoStateForModel,
  formatTodoWriteContent,
  normalizeLegacyTaskState,
  replaceTodos,
  sanitizeTaskText,
  summarizeTodos,
  type TaskState,
  type TodoItem,
} from "../../src/todo/todo-state";
import { buildTodoReadTool, buildTodoWriteTool } from "../../src/todo/todo";
import { clearTodoState, getTodoState } from "../../src/todo/todo-store";

const item = (content: string, extra: Partial<TodoItem> = {}): TodoItem => ({
  content,
  status: "pending",
  priority: "medium",
  ...extra,
});

describe("todo reducer：全量替换", () => {
  test("一次提交建完整计划；下一次提交整体替换", () => {
    const first = replaceTodos(EMPTY_TODO_STATE, [
      item("读代码", { status: "in_progress", priority: "high" }),
      item("写测试"),
      item("跑测试", { status: "completed" }),
    ]);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.todos).toHaveLength(3);
    expect(first.summary).toEqual({
      total: 3,
      pending: 1,
      inProgress: 1,
      completed: 1,
    });
    expect(first.state.tasks.map((t) => t.id)).toEqual([1, 2, 3]);

    // 整体替换：完成一项、去掉一项、新增一项
    const second = replaceTodos(first.state, [
      item("读代码", { status: "completed", priority: "high" }),
      item("写测试", { status: "in_progress" }),
      item("收尾"),
    ]);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.todos.map((t) => t.content)).toEqual([
      "读代码",
      "写测试",
      "收尾",
    ]);
    expect(second.summary).toEqual({
      total: 3,
      pending: 1,
      inProgress: 1,
      completed: 1,
    });
  });

  test("同内容复用旧 id，新项取 nextId", () => {
    const first = replaceTodos(EMPTY_TODO_STATE, [
      item("读代码"),
      item("写测试"),
    ]);
    if (!first.ok) throw new Error("首个提交应当成功");
    const second = replaceTodos(first.state, [
      item("写测试", { status: "completed" }),
      item("收尾"),
    ]);
    if (!second.ok) throw new Error("替换应当成功");
    expect(second.state.tasks.map((t) => t.id)).toEqual([2, 3]);
    expect(second.state.nextId).toBe(4);
  });

  test("允许多个 in_progress", () => {
    const r = replaceTodos(EMPTY_TODO_STATE, [
      item("a", { status: "in_progress" }),
      item("b", { status: "in_progress" }),
      item("c"),
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.summary.inProgress).toBe(2);
  });

  test("内容相同的重复项各自成条（不被合并）", () => {
    const r = replaceTodos(EMPTY_TODO_STATE, [item("重复"), item("重复")]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.state.tasks).toHaveLength(2);
    expect(r.state.tasks[0]!.id).not.toBe(r.state.tasks[1]!.id);
  });

  test("校验不通过整体拒绝，不产生半份计划", () => {
    const empty = replaceTodos(EMPTY_TODO_STATE, [
      item("ok"),
      item("   "),
    ]);
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(empty.message).toContain("content must not be empty");

    const badStatus = replaceTodos(EMPTY_TODO_STATE, [
      { content: "x", status: "done", priority: "medium" } as unknown as TodoItem,
    ]);
    expect(badStatus.ok).toBe(false);
    if (badStatus.ok) return;
    expect(badStatus.message).toContain("status must be");

    const badPriority = replaceTodos(EMPTY_TODO_STATE, [
      { content: "x", status: "pending", priority: "urgent" } as unknown as TodoItem,
    ]);
    expect(badPriority.ok).toBe(false);
    if (badPriority.ok) return;
    expect(badPriority.message).toContain("priority must be");

    const tooMany = replaceTodos(
      EMPTY_TODO_STATE,
      Array.from({ length: MAX_TODO_ITEMS + 1 }, (_, i) => item(`t${i}`)),
    );
    expect(tooMany.ok).toBe(false);
    if (tooMany.ok) return;
    expect(tooMany.message).toContain("too many todos");

    const notArray = replaceTodos(
      EMPTY_TODO_STATE,
      "nope" as unknown as TodoItem[],
    );
    expect(notArray.ok).toBe(false);
    if (notArray.ok) return;
    expect(notArray.message).toContain("must be an array");
  });

  test("文本消毒：控制序列、换行、bidi 标记", () => {
    expect(sanitizeTaskText("a\nb\tc")).toBe("a b c");
    expect(sanitizeTaskText("x")).toBe("x");
    expect(
      sanitizeTaskText(
        String.fromCharCode(27) + "[31mred" + String.fromCharCode(7),
      ),
    ).toBe("red");
    expect(sanitizeTaskText("a\u202Eb")).toBe("ab");
  });

  test("内容归一化：多余空白压成单空格", () => {
    const r = replaceTodos(EMPTY_TODO_STATE, [item("  读   代码  ")]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.todos[0]!.content).toBe("读 代码");
  });
});

describe("todo 摘要与回执", () => {
  test("summarizeTodos 计数", () => {
    expect(
      summarizeTodos([
        item("a", { status: "pending" }),
        item("b", { status: "in_progress" }),
        item("c", { status: "completed" }),
      ]),
    ).toEqual({ total: 3, pending: 1, inProgress: 1, completed: 1 });
  });

  test("formatTodoStateForModel：空清单返回空串，非空带状态与优先级", () => {
    expect(formatTodoStateForModel([])).toBe("");
    const text = formatTodoStateForModel([
      { id: 1, subject: "读代码", status: "in_progress", priority: "high" },
    ]);
    expect(text).toContain("[in_progress][high] 读代码");
  });

  test("formatTodoWriteContent：空清单给出清理回执", () => {
    expect(
      formatTodoWriteContent([], {
        total: 0,
        pending: 0,
        inProgress: 0,
        completed: 0,
      }),
    ).toBe("Todo list cleared.");
  });

  test("buildTodoWriteResult / buildTodoReadResult 带 details 快照", () => {
    const state: TaskState = {
      tasks: [
        { id: 1, subject: "读代码", status: "pending", priority: "medium" },
      ],
      nextId: 2,
    };
    const write = buildTodoWriteResult(state, [
      { content: "读代码", status: "pending", priority: "medium" },
    ], { total: 1, pending: 1, inProgress: 0, completed: 0 });
    expect(write.details).toMatchObject({ action: "write", nextId: 2 });
    const read = buildTodoReadResult(state);
    expect(read.details).toMatchObject({ nextId: 2 });
    expect(read.content[0]!.text).toContain("读代码");
  });
});

describe("todo legacy 迁移", () => {
  test("旧快照归一化：deleted 丢弃、priority 缺省 medium", () => {
    const migrated = normalizeLegacyTaskState({
      tasks: [
        { id: 1, subject: "旧任务", status: "in_progress" },
        { id: 2, subject: "已删", status: "deleted" },
        { id: "bad", subject: "坏行", status: "pending" },
        { id: 3, subject: "高优先", status: "pending", priority: "high" },
        { id: 4, content: "content 形态", status: "pending" },
      ],
      nextId: 4,
    });
    expect(migrated?.tasks).toEqual([
      { id: 1, subject: "旧任务", status: "in_progress", priority: "medium" },
      { id: 3, subject: "高优先", status: "pending", priority: "high" },
      { id: 4, subject: "content 形态", status: "pending", priority: "medium" },
    ]);
    // nextId 取「原值」与「最大 id + 1」的较大者：不能撞上已用的 id
    expect(migrated?.nextId).toBe(5);
  });

  test("形状不对返回 undefined", () => {
    expect(normalizeLegacyTaskState(null)).toBeUndefined();
    expect(normalizeLegacyTaskState({ tasks: "nope" })).toBeUndefined();
  });
});

describe("todo 工具层", () => {
  test("TodoWrite 成功后写 store 并回执；校验失败是 isError", async () => {
    clearTodoState("tool-thread");
    const tool = buildTodoWriteTool("tool-thread");

    const ok = await tool.execute("c1", {
      todos: [item("写文档", { priority: "high" })],
    } as never);
    expect(ok.isError).toBeUndefined();
    const state = getTodoState("tool-thread");
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0]).toMatchObject({
      subject: "写文档",
      priority: "high",
    });

    const bad = await tool.execute("c2", {
      todos: [{ content: "", status: "pending", priority: "medium" }],
    } as never);
    expect(bad.isError).toBe(true);
    // 失败不得改状态
    expect(getTodoState("tool-thread").tasks).toHaveLength(1);
    clearTodoState("tool-thread");
  });

  test("TodoRead 只读当前清单", async () => {
    clearTodoState("read-thread");
    const write = buildTodoWriteTool("read-thread");
    await write.execute("c1", { todos: [item("读代码")] } as never);
    const read = buildTodoReadTool("read-thread");
    const res = await read.execute("c2", {} as never);
    expect((res.content[0] as { text: string }).text).toContain("读代码");
    // 只读：读完清单不变
    expect(getTodoState("read-thread").tasks).toHaveLength(1);
    clearTodoState("read-thread");
  });
});
