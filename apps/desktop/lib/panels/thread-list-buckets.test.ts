import { describe, expect, test } from "bun:test";
import {
  pinnedSessionPlaceholderBucket,
  threadBucketKey,
} from "./thread-list-buckets";

describe("threadBucketKey", () => {
  test("有项目实体用 project id，没有归属回落到 cwd", () => {
    expect(threadBucketKey("p1", "/work/a")).toBe("project:p1");
    expect(threadBucketKey(undefined, "/work/a")).toBe("cwd:/work/a");
  });
});

describe("pinnedSessionPlaceholderBucket", () => {
  test("项目下唯一会话置顶后仍保留空项目卡", () => {
    const placeholder = pinnedSessionPlaceholderBucket(
      {
        boundProjectId: "p1",
        cwd: "/work/a/sub",
        primaryCwd: "/work/a",
      },
      { has: () => false },
    );
    expect(placeholder).toEqual({
      key: "project:p1",
      cwd: "/work/a",
      projectId: "p1",
      indices: [],
      hideEmptyHint: true,
    });
  });

  test("已有未置顶会话的项目不重复加占位卡", () => {
    const existing = {
      has: (key: string) => key === "project:p1",
    };
    expect(
      pinnedSessionPlaceholderBucket(
        { boundProjectId: "p1", cwd: "/work/a" },
        existing,
      ),
    ).toBeNull();
  });

  test("无项目归属的远程/IM 目录会话也保留 cwd 占位卡", () => {
    const placeholder = pinnedSessionPlaceholderBucket(
      { cwd: "/remote/dir" },
      { has: () => false },
    );
    expect(placeholder).toEqual({
      key: "cwd:/remote/dir",
      cwd: "/remote/dir",
      indices: [],
      hideEmptyHint: true,
    });
  });
});
