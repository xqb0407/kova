import { describe, expect, test } from "bun:test";
import {
  createRepetitionLoopDetector,
  REPETITION_CHECK_INTERVAL_CHARS,
  REPETITION_COMPRESSION_RATIO,
  REPETITION_WINDOW_CHARS,
} from "../../src/agent/repetition-loop";

const WORDS = [
  "system",
  "context",
  "window",
  "request",
  "provider",
  "stream",
  "buffer",
  "session",
  "memory",
  "tool",
  "result",
  "message",
  "project",
  "handler",
  "config",
  "client",
  "server",
  "module",
  "runtime",
  "state",
  "policy",
  "display",
  "layout",
  "render",
  "update",
  "source",
  "target",
  "value",
  "index",
  "record",
];

/** 确定性伪随机常规文本（词汇多样，接近真实回复/代码的压缩比） */
function normalText(length: number): string {
  let seed = 123_456_789;
  let out = "";
  while (out.length < length) {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    const word = WORDS[seed % WORDS.length]!;
    out += word + (seed % 11 === 0 ? ".\n" : " ");
  }
  return out.slice(0, length);
}

function feedInChunks(
  detector: ReturnType<typeof createRepetitionLoopDetector>,
  path: string,
  text: string,
  chunkSize: number,
) {
  const hits = [];
  for (let offset = 0; offset < text.length; offset += chunkSize) {
    const hit = detector.feed(path, text.slice(offset, offset + chunkSize));
    if (hit) hits.push(hit);
  }
  return hits;
}

describe("repetition-loop detector", () => {
  test("重复文本达到窗口 + 步长后触发（单块与分块一致）", () => {
    const repeated = "Go. Emit. Now. ".repeat(400);
    const single = createRepetitionLoopDetector();
    const hit = single.feed("text", repeated);
    expect(hit).not.toBeNull();
    expect(hit!.path).toBe("text");
    expect(hit!.ratio).toBeLessThan(REPETITION_COMPRESSION_RATIO);
    expect(hit!.chars).toBeGreaterThanOrEqual(REPETITION_WINDOW_CHARS);
    expect(hit!.sample.length).toBeLessThanOrEqual(80);

    const chunked = createRepetitionLoopDetector();
    const hits = feedInChunks(chunked, "text", repeated, 64);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]!.path).toBe("text");
  });

  test("常规多样文本不触发", () => {
    const text = normalText(9_000);
    const detector = createRepetitionLoopDetector();
    expect(feedInChunks(detector, "text", text, 128)).toHaveLength(0);
  });

  test("未达到 4000 字符前不检查；短重复不触发", () => {
    const detector = createRepetitionLoopDetector();
    const repeated = "Go. Emit. Now. ".repeat(10); // 160 chars
    expect(detector.feed("text", repeated)).toBeNull();
    // 累计未满 4000 的重复文本不触发（窗口门槛）
    const nearWindow = createRepetitionLoopDetector();
    expect(nearWindow.feed("text", "Go.".repeat(1_300))).toBeNull();
  });

  test("各输出路独立检测；reset 清空状态", () => {
    const detector = createRepetitionLoopDetector();
    expect(feedInChunks(detector, "thinking", normalText(4_500), 128)).toHaveLength(0);
    expect(
      detector.feed("text", "Go. Emit. Now. ".repeat(400))?.path,
    ).toBe("text");
    const tool = detector.feed("tool:1", "x".repeat(4_500));
    expect(tool?.path).toBe("tool:1");
    detector.reset();
    expect(
      createRepetitionLoopDetector().feed("text", "x".repeat(4_500)),
    ).not.toBeNull();
  });

  test("步长常量与阈值导出稳定（防意外改参）", () => {
    expect(REPETITION_WINDOW_CHARS).toBe(4000);
    expect(REPETITION_CHECK_INTERVAL_CHARS).toBe(256);
    expect(REPETITION_COMPRESSION_RATIO).toBe(0.08);
  });
});
