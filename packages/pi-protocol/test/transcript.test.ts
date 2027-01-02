/**
 * 转录哨兵判定：子代理报告/停滞提醒注入必须在所有投影层同口径识别。
 * 这里钉死前缀与 message 判定的单源行为（UI 过滤与搜索/索引共用）。
 */
import { describe, expect, test } from "bun:test";
import {
  AUTO_CONTINUE_PREFIX,
  CAPABILITY_REMINDER_PREFIX,
  GOAL_CONTINUE_PREFIX,
  SUBAGENT_ALERT_PREFIX,
  SUBAGENT_REPORT_PREFIX,
  TASK_REPORT_PREFIX,
  isHiddenInjectedUserMessage,
  isHiddenInjectedUserText,
  isInternalAgentReportMessage,
  isInternalAgentReportText,
  isSubagentAlertMessage,
  isSubagentAlertText,
  isSubagentReportMessage,
  isSubagentReportText,
  isTaskReportMessage,
  isTaskReportText,
} from "../src/index";

describe("隐藏注入 user 消息统一门禁", () => {
  test("覆盖全部内部注入前缀", () => {
    for (const text of [
      `${AUTO_CONTINUE_PREFIX}继续`,
      `${GOAL_CONTINUE_PREFIX}Continuing the active goal (turn 2).`,
      `${CAPABILITY_REMINDER_PREFIX}<system-reminder />`,
      `${SUBAGENT_REPORT_PREFIX}reports`,
      `${TASK_REPORT_PREFIX}done`,
      `${SUBAGENT_ALERT_PREFIX}stalled`,
    ]) {
      expect(isHiddenInjectedUserText(text)).toBe(true);
    }
    expect(isHiddenInjectedUserText("普通提问")).toBe(false);
  });

  test("user 消息判定：字符串与 text block 两种 content，非 user 角色不认", () => {
    expect(
      isHiddenInjectedUserMessage({
        role: "user",
        content: `${GOAL_CONTINUE_PREFIX}goal body`,
      }),
    ).toBe(true);
    expect(
      isHiddenInjectedUserMessage({
        role: "user",
        content: [{ type: "text", text: `${AUTO_CONTINUE_PREFIX}continue` }],
      }),
    ).toBe(true);
    expect(
      isHiddenInjectedUserMessage({
        role: "assistant",
        content: `${GOAL_CONTINUE_PREFIX}x`,
      }),
    ).toBe(false);
    expect(isHiddenInjectedUserMessage({ role: "user", content: "普通提问" })).toBe(false);
  });
});

describe("子代理停滞提醒哨兵", () => {
  test("文本判定只认前缀", () => {
    expect(isSubagentAlertText(`${SUBAGENT_ALERT_PREFIX}hello`)).toBe(true);
    expect(isSubagentAlertText("hello [[subagent-alert]]")).toBe(false);
    expect(isSubagentAlertText("[[subagent-report]] hello")).toBe(false);
  });

  test("user 消息判定：字符串与 text block 两种 content", () => {
    expect(
      isSubagentAlertMessage({
        role: "user",
        content: `${SUBAGENT_ALERT_PREFIX}<background-agent-stall />`,
      }),
    ).toBe(true);
    expect(
      isSubagentAlertMessage({
        role: "user",
        content: [{ type: "text", text: `${SUBAGENT_ALERT_PREFIX}x` }],
      }),
    ).toBe(true);
    expect(
      isSubagentAlertMessage({
        role: "assistant",
        content: `${SUBAGENT_ALERT_PREFIX}x`,
      }),
    ).toBe(false);
    expect(isSubagentAlertMessage({ role: "user", content: "normal question" })).toBe(false);
  });
});

describe("后台任务报告哨兵", () => {
  test("task-report 前缀独立判定，且并入统一 agent 报告判定", () => {
    expect(isTaskReportText(`${TASK_REPORT_PREFIX}done`)).toBe(true);
    expect(isTaskReportText(`${SUBAGENT_REPORT_PREFIX}x`)).toBe(false);
    expect(isInternalAgentReportText(`${TASK_REPORT_PREFIX}done`)).toBe(true);
    expect(isInternalAgentReportText(`${SUBAGENT_REPORT_PREFIX}x`)).toBe(true);
    expect(isInternalAgentReportText(`${SUBAGENT_ALERT_PREFIX}x`)).toBe(false);
    expect(
      isTaskReportMessage({
        role: "user",
        content: [{ type: "text", text: `${TASK_REPORT_PREFIX}done` }],
      }),
    ).toBe(true);
    expect(
      isInternalAgentReportMessage({
        role: "user",
        content: `${TASK_REPORT_PREFIX}done`,
      }),
    ).toBe(true);
    expect(
      isInternalAgentReportMessage({ role: "user", content: "普通用户消息" }),
    ).toBe(false);
  });
});

describe("子代理报告哨兵（回归）", () => {
  test("前缀与旧版裸导语都识别", () => {
    expect(isSubagentReportText(`${SUBAGENT_REPORT_PREFIX}reports`)).toBe(true);
    expect(
      isSubagentReportText(
        "Background subagents you started with Task have finished. Their reports follow.",
      ),
    ).toBe(true);
    expect(isSubagentReportText(`${SUBAGENT_ALERT_PREFIX}x`)).toBe(false);
  });

  test("消息判定不串到停滞提醒", () => {
    expect(
      isSubagentReportMessage({ role: "user", content: `${SUBAGENT_ALERT_PREFIX}x` }),
    ).toBe(false);
    expect(
      isSubagentReportMessage({ role: "user", content: `${SUBAGENT_REPORT_PREFIX}x` }),
    ).toBe(true);
  });
});
