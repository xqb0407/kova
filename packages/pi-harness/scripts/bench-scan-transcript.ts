/**
 * 长会话扫描基线：生成合成转录，测 scanTranscript 冷扫与追加后的耗时。
 *
 * 用法：bun packages/pi-harness/scripts/bench-scan-transcript.ts [轮数]
 * 默认 200 轮。脚本只写临时目录，不碰真实会话。
 */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initHostMode } from "../src/storage/storage";
import { scanTranscript, invalidateTranscriptScanCache } from "../src/sessions/transcript";

const turns = Math.max(1, Number(process.argv[2] ?? 200));
const dir = mkdtempSync(join(tmpdir(), "kova-bench-scan-"));
const sessionId = "bench";
const file = join(dir, `${sessionId}.jsonl`);

initHostMode(dir);

const now = Date.now();
const lines: string[] = [
  JSON.stringify({ type: "header", schema: 1, id: sessionId, cwd: dir }),
];
// 每轮 user + assistant；assistant 保留一段可测量的正文，逼近真实长回答。
const body = "benchmark body ".repeat(160);
for (let i = 0; i < turns; i += 1) {
  const base = i * 2 + 1;
  lines.push(
    JSON.stringify({
      type: "message",
      seq: base,
      ui: null,
      agent: {
        role: "user",
        content: [{ type: "text", text: `question ${i}` }],
        timestamp: now + i,
      },
    }),
    JSON.stringify({
      type: "message",
      seq: base + 1,
      ui: null,
      agent: {
        role: "assistant",
        content: [{ type: "text", text: `${body} #${i}` }],
        timestamp: now + i,
      },
    }),
  );
}

function time(label: string, fn: () => void): number {
  const t0 = performance.now();
  fn();
  const ms = performance.now() - t0;
  console.log(`${label}: ${ms.toFixed(1)}ms`);
  return ms;
}

try {
  writeFileSync(file, lines.join("\n") + "\n");
  invalidateTranscriptScanCache(sessionId);
  const cold = time(`cold scan (${turns} turns)`, () => {
    scanTranscript(sessionId);
  });
  const hit = time("cache hit", () => {
    scanTranscript(sessionId);
  });
  appendFileSync(
    file,
    JSON.stringify({
      type: "message",
      seq: turns * 2 + 1,
      ui: null,
      agent: {
        role: "user",
        content: [{ type: "text", text: "append probe" }],
        timestamp: Date.now(),
      },
    }) + "\n",
  );
  const appended = time("append + rescan", () => {
    scanTranscript(sessionId);
  });
  console.log(
    JSON.stringify({
      turns,
      bytes: lines.join("\n").length,
      cold,
      hit,
      appended,
      ratio: appended / Math.max(cold, 0.01),
    }),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
