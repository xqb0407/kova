import { describe, expect, test } from "bun:test";
import { shouldPlayGroupArrival } from "@/components/assistant-ui/elements/group-arrival";

/**
 * 折叠组展开时整组行同时重挂载——不能把这一批当成「新步骤到达」播 blur-in；
 * 只有组已经展开后（提交结束后）新追加的行才播。
 */
describe("shouldPlayGroupArrival", () => {
  test("展开/挂载当次提交（suppress=true）的行不播入场动画", () => {
    expect(
      shouldPlayGroupArrival({ live: true, suppress: true }),
    ).toBe(false);
  });

  test("组已展开后新追加的行（suppress=false）播放入场动画", () => {
    expect(
      shouldPlayGroupArrival({ live: true, suppress: false }),
    ).toBe(true);
  });

  test("非 live 组 / 无上下文都不播", () => {
    expect(
      shouldPlayGroupArrival({ live: false, suppress: false }),
    ).toBe(false);
    expect(shouldPlayGroupArrival(null)).toBe(false);
  });
});
