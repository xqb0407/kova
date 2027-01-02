/**
 * Inbox 详情里「待确认验收标准」卡片的渲染回归。
 *
 * 协议级 e2e（test/e2e/goal-mode.e2e.test.ts）已经覆盖确认/跳过/驳回对应的
 * sidecar 命令；这里只钉住 UI 侧：proposed 状态下清单和三个按钮必须真的渲染
 * 出来，不能在详情里只剩一个「打开」。
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { InboxDetail as InboxDetailData, InboxItem } from "pi-protocol";
import { InboxDetailPanel } from "@/components/inbox/inbox-detail";

const item = {
  id: "goal:s1:g1",
  kind: "goal",
  sourceId: "g1",
  title: "待确认验收标准",
  summary: "把 README 补全",
  state: "open",
  outcome: "pending",
  priority: 0,
  requiresAction: true,
  hasDetail: true,
  actions: ["open", "mark_read"],
  createdAt: new Date().toISOString(),
  threadId: "t-inbox-test",
  sessionId: "s-inbox-test",
} as unknown as InboxItem;

const detail = {
  kind: "goal",
  goal: {
    goal: {
      id: "g1",
      objective: "把 README 补全",
      status: "active",
      statusLine: "待你确认验收标准 · 1k token",
      turnCount: 1,
      maxAutoTurns: 300,
      maxDurationSeconds: 7200,
      timeUsedSeconds: 0,
      acceptanceMode: "manual",
      evidencePolicy: "refs",
      tokensUsed: 1000,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      progress: [],
      acceptance: {
        status: "proposed",
        items: [
          { id: "c1", text: "README 有 API 章节" },
          { id: "c2", text: "pnpm test 全绿" },
        ],
      },
    },
  },
} as unknown as InboxDetailData;

describe("Inbox 目标详情：待确认验收标准", () => {
  test("proposed 状态渲染标准清单与确认/跳过/驳回", () => {
    const html = renderToStaticMarkup(
      <InboxDetailPanel
        item={item}
        detail={detail}
        loading={false}
        error={null}
        embedded
        hideFooter
        onAction={async () => {}}
        onOpenSession={() => {}}
        onArchive={() => {}}
        onMarkUnread={() => {}}
        onRequestDelete={() => {}}
      />,
    );
    expect(html).toContain("验收标准（待你确认）");
    expect(html).toContain("README 有 API 章节");
    expect(html).toContain("pnpm test 全绿");
    expect(html).toContain("确认并开始");
    expect(html).toContain("驳回");
    expect(html).toContain("跳过");
  });

  test("已结算的条目不再渲染决策按钮", () => {
    const resolved = { ...item, state: "done", requiresAction: false } as unknown as InboxItem;
    const html = renderToStaticMarkup(
      <InboxDetailPanel
        item={resolved}
        detail={detail}
        loading={false}
        error={null}
        embedded
        hideFooter
        onAction={async () => {}}
        onOpenSession={() => {}}
        onArchive={() => {}}
        onMarkUnread={() => {}}
        onRequestDelete={() => {}}
      />,
    );
    expect(html).not.toContain("验收标准（待你确认）");
    expect(html).not.toContain("确认并开始");
  });

  test("已暂停但保留 proposed 标准的目标不渲染「确认并开始」（避免点了不开始）", () => {
    const pausedDetail = {
      kind: "goal",
      goal: {
        goal: {
          ...(detail as unknown as { goal: { goal: Record<string, unknown> } }).goal.goal,
          status: "paused",
          statusLine: "已暂停 · 第 1/300 轮 · 1k token",
          pauseReason: "user left goal mode while the goal was running",
        },
      },
    } as unknown as InboxDetailData;
    const pausedItem = {
      ...item,
      title: "目标已暂停",
      actions: ["open", "resume", "mark_read"],
    } as unknown as InboxItem;
    const html = renderToStaticMarkup(
      <InboxDetailPanel
        item={pausedItem}
        detail={pausedDetail}
        loading={false}
        error={null}
        embedded
        hideFooter
        onAction={async () => {}}
        onOpenSession={() => {}}
        onArchive={() => {}}
        onMarkUnread={() => {}}
        onRequestDelete={() => {}}
      />,
    );
    expect(html).not.toContain("验收标准（待你确认）");
    expect(html).not.toContain("确认并开始");
    // 暂停条目仍要能看状态与原因
    expect(html).toContain("已暂停");
  });

  test("不传 embedded 时按阅读窗渲染，不依赖 Dialog 上下文", () => {
    const html = renderToStaticMarkup(
      <InboxDetailPanel
        item={item}
        detail={detail}
        loading={false}
        error={null}
        hideFooter
        onAction={async () => {}}
        onOpenSession={() => {}}
        onArchive={() => {}}
        onMarkUnread={() => {}}
        onRequestDelete={() => {}}
      />,
    );
    expect(html).toContain("待确认验收标准");
  });
});
