import { describe, expect, it } from "bun:test";
import type { GitRepoRef } from "./git";
import {
  joinReviewPath,
  resolveReviewTarget,
  reviewRepoLabel,
} from "./review-target";

const repo = (
  name: string,
  root: string,
  branch: string,
  cwd = root,
): GitRepoRef => ({
  cwd,
  root,
  name,
  branch,
  detached: false,
  unborn: false,
  statsLoaded: false,
  dirty: 0,
  ahead: 0,
  behind: 0,
});

const alpha = repo("alpha", "/ws/alpha", "main");
const beta = repo("beta", "/ws/beta", "feature/beta");
const wt = repo("beta-wt", "/ws/beta-wt", "feature/wt");

describe("resolveReviewTarget 多仓库/多分支/worktree 定位", () => {
  const repos = [alpha, beta, wt];

  it("跳转 cwd 命中子目录时归到所在仓库", () => {
    expect(
      resolveReviewTarget({
        repos,
        requestedCwd: "/ws/beta/src",
        workspace: "/ws",
      }),
    ).toEqual({ repo: beta, source: "requested-cwd" });
  });

  it("相对 focus 路径按 workspace 解析，命中别的仓库（压过共享选中）", () => {
    expect(
      resolveReviewTarget({
        repos,
        focusPath: "beta/src/x.ts",
        workspace: "/ws",
        sharedRoot: alpha.root,
      }),
    ).toEqual({ repo: beta, source: "focus" });
  });

  it("绝对 focus 路径命中 worktree 时锁定该 worktree", () => {
    expect(
      resolveReviewTarget({
        repos,
        focusPath: "/ws/beta-wt/x.ts",
        workspace: "/ws/alpha",
        sharedRoot: alpha.root,
      }),
    ).toEqual({ repo: wt, source: "focus" });
  });

  it("相对 focus 带 .. 也能归到兄弟仓库", () => {
    expect(
      resolveReviewTarget({
        repos,
        focusPath: "../beta/a.ts",
        workspace: "/ws/alpha",
      })?.repo,
    ).toBe(beta);
  });

  it("worktree 会话的 workspace 优先于项目共享选中，不被主仓库顶掉", () => {
    expect(
      resolveReviewTarget({
        repos,
        workspace: "/ws/beta-wt",
        sharedRoot: alpha.root,
      }),
    ).toEqual({ repo: wt, source: "workspace" });
  });

  it("多仓库容器的 workspace 本身不是仓库时落到共享选中", () => {
    expect(
      resolveReviewTarget({
        repos,
        workspace: "/ws",
        sharedRoot: beta.root,
      }),
    ).toEqual({ repo: beta, source: "shared" });
  });

  it("手动切换的 override 优先级最高", () => {
    expect(
      resolveReviewTarget({
        repos,
        overrideRoot: wt.root,
        requestedCwd: "/ws/beta",
        workspace: "/ws/beta",
      }),
    ).toEqual({ repo: wt, source: "override" });
  });

  it("空仓库列表返回 null", () => {
    expect(resolveReviewTarget({ repos: [] })).toBeNull();
  });
});

describe("reviewRepoLabel / joinReviewPath", () => {
  it("标签带当前检出分支（空分支回落 HEAD）", () => {
    expect(reviewRepoLabel(beta)).toBe("beta · feature/beta");
    expect(reviewRepoLabel({ name: "x", branch: "" })).toBe("x · HEAD");
  });

  it("路径拼接收敛 . 与 ..", () => {
    expect(joinReviewPath("/ws/alpha", "../beta/a.ts")).toBe("/ws/beta/a.ts");
    expect(joinReviewPath("/ws/alpha", "./src/a.ts")).toBe("/ws/alpha/src/a.ts");
    expect(joinReviewPath("C:/ws/alpha", "../beta/a.ts")).toBe(
      "C:/ws/beta/a.ts",
    );
  });
});
