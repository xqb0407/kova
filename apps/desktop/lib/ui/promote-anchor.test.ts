import { afterEach, describe, expect, test } from "bun:test";
import {
  armPromoteAnchor,
  clearPromoteAnchor,
  promoteAnchorIntentOf,
} from "./promote-anchor";

const TEST_KEYS = ["thread-a", "thread-b", "sess-a", "draft-a", "sess-b"];

afterEach(() => {
  for (const key of TEST_KEYS) clearPromoteAnchor(key);
});

describe("promote anchor 意图按线程分槽", () => {
  test("两个线程的意图互不覆盖", () => {
    armPromoteAnchor("thread-a", "user-a", "arm-a");
    armPromoteAnchor("thread-b", "user-b", "arm-b");
    expect(promoteAnchorIntentOf("thread-a")).toMatchObject({
      threadKey: "thread-a",
      baselineLastUserId: "user-a",
      armId: "arm-a",
    });
    expect(promoteAnchorIntentOf("thread-b")).toMatchObject({
      threadKey: "thread-b",
      baselineLastUserId: "user-b",
      armId: "arm-b",
    });
  });

  test("同一线程重新登记只更新自己的基线", () => {
    armPromoteAnchor("thread-a", "user-a1", "arm-a1");
    armPromoteAnchor("thread-b", "user-b", "arm-b");
    armPromoteAnchor("thread-a", "user-a2", "arm-a2");
    expect(promoteAnchorIntentOf("thread-a")).toMatchObject({
      baselineLastUserId: "user-a2",
      armId: "arm-a2",
    });
    expect(promoteAnchorIntentOf("thread-b")?.baselineLastUserId).toBe("user-b");
  });

  test("清除一个线程不影响另一个", () => {
    armPromoteAnchor("thread-a", "user-a", "arm-a");
    armPromoteAnchor("thread-b", "user-b", "arm-b");
    clearPromoteAnchor("thread-a");
    expect(promoteAnchorIntentOf("thread-a")).toBeNull();
    expect(promoteAnchorIntentOf("thread-b")?.baselineLastUserId).toBe("user-b");
  });

  test("旧失败按 armId 清理，不会清掉同线程更新后的意图", () => {
    armPromoteAnchor("thread-a", "user-a1", "arm-a1");
    armPromoteAnchor("thread-a", "user-a2", "arm-a2");
    clearPromoteAnchor("thread-a", { armId: "arm-a1" });
    expect(promoteAnchorIntentOf("thread-a")?.armId).toBe("arm-a2");
    clearPromoteAnchor("thread-a", { armId: "arm-a2" });
    expect(promoteAnchorIntentOf("thread-a")).toBeNull();
  });

  test("同基线并发发送时旧失败也不会误清（armId 才是身份）", () => {
    armPromoteAnchor("thread-a", "user-same", "arm-first");
    armPromoteAnchor("thread-a", "user-same", "arm-second");
    clearPromoteAnchor("thread-a", { armId: "arm-first" });
    expect(promoteAnchorIntentOf("thread-a")?.armId).toBe("arm-second");
  });

  test("sessionId 槽位优先，草稿 mainThreadId 槽位回退", () => {
    armPromoteAnchor("sess-a", "user-session", "arm-session");
    armPromoteAnchor("draft-a", "user-draft", "arm-draft");
    // 新建会话：mainThreadId 是 __LOCALID，sessionId 才能命中发送侧登记
    expect(
      promoteAnchorIntentOf("__LOCALID_draft", "sess-a")?.baselineLastUserId,
    ).toBe("user-session");
    // 草稿阶段只有 mainThreadId：回退命中
    expect(promoteAnchorIntentOf("draft-a")?.baselineLastUserId).toBe(
      "user-draft",
    );
  });

  test("session 槽位为空时不会串到别的线程", () => {
    armPromoteAnchor("sess-b", "user-b", "arm-b");
    expect(promoteAnchorIntentOf("__LOCALID_other", "sess-missing")).toBeNull();
  });
});
