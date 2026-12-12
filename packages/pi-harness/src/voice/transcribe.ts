/**
 * 远程语音转写：向 OpenAI 兼容的 `/audio/transcriptions` 发一次 multipart 请求。
 *
 * 只做一家服务的单次调用（不做多家兜底）：失败返回明确错误，由用户换服务或
 * 重试。网络走 harness 自己的 fetch（与提示词优化等一致，代理经 spawn env 注入）。
 *
 * 安全边界：设置页测试允许草稿端点，但「已保存 key + 任意端点」会被
 * `allowsStoredSttKey` 拒绝——避免被攻破的渲染进程把密钥发到第三方。
 */
import type { SttProviderKind, SttRemoteSettings } from "pi-protocol";
import { credentialGet } from "../storage/hostdb";
import {
  sttCredentialId,
  sttRemoteEffectiveEndpoint,
} from "./config";

/** 单段音频上限：16k 单声道 8s ≈ 256KB，base64 后 ≈ 350KB；留足余量 */
export const MAX_STT_AUDIO_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_CHARS = 2 * 1024 * 1024;

export type SttRunResult = { text: string; durationMs: number };

export type RunSttOptions = {
  provider: SttProviderKind;
  remote: SttRemoteSettings;
  timeoutMs: number;
  /** 设置页测试输入、尚未保存的 key；不落库 */
  apiKeyOverride?: string;
  /** 允许读加密凭据表里的已保存 key（默认 true） */
  allowStoredKey?: boolean;
  signal?: AbortSignal;
};

/** 拼出转写端点：用户可填基址（…/v1），也可直接粘贴完整端点 */
export function sttTranscriptionEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/\/audio\/transcriptions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/audio/transcriptions`;
}

/** 该服务是否需要 key：local/custom 由用户决定；预置服务一律需要 */
function providerNeedsKey(provider: SttProviderKind): boolean {
  return provider !== "local" && provider !== "custom";
}

async function resolveApiKey(
  provider: SttProviderKind,
  override: string | undefined,
  allowStoredKey: boolean,
): Promise<string | undefined> {
  if (override !== undefined && override.trim()) return override.trim();
  if (!allowStoredKey) return undefined;
  const id = sttCredentialId(provider);
  if (!id) return undefined;
  try {
    return (await credentialGet(id))?.apiKey?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

/** 宿主/服务端错误可能回带完整 URL；key 出现在文本里时脱敏 */
function redactSecret(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("***");
}

const isAbort = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true;

/** 外部取消 + 单次超时合并成一个 signal（Node 20.3+/Bun 都支持 any） */
function combineSignals(
  timeoutMs: number,
  signal: AbortSignal | undefined,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function parseTranscriptionBody(raw: string, contentType: string): string {
  if (raw.length > MAX_RESPONSE_CHARS) {
    throw new Error("transcription response too large");
  }
  const looksJson =
    contentType.includes("application/json") ||
    raw.trimStart().startsWith("{");
  if (!looksJson) return raw.trim();
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return raw.trim();
  }
  const error = doc.error;
  if (typeof error === "string" && error.trim()) {
    throw new Error(error.trim());
  }
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) {
      throw new Error(message.trim());
    }
  }
  for (const key of ["text", "transcription", "transcript"] as const) {
    const value = doc[key];
    if (typeof value === "string") return value.trim();
  }
  return "";
}

/** 执行一次远程转写。失败抛出带服务端原因的 Error。 */
export async function runSttTranscribe(
  audio: { base64: string; mimeType: string },
  options: RunSttOptions,
): Promise<SttRunResult> {
  if (options.provider === "local") {
    throw new Error("local speech model runs in the desktop host");
  }
  if (isAbort(options.signal)) throw new Error("transcription aborted");

  const audioBytes = Buffer.from(audio.base64, "base64");
  if (audioBytes.length < 8) throw new Error("audio is empty");
  if (audioBytes.length > MAX_STT_AUDIO_BYTES) {
    throw new Error("audio too large for a single transcription request");
  }

  const baseUrl = sttRemoteEffectiveEndpoint({
    provider: options.provider,
    remote: options.remote,
  });
  if (!baseUrl) throw new Error("transcription endpoint is not configured");
  const endpoint = sttTranscriptionEndpoint(baseUrl);
  if (!/^https?:\/\//i.test(endpoint)) {
    throw new Error("transcription endpoint must be an http(s) URL");
  }

  const apiKey = await resolveApiKey(
    options.provider,
    options.apiKeyOverride,
    options.allowStoredKey ?? true,
  );
  if (providerNeedsKey(options.provider) && !apiKey) {
    throw new Error("API key is not configured for this provider");
  }

  const form = new FormData();
  form.append(
    "file",
    new Blob([audioBytes], {
      type: audio.mimeType || "audio/wav",
    }),
    "audio.wav",
  );
  form.append("model", options.remote.model || "whisper-1");
  form.append("response_format", "json");
  if (options.remote.language.trim()) {
    form.append("language", options.remote.language.trim());
  }
  // Qwen3-ASR（llama.cpp 等）当前会把 prompt 当音频内容回显，默认不发；
  // 用户显式填了才发，留给支持 prompt 的 Whisper 类服务用。
  if (options.remote.prompt.trim()) {
    form.append("prompt", options.remote.prompt.trim());
  }

  const startedAt = Date.now();
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      // 不设 Content-Type：交给 fetch 按 FormData 生成 multipart boundary
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      body: form,
      signal: combineSignals(options.timeoutMs, options.signal),
    });
  } catch (error) {
    if (isAbort(options.signal)) throw new Error("transcription aborted");
    throw new Error(
      redactSecret(`transcription request failed: ${errorText(error)}`, apiKey),
    );
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      redactSecret(
        `transcription failed: HTTP ${res.status} ${body.slice(0, 200)}`.trim(),
        apiKey,
      ),
    );
  }

  const raw = await res.text();
  const text = parseTranscriptionBody(
    raw,
    res.headers.get("content-type") ?? "",
  );
  return { text, durationMs: Date.now() - startedAt };
}
