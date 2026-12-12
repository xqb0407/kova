/**
 * 语音输入（STT）命令：配置读写、凭据、测试与远程转写。
 *
 * 本地开源模型不在 harness 里推理（桌面宿主负责下载与 sherpa-onnx 推理），
 * 这里只保存 `localModelId`；`transcribe` 遇到 local 会明确报错，由渲染层改走
 * 宿主 IPC。
 */
import type { CommandHandler } from "../command";
import { send } from "../stream";
import { credentialGet, credentialDelete, credentialSet } from "../../storage/hostdb";
import { maskApiKey } from "../payloads";
import {
  allowsStoredSttKey,
  applySttConfig,
  DEFAULT_STT_TIMEOUT_MS,
  getSttConfig,
  normalizeSttConfig,
  STT_DEFAULTS,
  STT_PRESET_LIST,
  STT_PROVIDER_KINDS,
  STT_CREDENTIAL_PREFIX,
  type SttConfig,
} from "../../voice/config";
import { runSttTranscribe } from "../../voice/transcribe";

/** key 状态：只回 hasKey + 掩码，明文不出 sidecar */
async function sttKeysPayload(
  mode: "all" | "current",
  config: SttConfig,
): Promise<Record<string, { hasKey: boolean; masked: string }>> {
  const remoteKinds = STT_PROVIDER_KINDS.filter(
    (kind) => kind !== "local",
  );
  const ids = mode === "all" ? remoteKinds : (
    config.provider === "local" ? [] : [config.provider]
  );
  const out: Record<string, { hasKey: boolean; masked: string }> = {};
  await Promise.all(
    ids.map(async (id) => {
      try {
        const row = await credentialGet(STT_CREDENTIAL_PREFIX + id);
        const key = row?.apiKey ?? "";
        out[id] = { hasKey: !!key, masked: key ? maskApiKey(key) : "" };
      } catch {
        out[id] = { hasKey: false, masked: "" };
      }
    }),
  );
  return out;
}

async function sttPayload(
  settings: SttConfig,
  mode: "all" | "current" = "all",
) {
  return {
    settings,
    keys: await sttKeysPayload(mode, settings),
    presets: STT_PRESET_LIST,
    defaults: STT_DEFAULTS,
  };
}

/** 协议里的音频载荷：裸 base64（无 data: 前缀）+ MIME */
function readAudio(msg: Record<string, unknown>): {
  base64: string;
  mimeType: string;
} {
  const base64 =
    typeof msg.audio === "string" ? msg.audio.trim() : "";
  if (!base64) throw new Error("stt: audio is required");
  const mimeType =
    typeof msg.mimeType === "string" && msg.mimeType.trim()
      ? msg.mimeType.trim()
      : "audio/wav";
  return { base64, mimeType };
}

export const handlers: Record<string, CommandHandler> = {
  get_stt: async (reqId) => {
    send({ id: reqId, type: "stt", ...(await sttPayload(getSttConfig())) });
  },

  set_stt: async (reqId, msg) => {
    // 缺 settings 的畸形命令不能当成「全默认」把用户配置清空
    if (
      !msg.settings ||
      typeof msg.settings !== "object" ||
      Array.isArray(msg.settings)
    ) {
      throw new Error("set_stt: settings is required");
    }
    const settings = await applySttConfig(msg.settings);
    send({ id: reqId, type: "stt", ...(await sttPayload(settings, "current")) });
  },

  set_stt_key: async (reqId, msg) => {
    const provider = String(msg.providerId ?? "").trim();
    if (
      !(STT_PROVIDER_KINDS as readonly string[]).includes(provider) ||
      provider === "local"
    ) {
      throw new Error(`set_stt_key: unknown provider ${provider || "(empty)"}`);
    }
    const credId = STT_CREDENTIAL_PREFIX + provider;
    const clear = msg.clear === true;
    const apiKey = typeof msg.apiKey === "string" ? msg.apiKey.trim() : "";
    if (clear) {
      await credentialDelete(credId);
    } else if (apiKey) {
      await credentialSet(credId, apiKey);
    }
    // 空 key 且未 clear = 保持原值（编辑表单不回填明文，与模型/搜索 key 同款）
    const row = clear ? null : await credentialGet(credId);
    const key = row?.apiKey ?? "";
    send({
      id: reqId,
      type: "stt_key",
      providerId: provider,
      hasKey: !!key,
      masked: key ? maskApiKey(key) : "",
    });
  },

  test_stt: async (reqId, msg) => {
    const saved = getSttConfig();
    // 草稿配置（设置页未保存的服务/端点）：只用于本次测试，不落库
    const draft = normalizeSttConfig(
      msg.settings && typeof msg.settings === "object"
        ? msg.settings
        : saved,
    );
    const allowStoredKey = allowsStoredSttKey(draft, saved);
    const audio = readAudio(msg);
    try {
      const run = await runSttTranscribe(audio, {
        provider: draft.provider,
        remote: draft.remote,
        timeoutMs: draft.requestTimeoutMs || DEFAULT_STT_TIMEOUT_MS,
        apiKeyOverride:
          typeof msg.apiKey === "string" && msg.apiKey.trim()
            ? msg.apiKey.trim()
            : undefined,
        allowStoredKey,
      });
      send({
        id: reqId,
        type: "stt_tested",
        result: {
          ok: true,
          text: run.text,
          durationMs: run.durationMs,
        },
      });
    } catch (error) {
      send({
        id: reqId,
        type: "stt_tested",
        result: {
          ok: false,
          text: "",
          durationMs: 0,
          errorText: error instanceof Error ? error.message : String(error),
        },
      });
    }
  },

  transcribe: async (reqId, msg) => {
    const config = getSttConfig();
    if (!config.enabled) throw new Error("speech input is disabled");
    if (config.provider === "local") {
      throw new Error("local speech model runs in the desktop host");
    }
    const audio = readAudio(msg);
    const run = await runSttTranscribe(audio, {
      provider: config.provider,
      remote: config.remote,
      timeoutMs: config.requestTimeoutMs || DEFAULT_STT_TIMEOUT_MS,
    });
    send({
      id: reqId,
      type: "transcription",
      text: run.text,
      durationMs: run.durationMs,
    });
  },
};
