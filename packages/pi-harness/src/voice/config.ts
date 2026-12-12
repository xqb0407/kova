/**
 * 语音输入（STT）配置（设置 → 模型 → 语音输入），kv key = pi.voice。
 *
 * 只维护一个生效配置：本地开源模型（桌面宿主下载/推理）或某个 OpenAI 兼容的
 * 远程接口。API key 不进这份 JSON，存加密凭据表（命名空间 `stt:<kind>`）。
 *
 * 本地模型的下载、校验与推理在 apps/electron；这里只保存 `localModelId`，
 * 远程网页端拿不到桌面宿主，会提示改用远程接口。
 */
import {
  type SttDefaults,
  type SttPreset,
  type SttProviderKind,
  type SttRemoteSettings,
  type SttSettings,
} from "pi-protocol";
import { kvGet, kvSet } from "../storage/hostdb";
import { logErr } from "../log";

export const STT_KV_KEY = "pi.voice";
/** 语音接口凭据命名空间（与网页搜索共用加密凭据表） */
export const STT_CREDENTIAL_PREFIX = "stt:";

export type SttConfig = SttSettings;

/** 桌面宿主本地模型目录里的默认 id（SenseVoice 158MB，轻量且中英日韩粤） */
export const DEFAULT_LOCAL_STT_MODEL = "sense-voice-int8";

export const STT_PROVIDER_KINDS: readonly SttProviderKind[] = [
  "local",
  "openai",
  "groq",
  "siliconflow",
  "custom",
];

/** 预置远程服务：只放各家官方端点，不内置任何第三方代理/聚合服务。 */
export const STT_PRESETS: Record<
  SttPreset["kind"],
  Omit<SttPreset, "kind">
> = {
  openai: {
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "whisper-1",
    models: ["whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe"],
    needsKey: true,
  },
  groq: {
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
  siliconflow: {
    label: "SiliconCloud",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "FunAudioLLM/SenseVoiceSmall",
    models: ["FunAudioLLM/SenseVoiceSmall"],
    needsKey: true,
  },
};

/** 协议面：预置清单（设置页服务选择与模型下拉用；后端唯一事实源） */
export const STT_PRESET_LIST: SttPreset[] = [
  ...(Object.keys(STT_PRESETS) as SttPreset["kind"][]).map((kind) => ({
    kind,
    ...STT_PRESETS[kind],
  })),
];

export const DEFAULT_STT_TIMEOUT_MS = 30_000;
const MIN_STT_TIMEOUT_MS = 3_000;
const MAX_STT_TIMEOUT_MS = 120_000;
const MAX_URL_CHARS = 2_048;
const MAX_MODEL_CHARS = 200;
const MAX_LANGUAGE_CHARS = 32;
const MAX_PROMPT_CHARS = 4_000;

export const STT_DEFAULTS: SttDefaults = {
  requestTimeoutMs: DEFAULT_STT_TIMEOUT_MS,
  localModelId: DEFAULT_LOCAL_STT_MODEL,
};

const str = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const clampInt = (value: unknown, fallback: number): number => {
  const n =
    typeof value === "number" && Number.isFinite(value)
      ? Math.trunc(value)
      : fallback;
  return Math.min(MAX_STT_TIMEOUT_MS, Math.max(MIN_STT_TIMEOUT_MS, n));
};

/** 远程接口的官方默认端点（custom 没有；空串表示必须由用户填写） */
export function sttPresetBaseUrl(kind: SttProviderKind): string {
  if (kind === "local" || kind === "custom") return "";
  return STT_PRESETS[kind].baseUrl;
}

/** 远程接口的生效端点：用户填了就用自己的，否则回落官方端点 */
export function sttRemoteEffectiveEndpoint(input: {
  provider: SttProviderKind;
  remote: Pick<SttRemoteSettings, "baseUrl">;
}): string {
  const override = input.remote.baseUrl.trim().replace(/\/+$/, "");
  if (override) return override;
  return sttPresetBaseUrl(input.provider).replace(/\/+$/, "");
}

export function defaultRemoteSettings(
  provider: SttProviderKind,
): SttRemoteSettings {
  const preset =
    provider !== "local" && provider !== "custom"
      ? STT_PRESETS[provider]
      : null;
  return {
    baseUrl: "",
    model: preset?.model ?? "whisper-1",
    language: "",
    prompt: "",
  };
}

export const DEFAULT_STT_CONFIG: SttConfig = {
  enabled: true,
  provider: "local",
  localModelId: DEFAULT_LOCAL_STT_MODEL,
  localDownloadMirror: "",
  remote: defaultRemoteSettings("local"),
  requestTimeoutMs: DEFAULT_STT_TIMEOUT_MS,
};

function cloneConfig(config: SttConfig): SttConfig {
  return { ...config, remote: { ...config.remote } };
}

/** 任意来源（kv JSON / 协议消息）的宽松规整；缺省回落本地默认。 */
export function normalizeSttConfig(raw: unknown): SttConfig {
  const r = (raw ?? {}) as Record<string, unknown>;
  const providerRaw = str(r.provider, 32);
  const provider: SttProviderKind = (
    STT_PROVIDER_KINDS as readonly string[]
  ).includes(providerRaw)
    ? (providerRaw as SttProviderKind)
    : DEFAULT_STT_CONFIG.provider;
  const remoteRaw = (
    r.remote && typeof r.remote === "object" ? r.remote : {}
  ) as Record<string, unknown>;
  const fallbackRemote = defaultRemoteSettings(provider);
  // 镜像前缀必须是 http(s) 地址，非法值静默回落官方源（下载器另有二次校验）
  const mirrorRaw = str(r.localDownloadMirror, MAX_URL_CHARS).replace(/\/+$/, "");
  const localDownloadMirror = /^https?:\/\//i.test(mirrorRaw) ? mirrorRaw : "";
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : DEFAULT_STT_CONFIG.enabled,
    provider,
    localModelId:
      str(r.localModelId, MAX_MODEL_CHARS) || DEFAULT_STT_CONFIG.localModelId,
    localDownloadMirror,
    remote: {
      baseUrl: str(remoteRaw.baseUrl, MAX_URL_CHARS),
      model: str(remoteRaw.model, MAX_MODEL_CHARS) || fallbackRemote.model,
      language: str(remoteRaw.language, MAX_LANGUAGE_CHARS),
      prompt: str(remoteRaw.prompt, MAX_PROMPT_CHARS),
    },
    requestTimeoutMs: clampInt(
      r.requestTimeoutMs,
      DEFAULT_STT_TIMEOUT_MS,
    ),
  };
}

let current: SttConfig = cloneConfig(DEFAULT_STT_CONFIG);

export function getSttConfig(): SttConfig {
  return current;
}

/** 启动恢复：kv 里的整包 JSON 载入内存；失败保持默认（不阻断启动） */
export async function initSttConfig(): Promise<void> {
  try {
    const row = await kvGet(STT_KV_KEY);
    if (row?.value) current = normalizeSttConfig(JSON.parse(row.value));
  } catch (err) {
    logErr("stt-config: load failed:", err);
  }
}

/** 应用新设置：内存即时生效并落 kv；持久化失败仅记日志（下次启动回落） */
export async function applySttConfig(raw: unknown): Promise<SttConfig> {
  const next = normalizeSttConfig(raw);
  current = next;
  try {
    await kvSet(STT_KV_KEY, JSON.stringify(next));
  } catch (err) {
    logErr("stt-config: persist failed:", err);
  }
  return next;
}

/** 测试辅助：仅清内存不落 kv；可传覆盖片段 */
export function resetSttConfigForTest(next?: Partial<SttConfig>): void {
  current = normalizeSttConfig({ ...DEFAULT_STT_CONFIG, ...(next ?? {}) });
}

/**
 * 设置页「测试」能否使用已保存的 key。
 *
 * 与网页搜索同一条安全边界：草稿改了端点就不读凭据表，避免「已保存 key +
 * 任意 URL」把密钥发给第三方；只有端点未变、或目标仍是该服务官方端点时放行。
 */
export function allowsStoredSttKey(
  draft: Pick<SttConfig, "provider" | "remote">,
  saved: Pick<SttConfig, "provider" | "remote">,
): boolean {
  const draftEndpoint = sttRemoteEffectiveEndpoint(draft);
  if (
    draft.provider === saved.provider &&
    draftEndpoint === sttRemoteEffectiveEndpoint(saved)
  ) {
    return true;
  }
  if (draft.provider === "custom" || draft.provider === "local") return false;
  const official = sttPresetBaseUrl(draft.provider).replace(/\/+$/, "");
  return !!official && draftEndpoint === official;
}

/** 凭据命名空间：local 不存 key；custom/预置按 kind 分桶 */
export function sttCredentialId(provider: SttProviderKind): string | null {
  if (provider === "local") return null;
  return STT_CREDENTIAL_PREFIX + provider;
}
