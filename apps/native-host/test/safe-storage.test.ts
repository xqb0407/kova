import { describe, expect, test } from "bun:test";
import {
  encryptOscrypt,
  decryptOscrypt,
  kovaKeychainServiceFor,
} from "../src/safe-storage";

const testPassword = "0123456789abcdef0123456789abcdef";

describe("OSCrypt safeStorage 兼容层", () => {
  test("v10 加解密往返一致，且带 v10 前缀", () => {
    const plain = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString("base64");
    const cipher = encryptOscrypt(plain, testPassword);
    expect(cipher.subarray(0, 3).toString("latin1")).toBe("v10");
    expect(decryptOscrypt(cipher, [testPassword])).toBe(plain);
  });

  test("长度恰为 16 字节倍数时（PKCS7 补齐一整块）也能正确解出", () => {
    for (const len of [0, 1, 15, 16, 17, 31, 32, 44, 48]) {
      const text = "x".repeat(len);
      const cipher = encryptOscrypt(text, testPassword);
      expect(decryptOscrypt(cipher, [testPassword])).toBe(text);
    }
  });

  test("错误密码不会返回伪明文", () => {
    const cipher = encryptOscrypt("hello-world", testPassword);
    expect(decryptOscrypt(cipher, ["wrong-password"])).toBeNull();
  });

  test("Keychain service 推导按目录区分 dev / 正式版，不碰无关 service", () => {
    const prevDataDir = process.env.KOVA_DATA_DIR;
    const prevService = process.env.KOVA_SAFE_STORAGE_SERVICE;
    delete process.env.KOVA_SAFE_STORAGE_SERVICE;
    try {
      expect(kovaKeychainServiceFor("/Users/me/Library/Application Support/com.kova.assistant")).toBe("Kova Safe Storage");
      expect(kovaKeychainServiceFor("/Users/me/Library/Application Support/com.kova.assistant.dev")).toBe("Kova Dev Safe Storage");
      expect(kovaKeychainServiceFor("/tmp/kova-sbx/data")).toBe("Kova Dev Safe Storage");
      expect(kovaKeychainServiceFor("/tmp/random-dir")).toBe("Kova Safe Storage");
      process.env.KOVA_SAFE_STORAGE_SERVICE = "Custom Service";
      expect(kovaKeychainServiceFor("/anything")).toBe("Custom Service");
    } finally {
      if (prevDataDir === undefined) delete process.env.KOVA_DATA_DIR;
      else process.env.KOVA_DATA_DIR = prevDataDir;
      if (prevService === undefined) delete process.env.KOVA_SAFE_STORAGE_SERVICE;
      else process.env.KOVA_SAFE_STORAGE_SERVICE = prevService;
    }
  });

  test("macOS 实机：能解开本机 Kova / Kova Dev 的 master.key.safe 且结果为 32 字节主密钥", () => {
    if (process.platform !== "darwin") return;
    for (const [dir, svc] of [
      [`${process.env.HOME}/Library/Application Support/com.kova.assistant`, "Kova Safe Storage"],
      [`${process.env.HOME}/Library/Application Support/com.kova.assistant.dev`, "Kova Dev Safe Storage"],
    ] as const) {
      const fs = require("node:fs") as typeof import("node:fs");
      const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
      const p = `${dir}/master.key.safe`;
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, "utf8").trim().replace(/^safe:v1:/, "");
      const pass = execFileSync("security", ["find-generic-password", "-s", svc, "-w"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const keyText = decryptOscrypt(Buffer.from(raw, "base64"), [pass]);
      expect(keyText).not.toBeNull();
      expect(Buffer.from(keyText!, "base64").length).toBe(32);
    }
  });
});
