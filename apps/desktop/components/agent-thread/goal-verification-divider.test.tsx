/**
 * 目标完成验收分隔线的文案回归（四态）：
 * - passed：验收通过；
 * - notSatisfied：验收未通过 + 原因 + 下一步；
 * - failedOpen：验收器异常（按已有证据通过），不静默；
 * - cancelled：验收取消。
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  GoalVerificationDivider,
  goalVerificationDataFromMessage,
} from "@/components/agent-thread/goal-verification-divider";

describe("GoalVerificationDivider", () => {
  test("passed：显示轮次与通过状态", () => {
    const html = renderToStaticMarkup(
      <GoalVerificationDivider
        data={{
          goalId: "g1",
          iteration: 2,
          status: "passed",
          passed: true,
          reason: "全部验收标准满足",
          nextAction: "可选：以后再看性能",
          verifierModel: "anthropic/claude-sonnet",
          tokensUsed: 321,
        }}
      />,
    );
    expect(html).toContain("第 2 轮验收通过");
    expect(html).toContain("全部验收标准满足");
    expect(html).toContain("验收模型 anthropic/claude-sonnet");
    expect(html).toContain("321 token");
    expect(html).toContain('data-status="passed"');
    // 已通过的验收不展示「下一步」，避免误以为还没做完
    expect(html).not.toContain("下一步");
  });

  test("notSatisfied：同时展示未通过原因与下一步", () => {
    const html = renderToStaticMarkup(
      <GoalVerificationDivider
        data={{
          iteration: 1,
          status: "notSatisfied",
          passed: false,
          reason: "缺少测试结果",
          nextAction: "运行 bun test 并贴出结果",
        }}
      />,
    );
    expect(html).toContain("第 1 轮验收未通过");
    expect(html).toContain("缺少测试结果");
    expect(html).toContain("下一步：运行 bun test 并贴出结果");
    expect(html).toContain('data-status="notSatisfied"');
  });

  test("failedOpen 与 cancelled 的文案明确区分失败语义", () => {
    const failedOpen = renderToStaticMarkup(
      <GoalVerificationDivider
        data={{
          iteration: 3,
          status: "failedOpen",
          passed: true,
          reason: "verifier returned invalid JSON",
        }}
      />,
    );
    expect(failedOpen).toContain("第 3 轮验收器异常，按已有证据通过");
    expect(failedOpen).toContain("verifier returned invalid JSON");

    const cancelled = renderToStaticMarkup(
      <GoalVerificationDivider
        data={{
          iteration: 4,
          status: "cancelled",
          passed: false,
          reason: "goal state changed while editing",
        }}
      />,
    );
    expect(cancelled).toContain("第 4 轮验收已取消");
    expect(cancelled).toContain("goal state changed while editing");
  });

  test("从消息 content 读取 data part 载荷（无 part 返回 null）", () => {
    expect(
      goalVerificationDataFromMessage({
        content: [{ type: "text" }],
      }),
    ).toBeNull();
    expect(
      goalVerificationDataFromMessage({
        content: [
          {
            type: "data",
            name: "goal-verification",
            data: { status: "passed", iteration: 1, reason: "ok" },
          },
        ],
      }),
    ).toEqual({ status: "passed", iteration: 1, reason: "ok" });
  });
});
