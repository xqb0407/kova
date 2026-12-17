/**
 * 非 git 工作区轮文件增量（sessions/turn-files.ts）规则固化：
 * - 目录索引扫描：跳过依赖/缓存目录、只收常规文件、相对路径 posix；
 * - 差集：新增/size 或 mtime 变化才报；删除的文件不在 current 里自然排除；
 *   基线扫描与写入并发（baseline mtime >= scanStartedAt）也要采纳；
 * - git 感知：有 .git 祖先目录（或 worktree 的 .git 文件）则不扫描（交给影子快照）。
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diffWorkspaceIndex,
  isGitWorkspace,
  scanWorkspaceIndex,
  type WorkspaceIndex,
} from "../src/sessions/turn-files";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "kova-turn-files-"));
}

describe("scanWorkspaceIndex", () => {
  test("扫出常规文件（相对 posix 路径 + size）；跳过 node_modules/.git 与符号链接", async () => {
    const dir = makeTempDir();
    try {
      mkdirSync(join(dir, "out"), { recursive: true });
      mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(dir, ".git"), { recursive: true });
      mkdirSync(join(dir, ".kova", "plan"), { recursive: true });
      writeFileSync(join(dir, ".kova", "plan", "runtime.json"), "{}");
      writeFileSync(join(dir, "out", "report.pdf"), "%PDF-1.4");
      writeFileSync(join(dir, "notes.md"), "# hi");
      writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "x");
      writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main");
      try {
        symlinkSync(join(dir, "notes.md"), join(dir, "link.md"));
      } catch {
        /* 某些文件系统不允许：忽略 */
      }
      const index = await scanWorkspaceIndex(dir);
      expect(index).not.toBeNull();
      expect([...(index as WorkspaceIndex).keys()].sort()).toEqual([
        "notes.md",
        "out/report.pdf",
      ]);
      expect(index?.get("out/report.pdf")?.size).toBe(8);
      expect(index?.has("link.md")).toBe(false);
      expect(index?.has(".kova/plan/runtime.json")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("尚不存在的目录视为空索引（任务工作区懒创建，首轮新建文件仍算新增）", async () => {
    const index = await scanWorkspaceIndex("/definitely/not/exist/kova");
    expect(index).not.toBeNull();
    expect(index?.size).toBe(0);
  });
});

describe("diffWorkspaceIndex", () => {
  const entry = (size: number, mtimeMs: number) => ({ size, mtimeMs });

  test("新增/修改命中，未变与删除的路径不报", () => {
    const startedAt = 1_000_000;
    const baseline: WorkspaceIndex = new Map([
      ["keep.md", entry(10, startedAt - 5000)],
      ["change.html", entry(10, startedAt - 5000)],
      ["deleted.pdf", entry(10, startedAt - 5000)],
    ]);
    const current: WorkspaceIndex = new Map([
      ["keep.md", entry(10, startedAt - 5000)],
      ["change.html", entry(12, startedAt - 5000)],
      ["new/report.pdf", entry(99, startedAt + 1000)],
    ]);
    expect(diffWorkspaceIndex(baseline, current, startedAt)).toEqual([
      "change.html",
      "new/report.pdf",
    ]);
  });

  test("基线扫描与写入并发：baseline 已带本轮 mtime 也采纳", () => {
    const startedAt = 1_000_000;
    const baseline: WorkspaceIndex = new Map([
      ["racing.pdf", entry(20, startedAt + 5)],
    ]);
    const current: WorkspaceIndex = new Map([
      ["racing.pdf", entry(20, startedAt + 5)],
    ]);
    expect(diffWorkspaceIndex(baseline, current, startedAt)).toEqual(["racing.pdf"]);
  });

  test("mtime 变化（同 size 覆盖写）也算修改", () => {
    const startedAt = 1_000_000;
    const baseline: WorkspaceIndex = new Map([["a.md", entry(5, startedAt - 100)]]);
    const current: WorkspaceIndex = new Map([["a.md", entry(5, startedAt + 100)]]);
    expect(diffWorkspaceIndex(baseline, current, startedAt)).toEqual(["a.md"]);
  });
});

describe("isGitWorkspace", () => {
  test("普通目录为 false；祖先有 .git（目录或 worktree 文件）为 true", async () => {
    const dir = makeTempDir();
    try {
      const nested = join(dir, "a", "b");
      mkdirSync(nested, { recursive: true });
      expect(await isGitWorkspace(nested)).toBe(false);
      // worktree 的 .git 是文件
      writeFileSync(join(dir, ".git"), "gitdir: /somewhere");
      expect(await isGitWorkspace(nested)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
