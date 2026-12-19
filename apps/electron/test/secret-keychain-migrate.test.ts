import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failWrap = false;

// 异步 safeStorage 可用；failWrap 用来模拟钥匙串写入失败。
mock.module("electron", () => ({
  app: {
    getPath: () => tmpdir(),
    getAppPath: () => tmpdir(),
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
      if (failWrap) throw new Error("keychain write failed");
      return Buffer.from(`wrapped:${value}`, "utf8");
    },
    decryptStringAsync: async (buf: Buffer) => ({
      result: buf.toString("utf8").replace(/^wrapped:/, ""),
      shouldReEncrypt: false,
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

/** 预置 0600 明文主密钥（`key:v1:<base64>`），模拟钥匙串曾不可用的存量用户 */
function seedRawKey(dir: string): void {
  const key = randomBytes(32).toString("base64");
  writeFileSync(join(dir, "master.key"), `key:v1:${key}`, { mode: 0o600 });
}

describe("raw 主密钥迁移到系统钥匙串", () => {
  test("包裹成功后删除 0600 明文密钥并切到 system-keychain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kova-secret-migrate-"));
    seedRawKey(dir);
    failWrap = false;

    const { __resetSecretCipherForTests, initSecretCipher, getSecretCipherBackend, encrypt, decrypt } =
      await import("../main/secret");

    __resetSecretCipherForTests();
    const backend = await initSecretCipher(dir);
    expect(backend).toBe("system-keychain");
    expect(getSecretCipherBackend()).toBe("system-keychain");
    expect(existsSync(join(dir, "master.key.safe"))).toBe(true);
    expect(existsSync(join(dir, "master.key"))).toBe(false);

    const ciphertext = encrypt("migrated");
    expect(decrypt(ciphertext)).toEqual({ ok: true, value: "migrated" });
  });

  test("包裹失败时保留 0600 明文密钥，不丢主密钥", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kova-secret-migrate-fail-"));
    seedRawKey(dir);
    failWrap = true;

    const { __resetSecretCipherForTests, initSecretCipher, getSecretCipherBackend } = await import(
      "../main/secret"
    );

    __resetSecretCipherForTests();
    const backend = await initSecretCipher(dir);
    expect(backend).toBe("local-key-file");
    expect(getSecretCipherBackend()).toBe("local-key-file");
    expect(existsSync(join(dir, "master.key.safe"))).toBe(false);
    expect(existsSync(join(dir, "master.key"))).toBe(true);
  });
});
