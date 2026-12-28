import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { InboxDetail as InboxDetailData, InboxItem } from "pi-protocol";
import { LocalItemDetail } from "@/components/inbox/local-item-detail";

const taskItem = {
  id: "task:s1",
  kind: "task",
  state: "done",
  outcome: "completed",
  priority: 2,
  requiresAction: false,
  title: "任务完成：修复登录跳转",
  summary: "建议先检查回调里的跳转分支。",
  sourceId: "s1",
  sessionId: "s1",
  threadId: "t1",
  createdAt: "2026-12-25T10:00:00.000Z",
  updatedAt: "2026-12-25T10:00:00.000Z",
  actions: ["open", "mark_read", "archive"],
  deepLink: { sessionId: "s1", threadId: "t1" },
  meta: {
    inboxItemId: "external:github:o/r#12",
    ok: true,
    finishedAt: Date.parse("2026-12-25T10:00:00.000Z"),
  },
  hasDetail: true,
} as unknown as InboxItem;

const taskDetail = {
  kind: "task",
  task: {
    sessionId: "s1",
    threadId: "t1",
    inboxItemId: "external:github:o/r#12",
    status: "completed",
    reply: "建议先检查回调里的跳转分支。",
    finishedAt: "2026-12-25T10:00:00.000Z",
  },
} as unknown as InboxDetailData;

describe("收件箱任务完成详情", () => {
  test("渲染最终回复、完成态与打开会话入口", () => {
    const html = renderToStaticMarkup(
      <LocalItemDetail
        item={taskItem}
        detail={taskDetail}
        loading={false}
        error={null}
        readOnly={false}
        onAction={() => {}}
        onOpenSession={() => {}}
        onArchive={() => {}}
        onMarkUnread={() => {}}
        onRequestDelete={() => {}}
      />,
    );
    expect(html).toContain("任务完成：修复登录跳转");
    expect(html).toContain("最终回复");
    expect(html).toContain("建议先检查回调里的跳转分支。");
    expect(html).toContain("打开会话");
  });
});
