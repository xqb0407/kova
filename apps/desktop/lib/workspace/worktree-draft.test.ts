import { afterEach, describe, expect, test } from "bun:test";
import { getWorktreeDraft, setWorktreeDraft, setWorktreeDraftStatus } from "./worktree-draft";

const options = { repoRoot: "/repo", base: "main", includeUncommitted: false };
afterEach(() => { setWorktreeDraft("draft", null); setWorktreeDraft("other", null); });

describe("worktree 草稿", () => {
  test("失败重试保留请求标识，不重复创建目录", () => {
    setWorktreeDraft("draft", options);
    const requestId = getWorktreeDraft("draft")!.request.requestId;
    setWorktreeDraftStatus("draft", "creating");
    setWorktreeDraftStatus("draft", "failed", "connection closed");
    expect(getWorktreeDraft("draft")?.request.requestId).toBe(requestId);
    setWorktreeDraft("draft", { ...options });
    expect(getWorktreeDraft("draft")?.request.requestId).toBe(requestId);
  });

  test("改变基线使用新标识，各草稿不共享选择", () => {
    setWorktreeDraft("draft", options);
    const requestId = getWorktreeDraft("draft")!.request.requestId;
    setWorktreeDraft("draft", { ...options, base: "feature" });
    expect(getWorktreeDraft("draft")?.request.requestId).not.toBe(requestId);
    expect(getWorktreeDraft("other")).toBeNull();
  });

  test("创建中不能改写选项，成功后可以清除", () => {
    setWorktreeDraft("draft", options);
    setWorktreeDraftStatus("draft", "creating");
    setWorktreeDraft("draft", { ...options, base: "other" });
    expect(getWorktreeDraft("draft")?.request.base).toBe("main");
    setWorktreeDraft("draft", null);
    expect(getWorktreeDraft("draft")).toBeNull();
  });
});
