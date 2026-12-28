/**
 * sidecar stdout 的统一写入协调器（协议帧 / host_query RPC / 大帧流式输出）。
 *
 * 大帧逐条写 stdout 且可能在背压时 await drain；期间任何绕过本模块直接
 * `process.stdout.write()` 的写入都会插进大帧中间，产生非法 NDJSON（典型报错
 * `Expected ',' or ']' after array element`）。所有写 stdout 的模块都必须
 * 经过这里：
 * - 普通帧调用 `writeStdoutLine()`（或 `writeStdoutPayload()`）；
 * - 超大数组帧用 `streamStdoutFrame()` 串行写并在背压时等待 drain；
 * - 大帧期间到达的小帧先排队，大帧结束后按序补写。
 */
type StdoutLike = typeof process.stdout;

let deferredStdoutFrames: string[] | null = null;
let streamedFrameChain: Promise<void> = Promise.resolve();

export function writeStdoutPayload(payload: string): void {
  const stdout = process.stdout;
  if (stdout.destroyed || stdout.writableEnded) return;
  if (deferredStdoutFrames !== null) {
    deferredStdoutFrames.push(payload);
    return;
  }
  try {
    stdout.write(payload);
  } catch {
    /* 管道已断：迟到帧丢弃 */
  }
}

/** 序列化一行 NDJSON 并写入 stdout（自动与大帧写入协调，不会穿插） */
export function writeStdoutLine(line: unknown): void {
  const stdout = process.stdout;
  if (stdout.destroyed || stdout.writableEnded) return;
  let payload: string;
  try {
    payload = JSON.stringify(line) + "\n";
  } catch {
    return;
  }
  writeStdoutPayload(payload);
}

function waitForDrain(stdout: StdoutLike, state: { broken: boolean }): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      stdout.off("drain", onDrain);
      stdout.off("close", onClose);
      stdout.off("error", onError);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onDrain = () => finish();
    const onClose = () => {
      state.broken = true;
      finish();
    };
    const onError = () => {
      state.broken = true;
      finish();
    };
    stdout.once("drain", onDrain);
    stdout.once("close", onClose);
    stdout.once("error", onError);
  });
}

/**
 * 流式写一个大帧：回调拿到 write(chunk) 与 broken()，write 返回 null 表示同步
 * 写完，返回 Promise 表示当前处于背压、需要 await 直到 drain/close/error。
 */
export function streamStdoutFrame(
  build: (
    write: (chunk: string) => Promise<void> | null,
    broken: () => boolean,
  ) => Promise<void>,
): Promise<void> {
  const run = streamedFrameChain.then(async () => {
    const stdout = process.stdout;
    if (stdout.destroyed || stdout.writableEnded) return;
    const state = { broken: false };
    deferredStdoutFrames = [];
    const write = (chunk: string): Promise<void> | null => {
      if (state.broken) return null;
      if (stdout.destroyed || stdout.writableEnded) {
        state.broken = true;
        return null;
      }
      try {
        const result = stdout.write(chunk);
        if (result !== false) return null;
      } catch {
        state.broken = true;
        return null;
      }
      return waitForDrain(stdout, state);
    };
    try {
      await build(write, () => state.broken);
    } finally {
      const queued = deferredStdoutFrames;
      deferredStdoutFrames = null;
      if (!state.broken && queued) {
        for (const payload of queued) {
          if (stdout.destroyed || stdout.writableEnded) break;
          try {
            stdout.write(payload);
          } catch {
            break;
          }
        }
      }
    }
  });
  streamedFrameChain = run.catch(() => {});
  return run;
}
