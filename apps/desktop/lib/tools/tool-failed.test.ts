import { describe, expect, test } from "bun:test";
import { toolFailed } from "./tool-failed";

describe("toolFailed：工具行与面板共用的失败判定", () => {
  test("isError=true ⇒ 失败；isError=false ⇒ 明确成功（正文引用标记也不算）", () => {
    expect(toolFailed(true, "anything")).toBe(true);
    expect(toolFailed(true, "User rejected this tool call. Ask how to proceed...")).toBe(true);
    expect(toolFailed(false, "boom\n[exit code: 2]")).toBe(false);
    expect(toolFailed(false, "User rejected this tool call.")).toBe(false);
  });

  test("isError 缺失（投影只写 true / 旧转录）时退回行首文本标记", () => {
    expect(toolFailed(undefined, "boom\n[exit code: 1]")).toBe(true);
    expect(toolFailed(undefined, "…\n[timeout]")).toBe(true);
    // 行中间的引用不算
    expect(toolFailed(undefined, "+ 引用 `[exit code: 1]` 字样")).toBe(false);
  });

  test("审批拒绝：句点后跟空格/换行/with feedback 变体都要判失败", () => {
    expect(toolFailed(undefined, "User rejected this tool call. Ask how to proceed or adjust the approach.")).toBe(true);
    expect(toolFailed(undefined, "User rejected this tool call with feedback: use pnpm instead. Ask how to proceed")).toBe(true);
    expect(toolFailed(undefined, "User rejected this tool call.")).toBe(true);
    expect(toolFailed(undefined, "\n[approval_rejected] User rejected this tool call. Ask how to proceed", false)).toBe(false);
  });

  test("runBash 的 exit 1 豁免行（no stdout）在 isError 缺失时也不算失败", () => {
    const exempt =
      '\n[exit code: 1] no stdout — for grep/rg/find/diff/test this usually means "no matches" / "false", not a failure: do not conclude that a file or the repo changed.';
    expect(toolFailed(undefined, exempt)).toBe(false);
    // 同一条输出里若还有普通 [exit code: 1]（不是豁免行）仍判失败
    expect(toolFailed(undefined, exempt + "\n[exit code: 1]")).toBe(true);
  });

  test("中断（interrupted）优先判失败", () => {
    expect(toolFailed(false, null, true)).toBe(true);
    expect(toolFailed(undefined, null, false)).toBe(false);
  });
});
