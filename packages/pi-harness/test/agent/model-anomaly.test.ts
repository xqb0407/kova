import { describe, expect, test } from "bun:test";
import {
  applyModelAnomalyWarnings,
  MODEL_ANOMALY_MARKER,
  stableJson,
} from "../../src/agent/model-anomaly";
import { AUTO_CONTINUE_PREFIX } from "pi-protocol";

type Msg = Record<string, unknown>;

const user = (text: string): Msg => ({
  role: "user",
  content: [{ type: "text", text }],
});
const assistantCalls = (
  ...calls: Array<{ id: string; name: string; args?: unknown }>
): Msg => ({
  role: "assistant",
  content: calls.map((call) => ({
    type: "toolCall",
    id: call.id,
    name: call.name,
    arguments: call.args ?? {},
  })),
});
const toolResult = (id: string, name: string, text: string): Msg => ({
  role: "toolResult",
  toolCallId: id,
  toolName: name,
  content: [{ type: "text", text }],
  isError: false,
});

const resultText = (message: Msg): string =>
  (message.content as Array<{ text?: string }>)
    .map((block) => block.text ?? "")
    .join("\n");

describe("model-anomaly: stableJson / 重复调用 warning", () => {
  test("stableJson 对象键排序、数组保序、剔除 undefined、处理循环", () => {
    expect(stableJson({ b: 1, a: { y: 2, x: 1 } })).toBe(
      stableJson({ a: { x: 1, y: 2 }, b: 1 }),
    );
    expect(stableJson({ a: [1, 2] })).toBe('{"a":[1,2]}');
    expect(stableJson({ a: 1, b: undefined })).toBe('{"a":1}');
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(stableJson(cyclic)).toContain("[Circular]");
  });

  test("连续 3 次相同调用：第 3 个结果提示一次，第 4 次不重复", () => {
    const messages: unknown[] = [
      user("查一下"),
      assistantCalls({ id: "c1", name: "read", args: { file_path: "a.txt" } }),
      toolResult("c1", "read", "content-1"),
      assistantCalls({ id: "c2", name: "read", args: { file_path: "a.txt" } }),
      toolResult("c2", "read", "content-2"),
      assistantCalls({ id: "c3", name: "read", args: { file_path: "a.txt" } }),
      toolResult("c3", "read", "content-3"),
      assistantCalls({ id: "c4", name: "read", args: { file_path: "a.txt" } }),
      toolResult("c4", "read", "content-4"),
    ];
    const outcome = applyModelAnomalyWarnings(messages);
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.warnings[0]).toMatchObject({
      category: "repeated_tool_call",
      toolName: "read",
      count: 3,
    });
    expect(outcome.injected).toBe(1);
    const texts = messages
      .filter((m): m is Msg => (m as Msg).role === "toolResult")
      .map(resultText);
    expect(texts[2]).toContain(MODEL_ANOMALY_MARKER);
    expect(texts[2]).toContain("read");
    expect(texts[3]).not.toContain(MODEL_ANOMALY_MARKER);
  });

  test("参数键顺序不同视为同一调用；参数/调用变化打断连续", () => {
    const messages: unknown[] = [
      user("干活"),
      assistantCalls({ id: "c1", name: "grep", args: { path: "a", pattern: "x" } }),
      toolResult("c1", "grep", "r1"),
      assistantCalls({ id: "c2", name: "grep", args: { pattern: "x", path: "a" } }),
      toolResult("c2", "grep", "r2"),
      assistantCalls({ id: "c3", name: "ls", args: {} }),
      toolResult("c3", "ls", "a.txt"),
      assistantCalls({ id: "c4", name: "grep", args: { pattern: "x", path: "a" } }),
      toolResult("c4", "grep", "r4"),
      assistantCalls({ id: "c5", name: "grep", args: { pattern: "x", path: "a" } }),
      toolResult("c5", "grep", "r5"),
      assistantCalls({ id: "c6", name: "grep", args: { pattern: "x", path: "a" } }),
      toolResult("c6", "grep", "r6"),
    ];
    const outcome = applyModelAnomalyWarnings(messages);
    // c1/c2 只有连续 2 次；c4-c6 在第 3 次（c6）触发
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.warnings[0]?.toolCallId).toBe("c6");
    const c6Result = messages.find(
      (m) => (m as Msg).toolCallId === "c6",
    ) as Msg;
    expect(resultText(c6Result)).toContain(MODEL_ANOMALY_MARKER);
  });

  test("内部注入的 user 消息不重置连续计数；真实用户消息重置", () => {
    const withInternal: unknown[] = [
      user("原始问题"),
      assistantCalls({ id: "a1", name: "read", args: { file_path: "a" } }),
      toolResult("a1", "read", "x1"),
      assistantCalls({ id: "a2", name: "read", args: { file_path: "a" } }),
      toolResult("a2", "read", "x2"),
      user(`${AUTO_CONTINUE_PREFIX}继续`),
      assistantCalls({ id: "a3", name: "read", args: { file_path: "a" } }),
      toolResult("a3", "read", "x3"),
    ];
    const outcome = applyModelAnomalyWarnings(withInternal);
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.warnings[0]?.toolCallId).toBe("a3");

    const withRealUser: unknown[] = [
      user("原始问题"),
      assistantCalls({ id: "b1", name: "read", args: { file_path: "a" } }),
      toolResult("b1", "read", "y1"),
      assistantCalls({ id: "b2", name: "read", args: { file_path: "a" } }),
      toolResult("b2", "read", "y2"),
      user("新问题"),
      assistantCalls({ id: "b3", name: "read", args: { file_path: "a" } }),
      toolResult("b3", "read", "y3"),
    ];
    expect(applyModelAnomalyWarnings(withRealUser).warnings).toHaveLength(0);
  });
});

describe("model-anomaly: 相同结果 warning 与预算", () => {
  test("非连续但相同调用 + 相同结果：第 2 次即提醒", () => {
    const messages: unknown[] = [
      user("看看状态"),
      assistantCalls({ id: "c1", name: "bash", args: { command: "git status" } }),
      toolResult("c1", "bash", "clean"),
      assistantCalls({ id: "c2", name: "read", args: { file_path: "a" } }),
      toolResult("c2", "read", "hello"),
      assistantCalls({ id: "c3", name: "bash", args: { command: "git status" } }),
      toolResult("c3", "bash", "clean"),
    ];
    const outcome = applyModelAnomalyWarnings(messages);
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.warnings[0]).toMatchObject({
      category: "repeated_tool_result",
      toolName: "bash",
      count: 2,
      threshold: 2,
    });
    expect(resultText(messages[6] as Msg)).toContain("repeated_tool_result");
  });

  test("相同调用但结果不同不触发", () => {
    const messages: unknown[] = [
      user("轮询"),
      assistantCalls({ id: "c1", name: "bash", args: { command: "date" } }),
      toolResult("c1", "bash", "t1"),
      assistantCalls({ id: "b1", name: "ls", args: {} }),
      toolResult("b1", "ls", "a.txt"),
      assistantCalls({ id: "c2", name: "bash", args: { command: "date" } }),
      toolResult("c2", "bash", "t2"),
      assistantCalls({ id: "b2", name: "ls", args: {} }),
      toolResult("b2", "ls", "b.txt"),
      assistantCalls({ id: "c3", name: "bash", args: { command: "date" } }),
      toolResult("c3", "bash", "t3"),
    ];
    expect(applyModelAnomalyWarnings(messages).warnings).toHaveLength(0);
  });

  test("轮询类工具（task_output / TodoRead / mcp task_status）不触发", () => {
    const messages: unknown[] = [
      user("等后台任务"),
      assistantCalls({ id: "c1", name: "task_output", args: { taskId: 1 } }),
      toolResult("c1", "task_output", "running"),
      assistantCalls({ id: "c2", name: "task_output", args: { taskId: 1 } }),
      toolResult("c2", "task_output", "running"),
      assistantCalls({ id: "c3", name: "mcp", args: { action: "task_status", taskId: "t" } }),
      toolResult("c3", "mcp", "working"),
      assistantCalls({ id: "c4", name: "mcp", args: { action: "task_status", taskId: "t" } }),
      toolResult("c4", "mcp", "working"),
      assistantCalls({ id: "c5", name: "TodoRead", args: {} }),
      toolResult("c5", "TodoRead", "[]"),
      assistantCalls({ id: "c6", name: "TodoRead", args: {} }),
      toolResult("c6", "TodoRead", "[]"),
    ];
    expect(applyModelAnomalyWarnings(messages).warnings).toHaveLength(0);
  });

  test("每个用户轮最多注入 3 条；重复执行幂等", () => {
    const messages: unknown[] = [user("批量查")];
    for (let i = 0; i < 4; i += 1) {
      const name = `tool${i}`;
      const id1 = `${name}-1`;
      const id2 = `${name}-2`;
      messages.push(
        assistantCalls({ id: id1, name, args: { k: i } }),
        toolResult(id1, name, "same"),
        assistantCalls({ id: id2, name, args: { k: i } }),
        toolResult(id2, name, "same"),
      );
    }
    const outcome = applyModelAnomalyWarnings(messages);
    expect(outcome.warnings).toHaveLength(4);
    expect(outcome.injected).toBe(3);
    const markers = messages
      .filter((m): m is Msg => (m as Msg).role === "toolResult")
      .reduce((sum, m) => sum + resultText(m).split(MODEL_ANOMALY_MARKER).length - 1, 0);
    expect(markers).toBe(3);
    // 再次调用不会重复追加
    const again = applyModelAnomalyWarnings(messages);
    expect(again.injected).toBe(0);
    expect(
      messages
        .filter((m): m is Msg => (m as Msg).role === "toolResult")
        .reduce((sum, m) => sum + resultText(m).split(MODEL_ANOMALY_MARKER).length - 1, 0),
    ).toBe(3);
  });

  test("同一批次内重复调用只计一次（相同结果窗口不误报）", () => {
    const messages: unknown[] = [
      user("并行查"),
      assistantCalls(
        { id: "c1", name: "read", args: { file_path: "a" } },
        { id: "c2", name: "read", args: { file_path: "a" } },
      ),
      toolResult("c1", "read", "same"),
      toolResult("c2", "read", "same"),
    ];
    expect(applyModelAnomalyWarnings(messages).warnings).toHaveLength(0);
  });
});
