/**
 * 测试用 stdout NDJSON 捕获。
 *
 * protocol 的 thread_snapshot/get_history 会为大数组分块写入 stdout（减少大会话
 * 峰值内存），因此测试不能假设一次 write 就是一整帧。这里按换行重组完整行，
 * 让 `last()` 等断言仍能拿到完整 JSON 帧。
 */
export type NdjsonCapture = ((chunk: unknown) => boolean) & {
  /** 清掉上一个测试留下的半帧，避免跨用例拼出伪帧 */
  reset: () => void;
};

export function captureNdjsonStdout(lines: string[]): NdjsonCapture {
  let buffer = "";
  const capture = (chunk: unknown): boolean => {
    buffer += String(chunk);
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim().length > 0) lines.push(line);
    }
    return true;
  };
  capture.reset = () => {
    // 只清半帧；protocol.test 有跨用例读取累计帧的断言，不能清 lines。
    buffer = "";
  };
  return capture;
}
