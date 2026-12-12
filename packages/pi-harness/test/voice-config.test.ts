import { afterEach, describe, expect, test } from "bun:test";
import {
  allowsStoredSttKey,
  DEFAULT_STT_CONFIG,
  normalizeSttConfig,
  resetSttConfigForTest,
  sttRemoteEffectiveEndpoint,
} from "../src/voice/config";

afterEach(() => resetSttConfigForTest());

describe("语音输入配置归一化", () => {
  test("默认：本地 SenseVoice（轻量）、开、30s", () => {
    expect(DEFAULT_STT_CONFIG.enabled).toBe(true);
    expect(DEFAULT_STT_CONFIG.provider).toBe("local");
    expect(DEFAULT_STT_CONFIG.localModelId).toBe("sense-voice-int8");
    expect(DEFAULT_STT_CONFIG.requestTimeoutMs).toBe(30_000);
    expect(DEFAULT_STT_CONFIG.localDownloadMirror).toBe("");
  });

  test("镜像前缀：非法/非 http 回落空串，合法值去尾斜杠", () => {
    const invalid = normalizeSttConfig({ localDownloadMirror: "ftp://x" });
    expect(invalid.localDownloadMirror).toBe("");

    const valid = normalizeSttConfig({
      localDownloadMirror: "https://mirror.ghproxy.com///",
    });
    expect(valid.localDownloadMirror).toBe("https://mirror.ghproxy.com");
  });

  test("未知 provider 回落 local；缺 remote 字段补默认；apiKey 不进配置", () => {
    const fallback = normalizeSttConfig({});
    expect(fallback.provider).toBe("local");
    expect(fallback.remote.model).toBe("whisper-1");

    const unknown = normalizeSttConfig({ provider: "not-a-provider" });
    expect(unknown.provider).toBe("local");

    const config = normalizeSttConfig({
      enabled: false,
      provider: "groq",
      localModelId: "  sense-voice-int8  ",
      remote: {
        baseUrl: "  https://example.test/v1  ",
        model: "whisper-large-v3-turbo",
        language: " zh ",
        prompt: "Kova",
        apiKey: "secret-should-drop",
      },
      requestTimeoutMs: 999,
    });
    expect(config.enabled).toBe(false);
    expect(config.provider).toBe("groq");
    expect(config.localModelId).toBe("sense-voice-int8");
    expect(config.remote.baseUrl).toBe("https://example.test/v1");
    expect(config.remote.language).toBe("zh");
    expect("apiKey" in (config.remote as object)).toBe(false);
    // 低于下限夹到 3s
    expect(config.requestTimeoutMs).toBe(3_000);
  });

  test("远程端点：留空回落预置官方端点；custom 留空为空", () => {
    expect(
      sttRemoteEffectiveEndpoint({
        provider: "openai",
        remote: { baseUrl: "" },
      }),
    ).toBe("https://api.openai.com/v1");
    expect(
      sttRemoteEffectiveEndpoint({
        provider: "custom",
        remote: { baseUrl: "" },
      }),
    ).toBe("");
    expect(
      sttRemoteEffectiveEndpoint({
        provider: "custom",
        remote: { baseUrl: "https://my-whisper.test/v1/" },
      }),
    ).toBe("https://my-whisper.test/v1");
  });

  test("已存 key 只在端点未变或仍是官方端点时可用于测试", () => {
    const saved = normalizeSttConfig({
      provider: "openai",
      remote: { baseUrl: "", model: "whisper-1" },
    });
    expect(allowsStoredSttKey(saved, saved)).toBe(true);
    expect(
      allowsStoredSttKey(
        { ...saved, remote: { ...saved.remote, baseUrl: "https://evil.test/v1" } },
        saved,
      ),
    ).toBe(false);
    // 切到同端点的其它服务不在同一凭据桶，但不属于本函数职责；这里确认官方端点放行
    const groqOfficial = normalizeSttConfig({
      provider: "groq",
      remote: { baseUrl: "", model: "whisper-large-v3-turbo" },
    });
    expect(allowsStoredSttKey(groqOfficial, groqOfficial)).toBe(true);
  });
});
