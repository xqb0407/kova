/**
 * agent 浏览器能力的站点级授权（P4）决策表测试：纯判断，不碰 electron / 弹窗。
 */
import { describe, expect, test } from "bun:test";
import {
  AGENT_DEBUG_PERMISSION,
  agentDebugDeniedMessage,
  agentDebugGrantKey,
  agentDebugOrigin,
  defaultAgentDebugDecision,
  isAgentDebugPermission,
  resolveAgentDebugDecision,
} from "../main/browser-debug-policy";

describe("默认口径", () => {
  test("三种能力默认都放行（不打断用户让 agent 驱动的流程）", () => {
    expect(defaultAgentDebugDecision("console")).toBe("allow");
    expect(defaultAgentDebugDecision("network")).toBe("allow");
    expect(defaultAgentDebugDecision("evaluate")).toBe("allow");
  });

  test("键名带 agent. 前缀，与网页权限同库不同维度", () => {
    expect(AGENT_DEBUG_PERMISSION.evaluate).toBe("agent.evaluate");
    expect(isAgentDebugPermission("agent.network")).toBe(true);
    expect(isAgentDebugPermission("geolocation")).toBe(false);
  });
});

describe("决策表", () => {
  test("显式 deny 最高优先级（会话内也不会被临时允许盖掉）", () => {
    expect(
      resolveAgentDebugDecision({ capability: "evaluate", recorded: "deny", sessionGranted: true }),
    ).toBe("deny");
  });

  test("显式 allow 直接放行", () => {
    expect(resolveAgentDebugDecision({ capability: "evaluate", recorded: "allow" })).toBe("allow");
  });

  test("显式 ask（每次询问）优先于会话临时授权：收紧是明确意图", () => {
    expect(
      resolveAgentDebugDecision({ capability: "evaluate", recorded: "ask", sessionGranted: true }),
    ).toBe("ask");
  });

  test("会话内允许只影响问与不问，不改变默认值", () => {
    expect(resolveAgentDebugDecision({ capability: "evaluate", sessionGranted: true })).toBe("allow");
    expect(resolveAgentDebugDecision({ capability: "console", sessionGranted: true })).toBe("allow");
  });

  test("没有记录时全部落到默认放行", () => {
    expect(resolveAgentDebugDecision({ capability: "evaluate" })).toBe("allow");
    expect(resolveAgentDebugDecision({ capability: "console" })).toBe("allow");
  });
});

describe("origin 与文案", () => {
  test("授权主体是 origin：路径/查询不参与判定", () => {
    expect(agentDebugOrigin("https://app.example.com/login?x=1")).toBe("https://app.example.com");
    // 本地文件页没有 http origin，但仍是可授权的站点（否则本地预览页永远用不了 evaluate）
    expect(agentDebugOrigin("file:///tmp/a.html")).toBe("file://");
    expect(agentDebugOrigin("about:blank")).toBe("");
  });

  test("拒绝文案点名站点、说明不要绕过、给出下一步", () => {
    const message = agentDebugDeniedMessage("https://app.example.com", "evaluate");
    expect(message).toContain("https://app.example.com");
    expect(message).toContain("browser_evaluate");
    expect(message).toContain("Do not try to bypass");
  });

  test("会话授权键包含 origin 与能力键（不同站点/能力互不串）", () => {
    expect(agentDebugGrantKey("https://a.dev", "evaluate")).toBe("https://a.dev|agent.evaluate");
    expect(agentDebugGrantKey("https://a.dev", "console")).toBe("https://a.dev|agent.console");
  });
});
