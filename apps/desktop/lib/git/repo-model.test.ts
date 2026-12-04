import { describe, expect, it } from "bun:test";
import type { GitRepoRef } from "./git";
import {
  aggregateMissing,
  findRepoByRoot,
  isCheckoutConflict,
  isPathWithin,
  isWorktreeConflict,
  mergeRepoRefs,
  normalizeRepoPath,
  repoForCwd,
  repoFromStatus,
  resolveActiveRepo,
  sameRepoPath,
  upstreamHint,
} from "./repo-model";

const repo = (name: string, root: string, cwd = root): GitRepoRef => ({
  cwd,
  root,
  name,
  branch: "main",
  detached: false,
  unborn: false,
  statsLoaded: false,
  dirty: 0,
  ahead: 0,
  behind: 0,
});

describe("repo-model 路径", () => {
  it("统一分隔符与尾斜杠", () => {
    expect(normalizeRepoPath("/a/b/")).toBe("/a/b");
    expect(normalizeRepoPath("/a/b\\")).toBe("/a/b");
    expect(normalizeRepoPath("C:\\a\\b\\")).toBe("C:/a/b");
  });

  it("路径段级归属，不做前缀误判", () => {
    expect(isPathWithin("/a/b/c", "/a/b")).toBe(true);
    expect(isPathWithin("/a/b", "/a/b")).toBe(true);
    expect(isPathWithin("/a/bc", "/a/b")).toBe(false);
    expect(isPathWithin("/a/b/c", "/a/b/")).toBe(true);
  });

  it("同路径比较容忍分隔符", () => {
    expect(sameRepoPath("/a/b", "/a/b/")).toBe(true);
    expect(sameRepoPath("C:\\a\\b", "C:/a/b")).toBe(true);
  });
});

describe("repo-model 选仓库", () => {
  const root = repo("root", "/p/root");
  const nested = repo("nested", "/p/root/packages/nested");

  it("cwd 命中嵌套仓库时取最深的", () => {
    expect(repoForCwd([root, nested], "/p/root/packages/nested/src")?.root).toBe(
      "/p/root/packages/nested",
    );
    expect(repoForCwd([root, nested], "/p/root/src")?.root).toBe("/p/root");
  });

  it("cwd 是容器目录时回 null", () => {
    expect(repoForCwd([root, nested], "/p")).toBeNull();
    expect(repoForCwd([root, nested], null)).toBeNull();
  });

  it("按 root 去重，先到先得", () => {
    const merged = mergeRepoRefs([
      [repo("a", "/p/a"), repo("b", "/p/b")],
      [repo("a-shadow", "/p/a/")],
    ]);
    expect(merged.map((r) => r.name)).toEqual(["a", "b"]);
  });

  it("活跃仓库：持久化 → 当前 cwd → 第一个", () => {
    expect(resolveActiveRepo([root, nested], "/p/root/packages/nested", "/p")?.name).toBe(
      "nested",
    );
    expect(resolveActiveRepo([root, nested], null, "/p/root/packages/nested/src")?.name).toBe(
      "nested",
    );
    expect(resolveActiveRepo([root, nested], null, "/p")?.name).toBe("root");
    expect(findRepoByRoot([root, nested], "/p/root/packages/nested/")?.name).toBe(
      "nested",
    );
  });

  it("missing 汇总：有仓库就不算 missing", () => {
    expect(
      aggregateMissing([
        { repos: [], missing: "cwd" },
        { repos: [root], missing: null },
      ]),
    ).toBeNull();
    expect(
      aggregateMissing([
        { repos: [], missing: "cwd" },
        { repos: [], missing: "cwd" },
      ]),
    ).toBe("cwd");
    expect(
      aggregateMissing([
        { repos: [], missing: "cwd" },
        { repos: [], missing: "workspace" },
      ]),
    ).toBe("workspace");
  });

  it("status 兜底合成仓库", () => {
    const fallback = repoFromStatus("/p/repo", {
      branch: "main",
      detached: false,
      unborn: false,
      upstream: "origin/main",
      ahead: 2,
      behind: 1,
      files: [],
      dirty: 3,
      lastCommit: null,
    });
    expect(fallback).toMatchObject({
      cwd: "/p/repo",
      root: "/p/repo",
      name: "repo",
      branch: "main",
      statsLoaded: true,
      dirty: 3,
      ahead: 2,
      behind: 1,
    });
  });
});

describe("repo-model checkout 错误", () => {
  it("未提交改动冲突", () => {
    expect(
      isCheckoutConflict(
        "error: Your local changes to the following files would be overwritten by checkout",
      ),
    ).toBe(true);
    expect(isCheckoutConflict("error: please commit your changes or stash them")).toBe(
      true,
    );
    expect(isCheckoutConflict("error: pathspec 'x' did not match")).toBe(false);
  });

  it("worktree 占用", () => {
    expect(isWorktreeConflict("fatal: 'main' is already checked out at '/tmp/wt'")).toBe(
      true,
    );
    expect(isWorktreeConflict("fatal: 'feat' is already used by worktree at '/x'")).toBe(
      true,
    );
    expect(isWorktreeConflict("error: pathspec 'x' did not match")).toBe(false);
  });
});

describe("repo-model 分支上游提示", () => {
  it("origin/同名分支 的默认上游不显示（只是噪音，还会挤掉分支名）", () => {
    expect(upstreamHint("local-dev", "origin/local-dev")).toBeNull();
    expect(upstreamHint("feat/acp", "origin/feat/acp")).toBeNull();
  });

  it("跟踪到别处才显示", () => {
    expect(upstreamHint("fix", "origin/feat/x")).toBe("origin/feat/x");
    expect(upstreamHint("main", "upstream/main")).toBe("upstream/main");
  });

  it("没有上游不显示", () => {
    expect(upstreamHint("local-only", null)).toBeNull();
    expect(upstreamHint("local-only", "")).toBeNull();
    expect(upstreamHint("local-only", undefined)).toBeNull();
  });
});
