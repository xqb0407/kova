import { describe, expect, test } from "bun:test";
import {
  canStartSessionDrag,
  isSameDropTarget,
  resolveDropIntent,
  sessionDropTarget,
} from "./session-drop";

/** 可拖的基准状态：各用例只改一项 */
const DRAGGABLE = {
  hasController: true,
  desktop: true,
  batchActive: false,
  sessionId: "s1",
  running: false,
  hasPendingInteraction: false,
  worktreeId: undefined,
} as const;

describe("sessionDropTarget", () => {
  test("本地项目组头可接收，带项目实体 id", () => {
    expect(
      sessionDropTarget({ cwd: "/work/a", projectId: "p1" }),
    ).toEqual({ cwd: "/work/a", projectId: "p1" });
  });

  test("旧 cwd 兜底组（无 projectId）也可接收", () => {
    expect(sessionDropTarget({ cwd: "/work/legacy" })).toEqual({
      cwd: "/work/legacy",
    });
  });

  test("远程组头不接收（cwd 是远端路径）", () => {
    expect(
      sessionDropTarget({
        cwd: "/remote/work",
        projectId: "p1",
        remoteName: "build-box",
      }),
    ).toBeNull();
  });

  test("空 cwd 的组头不接收", () => {
    expect(sessionDropTarget({ cwd: "" })).toBeNull();
  });
});

describe("canStartSessionDrag", () => {
  test("基准状态可拖", () => {
    expect(canStartSessionDrag(DRAGGABLE)).toBe(true);
  });

  test("移动端（无控制器 / 非桌面）不可拖", () => {
    expect(canStartSessionDrag({ ...DRAGGABLE, hasController: false })).toBe(
      false,
    );
    expect(canStartSessionDrag({ ...DRAGGABLE, desktop: false })).toBe(false);
  });

  test("批量模式不可拖", () => {
    expect(canStartSessionDrag({ ...DRAGGABLE, batchActive: true })).toBe(
      false,
    );
  });

  test("未落盘草稿（无 sessionId）不可拖", () => {
    expect(canStartSessionDrag({ ...DRAGGABLE, sessionId: undefined })).toBe(
      false,
    );
    expect(canStartSessionDrag({ ...DRAGGABLE, sessionId: null })).toBe(false);
    expect(canStartSessionDrag({ ...DRAGGABLE, sessionId: "" })).toBe(false);
  });

  test("运行中不可拖", () => {
    expect(canStartSessionDrag({ ...DRAGGABLE, running: true })).toBe(false);
  });

  test("有挂起审批/问题不可拖", () => {
    expect(
      canStartSessionDrag({ ...DRAGGABLE, hasPendingInteraction: true }),
    ).toBe(false);
  });

  test("worktree 会话不可拖", () => {
    expect(canStartSessionDrag({ ...DRAGGABLE, worktreeId: "wt-1" })).toBe(
      false,
    );
  });
});

describe("resolveDropIntent", () => {
  const own = { ownCwd: "/work/a", ownProjectId: "p1" } as const;

  test("命中本地项目：返回 cwd 与项目 id", () => {
    expect(
      resolveDropIntent({
        ...own,
        hitCwd: "/work/b",
        hitProjectId: "p2",
      }),
    ).toEqual({ cwd: "/work/b", projectId: "p2" });
  });

  test("旧 cwd 兜底组（无 projectId）也接收", () => {
    expect(
      resolveDropIntent({
        ...own,
        hitCwd: "/work/legacy",
        hitProjectId: null,
      }),
    ).toEqual({ cwd: "/work/legacy", projectId: null });
  });

  test("拖回自己项目：无意图，松手静默取消", () => {
    expect(
      resolveDropIntent({ ...own, hitCwd: "/work/a", hitProjectId: "p1" }),
    ).toBeNull();
  });

  test("未命中组头：无意图", () => {
    expect(
      resolveDropIntent({ ...own, hitCwd: null, hitProjectId: null }),
    ).toBeNull();
  });

  test("全局对话（ownCwd 为空）拖到项目：有效意图", () => {
    expect(
      resolveDropIntent({
        ownCwd: "",
        ownProjectId: null,
        hitCwd: "/work/b",
        hitProjectId: "p2",
      }),
    ).toEqual({ cwd: "/work/b", projectId: "p2" });
  });

  test("共享 primary 的另一个项目：仍是有效意图（带项目 id）", () => {
    expect(
      resolveDropIntent({
        ...own,
        hitCwd: "/work/a",
        hitProjectId: "p2",
      }),
    ).toEqual({ cwd: "/work/a", projectId: "p2" });
  });
});

describe("isSameDropTarget", () => {
  test("同 cwd 同项目：拖回自己项目", () => {
    expect(
      isSameDropTarget({
        ownCwd: "/work/a",
        ownProjectId: "p1",
        hitCwd: "/work/a",
        hitProjectId: "p1",
      }),
    ).toBe(true);
  });

  test("同 cwd 不同项目：共享 primary 的另一个项目仍是有效移动", () => {
    expect(
      isSameDropTarget({
        ownCwd: "/work/a",
        ownProjectId: "p1",
        hitCwd: "/work/a",
        hitProjectId: "p2",
      }),
    ).toBe(false);
  });

  test("老会话（无项目归属）拖到同 cwd 的项目卡：有效落点", () => {
    expect(
      isSameDropTarget({
        ownCwd: "/work/a",
        ownProjectId: null,
        hitCwd: "/work/a",
        hitProjectId: "p1",
      }),
    ).toBe(false);
  });

  test("两边都无项目归属且同 cwd：算自己", () => {
    expect(
      isSameDropTarget({
        ownCwd: "/work/a",
        ownProjectId: null,
        hitCwd: "/work/a",
        hitProjectId: null,
      }),
    ).toBe(true);
  });

  test("全局对话（无 cwd）拖到任何项目都不是自己", () => {
    expect(
      isSameDropTarget({
        ownCwd: "",
        ownProjectId: null,
        hitCwd: "/work/a",
        hitProjectId: "p1",
      }),
    ).toBe(false);
  });

  test("不同 cwd / 未命中落点都不是自己", () => {
    expect(
      isSameDropTarget({
        ownCwd: "/work/a",
        ownProjectId: "p1",
        hitCwd: "/work/b",
        hitProjectId: "p1",
      }),
    ).toBe(false);
    expect(
      isSameDropTarget({
        ownCwd: "/work/a",
        ownProjectId: "p1",
        hitCwd: null,
        hitProjectId: null,
      }),
    ).toBe(false);
  });
});
