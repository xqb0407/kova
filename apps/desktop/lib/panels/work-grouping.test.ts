import { describe, expect, test } from "bun:test";
import type { PartState } from "@assistant-ui/react";
import { workPartGroupPath, type WorkGroupContext } from "./work-grouping";

const part = (p: Record<string, unknown>) => p as unknown as PartState;

const baseCtx = (over: Partial<WorkGroupContext> = {}): WorkGroupContext => ({
  onlyAnswer: false,
  onlyProcess: true,
  hiddenReasoning: () => false,
  processTexts: null,
  delegationBridge: new WeakSet<object>(),
  generateImageCallIds: new Set(),
  ...over,
});

const toolCall = (id: string, name = "generate_image") =>
  part({ type: "tool-call", toolCallId: id, toolName: name, args: {} });

const dataImage = (toolCallId: string, toolName = "generate_image") =>
  part({ type: "data", name: "image", data: { toolName, toolCallId } });

const reasoning = () => part({ type: "reasoning", text: "思考" });

describe("workPartGroupPath", () => {
  test("并行生图的工具与配对成图留在同一个 group-work（不再拆成多个工作块）", () => {
    const callIds = new Set(["c1", "c2", "c3"]);
    const parts = [
      reasoning(), // 0
      part({ type: "text", text: "我先出几个方向" }), // 1 过程叙述（断段）
      toolCall("c0"), // 2 失败的生图
      reasoning(), // 3
      toolCall("c1"), // 4
      dataImage("c1"), // 5 配对成图（由工具行展开区渲染）
      toolCall("c2"), // 6
      dataImage("c2"), // 7
      toolCall("c3"), // 8
      dataImage("c3"), // 9
      reasoning(), // 10
      part({ type: "text", text: "最终回答" }), // 11 过程面里的答案占位
    ];
    const processTexts = new WeakSet<object>([parts[1]!]);
    const ctx = baseCtx({ generateImageCallIds: callIds, processTexts });
    const paths = parts.map((p) => workPartGroupPath(p, ctx));

    // 过程叙述（index 1）按设计断段：它前面的思考单独一组
    expect(paths[0]).toEqual(["group-work", "group-reasoning"]);
    expect(paths[1]).toEqual([]);
    // 叙述之后，失败行 → 思考 → 三次并行生图 → 它们配对的成图 → 收尾思考 →
    // 答案占位，全都属于同一个 group-work（给数据图空路径会把这一段劈成 3 组）
    for (const index of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
      expect(paths[index]?.[0]).toBe("group-work");
    }
  });

  test("read 读到的图留在 group-work；未配对的图仍走 group-images", () => {
    const ctx = baseCtx({ generateImageCallIds: new Set(["c1"]) });
    expect(workPartGroupPath(dataImage("r1", "read"), ctx)).toEqual(["group-work"]);
    // 没配对到本轮 generate_image 调用的图：平铺画廊
    expect(workPartGroupPath(dataImage("other", "screenshot"), ctx)).toEqual([
      "group-images",
    ]);
  });

  test("答案面不分组", () => {
    const ctx = baseCtx({ onlyAnswer: true, onlyProcess: false });
    expect(workPartGroupPath(toolCall("c1"), ctx)).toEqual([]);
    expect(workPartGroupPath(dataImage("c1"), ctx)).toEqual([]);
  });
});
