/**
 * 电脑控制 M2：观察（抓一帧目标窗口给模型看）。
 *
 * 与 `frames.ts` 的区别：那边是给面板的连续投屏（推流 + ack 背压），这边是
 * 模型主动要的**单帧**——一次调用抓一张，压成 JPEG 直接进工具结果。
 *
 * 仍然是 `desktopCapturer`：它每次都会抓一遍全部顶层窗口再挑目标，单帧代价
 * 可以接受（几百毫秒级）；原生 helper 的单窗抓图（PrintWindow / SCK）到位后
 * 换掉本文件即可，对工具契约（尺寸 + JPEG 字节）无影响。
 *
 * 隐私：图会不会进模型上下文由 `computer.observeImage` 开关决定（调用方门控），
 * 本文件只负责抓；面板里看得见 ≠ 进模型上下文，这条边界不能被"顺手返回"破坏。
 */
import { desktopCapturer } from "electron";

export const OBSERVE_MIN_DIM = 640;
export const OBSERVE_MAX_DIM = 1920;
/** 内联预算：与 screenshot 同口径（1.8MB），超了先降质量再降尺寸 */
const INLINE_BUDGET_BYTES = 1_800_000;

export type CuObservation = {
  rootId: string;
  title: string;
  /** 抓图实际像素尺寸（坐标动作按这个坐标系给 x/y） */
  width: number;
  height: number;
  /** JPEG 原始字节数 */
  bytes: number;
  /** base64（无 data: 前缀） */
  base64: string;
  mimeType: "image/jpeg";
};

function clampDim(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 1280;
  return Math.max(OBSERVE_MIN_DIM, Math.min(OBSERVE_MAX_DIM, n));
}

/**
 * 抓一帧指定窗口。
 * @param opts.dim 最长边（640–1920，默认 1280）
 * @param opts.quality JPEG 质量（30–95，默认 78）
 */
export async function observeWindow(
  rootId: string,
  opts: { dim?: unknown; quality?: unknown } = {},
): Promise<CuObservation> {
  const id = String(rootId ?? "").trim();
  if (!id) throw new Error("cu_observe requires rootId");
  const dim = clampDim(opts.dim);
  let quality = typeof opts.quality === "number" && Number.isFinite(opts.quality)
    ? Math.max(30, Math.min(95, Math.trunc(opts.quality)))
    : 78;

  const sources = await desktopCapturer.getSources({
    types: ["window"],
    thumbnailSize: { width: dim, height: dim },
    fetchWindowIcons: false,
  });
  const source = sources.find((item) => item.id === id);
  if (!source) throw new Error(`window-not-found: ${id} (it may have closed — list windows again)`);
  if (source.thumbnail.isEmpty()) {
    throw new Error(
      `window-blind: ${id} produced an empty frame (minimized, or the OS refused capture)`,
    );
  }

  let size = source.thumbnail.getSize();
  let jpeg = source.thumbnail.toJPEG(quality);
  // 预算收紧：质量降到 55 仍超预算时再缩一档尺寸（与 screenshot 的阶梯同思路，
  // 但那边的阶梯是"抓整屏后重采样"，这里再抓一次只要一次 getSources 的代价）
  if (jpeg.length > INLINE_BUDGET_BYTES && quality > 55) {
    quality = 55;
    jpeg = source.thumbnail.toJPEG(quality);
  }
  if (jpeg.length > INLINE_BUDGET_BYTES) {
    const half = Math.max(OBSERVE_MIN_DIM, Math.round(dim / 2));
    const smaller = await desktopCapturer.getSources({
      types: ["window"],
      thumbnailSize: { width: half, height: half },
      fetchWindowIcons: false,
    });
    const again = smaller.find((item) => item.id === id);
    if (again && !again.thumbnail.isEmpty()) {
      size = again.thumbnail.getSize();
      jpeg = again.thumbnail.toJPEG(quality);
    }
  }

  return {
    rootId: id,
    title: source.name ?? "",
    width: size.width,
    height: size.height,
    bytes: jpeg.length,
    base64: jpeg.toString("base64"),
    mimeType: "image/jpeg",
  };
}
