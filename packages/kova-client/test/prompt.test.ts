import { describe, expect, test } from "bun:test";
import { PromptRun } from "../src/index";

describe("PromptRun", () => {
  test("提前 break/return 后停止缓冲，但 final 仍按终止帧结算", async () => {
    const run = new PromptRun("p1");
    const iterator = run[Symbol.asyncIterator]();
    run.push({
      type: "text-delta",
      delta: "a",
      raw: { type: "text-delta", delta: "a" },
    });
    const first = await iterator.next();
    expect(first.done).toBe(false);
    await iterator.return?.();
    run.push({
      type: "text-delta",
      delta: "b",
      raw: { type: "text-delta", delta: "b" },
    });
    run.push({ type: "finish", raw: { type: "finish" } });
    expect(await run.final).toEqual({ ok: true });
    expect((await iterator.next()).done).toBe(true);
  });
});
