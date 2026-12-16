/**
 * 任务清单 e2e（mock provider，无模型额度）：真 sidecar 进程 + 脚本化 OpenAI 兼容端点。
 *
 * 覆盖 todo 重构的 5 个验收场景：
 * 1. 模型一次 TodoWrite 建 3 项 → 面板数据源（data-todo 帧）与 get_todo_state
 *    都带 3 项与 priority；
 * 2. 再次 TodoWrite 全量替换（完成一项/新增一项/删一项）→ 新的 data-todo 帧原地更新；
 * 3. sidecar 重启后 get_todo_state 返回同一清单（转录 todos 行是持久化副本）；
 * 4. 压缩后摘要含 "### Current Plan"（计划进上下文，压缩后不丢）；
 * 5. 连续 10 个回合没写清单 → 下一次请求带清单的提醒（计划漂移兜底）。
 *
 * 为什么必须 e2e：todo 的写入口只有 todo-store 一个，但它的下游跨「协议命令 →
 * 工具 → 转录 → 恢复/压缩 → 能力提醒」五层，单测只能覆盖其中一层；这里用真进程
 * 把「模型调用 → 面板数据 → 重启水合 → 压缩摘要 → 提醒注入」串起来断言。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  bootAgentSession,
  lastMessageIsToolResult,
  lastUserTextOf,
  messagesOf,
  textOf,
  toolNamesOf,
  type Body,
  type Frame,
  type MockReply,
  type SidecarHarness,
} from "./harness";

type Task = {
  id: number;
  subject: string;
  status: "pending" | "in_progress" | "completed";
  priority: "high" | "medium" | "low";
  activeForm?: string;
};

/** 第一份清单：3 项，三档 priority 各一 */
const LIST_A = [
  {
    content: "读一遍渲染层",
    status: "in_progress",
    priority: "high",
    activeForm: "reading",
  },
  { content: "写清单协议", status: "pending", priority: "medium" },
  { content: "补 e2e", status: "pending", priority: "low" },
];

/** 第二份清单：全量替换——完成一项、推进一项、删一项、新增一项 */
const LIST_B = [
  { content: "读一遍渲染层", status: "completed", priority: "high" },
  { content: "补 e2e", status: "in_progress", priority: "low" },
  { content: "写发布说明", status: "pending", priority: "medium" },
];

/** 压缩摘要请求的识别标记：摘要指令消息里的固定句 */
const SUMMARY_MARKER = "structured summary of this session";

/** 漂移提醒的识别标记 */
const REMINDER_MARKER = "Your task list has not been updated for a while.";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清扫失败非致命 */
    }
  }
});

/**
 * 脚本化模型：按用户话术决定这一轮干什么。
 * - 「建计划」→ 一次 TodoWrite 建 3 项；
 * - 「改计划」→ 一次 TodoWrite 全量替换；
 * - 工具结果回来 → 收尾回话；
 * - 压缩摘要请求 → 回一段摘要文本（摘要里不能带工具调用）。
 */
function todoRouter(): (body: Body) => MockReply {
  return (body) => {
    if (lastUserTextOf(body).includes(SUMMARY_MARKER)) {
      return {
        kind: "text",
        text: "### In Progress\n读渲染层\n### Next Steps\n补 e2e\n### Blocked\nNone",
      };
    }
    if (lastMessageIsToolResult(body)) {
      return { kind: "text", text: "好，计划已更新" };
    }
    const text = lastUserTextOf(body);
    if (text.includes("建计划")) {
      return { kind: "tool", name: "TodoWrite", args: { todos: LIST_A } };
    }
    if (text.includes("改计划")) {
      return { kind: "tool", name: "TodoWrite", args: { todos: LIST_B } };
    }
    return { kind: "text", text: "收到" };
  };
}

/** 面板的实时数据源：data-todo 帧（每次写入一帧） */
function dataTodoFrames(harness: SidecarHarness): Frame[] {
  return harness
    .framesSnapshot()
    .filter(
      (frame) =>
        (frame.chunk as { type?: string } | undefined)?.type === "data-todo",
    );
}

function dataTodoTasks(frame: Frame): Task[] {
  const data = (frame.chunk as { data?: { tasks?: Task[] } } | undefined)?.data;
  return data?.tasks ?? [];
}

/** 一次请求里的全部消息文本（找提醒/清单用） */
function requestText(body: Body): string {
  return JSON.stringify(body.messages ?? []);
}

/** 请求里的用户轮数（提醒消息本身不算：它是系统插的，不是用户说的话） */
function userTurnsOf(body: Body): number {
  return messagesOf(body).filter(
    (message) =>
      message.role === "user" && !textOf(message.content).includes(REMINDER_MARKER),
  ).length;
}

describe("任务清单 e2e（mock provider，无模型额度）", () => {
  test("一次 TodoWrite 建 3 项 → data-todo 帧与 get_todo_state 都带 3 项与 priority", async () => {
    const threadId = "e2e-todo-create";
    const { harness, workspace, sessionId, mock, root } = await bootAgentSession({
      threadId,
      router: todoRouter(),
    });
    roots.push(root);

    await harness.prompt({ threadId, sessionId, cwd: workspace, text: "建计划" });

    // 模型面工具名：只有全量替换的 TodoWrite/TodoRead，没有旧的 6 action todo
    const tools = toolNamesOf(mock.requests[0]!);
    expect(tools).toContain("TodoWrite");
    expect(tools).toContain("TodoRead");
    expect(tools).not.toContain("todo");

    // 面板的实时数据源：data-todo 帧（实现可以多发，断言最后一帧的内容）
    const frames = dataTodoFrames(harness);
    expect(frames.length).toBeGreaterThanOrEqual(1);
    const tasks = dataTodoTasks(frames.at(-1)!);
    expect(tasks.map((task) => task.subject)).toEqual([
      "读一遍渲染层",
      "写清单协议",
      "补 e2e",
    ]);
    expect(tasks.map((task) => task.status)).toEqual([
      "in_progress",
      "pending",
      "pending",
    ]);
    expect(tasks.map((task) => task.priority)).toEqual([
      "high",
      "medium",
      "low",
    ]);
    expect(tasks[0]?.activeForm).toBe("reading");

    // 水合面：get_todo_state 与事件帧是同一份清单
    const state = await harness.command({
      type: "get_todo_state",
      threadId,
      sessionId,
    });
    const stateTasks = state.tasks as Task[];
    expect(stateTasks.length).toBe(3);
    expect(stateTasks.map((task) => task.priority)).toEqual([
      "high",
      "medium",
      "low",
    ]);
  }, 90_000);

  test("再次 TodoWrite 全量替换 → 新的 data-todo 帧原地更新清单", async () => {
    const threadId = "e2e-todo-replace";
    const { harness, workspace, sessionId, root } = await bootAgentSession({
      threadId,
      router: todoRouter(),
    });
    roots.push(root);

    await harness.prompt({ threadId, sessionId, cwd: workspace, text: "建计划" });
    const framesBefore = dataTodoFrames(harness).length;
    await harness.prompt({ threadId, sessionId, cwd: workspace, text: "改计划" });

    // 面板原地更新 = 又来了一帧新快照（而不是等刷新才变）
    const frames = dataTodoFrames(harness);
    expect(frames.length).toBeGreaterThan(framesBefore);
    const tasks = dataTodoTasks(frames.at(-1)!);
    expect(tasks.map((task) => task.subject)).toEqual([
      "读一遍渲染层",
      "补 e2e",
      "写发布说明",
    ]);
    expect(tasks.map((task) => task.status)).toEqual([
      "completed",
      "in_progress",
      "pending",
    ]);
    // 被删掉的任务不在清单里（全量替换不是增量打补丁）
    expect(tasks.some((task) => task.subject === "写清单协议")).toBe(false);
    // 同一份内容换过一次的 id 保持稳定（UI key/动画不跳）
    const first = dataTodoTasks(frames[0]!);
    expect(tasks[0]?.id).toBe(first[0]?.id);
  }, 90_000);

  test("sidecar 重启后 get_todo_state 返回同一清单", async () => {
    const threadId = "e2e-todo-restart";
    const { harness, workspace, sessionId, root } = await bootAgentSession({
      threadId,
      router: todoRouter(),
    });
    roots.push(root);

    await harness.prompt({ threadId, sessionId, cwd: workspace, text: "建计划" });

    harness.stop();
    await harness.exited(20_000);
    await harness.restart();

    // 重启后内存是空的：清单从转录的 todos 行水合回来
    const state = await harness.command({
      type: "get_todo_state",
      threadId,
      sessionId,
    });
    const tasks = state.tasks as Task[];
    expect(tasks.map((task) => task.subject)).toEqual([
      "读一遍渲染层",
      "写清单协议",
      "补 e2e",
    ]);
    expect(tasks.map((task) => task.priority)).toEqual([
      "high",
      "medium",
      "low",
    ]);
  }, 120_000);

  test("压缩后摘要带 ### Current Plan（计划进上下文，压缩后不丢）", async () => {
    const threadId = "e2e-todo-compact";
    const { harness, workspace, sessionId, root } = await bootAgentSession({
      threadId,
      router: todoRouter(),
    });
    roots.push(root);

    await harness.prompt({ threadId, sessionId, cwd: workspace, text: "建计划" });
    await harness.prompt({ threadId, sessionId, cwd: workspace, text: "继续做" });

    const compacted = await harness.command({
      type: "compact",
      threadId,
      sessionId,
    });
    const summary = String(compacted.summary ?? "");
    expect(summary).toContain("### Current Plan");
    expect(summary).toContain("[in_progress][high] 读一遍渲染层");
  }, 120_000);

  test("连续 10 个回合没写清单 → 下一次请求带清单的提醒", async () => {
    const threadId = "e2e-todo-stale";
    const { harness, workspace, sessionId, mock, root } = await bootAgentSession({
      threadId,
      router: todoRouter(),
    });
    roots.push(root);

    // 先建一份清单：提醒要附当前清单，模型不用先 TodoRead
    await harness.prompt({ threadId, sessionId, cwd: workspace, text: "建计划" });

    // 之后只闲聊，不再碰清单
    let reminderAt = -1;
    for (let round = 1; round <= 12 && reminderAt < 0; round += 1) {
      await harness.prompt({
        threadId,
        sessionId,
        cwd: workspace,
        text: `闲聊第 ${round} 轮`,
      });
      reminderAt = mock.requests.findIndex((body) =>
        requestText(body).includes(REMINDER_MARKER),
      );
    }

    expect(reminderAt).toBeGreaterThanOrEqual(0);
    // 攒够 10 个回合才提醒：按「用户轮数」断言，不按请求序号（请求数会被
    // 工具轮/重试带偏，回合数才是语义）；上界把阈值钉死，别让它悄悄漂移
    const turns = userTurnsOf(mock.requests[reminderAt]!);
    expect(turns).toBeGreaterThanOrEqual(10);
    expect(turns).toBeLessThanOrEqual(12);
    // 提醒是独立的前置 user 消息（带哨兵、UI 隐藏），不是拼进用户原话里
    const reminderRows = messagesOf(mock.requests[reminderAt]!).filter(
      (message) =>
        message.role === "user" && textOf(message.content).includes(REMINDER_MARKER),
    );
    expect(reminderRows).toHaveLength(1);
    // 用户原话里没有提醒正文（拼进去的话会跟着用户气泡一起显示出来）
    const lastUser = messagesOf(mock.requests[reminderAt]!)
      .filter((message) => message.role === "user")
      .at(-1);
    expect(textOf(lastUser?.content)).not.toContain(REMINDER_MARKER);
    // 提醒附当前清单
    expect(requestText(mock.requests[reminderAt]!)).toContain(
      "[in_progress][high] 读一遍渲染层",
    );
  }, 180_000);

  test("没建过清单的会话不吃漂移提醒（普通问答不被打扰）", async () => {
    const threadId = "e2e-todo-no-plan";
    const { harness, workspace, sessionId, mock, root } = await bootAgentSession({
      threadId,
      router: todoRouter(),
    });
    roots.push(root);

    // 全程只闲聊，从不调用 TodoWrite
    for (let round = 1; round <= 12; round += 1) {
      await harness.prompt({
        threadId,
        sessionId,
        cwd: workspace,
        text: `闲聊第 ${round} 轮`,
      });
    }

    const hit = mock.requests.findIndex((body) =>
      requestText(body).includes(REMINDER_MARKER),
    );
    expect(hit).toBe(-1);
  }, 180_000);
});
