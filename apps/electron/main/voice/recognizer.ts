/**
 * 本地语音识别：sherpa-onnx-node（N-API）在 Electron 主进程内推理。
 *
 * 用 `OfflineRecognizer.createAsync` / `decodeAsync`：C++ 侧在工作线程池里跑
 * 模型加载与解码，主进程事件循环不被长任务阻塞（N-API 回调回到 JS 线程）。
 * 同一时间只保留一个已加载模型（用户换模型时旧引用丢弃），避免常驻多份内存。
 */
import { join } from "node:path";
import { cpus } from "node:os";
import { assertSttModelReady, getSttModelSpec } from "./models";

type SherpaRecognizer = import("sherpa-onnx-node").OfflineRecognizer;

const SAMPLE_RATE = 16_000;

let loaded: { modelId: string; recognizer: SherpaRecognizer } | null = null;

/** 按模型引擎构造 sherpa 配置（路径全部绝对路径，避开原生层相对路径问题） */
function buildConfig(modelId: string): unknown {
  const spec = getSttModelSpec(modelId);
  const dir = assertSttModelReady(modelId);
  const engine = spec.engine;
  const threads = Math.max(2, Math.min(4, cpus().length || 2));

  const base = {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      numThreads: threads,
      provider: "cpu" as const,
      debug: 0,
    },
  };

  switch (engine.family) {
    case "qwen3":
      return {
        ...base,
        modelConfig: {
          ...base.modelConfig,
          qwen3Asr: {
            convFrontend: join(dir, engine.convFrontend),
            encoder: join(dir, engine.encoder),
            decoder: join(dir, engine.decoder),
            tokenizer: join(dir, engine.tokenizer),
            hotwords: "",
          },
          tokens: "",
        },
      };
    case "sense_voice":
      return {
        ...base,
        modelConfig: {
          ...base.modelConfig,
          senseVoice: {
            model: join(dir, engine.model),
            useInverseTextNormalization: 1,
          },
          tokens: join(dir, engine.tokens),
        },
      };
    case "dolphin":
      return {
        ...base,
        modelConfig: {
          ...base.modelConfig,
          dolphin: { model: join(dir, engine.model) },
          tokens: join(dir, engine.tokens),
        },
      };
    case "whisper":
      return {
        ...base,
        modelConfig: {
          ...base.modelConfig,
          whisper: {
            encoder: join(dir, engine.encoder),
            decoder: join(dir, engine.decoder),
          },
          tokens: join(dir, engine.tokens),
        },
      };
  }
}

/** 打包版从 Resources/native 加载（bun workspace 符号链接不进 asar）；开发版走常规解析 */
function loadSherpaModule(): typeof import("sherpa-onnx-node") {
  try {
    const electron = require("electron") as typeof import("electron");
    if (electron.app?.isPackaged) {
      const mod = require(join(
        process.resourcesPath,
        "native",
        "node_modules",
        "sherpa-onnx-node",
      ));
      return mod as typeof import("sherpa-onnx-node");
    }
  } catch {
    // 落到开发路径；真缺模块时 require 会给出明确原因
  }
  return require("sherpa-onnx-node") as typeof import("sherpa-onnx-node");
}

async function getRecognizer(modelId: string): Promise<SherpaRecognizer> {
  if (loaded?.modelId === modelId) return loaded.recognizer;
  const sherpa = loadSherpaModule();
  const config = buildConfig(modelId);
  // 加载期间旧模型引用暂留（峰值内存短暂翻倍）：新模型加载失败时回滚引用，
  // 用户仍能用旧模型转写；成功后旧引用自然被替换、交给 GC。
  const previous = loaded;
  try {
    const recognizer = await sherpa.OfflineRecognizer.createAsync(config);
    loaded = { modelId, recognizer };
    return recognizer;
  } catch (error) {
    loaded = previous;
    throw error;
  }
}

/** 把一段 16k 单声道 Float32 音频转成文本（空音频返回空串）。 */
export async function transcribeLocal(
  modelId: string,
  samples: Float32Array,
): Promise<string> {
  if (!(samples instanceof Float32Array)) {
    throw new Error("audio samples must be Float32Array");
  }
  if (samples.length === 0) return "";
  const recognizer = await getRecognizer(modelId);
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
  const result = await recognizer.decodeAsync(stream);
  return (result.text ?? "").trim();
}

/** 设置页「清除模型」后调用：释放当前已加载的模型，下次使用重新加载 */
export function unloadLocalModel(modelId?: string): void {
  if (modelId && loaded?.modelId !== modelId) return;
  loaded = null;
}

/** 当前驻留在内存里的模型 id（换模型/裁剪旧模型后据此决定是否卸载） */
export function getLoadedLocalModelId(): string | null {
  return loaded?.modelId ?? null;
}
