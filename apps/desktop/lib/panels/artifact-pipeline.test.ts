import { describe, expect, test } from "bun:test";
import type { ThreadMessage } from "@assistant-ui/react";
import {
  ARTIFACT_CANDIDATE_LIMIT,
  ARTIFACT_VISIBLE_LIMIT,
  checkpointFilesToCandidates,
  collectTurnArtifactCandidates,
  finalizeArtifactCandidates,
  mergeArtifactCandidates,
  openModeFor,
  type ArtifactCandidate,
} from "@/lib/panels/artifacts";
import type { FsStatEntry } from "@/lib/workspace/fs";

const CWD = "/workspace";
const TURN_START = 1_000_000;

function write(
  toolCallId: string,
  filePath: string,
  content: string,
  result: unknown = "ok",
) {
  return {
    type: "tool-call" as const,
    toolCallId,
    toolName: "write",
    args: { file_path: filePath, content },
    argsText: "",
    result,
  };
}

function edit(toolCallId: string, filePath: string, result: unknown = "ok") {
  return {
    type: "tool-call" as const,
    toolCallId,
    toolName: "edit",
    args: {
      file_path: filePath,
      old_string: "a",
      new_string: "b",
    },
    argsText: "",
    result,
  };
}

function task(toolCallId: string) {
  return {
    type: "tool-call" as const,
    toolCallId,
    toolName: "Task",
    args: { description: "写报告" },
    argsText: "",
    result: "done",
  };
}

function partsOf(
  parts: readonly unknown[],
): ThreadMessage["content"] {
  return parts as ThreadMessage["content"];
}

function stat(
  path: string,
  options: Partial<FsStatEntry> = {},
): FsStatEntry {
  return {
    path,
    exists: true,
    isFile: true,
    size: 100,
    mtimeMs: TURN_START,
    ...options,
  };
}

describe("collectTurnArtifactCandidates", () => {
  test("edit-only 的文件也进候选（deck/表格逐页续写的主路径）", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([edit("e1", "deck.deck.canvas.json")]),
      cwd: CWD,
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.source).toBe("edit");
    expect(candidates[0]?.absPath).toBe("/workspace/deck.deck.canvas.json");
  });

  test("只收交付物：源码/工程配置清单不进产物（源码改动走检查点卡）", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([
        write("w1", "src/app.tsx", "export {}"),
        write("w2", "package.json", "{}"),
        write("w3", "tsconfig.json", "{}"),
        write("w4", "Makefile", "all:"),
        write("w5", "index.html", "<html/>"),
        write("w6", "report.md", "# hi"),
      ]),
      cwd: CWD,
    });
    expect(candidates.map((c) => c.base).sort()).toEqual([
      "index.html",
      "report.md",
    ]);
  });

  test("write 后再 edit：同路径只留一个候选，write 的 toolCallId 保留，order 取最新", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([
        write("w1", "report.md", "# v1"),
        edit("e1", "report.md"),
      ]),
      cwd: CWD,
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.source).toBe("write");
    expect(candidates[0]?.toolCallId).toBe("w1");
    expect(candidates[0]?.order).toBe(1);
  });

  test("失败的 write/edit 不收录", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([
        write("w1", "failed.md", "x", "[exit code: 1]"),
        { ...edit("e1", "rejected.md"), isError: true },
      ]),
      cwd: CWD,
    });
    expect(candidates).toHaveLength(0);
  });

  test("子代理 write/edit 路径并入父轮候选", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([task("t1")]),
      cwd: CWD,
      subagentPaths: new Map([["t1", ["notes.md", "slides.pptx"]]]),
    });
    expect(candidates.map((c) => c.base).sort()).toEqual(["notes.md", "slides.pptx"]);
    expect(candidates.every((c) => c.source === "subagent")).toBe(true);
  });

  test("界外绝对路径不收（临时目录草稿）：实时打开/预览必报错，不给半残卡", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([
        write("w1", "/tmp/eprobe/host.html", "<html/>"),
        write("w2", "report.md", "# hi"),
      ]),
      cwd: CWD,
    });
    expect(candidates.map((c) => c.base)).toEqual(["report.md"]);
  });

  test("附加根（roots）内的绝对路径照常收录：多项目工作区交付物不误伤", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([
        write("w1", "/external/notes.md", "# hi"),
        write("w2", "/tmp/scratch.md", "x"),
      ]),
      cwd: CWD,
      roots: [CWD, "/external"],
    });
    expect(candidates.map((c) => c.base)).toEqual(["notes.md"]);
  });

  test("Windows 盘符路径大小写不同不误杀：D:/… 与 d:/… 是同一位置", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([write("w1", "d:/Work/Proj/Report.md", "# hi")]),
      cwd: "D:/work/proj",
    });
    expect(candidates.map((c) => c.base)).toEqual(["Report.md"]);
  });

  test("子代理界外绝对路径（teammate 独立 worktree）同样不收", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([task("t1")]),
      cwd: CWD,
      subagentPaths: new Map([["t1", ["report.md", "/other-wt/plan.md"]]]),
    });
    expect(candidates.map((c) => c.base)).toEqual(["report.md"]);
  });

  test("同路径多次 write：保留最后一次 write 的 toolCallId", () => {
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf([
        write("w1", "report.md", "# v1"),
        write("w2", "report.md", "# v2"),
      ]),
      cwd: CWD,
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.toolCallId).toBe("w2");
  });

  test("候选按最新优先排序并截断 15 个", () => {
    const writes = Array.from({ length: 20 }, (_, index) =>
      write(`w${index}`, `file-${index}.md`, "x"),
    );
    const candidates = collectTurnArtifactCandidates({
      parts: partsOf(writes),
      cwd: CWD,
    });
    expect(candidates).toHaveLength(ARTIFACT_CANDIDATE_LIMIT);
    expect(candidates[0]?.base).toBe("file-19.md");
  });
});

describe("mergeArtifactCandidates", () => {
  test("来源优先级 write > edit > subagent > checkpoint", () => {
    const base: Omit<ArtifactCandidate, "source" | "order"> = {
      path: "report.md",
      absPath: "/workspace/report.md",
      relPath: "report.md",
      base: "report.md",
      touched: true,
    };
    const merged = mergeArtifactCandidates([
      { ...base, source: "checkpoint", order: 10 },
      { ...base, source: "subagent", order: 8 },
      { ...base, source: "edit", order: 7 },
      { ...base, source: "write", order: 1, toolCallId: "w1" },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.source).toBe("write");
    expect(merged[0]?.toolCallId).toBe("w1");
    expect(merged[0]?.order).toBe(10);
  });
});

describe("checkpointFilesToCandidates", () => {
  test("收文档/办公/媒体，跳过删除、冲突和配置类扩展名", () => {
    const candidates = checkpointFilesToCandidates({
      cwd: CWD,
      turnStartMs: TURN_START,
      orderBase: 10,
      files: [
        { path: "reports/q3.pdf", status: "A" },
        { path: "slides/deck.pptx", status: "M" },
        { path: "chart.png", status: "?" },
        { path: "old.md", status: "D" },
        { path: "conflict.md", status: "U" },
        { path: "package.json", status: "M" },
        { path: "config.yaml", status: "M" },
      ],
    });
    expect(candidates.map((c) => c.base).sort()).toEqual([
      "chart.png",
      "deck.pptx",
      "q3.pdf",
    ]);
    expect(candidates.every((c) => c.source === "checkpoint")).toBe(true);
    expect(candidates.every((c) => c.touched)).toBe(true);
    expect(candidates.every((c) => c.turnStartMs === TURN_START)).toBe(true);
  });

  test("同路径有 write 候选时 checkpoint 让位（来源优先级最低）", () => {
    const sync = collectTurnArtifactCandidates({
      parts: partsOf([write("w1", "report.md", "# v1")]),
      cwd: CWD,
    });
    const checkpoint = checkpointFilesToCandidates({
      cwd: CWD,
      turnStartMs: TURN_START,
      orderBase: 10,
      files: [{ path: "report.md", status: "M" }],
    });
    const merged = mergeArtifactCandidates([...sync, ...checkpoint]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.source).toBe("write");
    expect(merged[0]?.toolCallId).toBe("w1");
  });
});

describe("mergeArtifactCandidates（会话级）", () => {
  test("支持自定义上限，order 大者在前", () => {
    const candidates = Array.from({ length: 20 }, (_, index) => ({
      path: `file-${index}.md`,
      absPath: `/workspace/file-${index}.md`,
      relPath: `file-${index}.md`,
      base: `file-${index}.md`,
      source: "write" as const,
      order: index,
      touched: true,
      turnStartMs: TURN_START + index,
    }));
    const merged = mergeArtifactCandidates(candidates, 3);
    expect(merged).toHaveLength(3);
    expect(merged[0]?.turnStartMs).toBe(TURN_START + 19);
  });
});

describe("finalizeArtifactCandidates", () => {
  const candidate = (
    overrides: Partial<ArtifactCandidate> = {},
  ): ArtifactCandidate => ({
    path: "report.md",
    absPath: "/workspace/report.md",
    relPath: "report.md",
    base: "report.md",
    source: "write",
    order: 1,
    touched: true,
    fallbackSize: 10,
    ...overrides,
  });

  test("用磁盘大小覆盖 write content 大小；不存在的文件丢弃", () => {
    const stats = new Map([
      ["/workspace/report.md", stat("/workspace/report.md", { size: 4096 })],
      ["/workspace/missing.md", stat("/workspace/missing.md", { exists: false })],
    ]);
    const artifacts = finalizeArtifactCandidates(
      [
        candidate(),
        candidate({ path: "missing.md", absPath: "/workspace/missing.md" }),
      ],
      stats,
      {},
    );
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.size).toBe(4096);
  });

  test("没有 Host stat（Web 模式）：保留 write/edit，丢弃子代理/checkpoint", () => {
    const artifacts = finalizeArtifactCandidates(
      [
        candidate({ fallbackSize: 42 }),
        candidate({
          path: "notes.md",
          absPath: "/workspace/notes.md",
          base: "notes.md",
          source: "subagent",
          touched: true,
        }),
        candidate({
          path: "chart.png",
          absPath: "/workspace/chart.png",
          base: "chart.png",
          source: "checkpoint",
          touched: true,
        }),
      ],
      null,
      {},
    );
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.size).toBe(42);
    expect(artifacts[0]?.source).toBe("write");
  });

  test("最终最多渲染 10 张", () => {
    const candidates = Array.from({ length: 15 }, (_, index) =>
      candidate({
        path: `file-${index}.md`,
        absPath: `/workspace/file-${index}.md`,
        base: `file-${index}.md`,
        order: index,
      }),
    );
    const stats = new Map(
      candidates.map((entry) => [entry.absPath, stat(entry.absPath)]),
    );
    const artifacts = finalizeArtifactCandidates(candidates, stats, {});
    expect(artifacts).toHaveLength(ARTIFACT_VISIBLE_LIMIT);
  });
});

describe("openModeFor", () => {
  test("html/pdf → browser；md/图片 → file；office/媒体 → system", () => {
    expect(openModeFor("report.html")).toBe("browser");
    expect(openModeFor("report.pdf")).toBe("browser");
    expect(openModeFor("report.md")).toBe("file");
    expect(openModeFor("chart.png")).toBe("file");
    expect(openModeFor("deck.pptx")).toBe("system");
    expect(openModeFor("clip.mp4")).toBe("system");
  });
});
