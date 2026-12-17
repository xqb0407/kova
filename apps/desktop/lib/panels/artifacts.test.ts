import { describe, expect, test } from "bun:test";
import type { ThreadMessage } from "@assistant-ui/react";
import {
  checkpointDeliverableCandidates,
  finalizeArtifactCandidates,
  mergeArtifactCandidates,
  toFileUrl,
  turnEditsToArtifactCandidates,
  turnFilesToArtifactCandidates,
  writeEditToolCallIdsByPath,
  type ArtifactCandidate,
  type TurnEditFile,
} from "@/lib/panels/artifacts";
import type { FsStatEntry } from "@/lib/workspace/fs";

/* ------------------------------ toFileUrl ------------------------------ */

describe("toFileUrl", () => {
  test("相对路径拼接 cwd", () => {
    expect(toFileUrl("/home/u/ws", "index.html")).toBe("file:///home/u/ws/index.html");
    expect(toFileUrl("/home/u/ws/", "site/index.html")).toBe("file:///home/u/ws/site/index.html");
  });

  test("绝对路径原样使用", () => {
    expect(toFileUrl("/any/cwd", "/tmp/x/a.html")).toBe("file:///tmp/x/a.html");
  });

  test("Windows 盘符走三斜杠", () => {
    expect(toFileUrl("C:\\ws", "a.html")).toBe("file:///C:/ws/a.html");
    expect(toFileUrl("C:/ws", "C:/other/b.html")).toBe("file:///C:/other/b.html");
  });

  test("逐段编码空格与中文", () => {
    expect(toFileUrl("/home/u/my ws", "我的 页面.html")).toBe(
      "file:///home/u/my%20ws/%E6%88%91%E7%9A%84%20%E9%A1%B5%E9%9D%A2.html",
    );
  });
});

/* ------------------------------ writeEditToolCallIdsByPath ------------------------------ */

const CWD = "/workspace";

function toolPart(toolCallId: string, toolName: string, args: Record<string, unknown>, result?: unknown, isError?: boolean) {
  return {
    type: "tool-call" as const,
    toolCallId,
    toolName,
    args,
    ...(result !== undefined ? { result } : {}),
    ...(isError !== undefined ? { isError } : {}),
  };
}

describe("writeEditToolCallIdsByPath", () => {
  test("相对路径按 cwd 归一；同路径取最后一次成功调用", () => {
    const map = writeEditToolCallIdsByPath(
      [
        toolPart("w1", "write", { file_path: "a.html", content: "1" }, "ok"),
        toolPart("w2", "write", { file_path: "/workspace/a.html", content: "2" }, "ok"),
        toolPart("w3", "write", { file_path: "b.html", content: "3" }, "ok"),
      ] as never,
      CWD,
    );
    expect(map.get("/workspace/a.html")).toBe("w2");
    expect(map.get("/workspace/b.html")).toBe("w3");
  });

  test("在途与失败调用不是写入证据，不进指数", () => {
    const map = writeEditToolCallIdsByPath(
      [
        toolPart("w1", "write", { file_path: "a.md", content: "1" }),
        toolPart("w2", "write", { file_path: "b.md", content: "1" }, "[exit code: 1]"),
        toolPart("w3", "edit", { file_path: "c.md", old_string: "a", new_string: "b" }, "ok", true),
      ] as never,
      CWD,
    );
    expect(map.size).toBe(0);
  });
});

/* ------------------------------ turnEditsToArtifactCandidates ------------------------------ */

function turnEdit(overrides: Partial<TurnEditFile> = {}): TurnEditFile {
  return {
    root: CWD,
    rel: "report.md",
    primary: true,
    status: "added",
    additions: 12,
    deletions: 0,
    exact: true,
    undoable: true,
    ...overrides,
  };
}

describe("turnEditsToArtifactCandidates", () => {
  test("主根文件：path 用 rel，status added→write / modified→edit，行数原样携带", () => {
    const candidates = turnEditsToArtifactCandidates({
      edits: [
        turnEdit({ rel: "index.html", status: "added", additions: 30 }),
        turnEdit({ rel: "report.md", status: "modified", additions: 1, deletions: 2 }),
      ],
      cwd: CWD,
      orderBase: 0,
    });
    expect(candidates.map((c) => c.path)).toEqual(["report.md", "index.html"]);
    expect(candidates.map((c) => c.source)).toEqual(["edit", "write"]);
    expect(candidates[0]?.added).toBe(1);
    expect(candidates[0]?.removed).toBe(2);
    expect(candidates[0]?.absPath).toBe("/workspace/report.md");
    expect(candidates[0]?.relPath).toBe("report.md");
    expect(candidates.every((c) => c.touched)).toBe(true);
  });

  test("Kova 内部 .kova 目录（runtime.json / plans 等）不进产物", () => {
    const candidates = turnEditsToArtifactCandidates({
      edits: [
        turnEdit({ rel: ".kova/plan/runtime.json", status: "modified" }),
        turnEdit({ rel: ".kova/plans/2026-12-17-plan-x.md", status: "added" }),
        turnEdit({ rel: "docs/report.md", status: "added" }),
      ],
      cwd: CWD,
      orderBase: 0,
    });
    expect(candidates.map((c) => c.path)).toEqual(["docs/report.md"]);
  });

  test("源码文件与工程配置清单不进产物（只保留交付物）", () => {
    const candidates = turnEditsToArtifactCandidates({
      edits: [
        turnEdit({ rel: "src/pages/LayerPanel.jsx", status: "modified" }),
        turnEdit({ rel: "src/utils/helper.ts", status: "modified" }),
        turnEdit({ rel: "tsconfig.json", status: "modified" }),
        turnEdit({ rel: "package.json", status: "modified" }),
        turnEdit({ rel: "README.md", status: "modified" }),
        turnEdit({ rel: "index.html", status: "added" }),
      ],
      cwd: CWD,
      orderBase: 0,
    });
    expect(candidates.map((c) => c.path).sort()).toEqual([
      "README.md",
      "index.html",
    ]);
  });

  test("附加根文件：路径用绝对形态，工作区外 relPath 为 null", () => {
    const candidates = turnEditsToArtifactCandidates({
      edits: [turnEdit({ root: "/external/dir", rel: "notes.md", primary: false })],
      cwd: CWD,
      orderBase: 0,
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.absPath).toBe("/external/dir/notes.md");
    expect(candidates[0]?.relPath).toBeNull();
    expect(candidates[0]?.path).toBe("/external/dir/notes.md");
  });

  test("toolCallId 按 absPath 对照回填；对照不上不带 id（收口时退回合成 id）", () => {
    const candidates = turnEditsToArtifactCandidates({
      edits: [turnEdit({ rel: "index.html" }), turnEdit({ rel: "orphan.md" })],
      cwd: CWD,
      orderBase: 0,
      toolCallIdByAbsPath: new Map([["/workspace/index.html", "w1"]]),
    });
    expect(candidates.find((c) => c.base === "index.html")?.toolCallId).toBe("w1");
    expect(candidates.find((c) => c.base === "orphan.md")?.toolCallId).toBeUndefined();
  });
});

/* ------------------------------ 合并与收口携带行数 ------------------------------ */

describe("checkpointDeliverableCandidates（检查点未归属交付物）", () => {
  test("只收交付物：脚本写出的 PDF/图片/网页进候选，源码与配置清单不进", () => {
    const candidates = checkpointDeliverableCandidates({
      unattributedPaths: [
        "out/report.pdf",
        "assets/cover.png",
        "pages/index.html",
        "src/App.jsx",
        "package.json",
      ],
      cwd: CWD,
      orderBase: 0,
    });
    expect(candidates.map((c) => c.path).sort()).toEqual([
      "assets/cover.png",
      "out/report.pdf",
      "pages/index.html",
    ]);
    expect(candidates.every((c) => c.source === "checkpoint")).toBe(true);
    expect(candidates.find((c) => c.path === "out/report.pdf")?.absPath).toBe(
      "/workspace/out/report.pdf",
    );
  });
});

describe("turnFilesToArtifactCandidates（非 git 轮文件增量）", () => {
  test("只收交付物；绝对路径与越界路径丢弃；source 为 turnFiles", () => {
    const candidates = turnFilesToArtifactCandidates({
      paths: [
        "out/report.pdf",
        "assets/cover.png",
        "src/App.jsx",
        "tsconfig.json",
        "/tmp/escape.pdf",
        "../outside.pdf",
      ],
      cwd: CWD,
      orderBase: 0,
    });
    expect(candidates.map((c) => c.path).sort()).toEqual([
      "assets/cover.png",
      "out/report.pdf",
    ]);
    expect(candidates.every((c) => c.source === "turnFiles")).toBe(true);
    expect(candidates.find((c) => c.path === "out/report.pdf")?.absPath).toBe(
      "/workspace/out/report.pdf",
    );
  });
});

describe("mergeArtifactCandidates（行数携带）", () => {
  test("同路径消息流 write 与所有权 edit 合并：write 胜出，行数从落选方补位", () => {
    const base: Omit<ArtifactCandidate, "source" | "order"> = {
      path: "report.md",
      absPath: "/workspace/report.md",
      relPath: "report.md",
      base: "report.md",
      touched: true,
    };
    const merged = mergeArtifactCandidates([
      {
        ...base,
        source: "edit",
        order: 5,
        added: 12,
        removed: 3,
        exact: true,
      },
      { ...base, source: "write", order: 1, toolCallId: "w1" },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.source).toBe("write");
    expect(merged[0]?.toolCallId).toBe("w1");
    expect(merged[0]?.added).toBe(12);
    expect(merged[0]?.removed).toBe(3);
  });
});

describe("finalizeArtifactCandidates（行数透传）", () => {
  function stat(path: string, options: Partial<FsStatEntry> = {}): FsStatEntry {
    return {
      path,
      exists: true,
      isFile: true,
      size: 100,
      mtimeMs: 0,
      ...options,
    };
  }

  test("所有权候选经 stat 收口后行数与 exact 透传到产物", () => {
    const [candidate] = turnEditsToArtifactCandidates({
      edits: [turnEdit({ rel: "index.html", additions: 30, deletions: 4, exact: false })],
      cwd: CWD,
      orderBase: 0,
    });
    const artifacts = finalizeArtifactCandidates(
      [candidate!],
      new Map([["/workspace/index.html", stat("/workspace/index.html", { size: 4096 })]]),
      {},
    );
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.size).toBe(4096);
    expect(artifacts[0]?.added).toBe(30);
    expect(artifacts[0]?.removed).toBe(4);
    expect(artifacts[0]?.exact).toBe(false);
    expect(artifacts[0]?.source).toBe("write");
  });
});
