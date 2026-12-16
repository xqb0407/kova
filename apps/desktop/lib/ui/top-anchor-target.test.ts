import { describe, expect, it } from "bun:test";

import {
  clampFor,
  clampForViewport,
  layoutOffsetTop,
  publishTopAnchorClamp,
  readTopAnchorClamp,
  topAnchorScrollTop,
} from "./top-anchor-target";

/** 造一个只有布局读数的假元素（offsetTop / offsetParent 链） */
const fakeEl = (
  offsetTop: number,
  offsetParent: unknown,
): HTMLElement =>
  ({ offsetTop, offsetParent }) as unknown as HTMLElement;

describe("layoutOffsetTop（与框架 getLayoutOffsetTop 同口径）", () => {
  it("沿 offsetParent 链累加到祖先为止", () => {
    const root = fakeEl(0, null);
    const mid = fakeEl(30, root);
    const leaf = fakeEl(12, mid);
    expect(layoutOffsetTop(leaf, root)).toBe(42);
  });

  it("offsetParent 链没走到祖先时退回文档偏移差（框架的兜底分支）", () => {
    // 祖先不在链上：框架按 getDocumentOffsetTop(元素) - getDocumentOffsetTop(祖先) 算
    const other = fakeEl(5, null);
    const leaf = fakeEl(12, other);
    const ancestor = fakeEl(100, null); // 不在 leaf 的链上
    // 文档偏移：leaf = 12 + 5 = 17；ancestor = 100 → 差 -83
    expect(layoutOffsetTop(leaf, ancestor)).toBe(-83);
  });
});

describe("clampForViewport（顶锚 clamp 的唯一口径）", () => {
  it("可用高度先取整再算 clamp（与框架登记的 config 一致）", () => {
    const footer = { offsetHeight: 100 } as HTMLElement;
    const viewport = {
      clientHeight: 900,
      querySelector: () => footer,
    } as unknown as HTMLElement;

    // 可用高度 800.4 → 取整 800 → clamp 按 800 算
    const viewport2 = {
      clientHeight: 900,
      querySelector: () => ({ offsetHeight: 99.6 }) as HTMLElement,
    } as unknown as HTMLElement;

    expect(clampForViewport(viewport)).toEqual(clampFor(800));
    expect(clampForViewport(viewport2)).toEqual(clampFor(800));
    // 不取整就会差 1px：两个写方各算各的 → 每帧互相覆盖
    expect(clampForViewport(viewport2)).not.toEqual(clampFor(800.4));
  });
});

describe("topAnchorScrollTop（目标滚动位置）", () => {
  it("普通高度锚点 = 锚点偏移；超高锚点只保留 visibleHeight", () => {
    const footer = { offsetHeight: 100 } as HTMLElement;
    // 可用高度 900 → tallerThan 892、visibleHeight 540
    const viewport = {
      clientHeight: 1000,
      offsetTop: 0,
      offsetParent: null,
      querySelector: () => footer,
    } as unknown as HTMLElement;

    const anchor = fakeEl(50, viewport);
    (anchor as unknown as { offsetHeight: number }).offsetHeight = 100;
    expect(topAnchorScrollTop(viewport, anchor)).toBe(50);

    const tall = fakeEl(50, viewport);
    (tall as unknown as { offsetHeight: number }).offsetHeight = 900;
    // 900 > 892 → 保留 540 → 目标 = 50 + (900 - 540) = 410
    expect(topAnchorScrollTop(viewport, tall)).toBe(410);
  });

  it("传入框架登记的那份 clamp 时用它，不传才按当前视口现算", () => {
    const footer = { offsetHeight: 100 } as HTMLElement;
    const viewport = {
      clientHeight: 1000,
      offsetTop: 0,
      offsetParent: null,
      querySelector: () => footer,
    } as unknown as HTMLElement;

    const tall = fakeEl(50, viewport);
    (tall as unknown as { offsetHeight: number }).offsetHeight = 900;

    // 现算：可用高度 900 → tallerThan 892、visibleHeight 540 → 目标 410
    expect(topAnchorScrollTop(viewport, tall)).toBe(410);

    // 登记另一份 clamp（visibleHeight 更小）→ 目标更靠下（50 + 700）
    publishTopAnchorClamp({ tallerThan: 892, visibleHeight: 200 });
    expect(readTopAnchorClamp()).toEqual({
      tallerThan: 892,
      visibleHeight: 200,
    });
    expect(topAnchorScrollTop(viewport, tall, readTopAnchorClamp())).toBe(750);

    // 没登记（或传 null）→ 回落到现算
    expect(topAnchorScrollTop(viewport, tall, null)).toBe(410);
    publishTopAnchorClamp(null);
    expect(readTopAnchorClamp()).toBeNull();
  });
});
