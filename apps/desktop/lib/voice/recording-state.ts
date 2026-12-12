"use client";

/**
 * 录音波形状态（跨组件共享）：DictationAdapter 采集时把电平推进来，
 * composer 的录音条订阅它渲染实时波形 + 计时。
 *
 * 用外部 store 而非 React 状态：录音链路在 adapter 内部（非组件），
 * 每 60ms 一个电平，props 传不下去；useSyncExternalStore 只让录音条重渲。
 */
import { useSyncExternalStore } from "react";

export const VOICE_WAVE_BARS = 32;
const LEVEL_WINDOW = VOICE_WAVE_BARS;
const TICK_MS = 250;

type VoiceRecordingSnapshot = {
  active: boolean;
  /** 最近 VOICE_WAVE_BARS 个电平（0..1，右端最新） */
  levels: number[];
  /** 累计样本数：波形条用它生成稳定 key，新条从右侧进入、旧条左移 */
  seq: number;
  elapsedMs: number;
};

const EMPTY_LEVELS = new Array<number>(LEVEL_WINDOW).fill(0);

let snapshot: VoiceRecordingSnapshot = {
  active: false,
  levels: EMPTY_LEVELS,
  seq: 0,
  elapsedMs: 0,
};
let startedAt = 0;
const listeners = new Set<() => void>();
/**
 * 电平平滑：起音快、回落慢，但**不做峰值归一**——
 * 归一会把所有条都顶满，波形变成一块色块（假）。保留真实动态起伏。
 */
let smoothedLevel = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

export function beginVoiceRecording(): void {
  startedAt = Date.now();
  smoothedLevel = 0;
  snapshot = {
    active: true,
    levels: new Array<number>(LEVEL_WINDOW).fill(0),
    seq: 0,
    elapsedMs: 0,
  };
  emit();
}

export function endVoiceRecording(): void {
  if (!snapshot.active) return;
  snapshot = { active: false, levels: EMPTY_LEVELS, seq: 0, elapsedMs: 0 };
  emit();
}

/** 采集回调每块推一个电平；只在录音中接收，停止后残留的块忽略 */
export function pushVoiceLevel(level: number): void {
  if (!snapshot.active) return;
  const raw = clamp01(level);
  // 起音立刻跟上、收尾拖一点，避免整排条同跳的「电子感」；不做归一，保留动态
  smoothedLevel =
    raw > smoothedLevel
      ? smoothedLevel * 0.25 + raw * 0.75
      : smoothedLevel * 0.8 + raw * 0.2;
  const levels = snapshot.levels.slice(1);
  levels.push(clamp01(smoothedLevel));
  snapshot = { ...snapshot, levels, seq: snapshot.seq + 1 };
  emit();
}

/** 计时刷新（adapter 的 250ms 定时器调用；同刻度内不触发订阅） */
export function tickVoiceRecording(): void {
  if (!snapshot.active) return;
  const elapsedMs = Date.now() - startedAt;
  if (Math.floor(elapsedMs / TICK_MS) === Math.floor(snapshot.elapsedMs / TICK_MS)) {
    return;
  }
  snapshot = { ...snapshot, elapsedMs };
  emit();
}

export function getVoiceRecordingSnapshot(): VoiceRecordingSnapshot {
  return snapshot;
}

export function subscribeVoiceRecording(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useVoiceRecording(): VoiceRecordingSnapshot {
  return useSyncExternalStore(
    subscribeVoiceRecording,
    getVoiceRecordingSnapshot,
    getVoiceRecordingSnapshot,
  );
}

/** 录音计时展示 mm:ss */
export function formatRecordingDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
