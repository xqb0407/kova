import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { strictToolRejectionReason } from "@earendil-works/pi-ai/api/strict-tool-rejections";
import { usesGoogleThinkingLevel } from "@earendil-works/pi-ai/api/google-shared";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

function googleModel(
  id: string,
  compat?: Model<"google-generative-ai">["compat"],
): Model<"google-generative-ai"> {
  return {
    id,
    name: id,
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com",
    reasoning: true,
    input: ["text"],
    contextWindow: 1_000_000,
    maxTokens: 8_192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(compat ? { compat } : {}),
  };
}

function assistantError(errorMessage?: string): AssistantMessage {
  return {
    role: "assistant",
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-5-6",
    content: [],
    stopReason: errorMessage ? "error" : "stop",
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: 1,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

// 这三条是 1.12.0 vendored 进来的上游行为，Kova 依赖它们但没有上游测试。
// 用纯函数把语义钉住：re-vendor 三方合并若弄丢，这里会直接红。
describe("vendored pi 1.12 行为兜底", () => {
  test("strictToolRejectionReason 区分限额、schema 关键字与无关错误", () => {
    expect(strictToolRejectionReason("Too many strict tools (20)")).toBe(
      "strict_tool_limits_exceeded",
    );
    expect(
      strictToolRejectionReason(
        "tools.create_ticket.input_schema: property 'nullable' is not supported, " +
          "because it is not a JSON Schema keyword. Remove it.",
      ),
    ).toBe("strict_tool_schema_unsupported");
    expect(strictToolRejectionReason("invalid x-api-key")).toBeUndefined();
  });

  test("usesGoogleThinkingLevel 优先读 compat.thinkingConfig，缺省才按模型 ID 猜", () => {
    // compat 明确声明时，模型 ID 不再参与判断
    expect(
      usesGoogleThinkingLevel(googleModel("gemini-3.5-flash", { thinkingConfig: "budget" })),
    ).toBe(false);
    expect(
      usesGoogleThinkingLevel(googleModel("custom-model", { thinkingConfig: "level" })),
    ).toBe(true);
    // 没有 compat 才回落到 ID 判定
    expect(usesGoogleThinkingLevel(googleModel("gemini-3.5-flash"))).toBe(true);
    // 无版本号 ID 判不出来——这正是 1.11 把判定搬进目录数据的原因
    expect(usesGoogleThinkingLevel(googleModel("gemini-helium"))).toBe(false);
    expect(
      usesGoogleThinkingLevel(googleModel("gemini-helium", { thinkingConfig: "level" })),
    ).toBe(true);
  });

  test("isRetryableAssistantError 把 schema_enforcement_failed 当可重试", () => {
    expect(
      isRetryableAssistantError(
        assistantError(
          "Claude's output did not match a strict schema (schema_enforcement_failed); " +
            "the request can be sent again",
        ),
      ),
    ).toBe(true);
    // 配额耗尽仍是确定性失败
    expect(
      isRetryableAssistantError(assistantError("429 insufficient_quota: quota exceeded")),
    ).toBe(false);
    // 没有错误文本 / 非 error 停止原因不重试
    expect(isRetryableAssistantError(assistantError())).toBe(false);
  });
});
