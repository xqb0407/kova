/**
 * 非 git 工作区轮文件增量采集（protocol/turn-files-capture.ts）集成：
 * 基线扫描 → 写盘 → 轮末差集 → data-turnFiles 旁路帧；git 工作区跳过。
 * 用 setFrameSink 捕获协议帧，不依赖真实 sidecar stdout。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginTurnFileBaseline,
  clearTurnFileBaseline,
  finishTurnFiles,
} from "../src/protocol/turn-files-capture";
import { setActiveReqId, setFrameSink } from "../src/protocol/stream";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let currentDir: string | null = null;

function tempWorkspace(): string {
  currentDir = mkdtempSync(join(tmpdir(), "kova-turn-capture-"));
  return currentDir;
}

afterEach(() => {
  setFrameSink(null);
  setActiveReqId("t-files", null);
  clearTurnFileBaseline("s-files");
  if (currentDir) rmSync(currentDir, { recursive: true, force: true });
  currentDir = null;
});

describe("turn-files-capture", () => {
  test("非 git：轮末差集上报新增文件（同轮删除的中间文件不报），带 anchorSeq", async () => {
    const dir = tempWorkspace();
    const frames: unknown[] = [];
    setFrameSink((frame) => frames.push(frame));
    setActiveReqId("t-files", "req-files");

    beginTurnFileBaseline({ sessionId: "s-files", turnId: "req-files", cwd: dir });
    await wait(50); // 等基线扫描落定，避免把随后写入算进基线
    mkdirSync(join(dir, "out"), { recursive: true });
    writeFileSync(join(dir, "out", "report.pdf"), "%PDF-1.4");
    writeFileSync(join(dir, "tmp-draft.pdf"), "draft");
    rmSync(join(dir, "tmp-draft.pdf"));
    await finishTurnFiles({
      threadId: "t-files",
      sessionId: "s-files",
      turnId: "req-files",
      anchorSeq: 12,
    });

    const frame = frames.find(
      (f) => (f as { chunk?: { type?: string } }).chunk?.type === "data-turnFiles",
    ) as
      | {
          id: string;
          sessionId?: string;
          chunk: { type: string; data: { turnId: string; anchorSeq?: number; paths: string[] } };
        }
      | undefined;
    expect(frame).toBeDefined();
    expect(frame?.id).toBe("req-files");
    expect(frame?.sessionId).toBe("s-files");
    expect(frame?.chunk.data).toEqual({
      turnId: "req-files",
      anchorSeq: 12,
      paths: ["out/report.pdf"],
    });
  });

  test("git 工作区跳过（交给检查点影子快照 diff）", async () => {
    const dir = tempWorkspace();
    writeFileSync(join(dir, ".git"), "gitdir: /somewhere");
    const frames: unknown[] = [];
    setFrameSink((frame) => frames.push(frame));
    setActiveReqId("t-files", "req-git");
    beginTurnFileBaseline({ sessionId: "s-files", turnId: "req-git", cwd: dir });
    await wait(50);
    writeFileSync(join(dir, "report.pdf"), "%PDF");
    await finishTurnFiles({
      threadId: "t-files",
      sessionId: "s-files",
      turnId: "req-git",
      anchorSeq: 3,
    });
    expect(frames).toHaveLength(0);
  });
});
