import { describe, expect, test, beforeAll } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage, sessionPath } from "../../src/storage/storage";
import {
  appendTodoRow,
  readTodoState,
  scanTranscript,
} from "../../src/sessions/transcript";
import {
  clearTodoState,
  getTodoState,
  hydrateTodoState,
  writeTodoState,
} from "../../src/todo/todo-store";
import type { TaskState } from "../../src/todo/todo-state";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-todo-store-"));

beforeAll(() => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
});

const stateOf = (subject: string): TaskState => ({
  tasks: [{ id: 1, subject, status: "in_progress", priority: "high" }],
  nextId: 2,
});

describe("todo-store：转录持久化", () => {
  test("写入落一行 todos，读回同一份；再次写入覆盖（last-wins）", () => {
    const sid = "todo-store-sid-1";
    writeTodoState("store-thread-1", stateOf("读代码"), sid);
    expect(readTodoState(sid)).toEqual(stateOf("读代码"));

    const next: TaskState = {
      tasks: [
        { id: 1, subject: "读代码", status: "completed", priority: "high" },
        { id: 2, subject: "写测试", status: "pending", priority: "medium" },
      ],
      nextId: 3,
    };
    writeTodoState("store-thread-1", next, sid);
    expect(readTodoState(sid)).toEqual(next);
    clearTodoState("store-thread-1");
  });

  test("hydrate 从转录行读回权威清单", () => {
    const sid = "todo-store-sid-2";
    appendTodoRow(sid, stateOf("写文档"));
    clearTodoState("store-thread-2");
    const hydrated = hydrateTodoState(sid, "store-thread-2");
    expect(hydrated).toEqual(stateOf("写文档"));
    expect(getTodoState("store-thread-2")).toEqual(stateOf("写文档"));
    clearTodoState("store-thread-2");
  });

  test("老会话（没有 todos 行）走 legacy 迁移，并补写一行 todos", () => {
    const sid = "todo-store-sid-legacy";
    // 旧会话的形态：todo 工具的 toolResult 快照（无 priority、无 todos 行）
    appendFileSync(
      sessionPath(sid),
      JSON.stringify({
        type: "message",
        seq: 1,
        agent: {
          role: "toolResult",
          toolName: "todo",
          details: {
            tasks: [
              { id: 1, subject: "旧任务", status: "pending" },
              { id: 2, subject: "已删", status: "deleted" },
            ],
            nextId: 3,
          },
        },
      }) + "\n",
    );
    const hydrated = hydrateTodoState(sid, "legacy-thread");
    expect(hydrated.tasks).toEqual([
      { id: 1, subject: "旧任务", status: "pending", priority: "medium" },
    ]);
    // 迁移只做一次：之后读的是补写的那行
    expect(readTodoState(sid)).toEqual(hydrated);
    clearTodoState("legacy-thread");
  });

  test("hydrate 接受调用方已扫好的快照（恢复路径不重复解析转录）", () => {
    const sid = "todo-store-sid-scan";
    appendTodoRow(sid, stateOf("读代码"));
    // 恢复路径：resolve.ts 已经扫过一遍转录，把结果带进来
    const hydrated = hydrateTodoState(sid, "scan-thread", scanTranscript(sid));
    expect(hydrated).toEqual(stateOf("读代码"));
    expect(getTodoState("scan-thread")).toEqual(stateOf("读代码"));
    clearTodoState("scan-thread");
  });

  test("老会话的 legacy 迁移也吃调用方扫好的快照", () => {
    const sid = "todo-store-sid-legacy-scan";
    appendFileSync(
      sessionPath(sid),
      JSON.stringify({
        type: "message",
        seq: 1,
        agent: {
          role: "toolResult",
          toolName: "todo",
          details: {
            tasks: [{ id: 1, subject: "旧任务", status: "pending" }],
            nextId: 2,
          },
        },
      }) + "\n",
    );
    const hydrated = hydrateTodoState(sid, "legacy-scan-thread", scanTranscript(sid));
    expect(hydrated.tasks).toEqual([
      { id: 1, subject: "旧任务", status: "pending", priority: "medium" },
    ]);
    // 迁移只做一次：之后读的是补写的那行
    expect(readTodoState(sid)).toEqual(hydrated);
    clearTodoState("legacy-scan-thread");
  });

  test("什么都没有时是空清单", () => {
    clearTodoState("empty-thread");
    const hydrated = hydrateTodoState("todo-store-sid-empty", "empty-thread");
    expect(hydrated.tasks).toEqual([]);
    expect(hydrated.nextId).toBe(1);
    clearTodoState("empty-thread");
  });
});
