"use client";

import { useSyncExternalStore } from "react";
import { invoke } from "@/desktop-bridge/core";
import { listen } from "@/desktop-bridge/event";
import type {
  SttLocalModelEntry,
  SttLocalModelInstallState,
  SttLocalProgressEvent,
} from "pi-protocol";
import { isDesktop } from "@/lib/desktop-env";
import { pcm16Base64 } from "./wav";

/**
 * 本地语音模型（桌面宿主 IPC 的渲染层镜像）。
 *
 * - 清单/安装态：`voice_local_status`
 * - 下载：两段式，进度经 `voice-local-progress` 事件广播
 * - 推理：`voice_local_transcribe`（Float32 PCM，16k 单声道）
 *
 * 远程网页端没有桌面宿主：`isDesktop() === false` 时这里全部降级为不可用，
 * 设置页只展示远程接口。
 */
export type LocalVoiceSnapshot = {
  models: SttLocalModelEntry[];
  loading: boolean;
  error: string | null;
};

const EMPTY: LocalVoiceSnapshot = { models: [], loading: false, error: null };

let snapshot: LocalVoiceSnapshot = EMPTY;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setSnapshot(next: LocalVoiceSnapshot): void {
  snapshot = next;
  emit();
}

export function useLocalVoice(): LocalVoiceSnapshot {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => EMPTY,
  );
}

export function getLocalVoiceSnapshot(): LocalVoiceSnapshot {
  return snapshot;
}

/** 某个模型的安装态（找不到时按未安装） */
export function localModelState(
  modelId: string,
): SttLocalModelInstallState {
  return (
    snapshot.models.find((item) => item.spec.id === modelId)?.state ?? {
      status: "not-installed",
    }
  );
}

type StatusResponse = { models: SttLocalModelEntry[] };

/** 刷新期间到达的进度事件暂存：权威快照落地后叠加上去，避免百分比回跳 */
let refreshing = false;
const pendingProgress = new Map<string, SttLocalModelInstallState>();

export async function refreshLocalVoiceStatus(): Promise<void> {
  if (!isDesktop()) return;
  refreshing = true;
  setSnapshot({ ...snapshot, loading: true, error: null });
  try {
    const res = await invoke<StatusResponse>("voice_local_status");
    // 以这次权威快照覆盖清单；刷新期间到达的进度事件比快照新，叠加后再发布
    const models = (res.models ?? []).map((item) => {
      const pending = pendingProgress.get(item.spec.id);
      return pending ? { ...item, state: pending } : item;
    });
    pendingProgress.clear();
    setSnapshot({ models, loading: false, error: null });
    refreshing = false;
  } catch (err) {
    setSnapshot({
      ...snapshot,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
    });
    refreshing = false;
  }
}

/** 开始下载（立即返回；进度走事件）。mirror = 下载镜像前缀（空 = 官方源） */
export async function downloadLocalModel(
  modelId: string,
  mirror?: string,
): Promise<void> {
  if (!isDesktop()) throw new Error("本地模型仅在桌面端可用");
  await invoke("voice_local_download", { modelId, ...(mirror ? { mirror } : {}) });
  // 命令返回后拉一次状态：让 UI 立刻从 not-installed 进入 downloading
  await refreshLocalVoiceStatus();
}

export async function cancelLocalModelDownload(modelId: string): Promise<void> {
  if (!isDesktop()) return;
  await invoke("voice_local_cancel_download", { modelId });
  await refreshLocalVoiceStatus();
}

export async function deleteLocalModel(modelId: string): Promise<void> {
  if (!isDesktop()) return;
  await invoke("voice_local_delete", { modelId });
  await refreshLocalVoiceStatus();
}

/** 本地转写：samples 为 16k 单声道 Float32；空音频返回空串。
 *  音频经裸 PCM16 base64 过桌面桥（TypedArray 会被 serializeArgs 展平）。 */
export async function transcribeWithLocalModel(
  modelId: string,
  samples: Float32Array,
): Promise<string> {
  if (!isDesktop()) throw new Error("本地模型仅在桌面端可用");
  if (samples.length === 0) return "";
  const res = await invoke<{ text: string }>("voice_local_transcribe", {
    modelId,
    pcm16: pcm16Base64(samples),
  });
  return (res.text ?? "").trim();
}

let installed = false;

/** 模块加载时挂进度监听并水合一版（仅桌面端） */
function install(): void {
  if (installed || !isDesktop()) return;
  installed = true;
  void listen<SttLocalProgressEvent>("voice-local-progress", (event) => {
    const payload = event.payload;
    if (!payload?.modelId) return;
    // 刷新进行中：只记录，等权威快照落地后叠加（见 refreshLocalVoiceStatus）
    if (refreshing) {
      pendingProgress.set(payload.modelId, payload.state);
      return;
    }
    const models = snapshot.models.map((item) =>
      item.spec.id === payload.modelId
        ? { ...item, state: payload.state }
        : item,
    );
    // 清单里没有该模型（首次下载前没水合）：补一次状态
    if (!models.some((item) => item.spec.id === payload.modelId)) {
      void refreshLocalVoiceStatus();
      return;
    }
    setSnapshot({ ...snapshot, models });
  });
  void refreshLocalVoiceStatus();
}

install();
