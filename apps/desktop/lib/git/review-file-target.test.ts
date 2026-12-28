import { describe, expect, test } from "bun:test";
import { resolveReviewFileTabTarget } from "./review-file-target";

/**
 * 审查文件标签路径换算：覆盖多仓库容器 / 项目目录在仓库子目录 / 常规仓库 /
 * 可信根外文件，防止 review 「在标签页打开」再次落成读取失败。
 */
describe("resolveReviewFileTabTarget", () => {
  test("多仓库容器：仓库根在 workspace 子树内，用仓库根当文件标签 cwd", () => {
    expect(
      resolveReviewFileTabTarget({
        filePath: "src/notes.ts",
        cwd: "/ws/repoA",
        repoRoot: "/ws/repoA",
        trustedRoots: ["/ws"],
      }),
    ).toEqual({ cwd: "/ws/repoA", rel: "src/notes.ts" });
  });

  test("项目目录只是大仓库子目录：换算到最深可信根并剥掉仓库根前缀", () => {
    expect(
      resolveReviewFileTabTarget({
        filePath: "sub/deep/f.ts",
        cwd: "/repo/sub",
        repoRoot: "/repo",
        trustedRoots: ["/repo/sub"],
      }),
    ).toEqual({ cwd: "/repo/sub", rel: "deep/f.ts" });
  });

  test("常规仓库：repoRoot 即可信根", () => {
    expect(
      resolveReviewFileTabTarget({
        filePath: "a/b.ts",
        cwd: "/repo",
        repoRoot: "/repo",
        trustedRoots: ["/repo"],
      }),
    ).toEqual({ cwd: "/repo", rel: "a/b.ts" });
  });

  test("文件确实在可信根之外时返回 null，不打开坏标签", () => {
    expect(
      resolveReviewFileTabTarget({
        filePath: "other/secret.ts",
        cwd: "/repo/sub",
        repoRoot: "/repo",
        trustedRoots: ["/repo/sub"],
      }),
    ).toBeNull();
  });

  test("可信根为空时拒绝打开", () => {
    expect(
      resolveReviewFileTabTarget({
        filePath: "a.ts",
        cwd: "/repo",
        repoRoot: "/repo",
        trustedRoots: [],
      }),
    ).toBeNull();
  });

  test("拒绝绝对路径与 .. 路径段", () => {
    expect(
      resolveReviewFileTabTarget({
        filePath: "/etc/passwd",
        cwd: "/repo",
        repoRoot: "/repo",
        trustedRoots: ["/repo"],
      }),
    ).toBeNull();
    expect(
      resolveReviewFileTabTarget({
        filePath: "src/../../outside.ts",
        cwd: "/repo",
        repoRoot: "/repo",
        trustedRoots: ["/repo"],
      }),
    ).toBeNull();
    // 普通文件名里含点不是 .. 段，允许
    expect(
      resolveReviewFileTabTarget({
        filePath: "src/a..b.ts",
        cwd: "/repo",
        repoRoot: "/repo",
        trustedRoots: ["/repo"],
      }),
    ).toEqual({ cwd: "/repo", rel: "src/a..b.ts" });
  });
});
