import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { SttRemoteSettings } from "pi-protocol";
import { getTransport, setTransport } from "../src/storage/hostdb/transport";
import { resetSttConfigForTest } from "../src/voice/config";
// 经 dispatch 走完整注册表：既覆盖命令注册，也避开「直接以 handler 模块为
// 入口」的循环导入次序问题（生产入口 protocol.ts 恒先于 handlers 初始化）
import { dispatch } from "../src/protocol/protocol";

let writeSpy: ReturnType<typeof spyOn> | undefined;
const writes: string[] = [];

function captureStdout(): void {
  writes.length = 0;
  writeSpy = spyOn(process.stdout, "write").mockImplementation(
    ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as never,
  );
}

function lastFrame(): Record<string, unknown> {
  const line = writes.filter((w) => w.trim().startsWith("{")).at(-1) ?? "{}";
  return JSON.parse(line) as Record<string, unknown>;
}

const remote = (patch: Partial<SttRemoteSettings> = {}): SttRemoteSettings => ({
  baseUrl: "https://stt.example/v1",
  model: "whisper-1",
  language: "",
  prompt: "",
  ...patch,
});

const localSettings = {
  enabled: true,
  provider: "local" as const,
  localModelId: "sense-voice-int8",
  remote: remote(),
  requestTimeoutMs: 30_000,
};

const customSettings = {
  ...localSettings,
  provider: "custom" as const,
  remote: remote({ baseUrl: "http://127.0.0.1:9/login" }),
};

const openaiSettings = {
  ...localSettings,
  provider: "openai" as const,
  remote: remote({ baseUrl: "", model: "whisper-1" }),
};

const AUDIO_BASE64 = Buffer.from("fake-wav-bytes-for-test").toString("base64");
const WAV_BYTES = Buffer.alloc(48, 1).toString("base64");

let fetchCalls: { url: string; init: RequestInit }[] = [];
const origFetch = globalThis.fetch;

function stubFetch(respond: () => Response): void {
  fetchCalls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), init: init ?? {} });
    return respond();
  }) as typeof fetch;
}

let credentials = new Map<string, string>();
let prevTransport: ReturnType<typeof getTransport> = null;

function stubStorage(): void {
  credentials = new Map();
  prevTransport = getTransport();
  setTransport(async (kind, params) => {
    const p = (params ?? {}) as Record<string, unknown>;
    if (kind === "credential_get") {
      const key = credentials.get(String(p.provider));
      return key ? { apiKey: key } : null;
    }
    if (kind === "credential_set") {
      credentials.set(String(p.provider), String(p.apiKey));
      return {};
    }
    if (kind === "credential_delete") {
      credentials.delete(String(p.provider));
      return {};
    }
    if (kind === "kv_set") return {};
    if (kind === "kv_get") return null;
    return null;
  });
}

afterEach(() => {
  writeSpy?.mockRestore();
  writeSpy = undefined;
  globalThis.fetch = origFetch;
  setTransport(prevTransport);
  resetSttConfigForTest();
});

describe("语音协议命令", () => {
  test("set_stt → get_stt 往返：自定义端点/模型持久化", async () => {
    stubStorage();
    captureStdout();
    await dispatch("s1", { type: "set_stt", settings: { ...customSettings } });
    const set = lastFrame();
    expect(set.type).toBe("stt");
    expect((set.settings as { provider: string }).provider).toBe("custom");

    await dispatch("s2", { type: "get_stt" });
    const got = lastFrame();
    expect(
      (got.settings as { remote: { baseUrl: string } }).remote.baseUrl,
    ).toBe("http://127.0.0.1:9/login");
    // keys 只回远程 provider，local 不进凭据面
    expect(Object.keys(got.keys as object)).not.toContain("local");
  });

  test("transcribe 守卫：关闭 / 本地 provider 都拒绝", async () => {
    stubStorage();
    captureStdout();
    await dispatch("s3", {
      type: "set_stt",
      settings: { ...customSettings, enabled: false },
    });
    await expect(
      dispatch("t1", {
        type: "transcribe",
        audio: AUDIO_BASE64,
        mimeType: "audio/wav",
      }),
    ).rejects.toThrow(/disabled/);

    await dispatch("s4", { type: "set_stt", settings: { ...localSettings } });
    await expect(
      dispatch("t2", {
        type: "transcribe",
        audio: AUDIO_BASE64,
        mimeType: "audio/wav",
      }),
    ).rejects.toThrow(/desktop host/);
  });

  test("transcribe 按保存配置代理远程并回 transcription 帧", async () => {
    stubStorage();
    stubFetch(
      () =>
        new Response(JSON.stringify({ text: "你好" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    captureStdout();
    await dispatch("s5", { type: "set_stt", settings: { ...customSettings } });
    await dispatch("t3", {
      type: "transcribe",
      audio: AUDIO_BASE64,
      mimeType: "audio/wav",
    });
    const frame = lastFrame();
    expect(frame.type).toBe("transcription");
    expect(frame.text).toBe("你好");
    expect(fetchCalls[0].url).toBe(
      "http://127.0.0.1:9/login/audio/transcriptions",
    );
  });

  test("test_stt 安全边界：草稿换端点不读已存 key", async () => {
    stubStorage();
    credentials.set("stt:openai", "stored-key");
    stubFetch(
      () =>
        new Response(JSON.stringify({ text: "hi" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    captureStdout();
    // 已保存配置是 openai 官方端点
    await dispatch("s6", { type: "set_stt", settings: { ...openaiSettings } });
    writes.length = 0;
    // 草稿把端点换成第三方 → 不得携带已存 key
    await dispatch("t4", {
      type: "test_stt",
      audio: WAV_BYTES,
      mimeType: "audio/wav",
      settings: {
        ...openaiSettings,
        remote: remote({ baseUrl: "https://evil.test/v1" }),
      },
    });
    const frame = lastFrame();
    const result = frame.result as { ok: boolean; errorText?: string };
    expect(result.ok).toBe(false);
    expect(result.errorText).toMatch(/API key/);
    expect(fetchCalls).toHaveLength(0);
  });

  test("test_stt 同端点放行已存 key；set_stt_key 写/清与掩码", async () => {
    stubStorage();
    stubFetch(
      () =>
        new Response(JSON.stringify({ text: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    captureStdout();
    await dispatch("s7", { type: "set_stt", settings: { ...openaiSettings } });
    credentials.set("stt:openai", "sk-secret");
    writes.length = 0;
    await dispatch("t5", {
      type: "test_stt",
      audio: WAV_BYTES,
      mimeType: "audio/wav",
    });
    const okFrame = lastFrame();
    expect((okFrame.result as { ok: boolean }).ok).toBe(true);
    expect(fetchCalls[0].url).toBe(
      "https://api.openai.com/v1/audio/transcriptions",
    );
    expect(
      (fetchCalls[0].init.headers as Record<string, string>).Authorization,
    ).toBe("Bearer sk-secret");

    writes.length = 0;
    await dispatch("k1", {
      type: "set_stt_key",
      providerId: "openai",
      apiKey: "sk-secret",
    });
    const keyFrame = lastFrame();
    expect(keyFrame).toMatchObject({
      type: "stt_key",
      providerId: "openai",
      hasKey: true,
    });
    expect(String(keyFrame.masked)).toContain("*");
    expect(credentials.get("stt:openai")).toBe("sk-secret");

    writes.length = 0;
    await dispatch("k2", { type: "set_stt_key", providerId: "openai", clear: true });
    expect(lastFrame()).toMatchObject({ type: "stt_key", hasKey: false });
    expect(credentials.has("stt:openai")).toBe(false);
  });

  test("set_stt_key 拒绝 local 与未知 provider", async () => {
    await expect(
      dispatch("k3", { type: "set_stt_key", providerId: "local", apiKey: "x" }),
    ).rejects.toThrow(/unknown provider/);
    await expect(
      dispatch("k4", { type: "set_stt_key", providerId: "not-a-kind", apiKey: "x" }),
    ).rejects.toThrow(/unknown provider/);
  });
});
