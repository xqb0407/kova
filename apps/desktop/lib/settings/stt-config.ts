"use client";

import { useSyncExternalStore } from "react";
import { piRequest } from "@/lib/pi/pi-bridge";
import type {
  SttDefaults,
  SttKeyStatus,
  SttPreset,
  SttProviderKind,
  SttSettings,
  SttTestResult,
} from "pi-protocol";

/**
 * 语音输入设置（设置 → 模型 → 语音输入）的配置镜像。
 *
 * 事实源在 harness——SQLite kv（pi.voice）+ 加密凭据表（stt:<kind>）。
 * 这里只做镜像：get_stt 水合，set_stt 保存，key 单独写（不回显明文）。
 * 本地开源模型的下载/推理状态不在 sidecar，见 lib/voice/local-engine.ts。
 */
export type SttSnapshot = {
  settings: SttSettings;
  keys: Record<string, SttKeyStatus>;
  presets: SttPreset[];
  defaults: SttDefaults;
};

export const DEFAULT_STT_SETTINGS: SttSettings = {
  enabled: true,
  provider: "local",
  localModelId: "sense-voice-int8",
  localDownloadMirror: "",
  remote: {
    baseUrl: "",
    model: "whisper-1",
    language: "",
    prompt: "",
  },
  requestTimeoutMs: 30_000,
};

const FALLBACK_PRESETS: SttPreset[] = [
  {
    kind: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "whisper-1",
    models: ["whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe"],
    needsKey: true,
  },
  {
    kind: "groq",
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "whisper-large-v3-turbo",
    models: [
      "whisper-large-v3-turbo",
      "whisper-large-v3",
      "distil-whisper-large-v3-en",
    ],
    needsKey: true,
  },
  {
    kind: "siliconflow",
    label: "SiliconCloud",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "FunAudioLLM/SenseVoiceSmall",
    models: ["FunAudioLLM/SenseVoiceSmall"],
    needsKey: true,
  },
];

export const DEFAULT_STT_DEFAULTS: SttDefaults = {
  requestTimeoutMs: 30_000,
  localModelId: "sense-voice-int8",
};

const DEFAULT_SNAPSHOT: SttSnapshot = {
  settings: DEFAULT_STT_SETTINGS,
  keys: {},
  presets: FALLBACK_PRESETS,
  defaults: DEFAULT_STT_DEFAULTS,
};

let snapshot: SttSnapshot = DEFAULT_SNAPSHOT;
const listeners = new Set<() => void>();
// 写序号：保存/刷新/存 key 并发时，只让最新一次写回的结果落地
let writeSeq = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSttSettings(): SttSnapshot {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => DEFAULT_SNAPSHOT,
  );
}

/** 非渲染路径（录音/转写）读最新镜像 */
export function getSttSettings(): SttSettings {
  return snapshot.settings;
}

export function getSttSnapshot(): SttSnapshot {
  return snapshot;
}

type SttResponse = {
  type: "stt";
  settings: SttSettings;
  keys: Record<string, SttKeyStatus>;
  presets: SttPreset[];
  defaults: SttDefaults;
};

function applyResponse(res: SttResponse): void {
  snapshot = {
    settings: res.settings,
    // set 只回当前服务的 key 状态：合并保留其它服务的已知状态
    keys: { ...snapshot.keys, ...(res.keys ?? {}) },
    presets: res.presets?.length ? res.presets : FALLBACK_PRESETS,
    defaults: res.defaults ?? DEFAULT_STT_DEFAULTS,
  };
  emit();
}

/** 从 harness 拉最新配置（不可用则保持当前镜像） */
export async function refreshSttSettings(): Promise<void> {
  const seq = writeSeq;
  try {
    const res = await piRequest<SttResponse>({ type: "get_stt" });
    if (seq === writeSeq) applyResponse(res);
  } catch {
    // harness 不可用（启动早期/连接断开）：保持默认，保存时仍会尝试
  }
}

/** 保存配置：乐观更新；失败回滚并抛出 */
export async function saveSttSettings(next: SttSettings): Promise<void> {
  const seq = ++writeSeq;
  const previous = snapshot;
  snapshot = { ...snapshot, settings: next };
  emit();
  try {
    const res = await piRequest<SttResponse>({
      type: "set_stt",
      settings: next,
    });
    if (seq === writeSeq) applyResponse(res);
  } catch (err) {
    if (seq === writeSeq) {
      snapshot = previous;
      emit();
    }
    throw err;
  }
}

/** 保存/清除某家的 key（空 key 且不 clear = 保持原值） */
export async function saveSttKey(
  providerId: SttProviderKind,
  apiKey: string,
  clear = false,
): Promise<void> {
  const seq = ++writeSeq;
  const res = await piRequest<{
    type: "stt_key";
    providerId: string;
    hasKey: boolean;
    masked: string;
  }>({
    type: "set_stt_key",
    providerId,
    ...(clear ? { clear: true } : { apiKey }),
  });
  if (seq !== writeSeq) return;
  snapshot = {
    ...snapshot,
    keys: {
      ...snapshot.keys,
      [res.providerId]: { hasKey: res.hasKey, masked: res.masked },
    },
  };
  emit();
}

/** 设置页「测试」：用草稿配置实时转写一段录音，不落库 */
export async function testStt(input: {
  audio: string;
  mimeType: string;
  apiKey?: string;
  settings?: SttSettings;
}): Promise<SttTestResult> {
  const timeout = input.settings?.requestTimeoutMs ?? snapshot.settings.requestTimeoutMs;
  const res = await piRequest<{ type: "stt_tested"; result: SttTestResult }>(
    { type: "test_stt", ...input },
    Math.max(30_000, timeout + 16_000),
  );
  return res.result;
}

/** 远程转写（录音分段）：返回该段文本；失败抛出带服务端原因的 Error */
export async function transcribeStt(input: {
  audio: string;
  mimeType: string;
}): Promise<string> {
  const settings = snapshot.settings;
  if (settings.provider === "local") {
    throw new Error("local speech model is handled by the desktop host");
  }
  const res = await piRequest<{ type: "transcription"; text: string; durationMs: number }>(
    { type: "transcribe", ...input },
    Math.max(30_000, settings.requestTimeoutMs + 16_000),
  );
  return res.text;
}

// client bundle 加载即水合（SSR 端不请求，getServerSnapshot 返回默认值）
void refreshSttSettings();
