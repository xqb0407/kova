/**
 * 流式重复循环检测器（纯内存，按模型请求创建）：
 *
 * 单路输出（正文 / 思考 / 工具参数）累计满 4000 字符后，每新增 256 字符用
 * deflate 压缩最近 4000 字符的 UTF-8 字节；压缩比 < 0.08 判为陷入重复循环
 * （正常中文/英文/表格约 0.15～0.5，逐字循环约 0.01）。
 *
 * 判定本身不中止/不重发：stream.ts 检测到后调用 agent.abort() 丢弃本次 partial，
 * 再由 prompt-pipeline 通过原上下文 `agent.continue()` 重发（最多 2 次）。
 */
import { deflateRawSync } from "node:zlib";

export const REPETITION_WINDOW_CHARS = 4000;
export const REPETITION_CHECK_INTERVAL_CHARS = 256;
export const REPETITION_COMPRESSION_RATIO = 0.08;
export const REPETITION_LOOP_MAX_RESENDS = 2;

export type RepetitionPath = "text" | "thinking" | `tool:${number}`;

export type RepetitionLoopHit = {
  path: string;
  /** 压缩后长度 / 原 UTF-8 字节长度 */
  ratio: number;
  /** 该路累计生成的字符数（不是窗口长度） */
  chars: number;
  /** 最近 80 字符样本（仅用于脱敏日志，不进模型上下文） */
  sample: string;
};

type ChannelState = {
  /** 最近不超过 REPETITION_WINDOW_CHARS 个字符的窗口 */
  buffer: string;
  /** 该路累计字符数 */
  totalChars: number;
  /** 距上次检查新增字符数 */
  sinceCheck: number;
};

export class RepetitionLoopDetector {
  private readonly channels = new Map<string, ChannelState>();

  /** 喂一段增量；命中重复循环返回描述，否则 null */
  feed(path: string, delta: string): RepetitionLoopHit | null {
    if (!delta) return null;
    let state = this.channels.get(path);
    if (!state) {
      state = { buffer: "", totalChars: 0, sinceCheck: 0 };
      this.channels.set(path, state);
    }
    state.buffer += delta;
    state.totalChars += delta.length;
    state.sinceCheck += delta.length;
    if (state.buffer.length > REPETITION_WINDOW_CHARS) {
      state.buffer = state.buffer.slice(-REPETITION_WINDOW_CHARS);
    }
    if (
      state.totalChars < REPETITION_WINDOW_CHARS ||
      state.sinceCheck < REPETITION_CHECK_INTERVAL_CHARS
    ) {
      return null;
    }
    state.sinceCheck = 0;
    const bytes = Buffer.from(state.buffer, "utf8");
    if (bytes.length === 0) return null;
    let compressedLength: number;
    try {
      compressedLength = deflateRawSync(bytes, { level: 6 }).length;
    } catch {
      return null;
    }
    const ratio = compressedLength / bytes.length;
    if (ratio >= REPETITION_COMPRESSION_RATIO) return null;
    return {
      path,
      ratio,
      chars: state.totalChars,
      sample: state.buffer.slice(-80),
    };
  }

  reset(): void {
    this.channels.clear();
  }
}

export function createRepetitionLoopDetector(): RepetitionLoopDetector {
  return new RepetitionLoopDetector();
}
