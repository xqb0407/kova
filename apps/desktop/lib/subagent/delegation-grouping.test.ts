import { describe, expect, test } from "bun:test";
import { delegationBridgePartIndices } from "./delegation-grouping";

const task = { type: "tool-call", toolName: "Task" } as const;
const reasoning = { type: "reasoning" } as const;
const otherTool = { type: "tool-call", toolName: "bash" } as const;
const text = (value: string) => ({ type: "text", text: value });

describe("delegationBridgePartIndices", () => {
  test("两个 Task 之间的 reasoning 并进委派组", () => {
    expect([...delegationBridgePartIndices([task, reasoning, task])]).toEqual([
      1,
    ]);
  });

  test("多个 Task 之间的 reasoning / 空白正文都并入", () => {
    expect([
      ...delegationBridgePartIndices([
        task,
        reasoning,
        task,
        text("  \n"),
        task,
      ]),
    ]).toEqual([1, 3]);
  });

  test("非空正文或其它工具打断，不跨段并入", () => {
    expect([
      ...delegationBridgePartIndices([
        task,
        reasoning,
        text("说明"),
        task,
      ]),
    ]).toEqual([]);
    expect([
      ...delegationBridgePartIndices([task, reasoning, otherTool, task]),
    ]).toEqual([]);
  });

  test("单个 Task 前后的 reasoning 不并入", () => {
    expect([
      ...delegationBridgePartIndices([reasoning, task, reasoning]),
    ]).toEqual([]);
  });

  test("只并入首个与末个 Task 之间，前后 reasoning 不并入", () => {
    expect([
      ...delegationBridgePartIndices([
        reasoning,
        task,
        reasoning,
        task,
        reasoning,
      ]),
    ]).toEqual([2]);
  });
});
