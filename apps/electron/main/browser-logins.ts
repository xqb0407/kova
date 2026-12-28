/**
 * 密码导入与 fill-only 取用（P3b，Electron 侧胶水；纯逻辑在 browser-login-store.ts）。
 *
 * 存储形态与安全边界：
 * - 落盘用 `safeStorage`（系统钥匙串/DPAPI）逐条加密，文件只存密文 base64；
 *   `safeStorage.isEncryptionAvailable()` 为 false 时**拒绝导入**，绝不退化成明文；
 * - 文件权限 0600，路径在应用数据目录下（与 credentials 分开，独立文件）；
 * - 落盘原子写（先写 tmp 再 rename）：写到一半被打断不会留下半个 JSON，`load()`
 *   解析失败也不再静默当空库（只告警）；
 * - 对外只有两件事：导入摘要（只有 origin/username 与计数）与"取一条凭据交给
 *   页面填表"。密码字符串不进入任何返回值，也不写日志。
 */
import { chmodSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { safeStorage } from "electron";
import { appDataDir } from "./paths";
import { join } from "node:path";
import {
  browserCookieRoots,
  beginImportKeychainRefresh,
  describeImportReadError,
  isImportLockError,
  readBrowserImportCipher,
} from "./browser-cookie-store";
import { normalizeOrigin, pickLogin, readLoginRows } from "./browser-login-store";

type StoredEntry = {
  origin: string;
  username: string;
  /** safeStorage 密文的 base64 */
  secret: string;
  updatedAt: number;
};

type StoredFile = { version: 1; entries: StoredEntry[] };

const FILE_NAME = "browser-logins.json";

function filePath(): string {
  return join(appDataDir(), FILE_NAME);
}

/** 临时文件名带 pid：与 browser-site-permissions 同形，多实例（dev / 打包版）
 *  各有数据目录时也不会互相踩到对方的 tmp。 */
function tempPath(): string {
  return `${filePath()}.${process.pid}.tmp`;
}

/** 密码库文件是否已损坏（模块级标记）。`load()` 在读失败/JSON 损坏时置 true，
 *  成功读回来时清 false。设置页据此把"按空库处理"这件事显式告诉用户——只告警
 *  在终端里，用户永远看不到。 */
let loginsStoreCorrupted = false;

function load(): StoredFile {
  const path = filePath();
  if (!existsSync(path)) {
    loginsStoreCorrupted = false;
    return { version: 1, entries: [] };
  }
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    loginsStoreCorrupted = true;
    console.warn("[browser-logins] cannot read browser-logins.json, treating as empty:", err);
    return { version: 1, entries: [] };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredFile>;
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries.filter(
          (e): e is StoredEntry =>
            Boolean(e) &&
            typeof e.origin === "string" &&
            typeof e.username === "string" &&
            typeof e.secret === "string",
        )
      : [];
    loginsStoreCorrupted = false;
    return { version: 1, entries };
  } catch (err) {
    // 损坏的文件不再静默当空库：否则用户"明明导入过"的状态会无声消失，
    // 而界面上只剩"没有已存密码"。这里只告警不抛——fill 路径不该因为坏文件失败。
    loginsStoreCorrupted = true;
    console.warn("[browser-logins] browser-logins.json is not valid JSON, treating as empty:", err);
    return { version: 1, entries: [] };
  }
}

/** 原子写：先写 `<file>.<pid>.tmp` 再 rename。旧实现直接覆盖正式文件，进程在
 *  写到一半被打断就留下半个 JSON，下次 load 静默当空库（已导入的密码全丢）。
 *  rename 在 POSIX 上是原子的，正式文件要么是旧内容、要么是完整新内容。 */
function save(file: StoredFile): void {
  const path = filePath();
  const tmp = tempPath();
  try {
    writeFileSync(tmp, JSON.stringify(file), { mode: 0o600, encoding: "utf8" });
    renameSync(tmp, path);
  } catch (err) {
    // 写失败要清掉临时文件：否则数据目录里会攒下一堆残片
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
    throw err;
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    /* 非 POSIX 平台忽略 */
  }
}

/** 供 UI 展示的已存凭据清单：只有 origin/username，永不返回密码 */
export function listSavedLogins(): { origin: string; username: string; updatedAt: number }[] {
  return load().entries.map((e) => ({ origin: e.origin, username: e.username, updatedAt: e.updatedAt }));
}

/** 清空已存凭据（撤销导入；与 browser_clear_data 同口径的手动入口） */
export function clearSavedLogins(): null {
  save({ version: 1, entries: [] });
  return null;
}

/**
 * 密码库健康状况（UI 命令 browser_logins_status 的返回）。
 * 先读一次再回标记：不能让"本进程还没 load 过"被误读成"没损坏"。文件正常时
 * 这次读取也顺带把标记清零（例如用户重新导入覆盖了坏文件）。
 */
export function savedLoginsStatus(): { corrupted: boolean } {
  load();
  return { corrupted: loginsStoreCorrupted };
}

/**
 * E2E 专用写入口（dev-only 门控在 browser.ts 的 browser_debug_seed_login）。
 * 复用同一套 safeStorage 加密与原子写，**只回 `{ ok: true }`**：密码不进返回值、
 * 不写日志。`clear: true` 精确删掉 origin（可再按 username 收窄）匹配的条目——
 * E2E 收尾不能调 browser_clear_logins，那会把用户已导入的真实密码一起清掉。
 */
export function seedSavedLogin(args: {
  origin?: unknown;
  username?: unknown;
  password?: unknown;
  clear?: unknown;
}): { ok: true } {
  const origin = normalizeOrigin(typeof args?.origin === "string" ? args.origin : "");
  if (!origin) throw new Error("browser_debug_seed_login: origin is required (http(s) origin)");
  const username = typeof args?.username === "string" ? args.username : "";
  if (args?.clear === true) {
    const stored = load();
    const keep = stored.entries.filter(
      (e) => !(normalizeOrigin(e.origin) === origin && (username === "" || e.username === username)),
    );
    if (keep.length !== stored.entries.length) save({ version: 1, entries: keep });
    return { ok: true };
  }
  if (!username) throw new Error("browser_debug_seed_login: username is required");
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("browser_debug_seed_login: the OS keychain is not available");
  }
  const password = typeof args?.password === "string" ? args.password : "";
  const stored = load();
  const secret = safeStorage.encryptString(password).toString("base64");
  const next: StoredEntry = { origin, username, secret, updatedAt: Date.now() };
  const existing = stored.entries.findIndex(
    (e) => normalizeOrigin(e.origin) === origin && e.username === username,
  );
  if (existing >= 0) stored.entries[existing] = next;
  else stored.entries.push(next);
  save(stored);
  return { ok: true };
}

/** 取一条可用于填表的凭据：origin 精确匹配，必要时按 username 精确匹配 */
export function findSavedLogin(
  origin: string,
  username?: string,
): { origin: string; username: string; password: string } | null {
  const target = normalizeOrigin(origin);
  if (!target) return null;
  if (!safeStorage.isEncryptionAvailable()) return null;
  const entry = pickLogin(load().entries, target, username);
  if (!entry) return null;
  try {
    const password = safeStorage.decryptString(Buffer.from(entry.secret, "base64"));
    return { origin: entry.origin, username: entry.username, password };
  } catch {
    return null;
  }
}

export type LoginImportSummary = {
  dryRun: boolean;
  profiles: { browser: string; profile: string; imported: number; skipped: number; origins: string[] }[];
  totalImported: number;
  totalSkipped: number;
  notes: string[];
  /** 有配置档因为浏览器正在运行（独占锁）读不出来：设置页据此等待用户退出后自动重试 */
  locked?: boolean;
};

/**
 * 从本机浏览器的 `Login Data` 导入密码。`domains` 给定时只导入匹配的 origin。
 *
 * 产品决定是**一次点击完成导入**：设置页不做 dryRun 预览，点完直接在结果里回报
 * 范围（每个配置档导入/跳过的条数与涉及站点的示例）。所以这里的 `dryRun` 只留给
 * 排障/脚本复用，不是 UI 流程的一步——不要假设调用方会先跑一次预览。
 */
export async function browserImportLogins(args: {
  browser?: unknown;
  profile?: unknown;
  domains?: unknown;
  dryRun?: unknown;
}): Promise<LoginImportSummary> {
  const onlyBrowser = typeof args?.browser === "string" ? args.browser : "";
  const onlyProfile = typeof args?.profile === "string" ? args.profile : "";
  const dryRun = args?.dryRun === true;
  const filter = Array.isArray(args?.domains)
    ? args.domains.filter((d): d is string => typeof d === "string" && d.length > 0)
    : [];
  const summary: LoginImportSummary = {
    dryRun,
    profiles: [],
    totalImported: 0,
    totalSkipped: 0,
    notes: [],
  };
  if (!safeStorage.isEncryptionAvailable()) {
    summary.notes.push(
      "the OS keychain is not available, so passwords cannot be encrypted at rest. " +
        "Import refused (never stored in plain text) — sign in inside the panel instead.",
    );
    return summary;
  }
  // 用户主动发起的导入：重新读钥匙串（上一轮可能被拒或超时，用户刚点了允许）。
  // 同一次点击里设置页会先调 browser_import_cookies 再调这里，两个入口都清缓存
  // 会让系统授权弹两次——交给 beginImportKeychainRefresh 的短窗口去重。
  beginImportKeychainRefresh();
  const stored = load();
  for (const candidate of browserCookieRoots()) {
    if (onlyBrowser && candidate.browser !== onlyBrowser) continue;
    const profiles = (() => {
      try {
        return readdirProfiles(candidate.root);
      } catch {
        return [];
      }
    })();
    // 解密材料每个浏览器只取一次：同一次导入里所有 profile 共用同一把密钥，
    // 逐 profile 读会重复弹系统授权（每次都卡 10s 以上）；Windows 上则是重复跑 DPAPI。
    let cipher: Awaited<ReturnType<typeof readBrowserImportCipher>> | null = null;
    for (const profile of profiles) {
      if (onlyProfile && profile !== onlyProfile) continue;
      const dbPath = join(candidate.root, profile, "Login Data");
      if (!existsSync(dbPath)) continue;
      const entry = { browser: candidate.browser, profile, imported: 0, skipped: 0, origins: [] as string[] };
      cipher ??= await readBrowserImportCipher(candidate);
      if (!cipher.key) {
        summary.notes.push(
          `${candidate.browser}/${profile}: ${cipher.note} — passwords were not imported.`,
        );
        summary.profiles.push(entry);
        continue;
      }
      let rows = [] as ReturnType<typeof readLoginRows>;
      try {
        rows = readLoginRows(dbPath, cipher.key, cipher.mode);
      } catch (err) {
        summary.notes.push(`${candidate.browser}/${profile}: ${describeImportReadError(err)}`);
        if (isImportLockError(err)) summary.locked = true;
        summary.profiles.push(entry);
        continue;
      }
      const origins = new Set<string>();
      for (const row of rows) {
        const origin = normalizeOrigin(row.origin);
        if (!origin) {
          entry.skipped += 1;
          continue;
        }
        if (
          filter.length > 0 &&
          !filter.some((d) => {
            const want = d.includes("://") ? normalizeOrigin(d) : "";
            if (want) return want === origin;
            const host = new URL(origin).hostname.replace(/^\./, "");
            return host === d || host.endsWith(`.${d}`);
          })
        ) {
          continue;
        }
        origins.add(origin);
        entry.imported += 1;
        if (dryRun) continue;
        const secret = safeStorage.encryptString(row.password).toString("base64");
        const existing = stored.entries.findIndex(
          (e) => normalizeOrigin(e.origin) === origin && e.username === row.username,
        );
        const next: StoredEntry = { origin, username: row.username, secret, updatedAt: Date.now() };
        if (existing >= 0) stored.entries[existing] = next;
        else stored.entries.push(next);
      }
      entry.origins = [...origins].sort();
      summary.totalImported += entry.imported;
      summary.totalSkipped += entry.skipped;
      summary.profiles.push(entry);
    }
  }
  if (!dryRun && summary.totalImported > 0) save(stored);
  if (summary.totalImported === 0 && summary.profiles.length === 0) {
    summary.notes.push("no browser login database found (Chrome/Edge/Brave).");
  }
  if (!dryRun && summary.totalImported > 0) {
    summary.notes.push(
      "Stored encrypted in the app data directory. Agents can only fill the login form; " +
        "the password is never returned to the model. Use browser_clear_logins to revoke.",
    );
  }
  return summary;
}

/** 配置档目录（Default / Profile N） */
function readdirProfiles(root: string): string[] {
  return readdirSync(root).filter((name) => name === "Default" || /^Profile /.test(name));
}
