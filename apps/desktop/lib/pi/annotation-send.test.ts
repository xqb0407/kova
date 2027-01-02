import { describe, expect, test } from "bun:test";
import { sendAnnotationsOnly } from "@/components/agent-thread/composer-annotations-send";

/**
 * 空正文仅划词注释的发送：空闲不声明车道；运行中（或显式指定）必须把
 * streamingBehavior 带进 runConfig.custom，usePiRuntime 的队列适配器据此
 * 把 followUp 走排队车道（外部 store 默认会把运行中 append 投进 steer）。
 */
describe("sendAnnotationsOnly", () => {
  test("空闲发送：空正文用户消息，不带车道", () => {
    const calls: unknown[] = [];
    const aui = {
      thread: { append: (message: unknown) => calls.push(message) },
    } as never;
    sendAnnotationsOnly(aui);
    expect(calls).toEqual([{ role: "user", content: [] }]);
  });

  test("运行中发送：runConfig.custom.streamingBehavior 显式声明车道", () => {
    const calls: unknown[] = [];
    const aui = {
      thread: { append: (message: unknown) => calls.push(message) },
    } as never;
    sendAnnotationsOnly(aui, "followUp");
    sendAnnotationsOnly(aui, "steer");
    expect(calls).toEqual([
      {
        role: "user",
        content: [],
        runConfig: { custom: { streamingBehavior: "followUp" } },
      },
      {
        role: "user",
        content: [],
        runConfig: { custom: { streamingBehavior: "steer" } },
      },
    ]);
  });
});
