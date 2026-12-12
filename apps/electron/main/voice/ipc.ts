/**
 * 本地语音命令（渲染层 invoke）：
 *   voice_local_status             → { models: [{spec,state}] }
 *   voice_local_download          { modelId } → { started }
 *   voice_local_cancel_download   { modelId } → { cancelled }
 *   voice_local_delete            { modelId } → { deleted }
 *   voice_local_transcribe       { modelId, samples: Float32Array } → { text }
 *
 * 下载是两段式：命令立即返回，进度经 kova-event `voice-local-progress` 广播。
 * 模型与推理都在主进程：sherpa-onnx-node 的 async API 不阻塞事件循环。
 */
import type { CmdCtx } from "../ipc";
import { emitToWindows } from "../ipc";
import {
  cancelSttModelDownload,
  deleteSttModel,
  ensureSttModel,
  getSttModelSpec,
  listSttModels,
  type SttModelInstallState,
} from "./models";
import { transcribeLocal, unloadLocalModel, getLoadedLocalModelId } from "./recognizer";

type RegisterFn = (name: string, fn: (args: Record<string, any>, ctx: CmdCtx) => unknown) => void;

/** 进度事件节流：878MB 下载每 chunk 都发会把 IPC 打满 */
const PROGRESS_EMIT_MS = 250;
const lastEmitAt = new Map<string, number>();

function broadcastProgress(
  modelId: string,
  state: SttModelInstallState,
  force = false,
): void {
  const now = Date.now();
  const last = lastEmitAt.get(modelId) ?? 0;
  if (!force && now - last < PROGRESS_EMIT_MS) return;
  lastEmitAt.set(modelId, now);
  emitToWindows("voice-local-progress", { modelId, state });
}

/** 下载走 Chromium 网络栈（net.fetch），尊重系统/设置页代理 */
function netFetch(url: string, init: RequestInit): Promise<Response> {
  // 惰性取 electron：主进程单测（bun）加载本模块时没有 Electron 运行时
  const electron = require("electron") as typeof import("electron");
  return electron.net.fetch(url, init) as Promise<Response>;
}

/** 模型 id 白名单：只接受目录里登记的条目，避免任意字符串进文件路径 */
function readModelId(args: Record<string, unknown>): string {
  const id = typeof args.modelId === "string" ? args.modelId.trim() : "";
  if (!id) throw new Error("modelId is required");
  // getSttModelSpec 会抛 unknown speech model
  getSttModelSpec(id);
  return id;
}

/** 渲染层传裸 PCM16 base64（16k 单声道）；主进程还原 Float32 给 sherpa。
 *  不直接收 TypedArray：桌面桥的 serializeArgs 会把 TypedArray 展开成普通对象。 */
function readSamples(args: Record<string, unknown>): Float32Array {
  const base64 = typeof args.pcm16 === "string" ? args.pcm16 : "";
  if (!base64) throw new Error("pcm16 is required");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 4) throw new Error("pcm16 is empty");
  if (bytes.length > 16_000 * 2 * 60) throw new Error("audio chunk too long");
  const frames = Math.floor(bytes.length / 2);
  const int16 = new Int16Array(bytes.buffer, bytes.byteOffset, frames);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) out[i] = int16[i] / 32768;
  return out;
}

export function setupVoiceCommands(register: RegisterFn): void {
  register("voice_local_status", () => {
    return { models: listSttModels() };
  });

  register("voice_local_download", (args) => {
    const modelId = readModelId(args);
    // 镜像前缀由设置页随调用传入（存 harness kv，跨端同步）；非法值在
    // resolveArchiveUrl 里回落官方源
    const mirror =
      typeof args.mirror === "string" ? args.mirror.trim() : undefined;
    // 两段式：后台跑下载，命令立即返回；失败经 progress 事件的 failed 态呈现
    void ensureSttModel(modelId, {
      netFetch,
      mirror,
      onProgress: (state) =>
        broadcastProgress(modelId, state, state.status !== "downloading"),
    })
      .then(() => {
        // 装好后其它模型已被裁掉：旧模型若驻留内存先卸载，再把全量状态推给 UI
        const loadedId = getLoadedLocalModelId();
        if (loadedId && loadedId !== modelId) unloadLocalModel();
        for (const entry of listSttModels()) {
          broadcastProgress(entry.spec.id, entry.state, true);
        }
      })
      .catch(() => {
        // 失败态已由 ensureSttModel 记入 failures；这里只保证不产生未处理拒绝
        const current = listSttModels().find((item) => item.spec.id === modelId);
        if (current) broadcastProgress(modelId, current.state, true);
      });
    return { started: true };
  });

  register("voice_local_cancel_download", (args) => {
    const modelId = readModelId(args);
    const cancelled = cancelSttModelDownload(modelId);
    if (cancelled) {
      broadcastProgress(modelId, { status: "not-installed" }, true);
    }
    return { cancelled };
  });

  register("voice_local_delete", async (args) => {
    const modelId = readModelId(args);
    await deleteSttModel(modelId);
    unloadLocalModel(modelId);
    broadcastProgress(modelId, { status: "not-installed" }, true);
    return { deleted: true };
  });

  register("voice_local_transcribe", async (args) => {
    const modelId = readModelId(args);
    const samples = readSamples(args);
    const text = await transcribeLocal(modelId, samples);
    return { text };
  });
}

/** 退出/重置时清掉节流表（模型下载进程随 app 退出自然结束） */
export function resetVoiceProgressState(): void {
  lastEmitAt.clear();
}
