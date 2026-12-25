import { describe, expect, it } from "bun:test";
import {
  buildAutomationItem,
  buildBackgroundTaskItem,
  buildExternalInboxItem,
  buildSessionTaskItem,
} from "../../src/inbox/items";

describe("inbox item builders", () => {
  it("外部工作项：provider/key/url 预留字段与聚合 ID", () => {
    const item = buildExternalInboxItem({
      provider: "github",
      key: "o/r#12",
      type: "issue",
      title: "Fix login redirect",
      summary: "redirect loop on Safari",
      url: "https://github.com/o/r/issues/12",
      status: "open",
      sourceName: "o/r",
    });
    expect(item.id).toBe("external:github:o/r#12");
    expect(item.kind).toBe("external");
    expect(item.state).toBe("done");
    expect(item.outcome).toBe("resolved");
    expect(item.external?.provider).toBe("github");
    expect(item.external?.status).toBe("open");
    expect(item.deepLink?.url).toBe("https://github.com/o/r/issues/12");
    expect(item.actions).toEqual(["open", "mark_read", "archive"]);
  });

  it("外部工作项：idKey 只影响稳定 ID，展示编号仍用 key", () => {
    const item = buildExternalInboxItem({
      provider: "jira",
      idKey: "acme.atlassian.net/ACME-7",
      key: "ACME-7",
      type: "ticket",
      title: "Login fails",
      url: "https://acme.atlassian.net/browse/ACME-7",
      requiresAction: true,
      connectorId: "jira",
      reason: "assigned",
      externalId: "10042",
    });
    expect(item.id).toBe("external:jira:acme.atlassian.net/ACME-7");
    expect(item.sourceId).toBe("acme.atlassian.net/ACME-7");
    expect(item.external?.key).toBe("ACME-7");
    expect(item.external?.reason).toBe("assigned");
    expect(item.external?.externalId).toBe("10042");
    expect(item.meta?.connectorId).toBe("jira");
    expect(item.meta?.externalId).toBe("10042");
    expect(item.state).toBe("done");
    expect(item.outcome).toBe("needs_action");
    expect(item.requiresAction).toBe(true);
    expect(item.priority).toBe(1);
  });

  it("外部 URL 只接受 http(s)，拒绝 javascript/file", () => {
    const item = buildExternalInboxItem({
      provider: "jira",
      key: "JIRA-2",
      title: "ticket",
      url: "javascript:alert(1)",
    });
    expect(item.deepLink?.url).toBeUndefined();
    expect(item.external?.url).toBeUndefined();
  });

  it("外部 adapter 传坏时间时回落合法 ISO，不产生 NaN 排序", () => {
    const item = buildExternalInboxItem({
      provider: "jira",
      key: "JIRA-1",
      title: "ticket",
      createdAt: "not-a-date",
    });
    expect(Number.isFinite(Date.parse(item.createdAt))).toBe(true);
  });

  it("用户 Stop 的自动化运行是 stopped 历史项，不要求重跑", () => {
    const item = buildAutomationItem({
      taskId: "t1",
      taskName: "每日天气",
      runId: "r2",
      ok: false,
      stopped: true,
      error: "run aborted by stop request",
    });
    expect(item.state).toBe("done");
    expect(item.outcome).toBe("stopped");
    expect(item.requiresAction).toBe(false);
    expect(item.actions).not.toContain("retry");
    expect(item.title).toContain("已停止");
  });

  it("自动化任务名进 meta 前也脱敏", () => {
    const item = buildAutomationItem({
      taskId: "t1",
      taskName: "release token=secret123",
      runId: "r1",
      ok: false,
      error: "boom",
    });
    expect(item.title).toContain("自动化失败");
    expect(String(item.meta?.taskName)).not.toContain("secret123");
    expect(String(item.meta?.taskName)).toContain("token=***");
  });

  it("收件箱任务完成：done/completed，P2，摘要取最终回复并带会话深链", () => {
    const item = buildSessionTaskItem({
      sessionId: "s-1",
      threadId: "t-1",
      inboxItemId: "external:github:o/r#12",
      taskTitle: "Fix login redirect",
      ok: true,
      reply: "已修复并补了测试。",
      startedAt: 1_000,
      finishedAt: 2_000,
      turnId: "req-1",
    });
    expect(item.id).toBe("task:s-1");
    expect(item.kind).toBe("task");
    expect(item.state).toBe("done");
    expect(item.outcome).toBe("completed");
    expect(item.requiresAction).toBe(false);
    expect(item.priority).toBe(2);
    expect(item.title).toBe("任务完成：Fix login redirect");
    expect(item.summary).toBe("已修复并补了测试。");
    expect(item.sourceId).toBe("s-1");
    expect(item.sessionId).toBe("s-1");
    expect(item.deepLink).toEqual({ sessionId: "s-1", threadId: "t-1" });
    expect(item.meta?.inboxItemId).toBe("external:github:o/r#12");
    expect(item.meta?.startedAt).toBe(1_000);
    expect(item.meta?.finishedAt).toBe(2_000);
    expect(item.actions).toEqual(["open", "mark_read", "archive"]);
  });

  it("收件箱任务失败：P1、requiresAction，摘要取错误信息", () => {
    const item = buildSessionTaskItem({
      sessionId: "s-2",
      ok: false,
      error: "boom",
    });
    expect(item.id).toBe("task:s-2");
    expect(item.outcome).toBe("failed");
    expect(item.requiresAction).toBe(true);
    expect(item.priority).toBe(1);
    expect(item.title).toBe("任务失败：收件箱任务");
    expect(item.summary).toBe("boom");
  });

  it("收件箱任务停止：stopped 且不要求动作", () => {
    const item = buildSessionTaskItem({
      sessionId: "s-3",
      ok: false,
      stopped: true,
    });
    expect(item.outcome).toBe("stopped");
    expect(item.requiresAction).toBe(false);
    expect(item.title).toBe("任务已停止：收件箱任务");
    expect(item.summary).toBe("运行被手动停止");
  });

  it("收件箱任务标题清洗后为空回落默认名", () => {
    const item = buildSessionTaskItem({
      sessionId: "s-4",
      taskTitle: "\u0000\u0001\n",
      ok: true,
    });
    expect(item.title).toBe("任务完成：收件箱任务");
  });

  it("后台任务被信号杀死（exitCode=null）按失败处理", () => {
    const item = buildBackgroundTaskItem({
      taskId: 2,
      command: "sleep 100",
      source: "explicit",
      startedAt: Date.now(),
      exitCode: null,
      threadId: "t1",
    });
    expect(item.outcome).toBe("failed");
    expect(item.requiresAction).toBe(true);
    expect(item.title).toBe("后台命令失败");
  });

  it("后台任务时间坏掉时回落合法 ISO", () => {
    const item = buildBackgroundTaskItem({
      taskId: 1,
      command: "npm test",
      source: "explicit",
      startedAt: Number.NaN,
      exitCode: 1,
      threadId: "t1",
    });
    expect(Number.isFinite(Date.parse(item.createdAt))).toBe(true);
    expect(item.outcome).toBe("failed");
  });
});
