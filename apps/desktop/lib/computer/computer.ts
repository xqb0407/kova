"use client";

import { invoke } from "@/desktop-bridge/core";
import { listen, type UnlistenFn } from "@/desktop-bridge/event";
import { isDesktop } from "@/lib/desktop-env";

/**
 * 电脑控制（computer use）的渲染层客户端。
 *
 * 契约与主进程 `apps/electron/main/computer/` 一致：
 * - 命令：cu_status / cu_roots_list / cu_frame_start / cu_frame_stop /
 *   cu_frame_ack / cu_observe / cu_act / cu_session / cu_kill；
 * - 事件：`computer:frame`（JPEG 帧）、`computer:frame-end`（窗口消失/出错）、
 *   `computer:action`（agent 刚执行了动作，面板据此标出位置与活动态）。
 *
 * 帧是**推**过来的：渲染端每消费一帧回 `cu_frame_ack`，主进程据此背压
 * （上一帧没消费就跳过下一帧，不排队不攒帧）。M3 换原生 helper 时这层形状不变。
 */

export type CuRoot = {
  rootId: string;
  title: string;
  app: string;
  pid: number | null;
  kind: "window";
  width: number | null;
  height: number | null;
  scale: number;
  icon: string | null;
  capturable: boolean;
};

export type CuStreamInfo = {
  streamId: string;
  rootId: string;
  fps: number;
  maxDim: number;
  quality: number;
  width: number;
  height: number;
  startedAt: number;
};

export type CuStatus = {
  enabled: boolean;
  /** 前台控制授权：本版唯一的注入通道（见设置页第二项） */
  foreground: boolean;
  /** 画面能否发给模型（第三项） */
  observeImage: boolean;
  policy: "zero-focus" | "foreground";
  helperReady: boolean;
  helperVersion: string | null;
  sessionActive: boolean;
  stream: CuStreamInfo | null;
  permissions: {
    accessibility: string;
    screenRecording: string;
  };
  platform: string;
};

export type CuFrame = {
  streamId: string;
  seq: number;
  width: number;
  height: number;
  ts: number;
  /** JPEG 原始字节：主进程传 ArrayBuffer，经 contextBridge 可能表现为
   *  Uint8Array（Buffer 的 TypedArray 形态），消费方两种都接受 */
  jpeg: ArrayBuffer | Uint8Array;
};

export type CuFrameEnd = {
  streamId: string;
  reason: "root-gone" | "stopped" | "error";
  message: string | null;
};

export async function fetchComputerStatus(): Promise<CuStatus | null> {
  if (!isDesktop()) return null;
  try {
    return await invoke<CuStatus>("cu_status");
  } catch {
    return null;
  }
}

/** force=true 跳过主进程 1s 清单缓存（用户点「刷新」时用） */
export async function listComputerRoots(force = false): Promise<{
  enabled: boolean;
  roots: CuRoot[];
  error?: string;
}> {
  if (!isDesktop()) return { enabled: false, roots: [] };
  return invoke<{ enabled: boolean; roots: CuRoot[]; error?: string }>("cu_roots_list", {
    force,
  });
}

export async function startComputerFrame(opts: {
  rootId: string;
  maxDim?: number;
  fps?: number;
  quality?: number;
  /** renderer = 渲染端 getUserMedia 直采（默认主路径）；main = 主进程抓图推 JPEG（回退） */
  mode?: "renderer" | "main";
}): Promise<CuStreamInfo> {
  return invoke<CuStreamInfo>("cu_frame_start", { ...opts });
}

export async function stopComputerFrame(streamId: string): Promise<void> {
  if (!isDesktop()) return;
  await invoke("cu_frame_stop", { streamId }).catch(() => undefined);
}

export async function ackComputerFrame(streamId: string, seq: number): Promise<void> {
  await invoke("cu_frame_ack", { streamId, seq }).catch(() => undefined);
}

export async function setComputerSession(active: boolean): Promise<void> {
  if (!isDesktop()) return;
  await invoke("cu_session", { active }).catch(() => undefined);
}

export async function killComputerUse(): Promise<void> {
  if (!isDesktop()) return;
  await invoke("cu_kill").catch(() => undefined);
}

export type CuActAction = {
  action: "click" | "typeText" | "keypress" | "scroll";
  x?: number;
  y?: number;
  frameWidth?: number;
  frameHeight?: number;
  button?: "left" | "right" | "middle";
  count?: number;
  text?: string;
  keys?: string[];
  dy?: number;
};

/**
 * 面板上的用户手势 → 真实点击（cu_act）。
 *
 * 门控与 agent 的 `computer_act` 完全共用一份实现（总开关 + 前台档 + 审计 +
 * 动作广播），所以这里不做任何本地放行判断：没开前台档就会 reject，面板照常
 * 显示错误。坐标用帧像素 + 该帧尺寸，和模型看到的是同一套契约。
 */
export async function actComputer(opts: {
  rootId: string;
  actions: CuActAction[];
}): Promise<{ output: string }> {
  return invoke<{ output: string }>("cu_act", { ...opts });
}

export function listenComputerFrames(handler: (frame: CuFrame) => void): Promise<UnlistenFn> {
  if (!isDesktop()) return Promise.resolve(() => undefined);
  return listen<CuFrame>("computer:frame", (event) => {
    const payload = event.payload;
    if (
      payload &&
      typeof payload.streamId === "string" &&
      (payload.jpeg instanceof ArrayBuffer || ArrayBuffer.isView(payload.jpeg))
    ) {
      handler(payload);
    }
  });
}

export function listenComputerFrameEnd(handler: (end: CuFrameEnd) => void): Promise<UnlistenFn> {
  if (!isDesktop()) return Promise.resolve(() => undefined);
  return listen<CuFrameEnd>("computer:frame-end", (event) => {
    if (event.payload && typeof event.payload.streamId === "string") handler(event.payload);
  });
}

/** 全局中止广播：主进程已停掉所有帧流，渲染端负责停自己的 MediaStream */
export function listenComputerKill(handler: () => void): Promise<UnlistenFn> {
  if (!isDesktop()) return Promise.resolve(() => undefined);
  return listen<unknown>("computer:kill", () => handler());
}

/** agent 刚执行了动作（computer_act / cu_act）：面板据此标出动作位置与活动态 */
export type CuActionEvent = {
  rootId: string;
  title: string | null;
  steps: { action: string; detail: string }[];
  outcome: "worked" | "didnt" | "unknown";
  policy: "foreground";
  ts: number;
};

export function listenComputerActions(
  handler: (event: CuActionEvent) => void,
): Promise<UnlistenFn> {
  if (!isDesktop()) return Promise.resolve(() => undefined);
  return listen<CuActionEvent>("computer:action", (event) => {
    if (event.payload && typeof event.payload.rootId === "string") handler(event.payload);
  });
}
