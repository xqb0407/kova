import { describe, expect, test } from "bun:test";
import { hasNewUserEcho } from "./runtime/ThreadController";
import type { PiAgentMessage } from "./types";

const user = (text: string, seq: number): PiAgentMessage =>
  ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: seq,
    __seq: seq,
  }) as unknown as PiAgentMessage;

/**
 * 尾窗分页（tail=48，按轮首对齐）下，新轮开始后快照窗口会滑到新轮起点：
 * 窗口里的 user 行数可能还不如发送时基线的计数多——只按「基线之后第几条
 * user 行」确认回显会把 echo 永久判成未到，乐观镜像滞留成第二条重复气泡。
 */
describe("hasNewUserEcho（尾窗滑动）", () => {
  test("窗口滑到新轮起点、只剩 echo 一行时仍能确认（seq 越过发送时最大 seq）", () => {
    const optimistic = user("你帮我先把 AI 的部分对齐", 76);
    // 发送时窗口：上一轮的 user 行（seq1）+ 尾行（seq75），user 基线计数 1
    const before = [user("上一轮消息", 1), user("旧消息", 70)];
    // echo 到达后的新轮对齐窗口：只剩 echo（seq76），user 行数 = 1 ≤ 基线 1
    const after = [optimistic];
    expect(hasNewUserEcho(before, 1, optimistic, 75)).toBe(false);
    expect(hasNewUserEcho(after, 1, optimistic, 75)).toBe(true);
  });

  test("老消息（seq 不大于基线）不会被误认成 echo", () => {
    const optimistic = user("同一句话", 76);
    const old = [user("同一句话", 10)];
    expect(hasNewUserEcho(old, 0, optimistic, 75)).toBe(false);
  });
});
