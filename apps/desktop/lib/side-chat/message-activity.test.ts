/**
 * 辅助会话可见消息数 store 测试：纯快照逻辑（发布/读取、同值不通知、
 * 退订后不再通知、undefined 键安全）。钩子部分（useSideChatMessageCount）
 * 只是 useSyncExternalStore 对这两个函数的包装，不在这里测。
 */
import { describe, expect, test } from "bun:test";
import {
  getSideChatMessageCount,
  publishSideChatMessageCount,
  subscribeSideChatMessageCount,
} from "./message-activity";

describe("side-chat/message-activity", () => {
  test("从未发布的会话读数为 undefined（标签没挂载过）", () => {
    expect(getSideChatMessageCount("never-published")).toBeUndefined();
    expect(getSideChatMessageCount(undefined)).toBeUndefined();
  });

  test("发布后可读；读数变化才通知，同值重复发布不通知", () => {
    let notified = 0;
    const unsubscribe = subscribeSideChatMessageCount(() => {
      notified += 1;
    });
    try {
      publishSideChatMessageCount("act-1", 2);
      expect(getSideChatMessageCount("act-1")).toBe(2);
      expect(notified).toBe(1);
      publishSideChatMessageCount("act-1", 2);
      expect(notified).toBe(1);
      // 卸载不清除：读数回到 0 也要通知（清空后菜单项要跟着禁用）
      publishSideChatMessageCount("act-1", 0);
      expect(getSideChatMessageCount("act-1")).toBe(0);
      expect(notified).toBe(2);
    } finally {
      unsubscribe();
    }
    publishSideChatMessageCount("act-1", 5);
    expect(notified).toBe(2);
  });
});
