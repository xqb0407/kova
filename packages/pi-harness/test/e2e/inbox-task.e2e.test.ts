/**
 * 收件箱任务回投 e2e（mock provider，无模型额度）：
 * 真 sidecar 进程 + 脚本化 OpenAI 兼容端点，验证：
 * 1. 首条用户消息带「交给 Agent」事项芯片 → 轮次收尾后 Inbox 出现 task 条目；
 * 2. `inbox_item` 详情带会话链接、完成态与最终回复；
 * 3. 同一会话后续用户轮（不带芯片）仍更新同一条目，不产生重复行；
 * 4. 删除任务会话（stopReason=session_delete）时不回投停止条目；
 * 5. 普通会话（无芯片）不产生 task 条目；桌面桥载荷（source=null）也能命中。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  bootAgentSession,
  lastUserTextOf,
  type Body,
  type Frame,
  type MockReply,
} from "./harness";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清扫失败非致命 */
    }
  }
});

const INBOX_CHIP =
  ":inbox[修复登录跳转]{name=inbox:external%3Agithub%3Ao%2Fr%2312}";

function router(): (body: Body) => MockReply {
  return (body) => {
    const text = lastUserTextOf(body);
    if (text.includes("第二轮")) return { kind: "text", text: "第二轮结果" };
    return { kind: "text", text: "建议先检查回调里的跳转分支。" };
  };
}

describe("收件箱任务回投", () => {
  test("「交给 Agent」会话完成写入 inbox，刷新区复用同一条目", async () => {
    const booted = await bootAgentSession({
      threadId: "e2e-inbox-task",
      router: router(),
    });
    roots.push(booted.root);
    try {
      // 模拟桌面桥载荷：source 缺省会显式发 null、internal 显式 false
      const reqId = booted.harness.send({
        type: "prompt",
        threadId: "e2e-inbox-task",
        sessionId: booted.sessionId,
        cwd: booted.workspace,
        text: `${INBOX_CHIP}\n\n请先阅读上下文并给出处理方案`,
        internal: false,
        source: null,
      });
      await booted.harness.waitFor(
        (frame) =>
          frame.id === reqId &&
          (frame.chunk as { type?: string } | undefined)?.type === "finish",
        60_000,
        "desktop-like prompt finish",
      );

      const inbox = await booted.harness.command({
        type: "list_inbox",
        filter: { tab: "all" },
      });
      const items = Array.isArray(inbox.items) ? (inbox.items as Frame[]) : [];
      const taskItem = items.find((entry) => entry.kind === "task");
      expect(taskItem).toBeTruthy();
      expect(taskItem?.id).toBe(`task:${booted.sessionId}`);
      expect(String(taskItem?.title ?? "")).toContain("修复登录跳转");
      expect(String(taskItem?.summary ?? "")).toContain("建议先检查回调");
      expect(taskItem?.sessionId).toBe(booted.sessionId);
      expect(taskItem?.meta && (taskItem.meta as Frame).inboxItemId).toBe(
        "external:github:o/r#12",
      );

      const detail = await booted.harness.command({
        type: "inbox_item",
        itemId: String(taskItem?.id ?? ""),
      });
      const taskDetail = detail.detail as
        | {
            kind?: string;
            task?: {
              sessionId?: string;
              status?: string;
              reply?: string;
              inboxItemId?: string;
            };
          }
        | undefined;
      expect(taskDetail?.kind).toBe("task");
      expect(taskDetail?.task?.sessionId).toBe(booted.sessionId);
      expect(taskDetail?.task?.status).toBe("completed");
      expect(taskDetail?.task?.inboxItemId).toBe("external:github:o/r#12");
      expect(taskDetail?.task?.reply).toContain("建议先检查回调");

      // 后续用户轮不带芯片：走进程内缓存关联，更新同一条目而非新建
      await booted.harness.prompt({
        threadId: "e2e-inbox-task",
        sessionId: booted.sessionId,
        cwd: booted.workspace,
        text: "第二轮看看测试",
      });
      const after = await booted.harness.command({
        type: "list_inbox",
        filter: { tab: "all" },
      });
      const afterItems = Array.isArray(after.items)
        ? (after.items as Frame[])
        : [];
      const taskItems = afterItems.filter((entry) => entry.kind === "task");
      expect(taskItems).toHaveLength(1);
      expect(String(taskItems[0]?.summary ?? "")).toContain("第二轮结果");
    } finally {
      booted.harness.stop();
      booted.mock.close();
    }
  }, 60_000);

  test("删除任务会话时不回投停止条目", async () => {
    const booted = await bootAgentSession({
      threadId: "e2e-inbox-task-delete",
      router: () => ({ kind: "text", text: "慢回复", delayMs: 800 }),
    });
    roots.push(booted.root);
    try {
      // 不等 finish：发 prompt 后等 mock 收到请求，再删除会话（abort 原因
      // session_delete）——不应为已删除的会话补「任务已停止」条目
      booted.harness.send({
        type: "prompt",
        threadId: "e2e-inbox-task-delete",
        sessionId: booted.sessionId,
        cwd: booted.workspace,
        text: `${INBOX_CHIP}\n\n慢任务`,
      });
      await booted.mock.waitForRequest(
        (body) => lastUserTextOf(body).includes("慢任务"),
        20_000,
      );
      await booted.harness.command({
        type: "delete_session",
        sessionId: booted.sessionId,
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const inbox = await booted.harness.command({
        type: "list_inbox",
        filter: { tab: "all" },
      });
      const items = Array.isArray(inbox.items) ? (inbox.items as Frame[]) : [];
      expect(items.filter((entry) => entry.kind === "task")).toHaveLength(0);
    } finally {
      booted.harness.stop();
      booted.mock.close();
    }
  }, 60_000);

  test("普通会话（用户消息不含事项芯片）不产生 task 条目", async () => {
    const booted = await bootAgentSession({
      threadId: "e2e-plain-chat",
      router: router(),
    });
    roots.push(booted.root);
    try {
      await booted.harness.prompt({
        threadId: "e2e-plain-chat",
        sessionId: booted.sessionId,
        cwd: booted.workspace,
        text: "你好，解释一下这个函数",
      });
      const inbox = await booted.harness.command({
        type: "list_inbox",
        filter: { tab: "all" },
      });
      const items = Array.isArray(inbox.items) ? (inbox.items as Frame[]) : [];
      expect(items.filter((entry) => entry.kind === "task")).toHaveLength(0);
    } finally {
      booted.harness.stop();
      booted.mock.close();
    }
  }, 60_000);
});
