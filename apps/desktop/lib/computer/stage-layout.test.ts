/**
 * 投屏版面单测：fit 按设备像素缩进可用区、不放大；actual 在 Retina 上
 * 折算回 CSS 尺寸，保证 1 源像素 = 1 设备像素（老实现是 videoWidth 个 CSS px，
 * 2× 屏上直接放大 2 倍发糊）。
 */
import { describe, expect, test } from "bun:test";
import { computeStageLayout } from "./stage-layout";

describe("computeStageLayout", () => {
  test("fit 把 4K 源窗口缩进面板的物理像素可用区", () => {
    const layout = computeStageLayout({
      source: { width: 3838, height: 1910 },
      availWidth: 834, // 850 CSS px 面板 - 2×8 内边距
      availHeight: 700,
      dpr: 2,
      mode: "fit",
    });
    // 834×2 = 1668 可用设备像素宽 → 高 830 < 1400，宽是瓶颈
    expect(layout.pixelWidth).toBe(1668);
    expect(layout.pixelHeight).toBe(830);
    expect(layout.cssWidth).toBe(834);
    expect(layout.cssHeight).toBe(415);
  });

  test("fit 受高度限制时按高度缩放", () => {
    const layout = computeStageLayout({
      source: { width: 1000, height: 1000 },
      availWidth: 800,
      availHeight: 300,
      dpr: 2,
      mode: "fit",
    });
    expect(layout.pixelHeight).toBe(600);
    expect(layout.pixelWidth).toBe(600);
    expect(layout.cssWidth).toBe(300);
  });

  test("fit 不把小于面板的窗口放大超过 1 设备像素", () => {
    const layout = computeStageLayout({
      source: { width: 600, height: 400 },
      availWidth: 834,
      availHeight: 700,
      dpr: 2,
      mode: "fit",
    });
    expect(layout.pixelWidth).toBe(600);
    expect(layout.pixelHeight).toBe(400);
    // Retina 上保持真实逻辑尺寸 300×200 CSS px
    expect(layout.cssWidth).toBe(300);
    expect(layout.cssHeight).toBe(200);
  });

  test("actual 在 2× 屏上按 dpr 折算 CSS 尺寸（1 源像素 = 1 设备像素）", () => {
    const layout = computeStageLayout({
      source: { width: 3838, height: 1910 },
      availWidth: 834,
      availHeight: 700,
      dpr: 2,
      mode: "actual",
    });
    expect(layout.pixelWidth).toBe(3838);
    expect(layout.pixelHeight).toBe(1910);
    expect(layout.cssWidth).toBe(1919);
    expect(layout.cssHeight).toBe(955);
  });

  test("1× 屏上 actual 保持原像素尺寸；非法 dpr 退回 1", () => {
    const layout = computeStageLayout({
      source: { width: 800, height: 600 },
      availWidth: 500,
      availHeight: 400,
      dpr: 0,
      mode: "actual",
    });
    expect(layout.cssWidth).toBe(800);
    expect(layout.cssHeight).toBe(600);
  });
});
