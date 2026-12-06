import { describe, expect, test } from "bun:test";
import { normalizeContext, type Api, type AssistantMessage, type Message, type Model } from "@earendil-works/pi-ai";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import {
  estimateMessageTokens,
  estimateTextTokens,
} from "@earendil-works/pi-ai/utils/estimate";

function model<T extends Api>(api: T): Model<T> {
  return {
    id: "test-model",
    name: "Test model",
    api,
    provider: "test-provider",
    baseUrl: "https://provider.invalid/v1",
    reasoning: false,
    input: ["text"],
    contextWindow: 32_000,
    maxTokens: 4_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function assistant(api: Api): AssistantMessage {
  return {
    role: "assistant",
    api,
    provider: "test-provider",
    model: "test-model",
    // JSONL drops undefined fields from interrupted or malformed content blocks.
    content: JSON.parse('[{"type":"text"},{"type":"thinking"},{"type":"text","text":"kept"}]'),
    stopReason: "stop",
    timestamp: 1,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

// These guards are Kova patches and must survive each upstream source merge.
describe("vendored pi malformed-content guards", () => {
  test("estimates incomplete assistant blocks without poisoning the session", () => {
    const message = assistant("openai-completions");
    message.content.push(JSON.parse('{"type":"toolCall","id":"call-1","arguments":{}}'));
    expect(estimateMessageTokens(message)).toBe(estimateTextTokens("kept"));
  });

  test("estimates user and tool-result blocks whose text field was lost", () => {
    for (const role of ["user", "toolResult"] as const) {
      const message = JSON.parse(JSON.stringify({
        role,
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: undefined }],
        isError: false,
        timestamp: 1,
      })) as Message;
      const tokens = estimateMessageTokens(message);
      expect(Number.isFinite(tokens)).toBe(true);
      expect(tokens).toBeGreaterThan(0);
    }
  });

  for (const api of ["openai-completions", "anthropic-messages"] as const) {
    test(`${api} skips malformed assistant blocks before sending a request`, async () => {
      let payload: unknown;
      let requests = 0;
      const context = normalizeContext({
        messages: [
          { role: "user" as const, content: "hello", timestamp: 0 },
          assistant(api),
        ],
      });
      const before = JSON.stringify(context);
      const options = {
        apiKey: "test-key",
        maxRetries: 0,
        onPayload: (value: unknown) => {
          payload = value;
          throw new Error("payload captured");
        },
        fetch: Object.assign(async () => {
          requests += 1;
          throw new Error("unexpected network request");
        }, { preconnect() {} }),
      };
      const stream = api === "openai-completions"
        ? streamCompletions(model(api), context, options)
        : streamAnthropic(model(api), context, options);
      const result = await stream.result();

      expect(result.errorMessage).toContain("payload captured");
      expect(payload).toMatchObject({
        messages: expect.arrayContaining([
          {
            role: "assistant",
            content: api === "openai-completions" ? "kept" : [{ type: "text", text: "kept" }],
          },
        ]),
      });
      expect(requests).toBe(0);
      expect(JSON.stringify(context)).toBe(before);
    });
  }
});
