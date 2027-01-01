import { beforeEach, describe, expect, test } from "bun:test";
import {
  createTurnFoldMemory,
  resetTurnFoldMemoryForTest,
} from "./fold-expansion-memory";

describe("轮次折叠内层展开状态记忆", () => {
  beforeEach(() => resetTurnFoldMemoryForTest());

  test("同一轮重开 provider（模拟外层收起卸载再重挂）：手动展开状态保留", () => {
    const before = createTurnFoldMemory("thread-1:user-10");
    before.write("reasoning:msg-1:0", true);
    before.write("toolrow:call_abc", true);
    before.write("toolrow:call_def", false);

    // 模拟卸载后重新挂载：新建 Provider（内存里的 store 仍在）
    const after = createTurnFoldMemory("thread-1:user-10");
    expect(after.read("reasoning:msg-1:0")).toBe(true);
    expect(after.read("toolrow:call_abc")).toBe(true);
    expect(after.read("toolrow:call_def")).toBe(false);
    expect(after.read("reasoning:msg-2:0")).toBeUndefined();
  });

  test("不同轮次 / 不同会话之间隔离，互不串状态", () => {
    const t1 = createTurnFoldMemory("s1:u1");
    const t2 = createTurnFoldMemory("s1:u2");
    const otherSession = createTurnFoldMemory("s2:u1");
    t1.write("toolrow:x", true);
    expect(t2.read("toolrow:x")).toBeUndefined();
    expect(otherSession.read("toolrow:x")).toBeUndefined();
  });

  test("后续手动收起会覆盖先前记忆", () => {
    const m = createTurnFoldMemory("s1:u1");
    m.write("toolgroup:msg1:2", true);
    expect(m.read("toolgroup:msg1:2")).toBe(true);
    m.write("toolgroup:msg1:2", false);
    expect(createTurnFoldMemory("s1:u1").read("toolgroup:msg1:2")).toBe(false);
  });

  test("空键忽略不写入", () => {
    const m = createTurnFoldMemory("s1:u1");
    m.write("", true);
    expect(m.read("")).toBeUndefined();
  });
});
