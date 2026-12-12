/**
 * 语音输入（STT）跨端契约：设置形状、密钥状态、远程预置与测试结果。
 *
 * 事实源分两处：
 * - **远程接口配置**在 harness（kv `pi.voice` + 加密凭据表 `stt:<kind>`）；
 * - **本地开源模型**的下载与推理在桌面宿主（apps/electron），harness 只存
 *   `localModelId`，远程网页端不提供本地模型。
 *
 * 这里只放两端都要读的形状，避免设置页与 harness 各抄一份漂移。
 */

/** local = 桌面宿主的开源模型；其余为 OpenAI 兼容的远程接口 */
export type SttProviderKind =
  | "local"
  | "openai"
  | "groq"
  | "siliconflow"
  | "custom";

export type SttRemoteSettings = {
  /** OpenAI 兼容端点基址（不含 /audio/transcriptions）；预置服务留空 = 用官方端点 */
  baseUrl: string;
  model: string;
  /** BCP-47 语言码；空串 = 自动识别 */
  language: string;
  /** 可选转写提示（术语/上下文）；空串不发送。部分服务不支持，忽略即可 */
  prompt: string;
};

export type SttSettings = {
  enabled: boolean;
  provider: SttProviderKind;
  /** 桌面本地模型 id（由宿主模型目录解释；远程网页端不使用） */
  localModelId: string;
  /**
   * 本地模型下载镜像前缀（桌面宿主使用）。空串 = GitHub 官方源；
   * 非空 = 前缀 + 官方完整地址（ghproxy 类加速的标准用法，如
   * https://mirror.ghproxy.com）。
   */
  localDownloadMirror: string;
  remote: SttRemoteSettings;
  requestTimeoutMs: number;
};

/** 预置远程服务（事实源在 harness，设置页不硬编码端点） */
export type SttPreset = {
  kind: "openai" | "groq" | "siliconflow";
  label: string;
  /** 官方端点；设置页留空时由 harness 解析 */
  baseUrl: string;
  /** 默认模型 */
  model: string;
  /** 可选模型清单（设置页下拉用） */
  models: readonly string[];
  needsKey: boolean;
};

export type SttKeyStatus = {
  hasKey: boolean;
  /** "****" + 末四位；无 key 为空串 */
  masked: string;
};

export type SttDefaults = {
  requestTimeoutMs: number;
  localModelId: string;
};

export type SttTestResult = {
  ok: boolean;
  text: string;
  durationMs: number;
  errorText?: string;
};

/**
 * 桌面宿主本地开源模型（sherpa-onnx）。目录与安装器在 apps/electron/main/voice，
 * 这里只共享主进程 → 渲染层的 DTO 形状，设置页据此渲染可下载清单。
 */
export type SttLocalModelEngine =
  | {
      family: "qwen3";
      convFrontend: string;
      encoder: string;
      decoder: string;
      /** 目录（含 vocab.json / merges.txt） */
      tokenizer: string;
    }
  | { family: "sense_voice"; model: string; tokens: string }
  | { family: "whisper"; encoder: string; decoder: string; tokens: string }
  | { family: "dolphin"; model: string; tokens: string };

export type SttLocalModelSpec = {
  id: string;
  label: string;
  description: string;
  languages: readonly string[];
  downloadSizeBytes: number;
  sha256: string;
  archiveUrl: string;
  extractedDir: string;
  engine: SttLocalModelEngine;
  recommended?: boolean;
};

export type SttLocalModelInstallState =
  | { status: "not-installed" }
  | {
      status: "downloading";
      receivedBytes: number;
      totalBytes: number;
    }
  | { status: "verifying" }
  | { status: "extracting" }
  | { status: "installed"; path: string }
  | { status: "failed"; error: string };

export type SttLocalModelEntry = {
  spec: SttLocalModelSpec;
  state: SttLocalModelInstallState;
};

export type SttLocalProgressEvent = {
  modelId: string;
  state: SttLocalModelInstallState;
};
