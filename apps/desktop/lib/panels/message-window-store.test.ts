import { beforeEach, describe, expect, test } from "bun:test";

import {
  consumeRevealAllMessages,
  isRevealAllRequested,
  requestRevealAllMessages,
  resetMessageWindowStoreForTest,
} from "./message-window-store";

describe("message-window-store（全量挂载的一次性请求通道）", () => {
  beforeEach(() => {
    resetMessageWindowStoreForTest();
  });

  test("请求幂等：消费前重复请求保持同一个待办", () => {
    expect(isRevealAllRequested()).toBe(false);
    requestRevealAllMessages();
    expect(isRevealAllRequested()).toBe(true);
    // 消费前再请求不改变状态（消费方按「已全挂」一次性消费）
    requestRevealAllMessages();
    expect(isRevealAllRequested()).toBe(true);
  });

  test("消费后清空，可再次请求", () => {
    requestRevealAllMessages();
    consumeRevealAllMessages();
    expect(isRevealAllRequested()).toBe(false);
    requestRevealAllMessages();
    expect(isRevealAllRequested()).toBe(true);
  });

  test("未请求时消费是 no-op（窗口已全挂时的常驻调用）", () => {
    consumeRevealAllMessages();
    expect(isRevealAllRequested()).toBe(false);
  });

  test("测试缝清空待办与监听", () => {
    requestRevealAllMessages();
    resetMessageWindowStoreForTest();
    expect(isRevealAllRequested()).toBe(false);
  });
});
