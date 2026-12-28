/**
 * 非 Electron 环境的系统钥匙串加解密（对齐 Chromium OSCrypt 在 macOS 上的实现）。
 *
 * 为什么必须兼容 OSCrypt 而不是自己发明格式：
 * Kova 的 secret.ts 把 32 字节主密钥经 safeStorage.encryptStringAsync 包裹后存进
 * <dataDir>/master.key.safe，再把数据库里的 API Key 用主密钥做 AES-256-GCM（aes:v1:）。
 * 要实现「GPUI 原生版与 Electron 版共享同一份数据目录、互相能解开对方的凭据」，
 * 这里就必须能直接解开 Electron 写出的 master.key.safe，且写回的新包裹同样能被
 * Electron 解开。
 *
 * macOS Chromium OSCrypt（v10）算法参数（本机两份 master.key.safe 实测验证）：
 *   密码   = Keychain 中 service 为 "<AppName> Safe Storage>" 的 generic password
 *   派生键 = PBKDF2-HMAC-SHA1(password, salt="saltysalt", iterations=1003, keylen=16)
 *   密文   = "v10" || AES-128-CBC(pkcs7, key, iv=0x20 * 16, plaintext)
 *   外层   = base64(cipherBytes)，文件内容形如 "safe:v1:<base64>"（前缀由 secret.ts 剥掉）
 *
 * 防卡纪律：
 *  - 绝不查询无关的 service（如 "Electron Safe Storage"）——其他应用持有的钥匙串项
 *    会触发 macOS 授权弹窗并阻塞 10s；
 *  - 同一进程只查询目标 service 一次并缓存结果（也避免反复调 security CLI）；
 *  - 只从明确配置推导 service 名：KOVA_SAFE_STORAGE_SERVICE 优先；否则按 KOVA_DATA_DIR
 *    是否指向 .dev / Kova Dev 目录区分 Kova Dev / Kova。
 */
import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, pbkdf2Sync } from "node:crypto";

const PREFIX_V10 = Buffer.from("v10", "latin1");
const SALT = "saltysalt";
const IV = Buffer.alloc(16, 0x20);
const ITERATIONS = 1003;

export type SafeStorageLike = {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(text: string): Promise<Buffer>;
  decryptStringAsync(buf: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  getSelectedStorageBackend(): string;
};

let cachedPasswords: string[] | null = null;

/** 只推导 Kova 自己的 Keychain service 候选名（按优先级排序，绝不碰 "Electron Safe Storage" 等其它 App 的项——后者会弹 ACL 授权框卡死 8s） */
export function kovaKeychainServiceCandidates(dataDir: string = process.env.KOVA_DATA_DIR ?? ""): string[] {
  const explicit = process.env.KOVA_SAFE_STORAGE_SERVICE?.trim();
  if (explicit) return [explicit];
  const lower = dataDir.toLowerCase();
  const isDev =
    lower.includes(".dev") ||
    lower.includes("kova dev") ||
    lower.includes("kova-sbx") ||
    lower.includes("kova-dev");
  // 优先按目录猜的那个，另一个 Kova 自家的也作为兜底（沙箱目录在 /tmp 下看不出 dev 时靠它命中）
  return isDev
    ? ["Kova Dev Safe Storage", "Kova Safe Storage"]
    : ["Kova Safe Storage", "Kova Dev Safe Storage"];
}

export function kovaKeychainServiceFor(dataDir: string = process.env.KOVA_DATA_DIR ?? ""): string {
  return kovaKeychainServiceCandidates(dataDir)[0]!;
}

function keychainPasswords(forceRefresh = false): string[] {
  if (cachedPasswords && !forceRefresh) return cachedPasswords;
  if (process.env.KOVA_SECRET_BACKEND === "file" || process.platform !== "darwin") {
    cachedPasswords = [];
    return cachedPasswords;
  }
  const services = kovaKeychainServiceCandidates();
  const passes: string[] = [];
  for (const service of services) {
    try {
      const pass = execFileSync(
        "security",
        ["find-generic-password", "-s", service, "-w"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3_000 },
      ).trim();
      if (pass && !passes.includes(pass)) passes.push(pass);
    } catch {
      /* 该 service 不存在则跳过 */
    }
  }
  cachedPasswords = passes;
  return cachedPasswords;
}

function deriveKey(password: string): Buffer {
  return pbkdf2Sync(password, SALT, ITERATIONS, 16, "sha1");
}

function decryptWithPassword(buf: Buffer, password: string): string | null {
  try {
    const body = buf.subarray(0, 3).equals(PREFIX_V10) ? buf.subarray(3) : buf;
    if (body.length === 0 || body.length % 16 !== 0) return null;
    const decipher = createDecipheriv("aes-128-cbc", deriveKey(password), IV);
    const plain = Buffer.concat([decipher.update(body), decipher.final()]);
    return plain.toString("utf8").replace(/\0+$/u, "");
  } catch {
    return null;
  }
}

export function encryptOscrypt(text: string, password: string): Buffer {
  const cipher = createCipheriv("aes-128-cbc", deriveKey(password), IV);
  return Buffer.concat([PREFIX_V10, cipher.update(text, "utf8"), cipher.final()]);
}

export function decryptOscrypt(buf: Buffer, passwords: readonly string[]): string | null {
  for (const pass of passwords) {
    const out = decryptWithPassword(buf, pass);
    if (out !== null) return out;
  }
  return null;
}

function looksLikeMasterKey(text: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(text)) return false;
  return Buffer.from(text, "base64").length === 32;
}

/** 测试用：清掉缓存 */
export function __resetSafeStorageCacheForTests(): void {
  cachedPasswords = null;
}

export function createSafeStorage(): SafeStorageLike {
  return {
    async isAsyncEncryptionAvailable(): Promise<boolean> {
      return keychainPasswords().length > 0;
    },
    async encryptStringAsync(text: string): Promise<Buffer> {
      const passes = keychainPasswords();
      if (passes.length === 0) throw new Error("safeStorage: system keychain unavailable");
      // 写入只用首选密码：保证 native-host 写的密文 100% 也能被同目录的桌面版解开
      return encryptOscrypt(text, passes[0]!);
    },
    async decryptStringAsync(buf: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
      // 两个候选都可能解 AES-CBC：主密钥格式极特殊（44 字符 32 字节 base64），
      // 先收集全部能解出的候选，若其中存在合法主密钥则优先返回它（避免选错 dev/正式钥匙）。
      // 对普通字符串（browser-logins）：encryptStringAsync 用首选密码加密，首选解出就返回首选。
      const tryPasses = (passes: string[]): string[] => {
        const outs: string[] = [];
        for (const pass of passes) {
          const out = decryptWithPassword(buf, pass);
          if (out !== null) outs.push(out);
        }
        return outs;
      };
      let outs = tryPasses(keychainPasswords());
      const masterHit = outs.find(looksLikeMasterKey);
      if (masterHit !== undefined) return { result: masterHit, shouldReEncrypt: false };
      if (outs.length === 0) outs = tryPasses(keychainPasswords(true));
      if (outs.length > 0) return { result: outs[0]!, shouldReEncrypt: false };
      throw new Error("safeStorage: failed to decrypt value with keychain password");
    },
    getSelectedStorageBackend(): string {
      return process.platform === "darwin" ? "keychain" : "basic_text";
    },
  };
}
