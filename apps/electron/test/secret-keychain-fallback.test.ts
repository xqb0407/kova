import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "kova-secret-fallback-"));

// 异步 safeStorage 不可用：必须退回 0600 master.key，且不能生成 master.key.safe。
mock.module("electron", () => ({
  app: {
    getPath: () => dataDir,
    getAppPath: () => dataDir,
    isPackaged: false,
    setName: () => {},
    setPath: () => {},
  },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => false,
    encryptStringAsync: async () => {
      throw new Error("keychain unavailable");
    },
    decryptStringAsync: async () => {
      throw new Error("keychain unavailable");
    },
    getSelectedStorageBackend: () => "basic_text",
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

describe("safeStorage 异步不可用回退", () => {
  test("退回 0600 master.key 且加解密可用", async () => {
    const { __resetSecretCipherForTests, initSecretCipher, getSecretCipherBackend, encrypt, decrypt } =
      await import("../main/secret");

    __resetSecretCipherForTests();
    const backend = await initSecretCipher(dataDir);
    expect(backend).toBe("local-key-file");
    expect(getSecretCipherBackend()).toBe("local-key-file");
    expect(existsSync(join(dataDir, "master.key"))).toBe(true);
    expect(existsSync(join(dataDir, "master.key.safe"))).toBe(false);

    const ciphertext = encrypt("fallback-roundtrip");
    expect(decrypt(ciphertext)).toEqual({ ok: true, value: "fallback-roundtrip" });
  });
});
