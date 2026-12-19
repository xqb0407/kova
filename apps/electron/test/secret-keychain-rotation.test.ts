import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "kova-secret-rotation-"));
/** 模拟系统钥匙串当前能解出的主密钥（32 字节 base64） */
const oldKeyText = randomBytes(32).toString("base64");

let lastWrappedInput = "";

// safeStorage 异步 API：decryptStringAsync 报告 shouldReEncrypt=true，
// 表示系统钥匙串已完成密钥轮换，initSecretCipher 应该用新密钥重包裹文件。
mock.module("electron", () => ({
  app: {
    getPath: () => dataDir,
    getAppPath: () => dataDir,
    isPackaged: false,
    setName: () => {},
    setPath: () => {},
  },
  // mock.module 是进程级全局的：先注册的壳会被后续测试文件继承，data.ts 的
  // `import { shell }` 要求这里也补齐，否则整包测试后段会报 Export named 'shell'。
  shell: { openPath: async () => "", openExternal: async () => {} },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => {
      lastWrappedInput = value;
      return Buffer.from(`rotated:${value}`, "utf8");
    },
    decryptStringAsync: async () => ({
      result: oldKeyText,
      shouldReEncrypt: true,
    }),
    getSelectedStorageBackend: () => "unknown",
  },
}));

const prevLogLevel = process.env.KOVA_LOG_LEVEL;

beforeAll(() => {
  process.env.KOVA_LOG_LEVEL = "off";
});

afterAll(() => {
  if (prevLogLevel === undefined) delete process.env.KOVA_LOG_LEVEL;
  else process.env.KOVA_LOG_LEVEL = prevLogLevel;
});

describe("safeStorage 异步密钥轮换", () => {
  test("shouldReEncrypt=true 时用新密钥重包裹 master.key.safe", async () => {
    const safePath = join(dataDir, "master.key.safe");
    writeFileSync(
      safePath,
      `safe:v1:${Buffer.from("old-wrapped").toString("base64")}`,
      { mode: 0o600 },
    );

    const {
      __resetSecretCipherForTests,
      initSecretCipher,
      isSecretCipherReady,
      getSecretCipherBackend,
      encrypt,
      decrypt,
    } = await import("../main/secret");

    __resetSecretCipherForTests();
    const backend = await initSecretCipher(dataDir);
    expect(backend).toBe("system-keychain");
    expect(isSecretCipherReady()).toBe(true);
    expect(getSecretCipherBackend()).toBe("system-keychain");

    // 重包裹收到的是解出的主密钥明文，写回文件的是新密文
    expect(lastWrappedInput).toBe(oldKeyText);
    const stored = readFileSync(safePath, "utf8");
    expect(stored.startsWith("safe:v1:")).toBe(true);
    expect(Buffer.from(stored.slice("safe:v1:".length), "base64").toString("utf8")).toBe(
      `rotated:${oldKeyText}`,
    );

    const ciphertext = encrypt("roundtrip");
    expect(decrypt(ciphertext)).toEqual({ ok: true, value: "roundtrip" });
  });
});
