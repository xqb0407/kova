/**
 * 密码导入（P3b）纯逻辑测试：不碰真实浏览器、不碰钥匙串、不碰 safeStorage。
 * 覆盖 Login Data 读取（v10 往返）、origin 归一化、按 origin/账号挑选凭据，
 * 以及填表脚本的转义与"脚本里必须带值、返回值里不许带值"的口径。
 */
import { describe, expect, test } from "bun:test";
import { createCipheriv } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLoginFillScript,
  normalizeOrigin,
  pickLogin,
  readLoginRows,
} from "../main/browser-login-store";
import { deriveCookieKey } from "../main/browser-cookie-store";
import { openDb } from "../main/db";

function encryptV10(plain: string, key: Buffer): Uint8Array {
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from("v10", "latin1"), cipher.update(plain, "utf8"), cipher.final()]);
}

describe("Login Data 读取", () => {
  test("按 Chrome 表结构读出并解密，跳过解不开与空密码的行", () => {
    const dir = mkdtempSync(join(tmpdir(), "kova-login-test-"));
    const dbPath = join(dir, "Login Data");
    try {
      const key = deriveCookieKey("test-password");
      const db = openDb(dbPath);
      db.exec(
        "CREATE TABLE logins (origin_url TEXT, username_value TEXT, password_value BLOB)",
      );
      const insert = db.prepare(
        "INSERT INTO logins (origin_url, username_value, password_value) VALUES (?, ?, ?)",
      );
      insert.run("https://app.example.com/login", "alice@example.com", encryptV10("pw-1", key));
      insert.run("https://app.example.com/login?next=/x", "alice@example.com", encryptV10("pw-2", key));
      insert.run("https://broken.example.com/", "bob", Buffer.concat([Buffer.from("v20", "latin1"), Buffer.alloc(24, 3)]));
      insert.run("https://empty.example.com/", "carol", new Uint8Array());
      db.close();

      const rows = readLoginRows(dbPath, key);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual({ origin: "https://app.example.com", username: "alice@example.com", password: "pw-1" });
      // 同 origin 不同路径：归一化后都落到同一个 origin
      expect(rows[1]!.origin).toBe("https://app.example.com");
      expect(rows[1]!.password).toBe("pw-2");
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* Windows 上 sqlite 句柄可能尚未释放：断言已通过，收尾失败不影响结论 */
      }
    }
  });

  test("库文件不存在时报错", () => {
    let message = "";
    try {
      readLoginRows(join(tmpdir(), "kova-missing-login-db"), Buffer.alloc(16));
    } catch (err) {
      message = String((err as Error)?.message ?? err);
    }
    expect(message).toContain("not found");
  });
});

describe("origin 归一化", () => {
  test("只留 scheme://host:port，忽略路径/查询/大小写", () => {
    expect(normalizeOrigin("https://App.Example.com:8443/login?x=1#y")).toBe("https://app.example.com:8443");
    expect(normalizeOrigin("http://localhost:3000/")).toBe("http://localhost:3000");
  });

  test("非 http(s) 与垃圾输入返回空串（宁可不填，也不乱填）", () => {
    expect(normalizeOrigin("file:///etc/passwd")).toBe("");
    expect(normalizeOrigin("chrome://settings")).toBe("");
    expect(normalizeOrigin("")).toBe("");
    expect(normalizeOrigin("not a url")).toBe("");
  });
});

describe("凭据挑选", () => {
  const logins = [
    { origin: "https://a.example.com", username: "old", updatedAt: 1 },
    { origin: "https://a.example.com/login", username: "new", updatedAt: 9 },
    { origin: "https://b.example.com", username: "other", updatedAt: 5 },
  ];

  test("默认取最近使用的一条", () => {
    expect(pickLogin(logins, "https://a.example.com")?.username).toBe("new");
  });

  test("指定用户名时精确匹配，匹配不到回退最近使用", () => {
    expect(pickLogin(logins, "https://a.example.com", "old")?.username).toBe("old");
    expect(pickLogin(logins, "https://a.example.com", "ghost")?.username).toBe("new");
  });

  test("origin 不匹配（含子域）不返回任何凭据", () => {
    expect(pickLogin(logins, "https://c.example.com")).toBeNull();
    expect(pickLogin(logins, "https://sub.a.example.com")).toBeNull();
  });
});

describe("填表脚本", () => {
  test("值被正确 JSON 转义（引号/反斜杠/中文不会截断脚本）", () => {
    const username = 'ali"ce\\o\'hare';
    const password = "p@ss\"word\\中文";
    const script = buildLoginFillScript({ username, password });
    // 脚本本身要能构造（这里只做语法校验，不执行）
    const built = new Function(`return ${script}`);
    expect(typeof built).toBe("function");
    expect(script).toContain(JSON.stringify(username));
    expect(script).toContain(JSON.stringify(password));
  });

  test("脚本只回报结论字段，不回报值", () => {
    const script = buildLoginFillScript({ username: "u", password: "p" });
    // 返回值形状：ok / step / filledUsername / error —— 没有字段把密码带回来
    expect(script).toContain("filledUsername");
    expect(script).not.toContain("return { ok: true, password");
  });
});
