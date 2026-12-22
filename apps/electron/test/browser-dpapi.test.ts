/**
 * Windows 导入链路的两块纯逻辑：Local State 里的密钥字段解析、AES-256-GCM 载荷解密。
 * DPAPI 本身要真实 Windows 用户环境，这里不覆盖（调用方失败时落到 notes）。
 */
import { describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { WINDOWS_MASTER_KEY_BYTES, decodeOsCryptKey, decryptWindowsGcm } from "../main/browser-dpapi";

/** 造一个 Windows 形态的 v10 载荷：v10 + 12B nonce + 密文 + 16B tag */
function gcmPayload(plain: string, key: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from("v10", "latin1"), nonce, body, cipher.getAuthTag()]);
}

describe("decodeOsCryptKey", () => {
  test("去掉 DPAPI 前缀后返回密文", () => {
    const blob = randomBytes(64);
    const json = JSON.stringify({
      os_crypt: { encrypted_key: Buffer.concat([Buffer.from("DPAPI", "latin1"), blob]).toString("base64") },
    });
    expect(decodeOsCryptKey(json)?.equals(blob)).toBe(true);
  });

  test("非 JSON / 缺字段 / 无前缀 / 空密文都返回 null", () => {
    expect(decodeOsCryptKey("not json")).toBeNull();
    expect(decodeOsCryptKey("{}")).toBeNull();
    expect(decodeOsCryptKey(JSON.stringify({ os_crypt: {} }))).toBeNull();
    expect(
      decodeOsCryptKey(JSON.stringify({ os_crypt: { encrypted_key: Buffer.from("nope").toString("base64") } })),
    ).toBeNull();
    expect(
      decodeOsCryptKey(JSON.stringify({ os_crypt: { encrypted_key: Buffer.from("DPAPI").toString("base64") } })),
    ).toBeNull();
  });
});

describe("decryptWindowsGcm", () => {
  test("32 字节密钥能解出原文（cookie 与密码同一套格式）", () => {
    const key = randomBytes(WINDOWS_MASTER_KEY_BYTES);
    expect(decryptWindowsGcm(gcmPayload("session=abc; uid=42", key), key)).toBe("session=abc; uid=42");
  });

  test("密钥不对时抛错（调用方按单条跳过）", () => {
    const key = randomBytes(WINDOWS_MASTER_KEY_BYTES);
    const payload = gcmPayload("secret", key);
    expect(() => decryptWindowsGcm(payload, randomBytes(WINDOWS_MASTER_KEY_BYTES))).toThrow();
  });

  test("载荷过短或密钥长度不对时明确报错", () => {
    const key = randomBytes(WINDOWS_MASTER_KEY_BYTES);
    expect(() => decryptWindowsGcm(Buffer.from("v10", "latin1"), key)).toThrow(/too short/);
    expect(() => decryptWindowsGcm(gcmPayload("x", key), randomBytes(16))).toThrow(/must be 32 bytes/);
  });
});
