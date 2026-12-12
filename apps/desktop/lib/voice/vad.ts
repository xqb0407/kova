/**
 * 语音活动切段（能量 VAD，16k 单声道）。
 *
 * 目标不是做通用 VAD，而是给离线识别器切出「一句一句」的短音频：
 * - 起说：能量越过自适应阈值 → 把 200ms 预卷一起带上（避免吞字头）
 * - 收句：连续静音 600ms 或到达最长 10s → 截掉尾部多余静音后输出
 * - 太短的噪声（<300ms）直接丢弃
 *
 * 阈值随环境噪声自适应：安静办公室和开着空调的房间都能工作；上限 0.008
 * 防止把「一直有底噪」的房间判成永不停顿。
 */
import { STT_SAMPLE_RATE } from "./wav";

const PRE_ROLL_MS = 200;
const MIN_SPEECH_MS = 300;
const SILENCE_HOLD_MS = 600;
/** 收句时保留的尾部静音，给识别器的声学上下文留一点 */
const TAIL_PAD_MS = 120;
const MAX_SEGMENT_MS = 10_000;
/**
 * 起说需要持续有声这么久才确认：单次敲键盘/咳嗽这类瞬时噪声在这里被拦下，
 * 根本不会送识别器（「嗯 嗯」幻觉的主要来源就是这种噪声段）。
 */
const SUSTAINED_SPEECH_MS = 150;

const msToFrames = (ms: number) => Math.round((ms / 1000) * STT_SAMPLE_RATE);

function rms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

function concat(parts: Float32Array[]): Float32Array {
  const total = parts.reduce((n, part) => n + part.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export type VadPushResult = {
  /** 本句刚刚结束（已裁好，可直接送识别） */
  ended?: Float32Array;
  /** 本句刚刚开始（用于 UI 电平/状态） */
  started?: boolean;
};

export class SpeechSegmenter {
  private noiseFloor = 0.0015;
  private active = false;
  private parts: Float32Array[] = [];
  private segmentFrames = 0;
  /** 最后一个「有声」帧之后的静音帧数 */
  private silenceFrames = 0;
  /** 有声段跨越的帧数（不含预卷/尾部静音），用于最短时长判断 */
  private speechFrames = 0;
  private preRoll: Float32Array[] = [];
  private preRollFrames = 0;
  /** 起说确认前的响块缓冲（不足 SUSTAINED_SPEECH_MS 时不判为说话） */
  private pending: Float32Array[] = [];
  private pendingFrames = 0;

  /** 当前句的音频快照（无活动句返回空） */
  current(): Float32Array {
    return this.active ? concat(this.parts) : new Float32Array(0);
  }

  isActive(): boolean {
    return this.active;
  }

  /** 当前句时长（秒），partial 节流/最短判断用 */
  currentSeconds(): number {
    return this.segmentFrames / STT_SAMPLE_RATE;
  }

  push(samples: Float32Array, sampleRate = STT_SAMPLE_RATE): VadPushResult {
    if (sampleRate !== STT_SAMPLE_RATE) {
      throw new Error("SpeechSegmenter expects 16k audio");
    }
    if (samples.length === 0) return {};

    const level = rms(samples);
    const threshold = Math.max(0.012, this.noiseFloor * 3.5);

    if (!this.active) {
      // 只在高能量时更新噪声地板：说话期间不把语音当底噪
      if (level < threshold) {
        this.noiseFloor = this.noiseFloor * 0.92 + level * 0.08;
      }

      if (level <= threshold) {
        // 静音：把凑「持续有声」的响块挪回预卷，保持上下文不丢
        if (this.pending.length > 0) {
          for (const chunk of this.pending) this.pushPreRoll(chunk);
          this.pending = [];
          this.pendingFrames = 0;
        }
        this.pushPreRoll(samples);
        return {};
      }

      // 响块先攒着，攒满 SUSTAINED_SPEECH_MS 才确认起说——瞬时噪声过不了这一关
      this.pending.push(samples);
      this.pendingFrames += samples.length;
      if (this.pendingFrames < msToFrames(SUSTAINED_SPEECH_MS)) return {};

      this.active = true;
      this.parts = [];
      this.segmentFrames = 0;
      this.speechFrames = this.pendingFrames;
      this.silenceFrames = 0;
      // 预卷带上，但不计入 speechFrames（避免把静音算成说话时长）
      const pre = concat(this.preRoll);
      if (pre.length > 0) {
        this.parts.push(pre);
        this.segmentFrames += pre.length;
      }
      for (const chunk of this.pending) {
        this.parts.push(chunk);
        this.segmentFrames += chunk.length;
      }
      this.preRoll = [];
      this.preRollFrames = 0;
      this.pending = [];
      this.pendingFrames = 0;
      return { started: true };
    }

    this.parts.push(samples);
    this.segmentFrames += samples.length;
    if (level > threshold) {
      this.silenceFrames = 0;
      this.speechFrames += samples.length;
    } else {
      this.silenceFrames += samples.length;
    }

    const silenceMs = (this.silenceFrames / STT_SAMPLE_RATE) * 1000;
    const durationMs = (this.segmentFrames / STT_SAMPLE_RATE) * 1000;
    const hasSpeech = this.speechFrames >= msToFrames(MIN_SPEECH_MS);
    if (
      (hasSpeech && silenceMs >= SILENCE_HOLD_MS) ||
      durationMs >= MAX_SEGMENT_MS
    ) {
      const ended = this.finalize(hasSpeech);
      return ended ? { ended } : {};
    }
    return {};
  }

  /** 停止录音时冲刷：有有效语音就返回最后一段 */
  flush(): Float32Array | null {
    if (!this.active) return null;
    const hasSpeech = this.speechFrames >= msToFrames(MIN_SPEECH_MS);
    return this.finalize(hasSpeech);
  }

  reset(): void {
    this.active = false;
    this.parts = [];
    this.segmentFrames = 0;
    this.silenceFrames = 0;
    this.speechFrames = 0;
    this.preRoll = [];
    this.preRollFrames = 0;
    this.pending = [];
    this.pendingFrames = 0;
  }

  private finalize(valid: boolean): Float32Array | null {
    const all = concat(this.parts);
    // 收句时截掉尾部静音与最大长度之外的音频，只留 TAIL_PAD_MS
    const tailTrim = Math.max(
      0,
      this.silenceFrames - msToFrames(TAIL_PAD_MS),
    );
    const keep = Math.max(0, all.length - tailTrim);
    const capped = keep > msToFrames(MAX_SEGMENT_MS)
      ? all.slice(0, msToFrames(MAX_SEGMENT_MS))
      : all.slice(0, keep);
    this.active = false;
    this.parts = [];
    this.segmentFrames = 0;
    this.silenceFrames = 0;
    this.speechFrames = 0;
    return valid && capped.length > 0 ? capped : null;
  }

  private pushPreRoll(samples: Float32Array): void {
    this.preRoll.push(samples);
    this.preRollFrames += samples.length;
    const max = msToFrames(PRE_ROLL_MS);
    while (this.preRollFrames > max && this.preRoll.length > 1) {
      const dropped = this.preRoll.shift();
      this.preRollFrames -= dropped?.length ?? 0;
    }
  }
}
