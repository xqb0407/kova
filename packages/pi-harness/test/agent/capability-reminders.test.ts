import { afterEach, describe, expect, test } from "bun:test";
import type { AfterToolCallContext } from "@earendil-works/pi-agent-core";
import { silentTurnReminderCapability } from "../../src/agent/assembly/capabilities/silent-turn-reminder";
import { todoStaleReminderCapability } from "../../src/agent/assembly/capabilities/todo-stale-reminder";
import { CapabilityRegistry } from "../../src/agent/assembly/registry";
import type { TurnEndInfo, TurnPlan, TurnSnapshot } from "../../src/agent/assembly/contracts";
import {
  resetCapabilitySettingsForTest,
  setCapabilitySettingsForTest,
} from "../../src/agent/assembly/settings";
import { buildTodoWriteTool } from "../../src/todo/todo";
import { clearTodoState } from "../../src/todo/todo-store";

/**
 * 回合级行为提醒（silent-turn / todo-stale）：连续静默与任务清单停更的
 * 注入时机、重置语义与「每段一次」约束。骨架与 loop-guard 测试同款。
 */

function snapshotOf(sessionId: string, turnId: string, threadId = sessionId): TurnSnapshot {
  return {
    sessionId,
    threadId,
    cwd: "/tmp/ws",
    mode: "agent",
    appMode: "code",
    model: null,
    turnId,
    messages: [],
    userText: "do it",
    approvalLevel: "ask",
  };
}

function endInfo(overrides: Partial<TurnEndInfo> = {}): TurnEndInfo {
  return {
    stopRequested: false,
    assistantText: "",
    toolResults: [],
    queueReminder: () => {},
    ...overrides,
  };
}

async function planFor(id: string, capability: () => unknown, params?: Record<string, unknown>) {
  setCapabilitySettingsForTest({
    enabled: { [id]: true },
    params: params ? { [id]: params } : {},
  });
  const registry = new CapabilityRegistry();
  registry.register(capability() as never);
  await registry.installAll();
  registry.setEnabled(id, true);
  return registry.assembleTurn(snapshotOf("session-r", "run-1"));
}

afterEach(() => {
  resetCapabilitySettingsForTest();
  clearTodoState("session-r");
});

describe("silent-turn-reminder 能力", () => {
  async function silentPlan(threshold = 3) {
    return planFor("silent-turn-reminder", silentTurnReminderCapability, { threshold });
  }

  test("连续静默达到阈值注入一次；继续静默不再重复", async () => {
    const plan = await silentPlan(3);
    const end = plan.hooks.turnEnd[0].handler;
    const queued: string[] = [];
    const info = (text: string) =>
      endInfo({ assistantText: text, queueReminder: (t) => queued.push(t) });

    await end(info(""), plan.snapshot);
    await end(info(""), plan.snapshot);
    expect(queued).toHaveLength(0);
    await end(info(""), plan.snapshot);
    expect(queued).toHaveLength(1);
    // 提醒不能把模型诱导成「发一段进度就结束回合」
    expect(queued[0]).toContain("rather than ending the turn only to report status");

    // 第 4、5 轮仍静默：不重复提醒
    await end(info(""), plan.snapshot);
    await end(info(""), plan.snapshot);
    expect(queued).toHaveLength(1);
  });

  test("用户可见输出重置计数与提醒位；占位文本不算可见", async () => {
    const plan = await silentPlan(2);
    const end = plan.hooks.turnEnd[0].handler;
    const queued: string[] = [];
    const info = (text: string) =>
      endInfo({ assistantText: text, queueReminder: (t) => queued.push(t) });

    await end(info(""), plan.snapshot);
    await end(info("(no content)"), plan.snapshot); // 占位符也算静默
    expect(queued).toHaveLength(1);

    await end(info("找到了根因：缓存键没带上会话 id"), plan.snapshot);
    expect(queued).toHaveLength(1);

    // 可见输出后重新起算：再次达到阈值才第二次提醒
    await end(info(""), plan.snapshot);
    expect(queued).toHaveLength(1);
    await end(info(""), plan.snapshot);
    expect(queued).toHaveLength(2);
  });

  test("stopRequested 时不排队（最终轮提醒随轮末丢弃的语义保持）", async () => {
    const plan = await silentPlan(1);
    const end = plan.hooks.turnEnd[0].handler;
    const queued: string[] = [];
    await end(endInfo({ stopRequested: true, queueReminder: (t) => queued.push(t) }), plan.snapshot);
    expect(queued).toHaveLength(0);
  });
});

describe("todo-stale-reminder 能力", () => {
  /**
   * 提醒的投递点是「下一次请求的回合装配」（reminder 贡献者），不是轮末排队：
   * 轮末排的那份会随轮末丢弃，普通对话里一个请求一个回合，攒不满阈值。
   * 所以这里用同一个 registry 反复装配回合来模拟连续几次请求。
   */
  async function todoRegistry(threshold = 2) {
    setCapabilitySettingsForTest({
      enabled: { "todo-stale-reminder": true },
      params: { "todo-stale-reminder": { threshold } },
    });
    const registry = new CapabilityRegistry();
    registry.register(todoStaleReminderCapability());
    await registry.installAll();
    registry.setEnabled("todo-stale-reminder", true);
    return registry;
  }

  /** 装配一次回合计划（等价于一次用户请求的开头） */
  const assemble = (registry: CapabilityRegistry, turnId = "run-1") =>
    registry.assembleTurn(snapshotOf("session-r", turnId));

  function todoEnd(plan: TurnPlan) {
    return plan.hooks.turnEnd.find((h) => h.capabilityId === "todo-stale-reminder")!.handler;
  }

  function todoObserve(plan: TurnPlan) {
    return plan.hooks.toolAfter.find((h) => h.capabilityId === "todo-stale-reminder")!.handler;
  }

  function todoCall(isError = false, name = "TodoWrite"): AfterToolCallContext {
    return {
      assistantMessage: { role: "assistant", content: [], timestamp: 0 },
      toolCall: { type: "toolCall", id: "c-todo", name, arguments: { todos: [] } },
      args: { todos: [] },
      result: { content: [{ type: "text", text: "ok" }] },
      isError,
      context: {},
    } as unknown as AfterToolCallContext;
  }

  /** 走真实工具写入一份清单 */
  async function seedTodo(
    threadId: string,
    todos: { content: string; status: string; priority: string }[],
  ) {
    const tool = buildTodoWriteTool(threadId);
    await tool.execute("seed", { todos } as never);
  }

  test("连续停更达到阈值 → 下一次请求投出一次提醒（不再要求有 in_progress 任务）", async () => {
    const registry = await todoRegistry(2);
    const plan = await assemble(registry);
    const end = todoEnd(plan);

    // 只有 pending：旧语义下不计数，新语义下照样提醒
    await seedTodo("session-r", [
      { content: "待办", status: "pending", priority: "medium" },
    ]);

    await end(endInfo(), plan.snapshot);
    // 还没攒够：下一次请求开头没有提醒
    expect((await assemble(registry)).reminders).toHaveLength(0);
    await end(endInfo(), plan.snapshot);
    // 攒够了：下一次请求开头投出
    expect((await assemble(registry)).reminders).toHaveLength(1);
    // 投过就不再有（同一轮不重复）
    expect((await assemble(registry)).reminders).toHaveLength(0);
  });

  test("提醒附当前清单（模型不用先 TodoRead）", async () => {
    const registry = await todoRegistry(1);
    const plan = await assemble(registry);

    await seedTodo("session-r", [
      { content: "读代码", status: "in_progress", priority: "high" },
    ]);

    await todoEnd(plan)(endInfo(), plan.snapshot);
    const nudged = await assemble(registry);
    expect(nudged.reminders).toHaveLength(1);
    expect(nudged.reminders[0]?.text).toContain("[in_progress][high] 读代码");
  });

  test("成功的 TodoWrite 重置计数；失败的写入不清零", async () => {
    const registry = await todoRegistry(2);
    const plan = await assemble(registry);
    const observe = todoObserve(plan);
    const end = todoEnd(plan);

    // 有清单才计数（没清单的会话不计数，见下面那条用例）
    await seedTodo("session-r", [
      { content: "待办", status: "pending", priority: "medium" },
    ]);
    await end(endInfo(), plan.snapshot);
    // 成功写入 → 计数清零
    await observe(todoCall(false), plan.snapshot);
    await end(endInfo(), plan.snapshot);
    expect((await assemble(registry)).reminders).toHaveLength(0);

    // 失败写入不清零：再一轮就到阈值
    await observe(todoCall(true), plan.snapshot);
    await end(endInfo(), plan.snapshot);
    expect((await assemble(registry)).reminders).toHaveLength(1);
  });

  test("TodoRead 是只读，不清零写入计数", async () => {
    const registry = await todoRegistry(2);
    const plan = await assemble(registry);

    await seedTodo("session-r", [
      { content: "待办", status: "pending", priority: "medium" },
    ]);
    await todoEnd(plan)(endInfo(), plan.snapshot);
    await todoObserve(plan)(todoCall(false, "TodoRead"), plan.snapshot);
    await todoEnd(plan)(endInfo(), plan.snapshot);
    // 计数没被清零：这一轮就到阈值
    expect((await assemble(registry)).reminders).toHaveLength(1);
  });

  test("提醒后要再等一个阈值才会再次提醒", async () => {
    const registry = await todoRegistry(2);
    const plan = await assemble(registry);
    const end = todoEnd(plan);

    await seedTodo("session-r", [
      { content: "待办", status: "pending", priority: "medium" },
    ]);
    await end(endInfo(), plan.snapshot);
    await end(endInfo(), plan.snapshot);
    expect((await assemble(registry)).reminders).toHaveLength(1);

    // 提醒位刚清零：还要再等一个阈值
    await end(endInfo(), plan.snapshot);
    expect((await assemble(registry)).reminders).toHaveLength(0);
    await end(endInfo(), plan.snapshot);
    expect((await assemble(registry)).reminders).toHaveLength(1);
  });

  test("没有清单的会话不计数（普通问答不吃这条提醒）", async () => {
    const registry = await todoRegistry(2);
    const plan = await assemble(registry);
    const end = todoEnd(plan);

    // 从没用过 TodoWrite：门槛再低也不该提醒
    for (let i = 0; i < 6; i += 1) {
      await end(endInfo(), plan.snapshot);
    }
    expect((await assemble(registry)).reminders).toHaveLength(0);
  });

  test("清单被清空后也不再提醒（没有可更新的计划就别提）", async () => {
    const registry = await todoRegistry(1);
    const plan = await assemble(registry);
    const end = todoEnd(plan);

    await seedTodo("session-r", [
      { content: "待办", status: "pending", priority: "medium" },
    ]);
    await end(endInfo(), plan.snapshot);
    // 模型把清单清空了：待发提醒作废
    clearTodoState("session-r");
    expect((await assemble(registry)).reminders).toHaveLength(0);
  });

  test("只读档位（ask/plan）不计数也不提醒：那档没有 TodoWrite 可用", async () => {
    const registry = await todoRegistry(2);
    await seedTodo("session-r", [
      { content: "待办", status: "pending", priority: "medium" },
    ]);
    const askSnapshot = { ...snapshotOf("session-r", "run-ask"), mode: "ask" as const };
    const askPlan = await registry.assembleTurn(askSnapshot);
    const askEnd = todoEnd(askPlan);
    for (let i = 0; i < 5; i += 1) {
      await askEnd(endInfo(), askPlan.snapshot);
    }
    // ask 档提醒到了也执行不了 → 不投
    expect((await registry.assembleTurn(askSnapshot)).reminders).toHaveLength(0);

    // 切回 agent 档：ask 档的回合不算漂移，计数从零开始
    const agentSnapshot = snapshotOf("session-r", "run-agent");
    const agentPlan = await registry.assembleTurn(agentSnapshot);
    await todoEnd(agentPlan)(endInfo(), agentPlan.snapshot);
    expect((await registry.assembleTurn(agentSnapshot)).reminders).toHaveLength(0);
  });

  test("计数按会话累计，不按请求清零（跨请求仍能攒到阈值）", async () => {
    const registry = await todoRegistry(3);
    const first = await assemble(registry, "req-1");
    const end = todoEnd(first);
    await seedTodo("session-r", [
      { content: "待办", status: "pending", priority: "medium" },
    ]);
    await end(endInfo(), first.snapshot);
    await end(endInfo(), first.snapshot);

    // 换一个请求（新的 turnId）：计数不清零
    const second = await assemble(registry, "req-2");
    await end(endInfo(), second.snapshot);
    expect((await assemble(registry, "req-3")).reminders).toHaveLength(1);
  });
});
