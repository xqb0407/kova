/**
 * 登录凭据的读取与解析（P3b 的纯逻辑层，**不 import electron**：bun test 可直接驱动）。
 *
 * 只做三件事：
 * 1. 从 Chrome/Edge/Brave 的 `Login Data` 只读拷贝里读出（origin, username, 密码）；
 * 2. 按 origin（必要时按 username）挑出唯一一条凭据；
 * 3. 生成"填表脚本"——注入到页面里填写账号密码框。
 *
 * 硬约束（与方案 3b 一致）：
 * - **密码只进页面，不出主进程**：本模块生成的脚本含明文密码（那是它进页面的唯一
 *   方式），但调用方**只允许**把脚本的执行结论（是否填上、填了哪个账号）回给模型；
 *   任何返回值都不得包含密码；
 * - origin 精确匹配（不吃子域），避免把 A 站凭据填到它的钓鱼子域；
 * - 密码字段用原生 setter 写值并派发 input/change，React/Vue 受控组件才会认。
 */
import { existsSync, mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Row } from "./db";
import { decryptCookieValue } from "./browser-cookie-store";

export type ChromeLoginRow = {
  origin: string;
  username: string;
  /** 明文密码：只在导入瞬间存在，落盘前立刻加密 */
  password: string;
};

/** 读 `Login Data`（只读拷贝：浏览器在跑时该库被独占锁住）。
 *  `mode` 与 cookie 同口径：Windows 是 AES-256-GCM，macOS/Linux 是 AES-128-CBC。 */
export function readLoginRows(
  dbPath: string,
  key: Buffer,
  mode: "cbc" | "gcm" = "cbc",
): ChromeLoginRow[] {
  if (!existsSync(dbPath)) throw new Error(`login database not found: ${dbPath}`);
  const tmp = mkdtempSync(join(tmpdir(), "kova-logins-"));
  const copy = join(tmp, "Login Data");
  try {
    copyFileSync(dbPath, copy);
    const db = openDb(copy);
    try {
      const rows = db
        .prepare(
          "SELECT origin_url, username_value, password_value FROM logins",
        )
        .all();
      return rows.flatMap((row: Row) => {
        const origin = typeof row.origin_url === "string" ? row.origin_url : "";
        const username = typeof row.username_value === "string" ? row.username_value : "";
        const raw = row.password_value;
        const encrypted =
          raw instanceof Uint8Array
            ? raw
            : typeof raw === "string"
              ? new TextEncoder().encode(raw)
              : new Uint8Array();
        if (!origin || encrypted.length === 0) return [];
        let password = "";
        try {
          password = decryptCookieValue(encrypted, key, mode);
        } catch {
          return []; // v20 / 错密钥：跳过这条，不让一条坏记录毁掉整次导入
        }
        if (!password) return [];
        return [{ origin: normalizeOrigin(origin) || origin, username, password }];
      });
    } finally {
      db.close();
    }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响导入 */
    }
  }
}

/** 归一化 origin：只留 scheme://host[:port]（大小写归一），非法输入返回空串 */
export function normalizeOrigin(raw: string): string {
  const text = (raw ?? "").trim();
  if (!text) return "";
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return "";
  }
}

/** 按 origin 挑凭据：username 给定时精确匹配，否则取最近使用（updatedAt 新）的一条 */
export function pickLogin<T extends { origin: string; username: string; updatedAt: number }>(
  logins: readonly T[],
  origin: string,
  username?: string,
): T | null {
  const target = normalizeOrigin(origin);
  if (!target) return null;
  const matched = logins.filter((l) => normalizeOrigin(l.origin) === target);
  if (matched.length === 0) return null;
  if (username) {
    const exact = matched.find((l) => l.username === username);
    if (exact) return exact;
  }
  return matched.reduce((best, cur) => (cur.updatedAt > best.updatedAt ? cur : best));
}

/**
 * 生成填表脚本（主进程用 CDP `Runtime.evaluate` 下发）。
 * 返回结构刻意只有结论：{ ok, step, filledUsername }，绝不含密码。
 * - 有可见密码框：填用户名（同根里密码框之前最近的文本类输入）+ 密码；
 * - 只有账号框（两段式登录的第一步）：填用户名，step="username"，让模型提交后
 *   再调一次本工具；但只认"像登录表单"的账号框（autocomplete / name / id / 所在
 *   form 的密码框与 action），否则带搜索框的非登录页也会被当成登录页填上；
 * - 都没有：ok=false + "no login form found"（可能是 iframe / 换步了 / 不是登录页）。
 */
export function buildLoginFillScript(input: { username: string; password: string }): string {
  const user = JSON.stringify(input.username ?? "");
  const pass = JSON.stringify(input.password ?? "");
  return `(() => {
  try {
    var visible = function (el) {
      try {
        var s = getComputedStyle(el);
        if (!s || s.display === 'none' || s.visibility === 'hidden') return false;
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch (e) { return false; }
    };
    var set = function (el, value) {
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      try { if (desc && desc.set) desc.set.call(el, value); else el.value = value; } catch (e) { el.value = value; }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Unidentified' }));
    };
    // 开放 shadow root 一并看（web components 的登录框）
    var roots = [document];
    for (var i = 0; i < roots.length && roots.length < 64; i++) {
      var hosts = roots[i].querySelectorAll('*');
      for (var j = 0; j < hosts.length && j < 20000; j++) {
        var sr = hosts[j].shadowRoot;
        if (sr && roots.indexOf(sr) < 0) roots.push(sr);
      }
    }
    var inputs = [];
    for (var k = 0; k < roots.length; k++) {
      var list = roots[k].querySelectorAll('input');
      for (var m = 0; m < list.length; m++) inputs.push(list[m]);
    }
    var textTypes = ['text', 'email', 'tel', 'number', 'search', 'username'];
    var pwd = null;
    for (var p = 0; p < inputs.length; p++) {
      var ty = (inputs[p].getAttribute('type') || '').toLowerCase();
      if (ty === 'password' && visible(inputs[p])) { pwd = inputs[p]; break; }
    }
    if (pwd) {
      var root = pwd.getRootNode();
      var local = [];
      var lr = root.querySelectorAll ? root.querySelectorAll('input') : [];
      for (var li = 0; li < lr.length; li++) if (visible(lr[li])) local.push(lr[li]);
      var idx = local.indexOf(pwd);
      var userEl = null;
      for (var ui = idx - 1; ui >= 0; ui--) {
        var ut = (local[ui].getAttribute('type') || 'text').toLowerCase();
        if (textTypes.indexOf(ut) >= 0) { userEl = local[ui]; break; }
      }
      if (userEl && ${user}) set(userEl, ${user});
      set(pwd, ${pass});
      return { ok: true, step: 'full', filledUsername: Boolean(userEl) };
    }
    // 两段式登录第一步：只填"像账号框"的输入。没有密码框时按"第一个可见文本框"
    // 兜底会把账号填进搜索框——非登录页（带搜索框的站点）也会返回成功，模型据此
    // 以为已填好登录表单。这里只认三种登录线索：
    //   ① autocomplete=username/email；
    //   ② name/id 命中 user|login|email|account|uname|phone；
    //   ③ 在 form 里，且该 form 有 password 输入或 action 命中 login|signin|sign-in|auth。
    var accountNameRe = /user|login|email|account|uname|phone/i;
    var loginActionRe = /login|signin|sign-in|auth/i;
    var formOf = function (el) {
      try {
        if (el.form) return el.form;
        return el.closest ? el.closest('form') : null;
      } catch (e) { return null; }
    };
    var looksLikeAccount = function (el) {
      var ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
      if (ac === 'username' || ac === 'email') return true;
      var hint = String(el.getAttribute('name') || '') + ' ' + String(el.getAttribute('id') || '');
      if (hint.trim() && accountNameRe.test(hint)) return true;
      var form = formOf(el);
      if (!form) return false;
      try {
        if (form.querySelector('input[type="password" i]')) return true;
      } catch (e) { /* 选择器不被支持时继续下面的判断 */ }
      return loginActionRe.test(String(form.getAttribute('action') || ''));
    };
    for (var q = 0; q < inputs.length; q++) {
      var qt = (inputs[q].getAttribute('type') || 'text').toLowerCase();
      if (textTypes.indexOf(qt) < 0 || !visible(inputs[q])) continue;
      if (!looksLikeAccount(inputs[q])) continue;
      if (${user}) set(inputs[q], ${user});
      return { ok: true, step: 'username', filledUsername: true };
    }
    return { ok: false, error: 'no login form found' };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
})()`;
}
