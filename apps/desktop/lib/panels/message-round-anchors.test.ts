import { describe, expect, test } from "bun:test";

import {
  buildRoundIndexByMessage,
  pickRoundAnchors,
} from "./message-round-anchors";

/** 造锚点桩：只带 data-slot，足够 pickRoundAnchors 判定 */
const el = (slot: string) => ({ dataset: { slot } });
const USER = "aui_user-message-root";
const ASSISTANT = "aui_assistant-message-content";

describe("pickRoundAnchors", () => {
  test("多轮对话：每轮只保留 user 消息，assistant 全部丢弃", () => {
    const anchors = [
      el(USER),
      el(ASSISTANT),
      el(ASSISTANT),
      el(USER),
      el(ASSISTANT),
    ];
    const kept = pickRoundAnchors(anchors);
    expect(kept).toEqual([anchors[0], anchors[3]]);
  });

  test("开场 assistant 预置段：保留末条兜底", () => {
    const anchors = [el(ASSISTANT), el(ASSISTANT), el(USER), el(ASSISTANT)];
    const kept = pickRoundAnchors(anchors);
    expect(kept).toEqual([anchors[1], anchors[2]]);
  });

  test("纯 assistant 内容（无 user 消息）：保留末条", () => {
    const anchors = [el(ASSISTANT), el(ASSISTANT)];
    expect(pickRoundAnchors(anchors)).toEqual([anchors[1]]);
  });

  test("单轮对话：恰好一个刻度", () => {
    const anchors = [el(USER), el(ASSISTANT), el(ASSISTANT)];
    expect(pickRoundAnchors(anchors)).toEqual([anchors[0]]);
  });

  test("空列表返回空", () => {
    expect(pickRoundAnchors([])).toEqual([]);
  });
});

const msg = (slot: string, messageId: string) => ({ slot, messageId });

describe("buildRoundIndexByMessage", () => {
  test("多轮：user 各占一格，其后的 assistant 归到该轮", () => {
    const index = buildRoundIndexByMessage(
      [
        msg(USER, "u1"),
        msg(ASSISTANT, "a1"),
        msg(ASSISTANT, "a2"),
        msg(USER, "u2"),
        msg(ASSISTANT, "a3"),
      ],
      2,
    );
    expect(index.get("u1")).toBe(0);
    expect(index.get("a1")).toBe(0);
    expect(index.get("a2")).toBe(0);
    expect(index.get("u2")).toBe(1);
    expect(index.get("a3")).toBe(1);
  });

  test("开场 assistant 段归到开场刻度，首条 user 顺延", () => {
    const index = buildRoundIndexByMessage(
      [
        msg(ASSISTANT, "a0"),
        msg(ASSISTANT, "a1"),
        msg(USER, "u1"),
        msg(ASSISTANT, "a2"),
      ],
      2,
    );
    expect(index.get("a0")).toBe(0);
    expect(index.get("a1")).toBe(0);
    expect(index.get("u1")).toBe(1);
    expect(index.get("a2")).toBe(1);
  });

  test("纯 assistant（无 user）：全部归到唯一刻度", () => {
    const index = buildRoundIndexByMessage(
      [msg(ASSISTANT, "a0"), msg(ASSISTANT, "a1")],
      1,
    );
    expect(index.get("a0")).toBe(0);
    expect(index.get("a1")).toBe(0);
  });

  test("缺 messageId 或下标越界的锚点不写入", () => {
    const index = buildRoundIndexByMessage(
      [{ slot: USER }, msg(USER, "u1"), msg(USER, "u2")],
      1,
    );
    expect(index.size).toBe(1);
    expect(index.get("u1")).toBe(0);
    expect(index.has("u2")).toBe(false);
  });

  test("空列表返回空映射", () => {
    expect(buildRoundIndexByMessage([], 0).size).toBe(0);
  });
});
