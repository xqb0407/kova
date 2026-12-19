/**
 * 电脑控制 M1：只读帧流（窗口缩略图 → `computer:frame` 推送）。
 *
 * 这一版是"先把链路跑通"的临时帧源：每个 tick 调一次
 * `desktopCapturer.getSources`，取目标窗口的缩略图编码成 JPEG 推给渲染层。
 * 已知代价：desktopCapturer 不支持只抓单窗，每次都会把所有顶层窗口抓一遍再
 * 丢掉——窗口多时 CPU 不便宜，所以默认只给 4fps / 960px / quality 62。
 * M2 的原生 helper（PrintWindow / ScreenCaptureKit 单窗）替换掉这个文件即可，
 * 对渲染层的契约（`computer:frame` 形状 + ack 背压）保持不变。
 *
 * 背压：上一帧没被渲染端 ack 就跳过这一帧（不排队、不攒帧）；ack 丢失
 * （面板切走/页面重载）超过 ACK_TIMEOUT_MS 视为丢失，恢复发帧。
 *
 * 传输：帧以 ArrayBuffer（JPEG 原始字节）随 `computer:frame` 推送，不再走
 * base64——base64 会多 33% 体积，渲染端还要 atob 解回字节，5fps 下足以把
 * 主线程压出可感知的卡顿。
 *
 * 自身窗口：靠 roots.ts 的 `getMediaSourceId()` 精确剔除，**不做**内容保护。
 * `setContentProtection(true)` 会让 Windows DWM 走排除捕获的合成路径，投屏
 * 期间整窗观感变卡；M1 只抓单窗、清单里已没有自身窗口，不需要它。
 */
import { randomUUID } from "node:crypto";
import { desktopCapturer } from "electron";
import { emitToWindow } from "../ipc";
import { armRendererCapture } from "./capture-gate";

export const FRAME_EVENT = "computer:frame";
export const FRAME_END_EVENT = "computer:frame-end";

const MIN_FPS = 1;
const MAX_FPS = 8;
const MIN_DIM = 480;
const MAX_DIM = 1920;
const MIN_QUALITY = 30;
const MAX_QUALITY = 90;

const DEFAULT_FPS = 3;
const DEFAULT_MAX_DIM = 960;
const DEFAULT_QUALITY = 60;

/** 渲染端迟迟不 ack（面板切走 / 页面重载）时最多等这么久再继续发帧 */
const ACK_TIMEOUT_MS = 2000;
/** 目标窗口连续消失/抓图失败这么多帧才判定结束（窗口重建时 id 会短暂抖动） */
const MISS_LIMIT = 3;

export type StreamInfo = {
  streamId: string;
  rootId: string;
  fps: number;
  maxDim: number;
  quality: number;
  width: number;
  height: number;
  startedAt: number;
};

export type FrameEndReason = "root-gone" | "stopped" | "error";

type StreamState = {
  info: StreamInfo;
  timer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
  seq: number;
  pendingSeq: number | null;
  pendingAt: number;
  misses: number;
};

/** 单实例：M1 一次只投一个窗口，换窗口即换流（资源串行） */
let current: StreamState | null = null;

function clamp(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : def;
  return Math.max(min, Math.min(max, n));
}

function intervalOf(state: StreamState): number {
  return Math.max(50, Math.round(1000 / state.info.fps));
}

function schedule(state: StreamState, delay: number): void {
  if (state.stopped || current !== state) return;
  state.timer = setTimeout(() => {
    void tick(state);
  }, delay);
}

function endStream(state: StreamState, reason: FrameEndReason, message?: string): void {
  const streamId = state.info.streamId;
  stopFrameStream(streamId);
  emitToWindow("main", FRAME_END_EVENT, { streamId, reason, message: message ?? null });
}

async function tick(state: StreamState): Promise<void> {
  state.timer = null;
  if (state.stopped || current !== state) return;
  const startedAt = Date.now();

  // 上一帧还没被消费：丢这一帧（不排队）。等待超时说明 ack 丢了，继续发。
  if (state.pendingSeq !== null) {
    if (Date.now() - state.pendingAt < ACK_TIMEOUT_MS) {
      schedule(state, intervalOf(state));
      return;
    }
    state.pendingSeq = null;
  }

  try {
    const sources = await desktopCapturer.getSources({
      types: ["window"],
      thumbnailSize: { width: state.info.maxDim, height: state.info.maxDim },
      fetchWindowIcons: false,
    });
    if (state.stopped || current !== state) return;

    const source = sources.find((item) => item.id === state.info.rootId);
    if (!source || source.thumbnail.isEmpty()) {
      state.misses += 1;
      if (state.misses >= MISS_LIMIT) {
        endStream(state, "root-gone");
        return;
      }
      schedule(state, intervalOf(state));
      return;
    }

    state.misses = 0;
    const size = source.thumbnail.getSize();
    const jpeg = source.thumbnail.toJPEG(state.info.quality);
    if (jpeg.length > 0) {
      state.seq += 1;
      state.info.width = size.width;
      state.info.height = size.height;
      state.pendingSeq = state.seq;
      state.pendingAt = Date.now();
      // 传独立 ArrayBuffer（Buffer 可能来自共享 slab，按 byteOffset 切出准确区间）
      const bytes = jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength);
      emitToWindow("main", FRAME_EVENT, {
        streamId: state.info.streamId,
        seq: state.seq,
        width: size.width,
        height: size.height,
        ts: Date.now(),
        jpeg: bytes,
      });
    }
  } catch (err) {
    // 权限被撤 / 窗口销毁：不刷屏，连续失败到阈值再收尾
    state.misses += 1;
    if (state.misses >= MISS_LIMIT) {
      endStream(state, "error", err instanceof Error ? err.message : String(err));
      return;
    }
  }

  // 自适应降频：抓一帧的耗时已超过间隔时，把下一帧推远（上限 2s）。
  // desktopCapturer 要抓全部顶层窗口，窗口多/GPU 窗口下单帧能到几百毫秒；
  // 强行按 fps 排程只会让主进程一直满负荷，整窗跟着卡。
  const cost = Date.now() - startedAt;
  schedule(state, Math.min(2000, Math.max(intervalOf(state), cost * 2)));
}

export function startFrameStream(opts: {
  rootId?: unknown;
  maxDim?: unknown;
  fps?: unknown;
  quality?: unknown;
  /**
   * 帧源：`renderer` = 渲染端用 getUserMedia 直采（视频管线，不走主进程抓图）；
   * `main`（默认）= 主进程 desktopCapturer 抓图后推 JPEG，作直采不可用时的回退。
   */
  mode?: unknown;
}): StreamInfo {
  const rootId = String(opts?.rootId ?? "").trim();
  if (!rootId) throw new Error("cu_frame_start requires rootId");
  const fps = clamp(opts?.fps, DEFAULT_FPS, MIN_FPS, MAX_FPS);
  const maxDim = clamp(opts?.maxDim, DEFAULT_MAX_DIM, MIN_DIM, MAX_DIM);
  const quality = clamp(opts?.quality, DEFAULT_QUALITY, MIN_QUALITY, MAX_QUALITY);

  // 直采：主进程只发许可 + streamId，不登记活动流、不抓帧。
  // 画面质量与 CPU 全交给渲染端的视频管线（Electron 桌面流走 WGC/DXGI，
  // 比 getSources 的缩略图清晰得多）。
  if (String(opts?.mode ?? "main") === "renderer") {
    // 渲染端马上要 getUserMedia：给权限 handler 一个短时放行窗口
    // （见 capture-gate.ts，video-only 请求平时是被拒的）
    armRendererCapture();
    return {
      streamId: randomUUID(),
      rootId,
      fps,
      maxDim,
      quality,
      width: 0,
      height: 0,
      startedAt: Date.now(),
    };
  }

  // 单流：开新流先停旧的（不并行抓两份图）
  stopFrameStream();

  const state: StreamState = {
    info: {
      streamId: randomUUID(),
      rootId,
      fps,
      maxDim,
      quality,
      width: 0,
      height: 0,
      startedAt: Date.now(),
    },
    timer: null,
    stopped: false,
    seq: 0,
    pendingSeq: null,
    pendingAt: 0,
    misses: 0,
  };
  current = state;
  schedule(state, 0);
  return { ...state.info };
}

export function stopFrameStream(streamId?: string): boolean {
  const state = current;
  if (!state) return false;
  if (streamId && state.info.streamId !== streamId) return false;
  state.stopped = true;
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  current = null;
  return true;
}

/** 渲染端消费完某一帧（背压回执）：只认当前流的、最近一次发出的 seq */
export function ackFrame(streamId: unknown, seq: unknown): boolean {
  const state = current;
  if (!state) return false;
  if (state.info.streamId !== String(streamId ?? "")) return false;
  if (state.pendingSeq !== null && state.pendingSeq === Number(seq)) state.pendingSeq = null;
  return true;
}

export function activeStreamInfo(): StreamInfo | null {
  return current ? { ...current.info } : null;
}

/** 全局中止（cu_kill / 应用退出）：停流 */
export function stopAllFrameStreams(): void {
  stopFrameStream();
}
