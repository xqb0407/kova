/**
 * 投屏画面在面板里的版面（纯函数，便于单测）。
 *
 * 为什么不能直接把 `<video>`/`<canvas>` 交给 CSS `max-w-full`：
 * 1. 直采的源窗口是物理像素尺寸（Retina 上 2×，如 3838×1910），塞进面板宽
 *    （约 850 CSS px）时 Chromium 用默认双线性降采样，细字发糊；
 * 2. `<video>` 的固有 CSS 尺寸 = videoWidth 个 CSS px，在 2× 屏上「原始大小」
 *    反而把 1 个源像素铺成 2×2 设备像素，再糊一层。
 *
 * 所以版面按**设备像素**算：canvas 的位图尺寸（pixelWidth/pixelHeight）就是
 * 屏幕上实际占用的物理像素数，CSS 尺寸 = 设备像素 / dpr，保证 1:1 映射。
 */

export type StageSize = {
  /** canvas 位图尺寸（设备像素） */
  pixelWidth: number;
  pixelHeight: number;
  /** 元素 CSS 尺寸（pixel / dpr） */
  cssWidth: number;
  cssHeight: number;
};

export function computeStageLayout(opts: {
  /** 源帧尺寸（视频 videoWidth/Height 或 JPEG 帧宽高） */
  source: { width: number; height: number };
  /** 可用区 CSS 尺寸（已扣除容器内边距） */
  availWidth: number;
  availHeight: number;
  dpr: number;
  /** fit = 等比缩进可用区；actual = 1 源像素 = 1 设备像素，可滚动 */
  mode: "fit" | "actual";
}): StageSize {
  const dpr = Number.isFinite(opts.dpr) && opts.dpr > 0 ? opts.dpr : 1;
  const sourceW = Math.max(1, Math.round(opts.source.width));
  const sourceH = Math.max(1, Math.round(opts.source.height));
  let pixelWidth = sourceW;
  let pixelHeight = sourceH;

  if (opts.mode === "fit") {
    const availPxW = Math.max(1, opts.availWidth * dpr);
    const availPxH = Math.max(1, opts.availHeight * dpr);
    // 不放大超过 1:1：小窗口在 Retina 上保持原生逻辑尺寸，而不是拉成 2× 糊
    const scale = Math.min(1, availPxW / sourceW, availPxH / sourceH);
    pixelWidth = Math.max(1, Math.round(sourceW * scale));
    pixelHeight = Math.max(1, Math.round(sourceH * scale));
  }

  return {
    pixelWidth,
    pixelHeight,
    cssWidth: pixelWidth / dpr,
    cssHeight: pixelHeight / dpr,
  };
}
