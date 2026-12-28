import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getInboxItem,
  initInbox,
  listInbox,
  resetInboxForTest,
  setInboxBroadcaster,
  setInboxDirForTest,
  upsertInboxItem,
} from "../../src/inbox/store";
import { getInboxDetail } from "../../src/inbox/index";
import { buildSessionTaskItem } from "../../src/inbox/items";
import {
  lastAssistantTextOf,
  parseInboxChipLink,
  recordInboxSessionTaskCompletion,
  resetInboxTaskLinksForTest,
} from "../../src/inbox/session-task";
import { initStorage, sessionPath } from "../../src/storage/storage";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kova-inbox-session-task-"));
  resetInboxForTest();
  resetInboxTaskLinksForTest();
  setInboxDirForTest(join(dir, "sessions", "inbox"));
  initStorage(join(dir, "state.db"), join(dir, "sessions"));
  initInbox({ enabled: true });
  setInboxBroadcaster(null);
});

afterEach(() => {
  resetInboxForTest();
  resetInboxTaskLinksForTest();
});

describe("收件箱任务芯片解析", () => {
  it("解析 :inbox[标题]{name=inbox:<enc>} 并解码 itemId", () => {
    const chip =
      ":inbox[修复登录跳转]{name=inbox:external%3Agithub%3Ao%2Fr%2312}";
    expect(parseInboxChipLink(`请处理 ${chip}\n\n确认前不要改文件`)).toEqual({
      itemId: "external:github:o/r#12",
      label: "修复登录跳转",
    });
  });

  it("兼容旧版含 ] 的芯片 label，且不吞掉后面的正常芯片", () => {
    const legacy =
      ":inbox[[Bug] 登录失败]{name=inbox:external%3Ajira%3AACME-7}";
    expect(parseInboxChipLink(`请处理 ${legacy}`)).toEqual({
      itemId: "external:jira:ACME-7",
      label: "[Bug] 登录失败",
    });
    const normal =
      ":inbox[修复登录跳转]{name=inbox:external%3Agithub%3Ao%2Fr%2312}";
    expect(parseInboxChipLink(`前面的说明\n${normal}`)).toEqual({
      itemId: "external:github:o/r#12",
      label: "修复登录跳转",
    });
  });

  it("无芯片 / 编码损坏返回 null", () => {
    expect(parseInboxChipLink("普通消息")).toBeNull();
    expect(parseInboxChipLink(":inbox[x]{name=inbox:%E0%A4%A}")).toBeNull();
  });

  it("最后一条 assistant 文本：跳过工具行，空文本不回落旧回复", () => {
    const messages = [
      { role: "assistant", content: [{ type: "text", text: "旧回复" }] },
      { role: "assistant", content: [{ type: "toolCall", name: "bash" }] },
    ];
    expect(lastAssistantTextOf(messages)).toBeUndefined();
    expect(
      lastAssistantTextOf([
        { role: "assistant", content: "最终结论" },
      ]),
    ).toBe("最终结论");
  });
});

describe("收件箱任务收尾回投", () => {
  it("带芯片的用户轮收尾写入 task 条目；无芯片会话不产生条目", () => {
    const chip =
      ":inbox[修复登录跳转]{name=inbox:external%3Agithub%3Ao%2Fr%2312}";
    const item = recordInboxSessionTaskCompletion({
      threadId: "t-1",
      sessionId: "s-1",
      userText: `${chip}\n\n请先阅读上下文并给出方案`,
      ok: true,
      reply: "建议先改回调里的跳转分支。",
      startedAt: 1_000,
      finishedAt: 2_000,
    });
    expect(item?.id).toBe("task:s-1");
    expect(item?.title).toBe("任务完成：修复登录跳转");
    expect(item?.summary).toBe("建议先改回调里的跳转分支。");
    expect(item?.meta?.inboxItemId).toBe("external:github:o/r#12");
    expect(getInboxItem("task:s-1")?.state).toBe("done");
    expect(listInbox({ tab: "attention" }).items.map((x) => x.id)).toEqual([
      "task:s-1",
    ]);

    const other = recordInboxSessionTaskCompletion({
      threadId: "t-2",
      sessionId: "s-2",
      userText: "普通对话",
      ok: true,
      reply: "好的",
    });
    expect(other).toBeNull();
    expect(getInboxItem("task:s-2")).toBeUndefined();
  });

  it("同一会话后续轮复用缓存关联，更新同一条目", () => {
    const chip =
      ":inbox[修复登录跳转]{name=inbox:external%3Agithub%3Ao%2Fr%2312}";
    recordInboxSessionTaskCompletion({
      threadId: "t-1",
      sessionId: "s-1",
      userText: chip,
      ok: true,
      reply: "第一轮回复",
    });
    recordInboxSessionTaskCompletion({
      threadId: "t-1",
      sessionId: "s-1",
      userText: "再补一条测试",
      ok: false,
      error: "provider timeout",
    });
    const items = listInbox({ tab: "all" }).items;
    expect(items.filter((x) => x.kind === "task")).toHaveLength(1);
    const item = getInboxItem("task:s-1");
    expect(item?.outcome).toBe("failed");
    expect(item?.requiresAction).toBe(true);
    expect(item?.summary).toBe("provider timeout");
  });

  it("重启后缓存为空，从转录的历史用户消息找回芯片关联", () => {
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const chip =
      ":inbox[补 README]{name=inbox:external%3Ajira%3AACME-7}";
    const rows = [
      {
        type: "message",
        seq: 0,
        ui: null,
        agent: {
          role: "user",
          content: `${chip}\n\n请补全 README`,
          timestamp: 1_000,
        },
      },
    ];
    writeFileSync(
      sessionPath("s-restart"),
      rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    // 模拟 sidecar 重启：进程内关联缓存清空
    resetInboxTaskLinksForTest();
    const item = recordInboxSessionTaskCompletion({
      threadId: "t-restart",
      sessionId: "s-restart",
      userText: "继续",
      ok: true,
      reply: "已补全",
    });
    expect(item?.meta?.inboxItemId).toBe("external:jira:ACME-7");
    expect(item?.title).toBe("任务完成：补 README");
  });

  it("停止的收件箱任务直接置已读进历史", () => {
    const chip =
      ":inbox[修复登录跳转]{name=inbox:external%3Agithub%3Ao%2Fr%2312}";
    recordInboxSessionTaskCompletion({
      threadId: "t-1",
      sessionId: "s-1",
      userText: chip,
      ok: false,
      stopped: true,
    });
    const item = getInboxItem("task:s-1");
    expect(item?.outcome).toBe("stopped");
    expect(item?.readAt).toBeTruthy();
    expect(listInbox({ tab: "attention" }).items).toHaveLength(0);
  });

  it("详情只在完成态读最终回复；失败不混入上一轮旧回复", async () => {
    const rows = [
      {
        type: "message",
        seq: 0,
        ui: null,
        agent: {
          role: "assistant",
          content: [{ type: "text", text: "上一轮的旧回复" }],
          timestamp: 1_000,
        },
      },
    ];
    writeFileSync(
      sessionPath("s-detail"),
      rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    upsertInboxItem(
      buildSessionTaskItem({
        sessionId: "s-detail",
        inboxItemId: "external:github:o/r#1",
        taskTitle: "修复登录",
        ok: true,
        reply: "上一轮的旧回复",
      }),
    );
    const done = await getInboxDetail(getInboxItem("task:s-detail")!);
    expect(done.detail?.kind).toBe("task");
    if (done.detail?.kind === "task") {
      expect(done.detail.task.status).toBe("completed");
      expect(done.detail.task.reply).toBe("上一轮的旧回复");
      expect(done.detail.task.inboxItemId).toBe("external:github:o/r#1");
    }

    upsertInboxItem(
      buildSessionTaskItem({
        sessionId: "s-detail",
        inboxItemId: "external:github:o/r#1",
        taskTitle: "修复登录",
        ok: false,
        error: "provider timeout",
      }),
    );
    const failed = await getInboxDetail(getInboxItem("task:s-detail")!);
    expect(failed.detail?.kind).toBe("task");
    if (failed.detail?.kind === "task") {
      expect(failed.detail.task.status).toBe("failed");
      expect(failed.detail.task.reply).toBeUndefined();
      expect(failed.detail.task.error).toBe("provider timeout");
    }
  });
});
