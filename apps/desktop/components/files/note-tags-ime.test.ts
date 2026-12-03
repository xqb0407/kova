import { describe, expect, it } from "bun:test";
import { IME_ENTER_ECHO_MS, tagEnterAction } from "./note-tags-ime";

const base = {
  key: "Enter",
  isComposing: false,
  keyCode: 13,
  composingEnterSeen: false,
  msSinceCompositionEnd: null as number | null,
};

describe("tagEnterAction", () => {
  it("普通回车：提交标签", () => {
    expect(tagEnterAction(base)).toBe("add");
  });

  it("组合中的回车：只确认候选词，不提交", () => {
    expect(tagEnterAction({ ...base, isComposing: true })).toBe("ignore");
    expect(tagEnterAction({ ...base, keyCode: 229 })).toBe("ignore");
  });

  it("候选词用 Enter 确认后紧跟的回声 Enter：吞掉", () => {
    expect(
      tagEnterAction({
        ...base,
        composingEnterSeen: true,
        msSinceCompositionEnd: 30,
      }),
    ).toBe("swallow");
  });

  it("超过回声窗口 / 不是 Enter 确认的回声：正常提交", () => {
    expect(
      tagEnterAction({
        ...base,
        composingEnterSeen: true,
        msSinceCompositionEnd: IME_ENTER_ECHO_MS + 1,
      }),
    ).toBe("add");
    expect(
      tagEnterAction({
        ...base,
        composingEnterSeen: false,
        msSinceCompositionEnd: 30,
      }),
    ).toBe("add");
  });

  it("非 Enter 不参与提交判定", () => {
    expect(tagEnterAction({ ...base, key: "Escape" })).toBe("none");
    expect(tagEnterAction({ ...base, key: "a" })).toBe("none");
  });
});
