import { describe, expect, test } from "bun:test";
import { clampThinkingLevelToSupported } from "./thinking-clamp";

describe("clampThinkingLevelToSupported", () => {
  test("默认 max + 模型最高 high：显示收敛到 high（不再是 off）", () => {
    expect(
      clampThinkingLevelToSupported("max", [
        "off",
        "minimal",
        "low",
        "medium",
        "high",
      ]),
    ).toBe("high");
  });

  test("xhigh 同样收敛到模型最高的 high", () => {
    expect(
      clampThinkingLevelToSupported("xhigh", ["off", "low", "medium", "high"]),
    ).toBe("high");
  });

  test("档位在支持集内保持不变", () => {
    expect(
      clampThinkingLevelToSupported("high", ["off", "medium", "high"]),
    ).toBe("high");
  });

  test("向下没有可用档时向上找（minimal → medium）", () => {
    expect(
      clampThinkingLevelToSupported("minimal", ["off", "medium", "high"]),
    ).toBe("medium");
  });

  test("不支持推理（只剩 off）收敛到 off", () => {
    expect(clampThinkingLevelToSupported("max", ["off"])).toBe("off");
  });

  test("目录未加载（undefined）不收窄", () => {
    expect(clampThinkingLevelToSupported("max", undefined)).toBe("max");
  });
});
