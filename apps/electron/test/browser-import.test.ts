/**
 * 登录态导入（P3a）的纯逻辑测试：不碰真实浏览器、不碰钥匙串。
 * 用自己生成的 v10 密文做加解密往返（与 Chromium 的 AES-128-CBC + PKCS#7 同形），
 * 并覆盖 app-bound(v20) 跳过、时间戳换算、samesite 映射与「只读拷贝」读取路径。
 */
import { describe, expect, test } from "bun:test";
import { createCipheriv, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginImportKeychainRefresh,
  chromiumExpiryToUnix,
  decryptCookieValue,
  deriveCookieKey,
  describeImportReadError,
  listCookieSources,
  readCookieRows,
  resetImportKeychainRefreshForTest,
  sameSiteFromChromium,
} from "../main/browser-cookie-store";
import { openDb } from "../main/db";

/** 按 Chromium 的形态加密：v10 前缀 + IV 16 空格 + AES-128-CBC(PKCS#7) */
function encryptV10(plain: string, key: Buffer): Uint8Array {
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from("v10", "latin1"), cipher.update(plain, "utf8"), cipher.final()]);
}

describe("导入会话内的钥匙串刷新去重", () => {
  test("同一次点击的第二个导入入口不再刷新缓存（不会弹第二次授权）", () => {
    resetImportKeychainRefreshForTest();
    expect(beginImportKeychainRefresh(1_000)).toBe(true);
    // 设置页先 import_cookies、紧接着 import_logins：第二次只复用缓存
    expect(beginImportKeychainRefresh(1_050)).toBe(false);
  });

  test("窗口过期后重新导入会重新读钥匙串（拿到用户新登录的密钥）", () => {
    resetImportKeychainRefreshForTest();
    expect(beginImportKeychainRefresh(0)).toBe(true);
    expect(beginImportKeychainRefresh(60_000)).toBe(true);
  });

  test("窗口边界：窗口内复用，正好到窗口就重新刷新", () => {
    resetImportKeychainRefreshForTest();
    beginImportKeychainRefresh(0);
    expect(beginImportKeychainRefresh(9_999)).toBe(false);
    expect(beginImportKeychainRefresh(10_000)).toBe(true);
  });
});

describe("cookie 解密", () => {
  test("v10 往返（含中文与长值）", () => {
    const key = deriveCookieKey("test-password");
    for (const plain of ["abc", "中文会话票据", "x".repeat(300)]) {
      expect(decryptCookieValue(encryptV10(plain, key), key)).toBe(plain);
    }
  });

  test("v11 与未加密的老记录按同一口径处理", () => {
    const key = deriveCookieKey("test-password");
    const v11 = Buffer.from(encryptV10("token", key));
    v11.write("v11", 0, "latin1");
    expect(decryptCookieValue(v11, key)).toBe("token");
    expect(decryptCookieValue(Buffer.from("plain-value", "utf8"), key)).toBe("plain-value");
  });

  test("app-bound(v20) 不解、抛可识别错误（调用方计数跳过）", () => {
    const key = deriveCookieKey("test-password");
    const v20 = Buffer.concat([Buffer.from("v20", "latin1"), Buffer.alloc(32, 7)]);
    expect(() => decryptCookieValue(v20, key)).toThrow(/app-bound/i);
  });

  test("错密钥不会静默返回垃圾（解密失败即抛）", () => {
    const right = deriveCookieKey("right");
    const wrong = deriveCookieKey("wrong");
    expect(() => decryptCookieValue(encryptV10("secret", right), wrong)).toThrow();
  });

  test("带 host_key 前缀时按 SHA256 剥离（Chromium 在 macOS/Windows 的行为）", () => {
    const key = deriveCookieKey("test-password");
    const host = ".example.com";
    const prefix = createHash("sha256").update(host, "utf8").digest();
    const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    const encrypted = Buffer.concat([
      Buffer.from("v10", "latin1"),
      cipher.update(Buffer.concat([prefix, Buffer.from("sid=abc", "utf8")])),
      cipher.final(),
    ]);
    // 前缀与 host 匹配 → 裁掉，拿到干净的值
    expect(decryptCookieValue(encrypted, key, "cbc", host)).toBe("sid=abc");
    // host 不匹配 → 不动（可能是本来就不带前缀的库，不能乱删前 32 字节）
    expect(decryptCookieValue(encrypted, key, "cbc", "other.example").endsWith("sid=abc")).toBe(true);
    expect(decryptCookieValue(encrypted, key, "cbc", "other.example").length).toBeGreaterThan(
      "sid=abc".length,
    );
  });
});

describe("换算与映射", () => {
  test("Chromium 微秒时间戳 → Unix 秒", () => {
    // 13300000000000000 / 1e6 - 11644473600 = 1655526400
    expect(chromiumExpiryToUnix(13_300_000_000_000_000)).toBe(1_655_526_400);
    expect(chromiumExpiryToUnix(0)).toBeNull();
    expect(chromiumExpiryToUnix(-1)).toBeNull();
  });

  test("samesite 数值映射", () => {
    expect(sameSiteFromChromium(0)).toBe("no_restriction");
    expect(sameSiteFromChromium(1)).toBe("lax");
    expect(sameSiteFromChromium(2)).toBe("strict");
    expect(sameSiteFromChromium(-1)).toBe("unspecified");
  });
});

describe("读取失败的说法", () => {
  test("Windows 独占锁 → 让用户退出浏览器（可执行）", () => {
    const busy = Object.assign(new Error("EBUSY: resource busy or locked, open 'Cookies'"), {
      code: "EBUSY",
    });
    expect(describeImportReadError(busy)).toMatch(/quit it completely/);
  });

  test("其它错误保留原始信息（便于排查）", () => {
    expect(describeImportReadError(new Error("database disk image is malformed"))).toBe(
      "database disk image is malformed",
    );
  });
});

describe("Cookie 库读取（只读拷贝）", () => {
  test("按 Chromium 表结构读出行，含二进制 encrypted_value", () => {
    const dir = mkdtempSync(join(tmpdir(), "kova-import-test-"));
    const dbPath = join(dir, "Cookies");
    try {
      const db = openDb(dbPath);
      db.exec(
        "CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, expires_utc INTEGER, " +
          "is_secure INTEGER, is_httponly INTEGER, encrypted_value BLOB, samesite INTEGER)",
      );
      const key = deriveCookieKey("test-password");
      db.prepare(
        "INSERT INTO cookies (host_key, name, path, expires_utc, is_secure, is_httponly, encrypted_value, samesite) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(".example.com", "sid", "/", 13_300_000_000_000_000, 1, 1, encryptV10("s3cret", key), 1);
      db.close();

      const rows = readCookieRows(dbPath);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.host).toBe(".example.com");
      expect(row.name).toBe("sid");
      expect(row.secure).toBe(true);
      expect(row.httpOnly).toBe(true);
      expect(row.sameSite).toBe(1);
      expect(decryptCookieValue(row.encrypted, key, "cbc", row.host)).toBe("s3cret");
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* Windows 上 sqlite 句柄可能尚未释放：断言已通过，收尾失败不影响结论 */
      }
    }
  });

  test("库文件不存在时报错而不是静默返回空", () => {
    expect(() => readCookieRows(join(tmpdir(), "kova-missing-cookies-db"))).toThrow(/not found/);
  });
});

describe("cookie 库路径兼容", () => {
  /** 建一个完整 schema 的库（listCookieSources 会真的读行来统计条数） */
  function seedCookiesDb(dbPath: string): void {
    mkdirSync(join(dbPath, ".."), { recursive: true });
    const db = openDb(dbPath);
    db.exec(
      "CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, expires_utc INTEGER, " +
        "is_secure INTEGER, is_httponly INTEGER, encrypted_value BLOB, samesite INTEGER)",
    );
    db.prepare(
      "INSERT INTO cookies (host_key, name, path, expires_utc, is_secure, is_httponly, encrypted_value, samesite) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(".example.com", "sid", "/", 13_300_000_000_000_000, 1, 1, Buffer.from("plain"), 1);
    db.close();
  }

  test("只存在 Network/Cookies 时也能列出（Chrome 96+ 布局）", () => {
    const root = mkdtempSync(join(tmpdir(), "kova-profile-"));
    try {
      seedCookiesDb(join(root, "Default", "Network", "Cookies"));
      const sources = listCookieSources([{ browser: "chrome", root, keychain: "" }]);
      expect(sources).toHaveLength(1);
      expect(sources[0]!.path).toContain("Network");
      expect(sources[0]!.cookies).toBe(1);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        /* Windows 上 sqlite 句柄可能尚未释放 */
      }
    }
  });

  test("两处都存在时优先 Network/Cookies", () => {
    const root = mkdtempSync(join(tmpdir(), "kova-profile-"));
    try {
      seedCookiesDb(join(root, "Default", "Network", "Cookies"));
      seedCookiesDb(join(root, "Default", "Cookies"));
      const sources = listCookieSources([{ browser: "chrome", root, keychain: "" }]);
      expect(sources).toHaveLength(1);
      expect(sources[0]!.path).toBe(join(root, "Default", "Network", "Cookies"));
    } finally {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        /* 同上 */
      }
    }
  });
});
