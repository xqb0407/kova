import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  OdometerNumber,
  OdometerText,
  resolveRollDirection,
  splitOdometerSegments,
} from "@/components/ui/odometer-number";

/**
 * 里程表数字的方向判定是这套动画的核心：方向按「数值」走，不按「单个数字」
 * 走——进位时个位 9→0 如果按位比较会被判成变小，数字就会往回弹。
 */
describe("resolveRollDirection", () => {
  test("进位/退位按数值方向，不按位比较", () => {
    expect(resolveRollDirection("9", "10")).toBe(1);
    expect(resolveRollDirection("10", "9")).toBe(-1);
    expect(resolveRollDirection("9", "0")).toBe(-1);
    expect(resolveRollDirection("99", "100")).toBe(1);
  });

  test("同位递增/递减与相等", () => {
    expect(resolveRollDirection("3", "4")).toBe(1);
    expect(resolveRollDirection("4", "3")).toBe(-1);
    // 相等不触发动画（每位 key 不变），方向取「向上」不影响结果
    expect(resolveRollDirection("7", "7")).toBe(1);
  });
});

describe("OdometerNumber", () => {
  test("每一位一个裁切窗口，读数另给一份纯文本给读屏", () => {
    const html = renderToStaticMarkup(<OdometerNumber value={12} />);
    // 两位数 → 两个 1ch 窗口
    expect(html.match(/width:1ch/g)?.length).toBe(2);
    // 视觉层对读屏隐藏，整串读数由 sr-only 承担（否则会被读成单个数字）
    expect(html).toContain('class="sr-only">12<');
    expect(html).toContain('aria-hidden="true"');
  });

  test("非负整数归一：小数四舍五入、负数按 0", () => {
    expect(
      renderToStaticMarkup(<OdometerNumber value={2.6} />),
    ).toContain('class="sr-only">3<');
    expect(
      renderToStaticMarkup(<OdometerNumber value={-4} />),
    ).toContain('class="sr-only">0<');
  });

  test("sr-only 有就近 relative 父级：避免穿透折叠面板撑大聊天视口 scrollHeight", () => {
    const html = renderToStaticMarkup(<OdometerNumber value={42} />);
    // 根节点必须 relative，否则内部 sr-only 的包含块会落到 position:relative 的
    // 聊天视口上，overflow:hidden 的折叠面板裁不到它（收起时输入框被顶起）
    expect(html.startsWith('<span class="relative tabular-nums"')).toBe(true);
  });
});

/**
 * OdometerText：耗时/数量文案里的数字段单独滚，单位词与语序不动。
 */
describe("OdometerText", () => {
  test("切成静态文字 + 数字段", () => {
    expect(splitOdometerSegments("已工作 1 分 3 秒")).toEqual([
      { text: "已工作 " },
      { text: "1", value: 1 },
      { text: " 分 " },
      { text: "3", value: 3 },
      { text: " 秒" },
    ]);
  });

  test("前导零的段保持字面，不参与滚动", () => {
    expect(splitOdometerSegments("03 秒")).toEqual([
      { text: "03" },
      { text: " 秒" },
    ]);
  });

  test("渲染时文字原样、数字段进入滚动组件", () => {
    const html = renderToStaticMarkup(<OdometerText text="3 条结果" />);
    expect(html).toContain(" 条结果");
    expect(html).toContain('class="sr-only">3<');
  });
});
