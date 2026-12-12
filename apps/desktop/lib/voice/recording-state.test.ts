import { afterEach, describe, expect, test } from "bun:test";
import {
  beginVoiceRecording,
  endVoiceRecording,
  getVoiceRecordingSnapshot,
  pushVoiceLevel,
  tickVoiceRecording,
} from "./recording-state";

const snapshot = () => getVoiceRecordingSnapshot();

afterEach(() => endVoiceRecording());

describe("录音波形状态", () => {
  test("begin 后进入 active，窗口与计数归零", () => {
    beginVoiceRecording();
    const s = snapshot();
    expect(s.active).toBe(true);
    expect(s.levels.length).toBe(32);
    expect(s.levels.every((level) => level === 0)).toBe(true);
    expect(s.seq).toBe(0);
    expect(s.elapsedMs).toBe(0);
  });

  test("push 推进 seq、窗口滑动、电平夹取 0..1", () => {
    beginVoiceRecording();
    for (const level of [0.1, 0.5, 0.9, 5, -3]) pushVoiceLevel(level);
    const s = snapshot();
    expect(s.seq).toBe(5);
    expect(s.levels.length).toBe(32);
    // 最新电平在右端：0.5 平滑后仍在 0..1
    const last = s.levels[s.levels.length - 1];
    expect(last).toBeGreaterThan(0);
    expect(last).toBeLessThanOrEqual(1);
  });

  test("电平平滑有惯性：单帧尖峰不会顶满", () => {
    beginVoiceRecording();
    pushVoiceLevel(1);
    const s = snapshot();
    const last = s.levels[s.levels.length - 1];
    // 攻击系数 0.75：单帧 1 的尖峰平滑后 < 1
    expect(last).toBeGreaterThan(0.5);
    expect(last).toBeLessThan(1);
  });

  test("tick 只在跨刻度时推进 elapsed", () => {
    beginVoiceRecording();
    // 刚 begin：elapsed 0；立即 tick 不产生时间（真实时钟未跨 250ms）
    tickVoiceRecording();
    expect(snapshot().elapsedMs).toBe(0);
  });

  test("end 后复位：残留 push 被忽略", () => {
    beginVoiceRecording();
    pushVoiceLevel(0.8);
    endVoiceRecording();
    const s = snapshot();
    expect(s.active).toBe(false);
    expect(s.seq).toBe(0);
    // 停止后迟到的采集块不复活录音态
    pushVoiceLevel(0.8);
    expect(snapshot().active).toBe(false);
    expect(snapshot().seq).toBe(0);
  });
});
