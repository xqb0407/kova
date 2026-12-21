/**
 * 状态胶囊展示模型的单测：todo 渲染行映射（自 quick-view-model 迁来）、
 * 进度/后台胶囊的可见性与文案状态。
 */
import { describe, expect, test } from "bun:test";
import type { TodoTask } from "@/lib/pi/pi-todo";
import {
  backgroundCapsuleState,
  backgroundCommandRows,
  mergeBackgroundCommands,
  taskDelegations,
  todoCapsuleRows,
  todoCapsuleState,
  type CapsuleMessage,
} from "./task-capsule-model";

const task = (over: Partial<TodoTask> & { id: number }): TodoTask => ({
  subject: `任务 ${over.id}`,
  status: "pending",
  priority: "medium",
  ...over,
});

describe("todoCapsuleRows", () => {
  test("状态与文案按面板口径映射", () => {
    const rows = todoCapsuleRows([
      task({ id: 1, status: "completed" }),
      task({ id: 3, status: "in_progress", subject: "重构页面", activeForm: "正在重构页面" }),
      task({ id: 4, status: "pending" }),
    ]);
    expect(rows.map((r) => [r.badge, r.text, r.state])).toEqual([
      [1, "任务 1", "done"],
      [3, "正在重构页面", "active"],
      [4, "任务 4", "pending"],
    ]);
  });

  test("优先级随行透出（旧载荷缺省 medium）", () => {
    const rows = todoCapsuleRows([
      task({ id: 1, priority: "high" }),
      task({ id: 2, priority: "low" }),
      task({ id: 3 }),
    ]);
    expect(rows.map((r) => r.priority)).toEqual(["high", "low", "medium"]);
  });

  test("activeForm 缺省回落 subject；快照原序保留（不按状态重排）", () => {
    const rows = todoCapsuleRows([
      task({ id: 2, status: "in_progress" }),
      task({ id: 1, status: "pending" }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(["2", "1"]);
    expect(rows[0]!.text).toBe("任务 2");
  });
});

describe("todoCapsuleState", () => {
  test("空清单 = null（胶囊隐藏）", () => {
    expect(todoCapsuleState([])).toBeNull();
  });

  test("全部完成 = done；其余 = run", () => {
    const done = todoCapsuleState([
      { id: "1", badge: 1, text: "a", state: "done", priority: "medium" },
      { id: "2", badge: 2, text: "b", state: "done", priority: "medium" },
    ]);
    expect(done).toEqual({ kind: "done", done: 2, total: 2 });
    const run = todoCapsuleState([
      { id: "1", badge: 1, text: "a", state: "done", priority: "medium" },
      { id: "2", badge: 2, text: "b", state: "active", priority: "medium" },
      { id: "3", badge: 3, text: "c", state: "pending", priority: "medium" },
    ]);
    expect(run).toEqual({ kind: "run", done: 1, total: 3 });
  });
});

describe("taskDelegations", () => {
  test("只收 assistant 消息里的 Task tool-call，提取 agent/description，按 toolCallId 去重", () => {
    const messages: CapsuleMessage[] = [
      { role: "user", content: [] },
      {
        role: "assistant",
        content: [
          { type: "text" },
          {
            type: "tool-call",
            toolName: "Task",
            toolCallId: "call-1",
            args: { agent: "Explore", description: "找一下入口文件" },
          },
          {
            type: "tool-call",
            toolName: "bash",
            toolCallId: "call-2",
            args: { command: "ls" },
          },
          // 同一 toolCallId 的重复 part（流式重放）只收一次
          {
            type: "tool-call",
            toolName: "Task",
            toolCallId: "call-1",
            args: { agent: "Explore", description: "找一下入口文件" },
          },
        ],
      },
    ];
    expect(taskDelegations(messages)).toEqual([
      { toolCallId: "call-1", agentName: "Explore", description: "找一下入口文件", result: undefined },
    ]);
  });

  test("args 未成形/缺 toolCallId 的委派行不收录（流式早期占位无意义）", () => {
    const messages: CapsuleMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolName: "Task", toolCallId: "call-1" },
          { type: "tool-call", toolName: "Task" },
        ],
      },
    ];
    expect(taskDelegations(messages)).toEqual([
      { toolCallId: "call-1", agentName: "", description: "", result: undefined },
    ]);
  });
});

describe("backgroundCommandRows / mergeBackgroundCommands", () => {
  const bashCall = (id: string, command: string, result: unknown) => ({
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolName: "bash",
        toolCallId: id,
        args: { command },
        result,
      },
    ],
  });

  test("只收带 taskId 结果的 bash 调用：显式后台 + 15s 自动转后台两种文案", () => {
    const rows = backgroundCommandRows([
      bashCall("b1", "pnpm dev", "Started in background (task 7). Use task_output with taskId=7"),
      bashCall("b2", "ls", "a.txt\nb.txt"), // 普通前台命令不收
      bashCall(
        "b3",
        "sleep 30",
        "[still running] it was converted to background task 9 and keeps running across turns. ... task_output (taskId=9)",
      ),
      bashCall("b4", "echo hi", { output: "Started in background (task 11).", running: true }),
    ]);
    expect(rows).toEqual([
      { taskId: 7, command: "pnpm dev", running: false, exitCode: null },
      { taskId: 9, command: "sleep 30", running: false, exitCode: null },
      { taskId: 11, command: "echo hi", running: false, exitCode: null },
    ]);
  });

  test("同一 taskId 只收一次；非 bash 工具不收", () => {
    const rows = backgroundCommandRows([
      bashCall("b1", "pnpm dev", "Started in background (task 7)."),
      bashCall("b1b", "pnpm dev", "Started in background (task 7)."),
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolName: "task_output",
            toolCallId: "t1",
            args: { taskId: 7 },
            result: "still running taskId=7",
          },
        ],
      },
    ]);
    expect(rows.map((r) => r.taskId)).toEqual([7]);
  });

  test("合并：实时快照状态为准，历史只补缺，按 taskId 排序", () => {
    const merged = mergeBackgroundCommands(
      [
        { taskId: 9, command: "sleep 30", running: true, exitCode: null },
        { taskId: 7, command: "pnpm dev", running: false, exitCode: 0 },
      ],
      [
        { taskId: 7, command: "pnpm dev", running: false, exitCode: null },
        { taskId: 5, command: "old dev", running: false, exitCode: null },
      ],
    );
    expect(merged.map((m) => [m.taskId, m.running, m.exitCode])).toEqual([
      [5, false, null],
      [7, false, 0], // 实时行的 exitCode 优先
      [9, true, null],
    ]);
  });
});

describe("backgroundCapsuleState", () => {
  test("两类都空 = null（胶囊隐藏）", () => {
    expect(
      backgroundCapsuleState({ subagents: { total: 0, running: 0 }, commands: [] }),
    ).toBeNull();
  });

  test("历史委派也算进总数（旧会话没有会话索引条目时仍显示「已结束」）", () => {
    const state = backgroundCapsuleState({
      subagents: { total: 0, running: 0 },
      historySubagents: 2,
      commands: [],
    });
    expect(state).toEqual({
      kind: "done",
      running: 0,
      subagents: 2,
      subRunning: 0,
      commands: 0,
      cmdRunning: 0,
    });
  });

  test("历史与会话索引取大值（重叠不双算）", () => {
    const state = backgroundCapsuleState({
      subagents: { total: 1, running: 1 },
      historySubagents: 3,
      commands: [],
    });
    expect(state?.subagents).toBe(3);
    expect(state?.subRunning).toBe(1);
    expect(state?.kind).toBe("run");
  });

  test("子代理与后台命令合并计数；有运行项 = run", () => {
    const state = backgroundCapsuleState({
      subagents: { total: 3, running: 1 },
      commands: [{ running: true }, { running: false }, { running: false }],
    });
    expect(state).toEqual({
      kind: "run",
      running: 2,
      subagents: 3,
      subRunning: 1,
      commands: 3,
      cmdRunning: 1,
    });
  });

  test("全部终态 = done（胶囊保留「已结束」入口）", () => {
    const state = backgroundCapsuleState({
      subagents: { total: 2, running: 0 },
      commands: [{ running: false }],
    });
    expect(state?.kind).toBe("done");
    expect(state?.running).toBe(0);
  });
});
