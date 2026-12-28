/**
 * 低分配 JSONL 行遍历。
 *
 * 不要退回 `readFileSync(file, "utf8").split("\n")`：split 会先把整份文件切成
 * 行字符串数组，30MB 级转录每次打开会额外产生上百 MB 临时垃圾；Bun/JSC 回收
 * 不及时时，连续翻看几个长会话就能把 sidecar 常驻 RSS 推到 GB 级（实测 4 个
 * 长会话 ~1.2GB，强制 GC 后回落到几十 MB）。indexOf + slice 按需取出当前行，
 * 扫描完的行不再被数组引用，GC 压力小一个量级。
 */
import { readFileSync } from "node:fs";
import { scheduleTransientMemoryRelease } from "../transient-memory";

/** 超过这个体积的转录扫描完合并触发一次 GC：小文件（队列快照/短会话）不值当 */
const LARGE_FILE_GC_THRESHOLD = 1_000_000;

export function* jsonlLines(file: string): Generator<string> {
  const text = readFileSync(file, "utf8");
  const large = text.length >= LARGE_FILE_GC_THRESHOLD;
  try {
    let start = 0;
    while (start < text.length) {
      let end = text.indexOf("\n", start);
      if (end < 0) end = text.length;
      const line = text.slice(start, end).trim();
      if (line) yield line;
      start = end + 1;
    }
  } finally {
    // 覆盖所有走本遍历的整文件扫描入口（scanTranscript / readGoalState /
    // 队列回放 / inbox 交互行读取等），不只 thread_snapshot 一处。
    if (large) scheduleTransientMemoryRelease();
  }
}
