import { describe, expect, test } from "bun:test";
import { SpeechSegmenter } from "./vad";

const RATE = 16_000;
const CHUNK_MS = 64;

function tone(ms: number, amplitude: number): Float32Array {
  const frames = Math.round((ms / 1000) * RATE);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    out[i] = Math.sin((2 * Math.PI * 220 * i) / RATE) * amplitude;
  }
  return out;
}

function silence(ms: number, amplitude = 0.0002): Float32Array {
  return new Float32Array(Math.round((ms / 1000) * RATE)).fill(amplitude);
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

/** 按 64ms 块喂入，返回收集到的事件与结束片段 */
function feed(segmenter: SpeechSegmenter, audio: Float32Array) {
  const chunk = Math.round((CHUNK_MS / 1000) * RATE);
  const ended: Float32Array[] = [];
  let started = 0;
  for (let offset = 0; offset < audio.length; offset += chunk) {
    const part = audio.subarray(offset, Math.min(offset + chunk, audio.length));
    const result = segmenter.push(part);
    if (result.started) started += 1;
    if (result.ended) ended.push(result.ended);
  }
  return { ended, started };
}

describe("能量 VAD 切句", () => {
  test("静音不产生片段", () => {
    const vad = new SpeechSegmenter();
    const { ended, started } = feed(vad, silence(1_000));
    expect(started).toBe(0);
    expect(ended).toHaveLength(0);
    expect(vad.flush()).toBeNull();
  });

  test("说话→停顿：起说一次，静音 600ms 后收句", () => {
    const vad = new SpeechSegmenter();
    const { ended, started } = feed(
      vad,
      // 底噪 + 说话 1.2s + 停顿 700ms
      concat([silence(300), tone(1_200, 0.2), silence(700)]),
    );
    expect(started).toBe(1);
    expect(ended).toHaveLength(1);
    // 片段长度约 1.2s + 预卷/尾部余量，落在 1.1–1.6s
    const seconds = ended[0].length / RATE;
    expect(seconds).toBeGreaterThan(1.1);
    expect(seconds).toBeLessThan(1.7);
  });

  test("最长 10s 强制切段（不说停顿）", () => {
    const vad = new SpeechSegmenter();
    const { ended } = feed(vad, tone(10_500, 0.2));
    expect(ended.length).toBeGreaterThanOrEqual(1);
    expect(ended[0].length / RATE).toBeLessThanOrEqual(10.01);
  });

  test("瞬时噪声（<150ms 持续）不触发起说、不产生片段", () => {
    const vad = new SpeechSegmenter();
    // 两块响块（128ms）不足持续阈值，随后静音——敲键盘/咳嗽类噪声要被拦下
    const { ended, started } = feed(
      vad,
      concat([tone(128, 0.25), silence(1_000)]),
    );
    expect(started).toBe(0);
    expect(ended).toHaveLength(0);
    expect(vad.flush()).toBeNull();
  });

  test("起说需要持续有声 ≥150ms，之后正常收句", () => {
    const vad = new SpeechSegmenter();
    const { ended, started } = feed(
      vad,
      concat([tone(400, 0.2), silence(800)]),
    );
    expect(started).toBe(1);
    expect(ended).toHaveLength(1);
    expect(ended[0].length / RATE).toBeGreaterThan(0.3);
  });

  test("停止时冲刷当前句；过短噪声丢弃", () => {
    const vad = new SpeechSegmenter();
    feed(vad, tone(800, 0.2));
    const flushed = vad.flush();
    expect(flushed).not.toBeNull();
    expect(flushed!.length / RATE).toBeGreaterThan(0.5);

    const noise = new SpeechSegmenter();
    feed(noise, tone(120, 0.2));
    expect(noise.flush()).toBeNull();
  });
});
