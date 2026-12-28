/**
 * 浏览器 cookie 库的读取与解密（P3a 的纯逻辑层，**不 import electron**：
 * bun test 可以直接驱动，不需要真实浏览器也不需要钥匙串授权）。
 *
 * 形态约定（与 Chromium 一致）：
 * - v10/v11：AES-128-CBC，key = PBKDF2-SHA1(密码, "saltysalt", 1003 轮, 16 字节)，
 *   IV = 16 个空格，载荷带 PKCS#7 填充；
 * - v20：app-bound 加密，需要浏览器自身的密钥服务，解不了就抛（调用方计数跳过）；
 * - 无前缀：老库/明文，按 UTF-8 读。
 *
 * 只读拷贝：浏览器在跑时 Cookie 库被独占锁住，先 copy 到临时目录再读，读完即删。
 */
import { execFile } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { openDb, type Row } from "./db";
import { decryptWindowsGcmBuffer, readWindowsMasterKey } from "./browser-dpapi";

/** Chromium 附加在明文前的 host_key 摘要长度（SHA256） */
const HOST_KEY_PREFIX_BYTES = 32;

/** Chromium 的 cookie v10/v11 密钥派生：PBKDF2-SHA1(password, "saltysalt", 1003 轮) */
export function deriveCookieKey(password: string): Buffer {
  return pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
}

/** Chromium 在 macOS/Windows 上会给 cookie 明文加 32 字节 `SHA256(host_key)` 前缀
 *  （解密后用于域校验）。拿到 host_key 就按摘要比对：**匹配才剥离**，避免把正常值
 *  的前 32 字节误删；不匹配说明这个库不带前缀，原样返回。 */
function stripHostKeyPrefix(plain: Buffer, hostKey?: string): Buffer {
  if (!hostKey || plain.length <= HOST_KEY_PREFIX_BYTES) return plain;
  const digest = createHash("sha256").update(hostKey, "utf8").digest();
  return plain.subarray(0, HOST_KEY_PREFIX_BYTES).equals(digest)
    ? plain.subarray(HOST_KEY_PREFIX_BYTES)
    : plain;
}

/** 解密一条 encrypted_value；app-bound（v20）与错密钥都会抛出（调用方计数跳过）。
 *  `mode`：macOS/Linux 的老式 AES-128-CBC（默认）与 Windows 的 AES-256-GCM。
 *  `hostKey`：cookie 的 host_key，用于剥离 Chromium 可能附加的 32 字节前缀；
 *  密码（Login Data）没有这个前缀，不要传。 */
export function decryptCookieValue(
  encrypted: Uint8Array,
  key: Buffer,
  mode: "cbc" | "gcm" = "cbc",
  hostKey?: string,
): string {
  const buf = Buffer.from(encrypted);
  if (buf.length === 0) return "";
  const tag = buf.subarray(0, 3).toString("latin1");
  if (tag === "v20") {
    throw new Error("app-bound encrypted cookie (v20) is not supported");
  }
  if (tag !== "v10" && tag !== "v11") {
    // 老库/未加密：直接当明文
    return stripHostKeyPrefix(buf, hostKey).toString("utf8");
  }
  if (mode === "gcm") {
    // 必须按字节处理：摘要前缀不是合法 UTF-8，先转字符串会把比对目标毁掉
    return stripHostKeyPrefix(decryptWindowsGcmBuffer(buf, key), hostKey).toString("utf8");
  }
  const iv = Buffer.alloc(16, 0x20);
  const decipher = createDecipheriv("aes-128-cbc", key, iv);
  const out = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
  return stripHostKeyPrefix(out, hostKey).toString("utf8");
}

export type CookieRow = {
  host: string;
  name: string;
  path: string;
  expiresUtc: number;
  secure: boolean;
  httpOnly: boolean;
  encrypted: Uint8Array;
  sameSite: number;
};

/** 读 Cookie 库（只读拷贝到临时目录，绕开浏览器运行时的锁） */
export function readCookieRows(dbPath: string): CookieRow[] {
  if (!existsSync(dbPath)) throw new Error(`cookie database not found: ${dbPath}`);
  const tmp = mkdtempSync(join(tmpdir(), "kova-cookies-"));
  const copy = join(tmp, "Cookies");
  try {
    copyFileSync(dbPath, copy);
    // 浏览器开着时最新写入可能还在 WAL：一并拷走，SQLite 打开拷贝后才会重放。
    // **不拷 -shm**：它是共享内存索引，拷贝时必然与 -wal 存在时间差，陈旧的 shm 会让
    // SQLite 判定库损坏；让它在临时目录里自己重建（目录可写）即可。
    if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, `${copy}-wal`);
    const db = openDb(copy);
    try {
      const rows = db
        .prepare(
          // expires_utc 是 1601 起的**微秒**，量级 1e16 超出双精度安全整数：
          // node:sqlite 读到这么大的整数会直接抛（"Value is too large…"），
          // 所以按文本取出再 Number()（换算成秒后精度足够）。
          "SELECT host_key, name, path, CAST(expires_utc AS TEXT) AS expires_utc, " +
            "is_secure, is_httponly, encrypted_value, samesite FROM cookies",
        )
        .all();
      return rows.flatMap((row: Row) => {
        const host = typeof row.host_key === "string" ? row.host_key : "";
        const name = typeof row.name === "string" ? row.name : "";
        if (!host || !name) return [];
        const raw = row.encrypted_value;
        const encrypted =
          raw instanceof Uint8Array
            ? raw
            : typeof raw === "string"
              ? new TextEncoder().encode(raw)
              : new Uint8Array();
        return [
          {
            host,
            name,
            path: typeof row.path === "string" ? row.path : "/",
            expiresUtc: Number(row.expires_utc ?? 0) || 0,
            secure: Number(row.is_secure ?? 0) === 1,
            httpOnly: Number(row.is_httponly ?? 0) === 1,
            encrypted,
            sameSite: Number(row.samesite ?? -1),
          },
        ];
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

/** Chromium 时间戳（1601-01-01 起的微秒）→ Unix 秒；0 表示会话 cookie */
export function chromiumExpiryToUnix(expiresUtc: number): number | null {
  if (!Number.isFinite(expiresUtc) || expiresUtc <= 0) return null;
  const seconds = expiresUtc / 1_000_000 - 11_644_473_600;
  return seconds > 0 ? Math.floor(seconds) : null;
}

/** Chromium 的 samesite 数值 → Electron 的枚举（-1/未设 = unspecified） */
export function sameSiteFromChromium(
  value: number,
): "unspecified" | "no_restriction" | "lax" | "strict" {
  if (value === 0) return "no_restriction";
  if (value === 1) return "lax";
  if (value === 2) return "strict";
  return "unspecified";
}

/** 各浏览器在 macOS/Linux/Windows 的 cookie 库根目录（用户目录下） */
export function browserCookieRoots(): { browser: string; root: string; keychain: string }[] {
  const home = homedir();
  const candidates: { browser: string; root: string; keychain: string }[] = [];
  if (process.platform === "darwin") {
    const support = join(home, "Library", "Application Support");
    candidates.push(
      { browser: "chrome", root: join(support, "Google", "Chrome"), keychain: "Chrome Safe Storage" },
      { browser: "edge", root: join(support, "Microsoft Edge"), keychain: "Microsoft Edge Safe Storage" },
      { browser: "brave", root: join(support, "BraveSoftware", "Brave-Browser"), keychain: "Brave Safe Storage" },
    );
  } else if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    candidates.push(
      { browser: "chrome", root: join(local, "Google", "Chrome", "User Data"), keychain: "" },
      { browser: "edge", root: join(local, "Microsoft", "Edge", "User Data"), keychain: "" },
      { browser: "brave", root: join(local, "BraveSoftware", "Brave-Browser", "User Data"), keychain: "" },
    );
  } else {
    const config = process.env.XDG_CONFIG_HOME ?? join(home, ".config");
    candidates.push(
      { browser: "chrome", root: join(config, "google-chrome"), keychain: "Chrome Safe Storage" },
      { browser: "edge", root: join(config, "microsoft-edge"), keychain: "Microsoft Edge Safe Storage" },
      { browser: "brave", root: join(config, "BraveSoftware", "Brave-Browser"), keychain: "Brave Safe Storage" },
    );
  }
  return candidates;
}

/** 读出加密密钥：macOS 走 security 钥匙串，Linux 走 secret-tool；Windows 用
 *  DPAPI（需原生调用，本步不支持 → null，调用方如实说明）。
 *
 *  异步 + 超时是硬要求：系统钥匙串授权弹窗期间 `execFileSync` 会把主进程冻住
 * （窗口无响应、消息队列停摆），用户不点就不回来。这里改成 `execFile`（不阻塞
 * 事件循环）+ 10s 超时（按"读取失败"处理，并在 note 里说明原因）。
 * 同一次导入里多个配置档共用同一把 service 密钥：按 service 缓存结果，
 * 否则每个 profile 都会弹一次授权。
 */
const KEYCHAIN_TIMEOUT_MS = 10_000;

const execFileAsync = promisify(execFile);

/** service 名 → Linux secret-tool 的 application 值。
 *  Edge 的 service 首词是厂商名（Microsoft），直接取首词会得到 "microsoft"，
 *  而它注册的应用名是 `microsoft-edge`；Chrome/Brave 恰好吃首词，但不能靠猜。 */
const LINUX_SECRET_APPLICATION: Record<string, string> = {
  "Chrome Safe Storage": "chrome",
  "Microsoft Edge Safe Storage": "microsoft-edge",
  "Brave Safe Storage": "brave",
};

export type SafeStoragePasswordResult = {
  /** 密钥；读取失败为 null */
  password: string | null;
  /** 失败原因（含超时说明），供导入摘要的 notes 使用；成功为 null */
  note: string | null;
};

const keychainCache = new Map<string, Promise<SafeStoragePasswordResult>>();

/** 每次用户发起的导入开始时清一次缓存：重新导入应当重新读（用户可能刚在
 *  系统弹窗里点了允许/解锁了钥匙串）。 */
export function clearSafeStoragePasswordCache(): void {
  keychainCache.clear();
  // Windows 的 master key 同样要重读：用户可能刚解了 DPAPI 或换了配置
  importCipherCache.clear();
}

/**
 * 导入入口专用的"刷新一次"：同一次点击会**先后**调用 `browser_import_cookies` 与
 * `browser_import_logins`（设置页一个按钮），两个入口各自清缓存就会把同一把 service
 * 密钥读两遍——macOS/Linux 每次读取都要弹一次系统授权，用户会连着看到两个弹窗
 * （第一次点完"始终允许"第二次仍可能再弹）。
 *
 * 策略：进程内记一个"上次刷新时间"，窗口（10s）内只真正刷新一次；窗口内第二次
 * 调用直接复用缓存里已读到的密钥（成功则不再弹窗；失败也复用同一个失败结论，
 * 免得用户在同一个点击里被连续问两次）。
 *
 * 代价：窗口内用户若重新点导入（例如刚在系统设置里解锁钥匙串就立刻重试），拿到的是
 * 上一次的读取结果而不是重新读——等窗口过去再点即可。窗口只有 10s，用户新登录浏览器
 * 之后再点导入（真实操作间隔远大于这个值）仍然会重新读钥匙串拿到新密钥。
 */
const IMPORT_REFRESH_WINDOW_MS = 10_000;
let lastImportRefreshAt = Number.NEGATIVE_INFINITY;

/** 返回 true 表示这次真的清了缓存（会重新读钥匙串）；false 表示窗口内复用缓存。 */
export function beginImportKeychainRefresh(now = Date.now()): boolean {
  if (now - lastImportRefreshAt < IMPORT_REFRESH_WINDOW_MS) return false;
  lastImportRefreshAt = now;
  clearSafeStoragePasswordCache();
  return true;
}

/** 仅测试用：重置去重窗口与缓存，避免用例之间互相影响。 */
export function resetImportKeychainRefreshForTest(): void {
  lastImportRefreshAt = Number.NEGATIVE_INFINITY;
  clearSafeStoragePasswordCache();
}

export async function readSafeStoragePassword(account: string): Promise<SafeStoragePasswordResult> {
  if (!account) return { password: null, note: "no keychain service name for this browser" };
  const cached = keychainCache.get(account);
  if (cached) return cached;
  const pending = readSafeStoragePasswordUncached(account);
  keychainCache.set(account, pending);
  return pending;
}

/** 一次导入用的解密材料。Windows 用 32 字节 master key + AES-GCM；
 *  macOS/Linux 用钥匙串密码派生出的 AES-128-CBC 密钥。 */
export type BrowserImportCipher =
  | { key: Buffer; mode: "cbc" | "gcm"; note: null }
  | { key: null; note: string };

const importCipherCache = new Map<string, Promise<BrowserImportCipher>>();

/** 取某个浏览器的解密材料（失败带可读原因，调用方拼进导入摘要） */
export async function readBrowserImportCipher(candidate: {
  root: string;
  keychain: string;
}): Promise<BrowserImportCipher> {
  if (process.platform === "win32") {
    const cacheKey = `win32:${candidate.root}`;
    const cached = importCipherCache.get(cacheKey);
    if (cached) return cached;
    const pending = readWindowsMasterKey(join(candidate.root, "Local State")).then(
      (result): BrowserImportCipher =>
        result.key
          ? { key: result.key, mode: "gcm", note: null }
          : { key: null, note: result.note ?? "cannot read the Windows encryption key" },
    );
    importCipherCache.set(cacheKey, pending);
    return pending;
  }
  const password = await readSafeStoragePassword(candidate.keychain);
  if (!password.password) {
    return { key: null, note: password.note ?? "cannot read the OS keychain entry" };
  }
  return { key: deriveCookieKey(password.password), mode: "cbc", note: null };
}

/** Linux secret-tool 的 application 参数（Edge 等厂商名与产品名不一致） */
export function linuxSecretApplication(account: string): string {
  const mapped = LINUX_SECRET_APPLICATION[account];
  if (mapped) return mapped;
  // 未知 service：退回首词小写（与旧行为一致，不猜产品名）
  return account.split(" ")[0]!.toLowerCase();
}

async function readSafeStoragePasswordUncached(account: string): Promise<SafeStoragePasswordResult> {
  if (process.platform === "darwin") {
    return runKeychainCommand("security", ["find-generic-password", "-w", "-s", account], account);
  }
  if (process.platform === "linux") {
    return runKeychainCommand(
      "secret-tool",
      ["lookup", "application", linuxSecretApplication(account)],
      account,
    );
  }
  return {
    password: null,
    note:
      "Windows has no keychain password: the AES key comes from DPAPI " +
      "(localStorage's os_crypt.encrypted_key), so callers must use readBrowserImportCipher",
  };
}

/** 跑一次钥匙串读取：超时/被拒/没条目都回 password=null + 可读原因 */
async function runKeychainCommand(
  command: string,
  args: string[],
  account: string,
): Promise<SafeStoragePasswordResult> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: KEYCHAIN_TIMEOUT_MS,
      encoding: "utf8",
      maxBuffer: 64 * 1024,
    });
    const password = String(stdout ?? "").trim();
    return password
      ? { password, note: null }
      : { password: null, note: `the keychain entry for "${account}" is empty` };
  } catch (err) {
    const error = err as { killed?: boolean; signal?: string; message?: string };
    if (error?.killed || error?.signal === "SIGTERM") {
      return {
        password: null,
        note:
          `reading the keychain for "${account}" timed out after ${KEYCHAIN_TIMEOUT_MS / 1000}s — ` +
          "approve the system prompt (or unlock the keychain) and retry",
      };
    }
    return {
      password: null,
      note: `cannot read the keychain entry for "${account}" (access denied or the entry is missing)`,
    };
  }
}

/** 是不是"浏览器正开着把库锁住了"这类错误（Windows 独占锁，拷/读都会 EBUSY） */
export function isImportLockError(err: unknown): boolean {
  const error = err as { code?: string; message?: string } | null;
  if (error?.code === "EBUSY") return true;
  return /EBUSY|resource busy|locked/i.test(String(error?.message ?? err ?? ""));
}

/** 把系统错误翻译成用户能照做的说法。
 *  Windows 上浏览器运行时会**独占锁住** SQLite 库（读、拷贝都会 EBUSY），
 *  这不是故障，而是「先退出浏览器」这一条可执行动作。 */
export function describeImportReadError(err: unknown): string {
  if (isImportLockError(err)) {
    return (
      "the browser is running and holds an exclusive lock on this database — " +
      "quit it completely (including background processes) and import again"
    );
  }
  return String((err as { message?: string } | null)?.message ?? err);
}

/** 列出可导入的配置档（Default / Profile N），带 cookie 条数。
 *  `roots` 仅供测试注入；生产调用走 browserCookieRoots()。 */
export function listCookieSources(
  roots: ReturnType<typeof browserCookieRoots> = browserCookieRoots(),
): {
  browser: string;
  profile: string;
  path: string;
  cookies: number;
  /** 库找到了但读不出来时的原因（计数为 0 的两回事：空库 vs 读失败） */
  error?: string;
  /** 读失败是因为浏览器正在运行并锁住了库（调用方据此提示"退出后自动继续"） */
  locked?: boolean;
}[] {
  const out: {
    browser: string;
    profile: string;
    path: string;
    cookies: number;
    error?: string;
    locked?: boolean;
  }[] = [];
  for (const candidate of roots) {
    if (!existsSync(candidate.root)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(candidate.root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry !== "Default" && !/^Profile /.test(entry)) continue;
      // Chrome 96+（Edge/Brave 同）把 cookie 库挪到了 <Profile>/Network/Cookies；
      // 老版本仍在 <Profile>/Cookies。只认旧位置会让新版浏览器被判成"没有 cookie 库"。
      const dbPath = [join(candidate.root, entry, "Network", "Cookies"), join(candidate.root, entry, "Cookies")]
        .find((p) => existsSync(p));
      if (!dbPath) continue;
      let count = 0;
      let error: string | undefined;
      let locked = false;
      try {
        count = readCookieRows(dbPath).length;
      } catch (err) {
        // 读失败与"库是空的"必须区分：都按 0 条上报会让用户只看到"没有可导入的数据"
        error = describeImportReadError(err);
        locked = isImportLockError(err);
      }
      out.push({
        browser: candidate.browser,
        profile: entry,
        path: dbPath,
        cookies: count,
        ...(error ? { error } : {}),
        ...(locked ? { locked } : {}),
      });
    }
  }
  return out;
}
