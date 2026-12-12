"use client";

/**
 * 语音输入 DictationAdapter：接上 assistant-ui 现有的麦克风按钮
 * （ComposerPrimitive.Dictate / StopDictation，线程能力 capabilities.dictation
 * 由 store.adapters.dictation 是否存在自动打开）。
 *
 * 流程：点击开始 → 16k 采集 → 能量 VAD 按句切分 → 每句（以及说话中的临时
 * 快照）送识别 → 结束时把最后一句转完 → final。
 *
 * 出字语义与 assistant-ui 的 DictationSessionController 对齐：
 * - `isFinal: false` 的 transcript 是**当前句**的临时文本（controller 会把它
 *   叠在已提交文本之后，替换上一版临时文本）；
 * - `isFinal: true` 的 transcript 是**这一句**的最终文本（controller 会把它
 *   追加到已提交文本）。
 * 因此这里绝不能发「整段累计全文」，否则会重复。
 *
 * 识别端：
 * - 本地模型（provider=local）：桌面宿主 IPC → sherpa-onnx（离线识别器）；
 * - 远程接口：harness `transcribe` → OpenAI 兼容 /audio/transcriptions。
 */
import type { DictationAdapter } from "@assistant-ui/react";
import { toast } from "@/components/ui/toast";
import { t } from "@/lib/i18n";
import { isDesktop } from "@/lib/desktop-env";
import {
  getSttSettings,
  transcribeStt,
} from "@/lib/settings/stt-config";
import {
  audioErrorMessage,
  startAudioCapture,
  type AudioCapture,
} from "./audio-capture";
import {
  localModelState,
  transcribeWithLocalModel,
} from "./local-engine";
import { SpeechSegmenter } from "./vad";
import { wavBase64 } from "./wav";
import { isMeaningfulTranscript } from "./transcript-filter";
import {
  beginVoiceRecording,
  endVoiceRecording,
  pushVoiceLevel,
  tickVoiceRecording,
} from "./recording-state";

type Emit = (result: DictationAdapter.Result) => void;

/** 依据识别端决定「说话中多久刷一次临时文本」：大模型慢，间隔就拉开 */
function partialIntervalMs(): number {
  const settings = getSttSettings();
  if (settings.provider !== "local") return 900;
  const model = settings.localModelId;
  if (model.includes("qwen3")) return 1_500;
  if (model.includes("whisper-turbo")) return 1_300;
  return 650;
}

function decodeAudio(settings: ReturnType<typeof getSttSettings>, samples: Float32Array): Promise<string> {
  if (settings.provider === "local") {
    return transcribeWithLocalModel(settings.localModelId, samples);
  }
  return transcribeStt({ audio: wavBase64(samples), mimeType: "audio/wav" });
}

class SttDictationSession implements DictationAdapter.Session {
  status: DictationAdapter.Status = { type: "starting" };

  private speechListeners = new Set<Emit>();
  private startListeners = new Set<() => void>();
  private endListeners = new Set<Emit>();

  private capture: AudioCapture | null = null;
  private segmenter = new SpeechSegmenter();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 波形条的计时刷新（独立于 partial 解码节拍） */
  private uiTimer: ReturnType<typeof setInterval> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private stopping = false;
  private cancelled = false;
  private failed = false;
  private partialInFlight = false;
  /** 本会话是否产出过可用的转写文本（停止时用于「没识别到语音」提示） */
  private heardText = false;
  /** 识别请求报过错：已经提示过错误，不再补「没识别到语音」 */
  private decodeError = false;

  private seq = 0;
  private activeSegmentId = 0;
  private lastFinalizedId = 0;

  constructor() {
    void this.start();
  }

  onSpeech(callback: Emit): () => void {
    this.speechListeners.add(callback);
    return () => this.speechListeners.delete(callback);
  }

  onSpeechStart(callback: () => void): () => void {
    this.startListeners.add(callback);
    return () => this.startListeners.delete(callback);
  }

  onSpeechEnd(callback: Emit): () => void {
    this.endListeners.add(callback);
    return () => this.endListeners.delete(callback);
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.teardown();
    this.status = { type: "ended", reason: "cancelled" };
    this.notifyEnd("");
  }

  async stop(): Promise<void> {
    if (this.stopping || this.cancelled) return;
    this.stopping = true;
    this.stopTimer();
    const flushed = this.segmenter.flush();
    if (flushed) this.activeSegmentId = ++this.seq;
    if (flushed) {
      const id = this.activeSegmentId;
      this.enqueueDecode(flushed, id, true);
    }
    this.teardown();
    try {
      await this.queue;
    } finally {
      if (!this.failed) {
        this.status = { type: "ended", reason: "stopped" };
        if (!this.heardText && !this.decodeError) {
          toast.warning({
            title: t("chat.composer.noSpeechTitle"),
            description: t("chat.composer.noSpeechDesc"),
          });
        }
      }
      this.notifyEnd("");
    }
  }

  private async start(): Promise<void> {
    // 先点亮波形：权限框/采集初始化期间也给用户「已按下」的反馈
    beginVoiceRecording();
    const settings = getSttSettings();
    if (!settings.enabled) {
      this.fail(t("chat.composer.voiceDisabledHint"));
      return;
    }

    if (settings.provider === "local") {
      if (!isDesktop()) {
        this.fail(t("chat.composer.voiceLocalWebHint"));
        return;
      }
      const state = localModelState(settings.localModelId);
      if (state.status !== "installed") {
        this.fail(
          state.status === "downloading"
            ? t("chat.composer.voiceModelDownloading")
            : t("chat.composer.voiceModelMissing"),
        );
        return;
      }
    }

    try {
      this.capture = await startAudioCapture({
        onSamples: (samples) => this.onSamples(samples),
        onLevel: (level) => pushVoiceLevel(level),
      });
    } catch (error) {
      this.fail(audioErrorMessage(error));
      return;
    }
    if (this.cancelled || this.stopping || this.status.type === "ended") {
      this.teardown();
      return;
    }

    this.status = { type: "running" };
    for (const listener of this.startListeners) listener();

    this.uiTimer = setInterval(() => tickVoiceRecording(), 250);
    const interval = partialIntervalMs();
    this.timer = setInterval(() => this.maybePartial(), interval);
  }

  private onSamples(samples: Float32Array): void {
    if (this.cancelled || this.stopping) return;
    const result = this.segmenter.push(samples);
    if (result.started) {
      this.activeSegmentId = ++this.seq;
      return;
    }
    if (result.ended) {
      const id = this.activeSegmentId;
      this.enqueueDecode(result.ended, id, true);
    }
  }

  /** 说话中定期把当前句的快照送识别，产出临时文本 */
  private maybePartial(): void {
    if (this.cancelled || this.stopping || this.partialInFlight) return;
    if (!this.segmenter.isActive()) return;
    if (this.segmenter.currentSeconds() < 0.35) return;
    const samples = this.segmenter.current();
    if (samples.length === 0) return;
    const id = this.activeSegmentId;
    this.partialInFlight = true;
    this.enqueueDecode(samples, id, false).finally(() => {
      this.partialInFlight = false;
    });
  }

  private enqueueDecode(
    samples: Float32Array,
    segmentId: number,
    isFinal: boolean,
  ): Promise<void> {
    const settings = getSttSettings();
    const task = this.queue.then(async () => {
      if (this.cancelled) return;
      if (!isFinal && segmentId <= this.lastFinalizedId) return;
      try {
        const text = await decodeAudio(settings, samples);
        if (!text || this.cancelled) return;
        // 静音/噪声的脑补（「嗯嗯」「谢谢观看」…）不写进输入框；
        // 最终片段也要标记已结算，避免该段的迟到 partial 再冒出来。
        if (!isMeaningfulTranscript(text)) {
          if (isFinal && segmentId > this.lastFinalizedId) {
            this.lastFinalizedId = segmentId;
          }
          return;
        }
        if (isFinal) {
          if (segmentId <= this.lastFinalizedId) return;
          this.lastFinalizedId = segmentId;
          this.emit({ transcript: text, isFinal: true });
          return;
        }
        if (segmentId <= this.lastFinalizedId) return;
        this.emit({ transcript: text, isFinal: false });
      } catch (error) {
        this.decodeError = true;
        // 临时片段失败静默（下一轮会再试）；最终片段失败提示一次
        if (isFinal && !this.stopping) {
          const message = error instanceof Error ? error.message : String(error);
          toast.error(
            t("chat.composer.transcribeFailed", { error: message.slice(0, 160) }),
          );
        }
      }
    });
    this.queue = task.catch(() => undefined);
    return this.queue;
  }

  private emit(result: DictationAdapter.Result): void {
    this.heardText = true;
    for (const listener of this.speechListeners) listener(result);
  }

  private notifyEnd(transcript: string): void {
    for (const listener of this.endListeners) listener({ transcript, isFinal: true });
  }

  private teardown(): void {
    this.stopTimer();
    if (this.uiTimer) {
      clearInterval(this.uiTimer);
      this.uiTimer = null;
    }
    endVoiceRecording();
    this.capture?.stop();
    this.capture = null;
    this.segmenter.reset();
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private fail(message: string): void {
    if (this.failed || this.cancelled) return;
    this.failed = true;
    endVoiceRecording();
    this.status = { type: "ended", reason: "error" };
    toast.error(message);
    this.notifyEnd("");
  }
}

/**
 * 挂进 usePiRuntime options.adapters 的 dictation 适配器。
 * 模块级稳定引用：store 的 useMemo 把 adapters 列为依赖，每次渲染新建对象
 * 会让 store/runtime 重建（与 pi-attachment-adapter 同一约束）。
 */
export const sttDictationAdapter: DictationAdapter = {
  // 录音期间锁输入框：回填文字与用户手输会互相覆盖（controller 的 rebase
  // 也只在锁定时行为可预期）
  disableInputDuringDictation: true,
  listen: () => new SttDictationSession(),
};
