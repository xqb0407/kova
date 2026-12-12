import { afterEach, describe, expect, test } from "bun:test";
import type { SttRemoteSettings } from "pi-protocol";
import {
  runSttTranscribe,
  sttTranscriptionEndpoint,
} from "../src/voice/transcribe";

const remote = (patch: Partial<SttRemoteSettings> = {}): SttRemoteSettings => ({
  baseUrl: "https://stt.example/v1",
  model: "whisper-1",
  language: "",
  prompt: "",
  ...patch,
});

const AUDIO = {
  base64: Buffer.from("fake-wave-bytes").toString("base64"),
  mimeType: "audio/wav",
};

type FetchCall = { url: string; init: RequestInit };

const origFetch = globalThis.fetch;
let calls: FetchCall[] = [];

function stubFetch(
  respond: (call: FetchCall) => Response | Promise<Response>,
): void {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = origFetch;
});

describe("远程语音转写", () => {
  test("端点拼接：基址补 /audio/transcriptions，完整端点不重复补", () => {
    expect(sttTranscriptionEndpoint("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/audio/transcriptions",
    );
    expect(
      sttTranscriptionEndpoint(
        "https://api.openai.com/v1/audio/transcriptions/",
      ),
    ).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(sttTranscriptionEndpoint("")).toBe("");
  });

  test("multipart：带 Bearer、模型与语言；解析 JSON text", async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ text: "你好，世界" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const result = await runSttTranscribe(AUDIO, {
      provider: "openai",
      remote: remote({ language: "zh" }),
      timeoutMs: 5_000,
      apiKeyOverride: "sk-test",
    });
    expect(result.text).toBe("你好，世界");
    const [call] = calls;
    expect(call.url).toBe("https://stt.example/v1/audio/transcriptions");
    expect(call.init.method).toBe("POST");
    const headers = call.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-test");
    expect(headers["Content-Type"]).toBeUndefined();

    const form = call.init.body as FormData;
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("language")).toBe("zh");
    expect(form.get("response_format")).toBe("json");
    expect(form.get("prompt")).toBeNull();
    expect(form.get("file")).toBeInstanceOf(Blob);
  });

  test("plain text 响应也收；prompt 仅在显式填写时发送", async () => {
    stubFetch(() => new Response("  hello world  ", { status: 200 }));
    const result = await runSttTranscribe(AUDIO, {
      provider: "groq",
      remote: remote({ baseUrl: "", model: "whisper-large-v3-turbo", prompt: "Kova" }),
      timeoutMs: 5_000,
      apiKeyOverride: "gsk-test",
    });
    expect(result.text).toBe("hello world");
    const form = calls[0].init.body as FormData;
    expect(form.get("prompt")).toBe("Kova");
    // groq 留空 baseUrl 时回落官方端点
    expect(calls[0].url).toBe(
      "https://api.groq.com/openai/v1/audio/transcriptions",
    );
  });

  test("HTTP 错误带出服务端原因", async () => {
    stubFetch(
      () =>
        new Response("invalid api key", {
          status: 401,
          headers: { "content-type": "text/plain" },
        }),
    );
    await expect(
      runSttTranscribe(AUDIO, {
        provider: "openai",
        remote: remote(),
        timeoutMs: 5_000,
        apiKeyOverride: "sk-secret",
      }),
    ).rejects.toThrow(/HTTP 401 invalid api key/);
  });

  test("本地 provider 不走远程；缺 key 明确报错；空音频拒绝", async () => {
    await expect(
      runSttTranscribe(AUDIO, {
        provider: "local",
        remote: remote(),
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/desktop host/);

    await expect(
      runSttTranscribe(AUDIO, {
        provider: "openai",
        remote: remote(),
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/API key/);

    await expect(
      runSttTranscribe({ base64: "", mimeType: "audio/wav" }, {
        provider: "custom",
        remote: remote({ baseUrl: "https://self-hosted.test/v1" }),
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/audio is empty/);
  });
});
