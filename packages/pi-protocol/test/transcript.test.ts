/**
 * 转录哨兵判定：子代理报告/停滞提醒注入必须在所有投影层同口径识别。
 * 这里钉死前缀与 message 判定的单源行为（UI 过滤与搜索/索引共用）。
 */
import { describe, expect, test } from "bun:test";
import {
  SUBAGENT_ALERT_PREFIX,
  SUBAGENT_REPORT_PREFIX,
  isSubagentAlertMessage,
  isSubagentAlertText,
  isSubagentReportMessage,
  isSubagentReportText,
} from "../src/index";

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
