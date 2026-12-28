/**
 * Windows 上读取 Chromium 的加密材料（DPAPI + AES-256-GCM）。
 *
 * Chrome / Edge / Brave 在 Windows 上把 cookie 与密码都用同一把 32 字节 master key
 * 加密（`v10` 前缀 + AES-256-GCM）；这把 key 存在 `User Data/Local State` 的
 * `os_crypt.encrypted_key` 里，base64 解码后带 `DPAPI` 前缀，真正的密文要用当前
 * 用户的 DPAPI 解 —— 没有它，整个 Windows 登录态导入是 0 条。
 *
 * 为什么走 PowerShell：DPAPI 没有 Node 原生接口，而 `[System.Security.Cryptography
 * .ProtectedData]` 是 Windows 自带的，比引入原生模块（要编译、要签名）轻得多。
 *
 * 本模块不 import electron：bun test 可以直接覆盖 base64/前缀解析与 GCM 解密。
 */
import { execFile } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** `os_crypt.encrypted_key` 解码后的固定前缀（表示"这段要交给 DPAPI"） */
const DPAPI_PREFIX = "DPAPI";

const GCM_NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const VERSION_TAG_BYTES = 3;

/** master key 长度：AES-256 用 32 字节 */
export const WINDOWS_MASTER_KEY_BYTES = 32;

const DPAPI_TIMEOUT_MS = 10_000;

/**
 * `Local State` 的 `os_crypt.encrypted_key` → 去掉 `DPAPI` 前缀后的密文。
 * 解析不出可用字段时返回 null（不是异常：老版本/手工改过的配置都要能落到"不可用"）。
 */
export function decodeOsCryptKey(localStateJson: string): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(localStateJson);
  } catch {
    return null;
  }
  const raw = (parsed as { os_crypt?: { encrypted_key?: unknown } } | null)?.os_crypt?.encrypted_key;
  if (typeof raw !== "string" || !raw) return null;
  const buffer = Buffer.from(raw, "base64");
  if (buffer.length <= DPAPI_PREFIX.length) return null;
  if (buffer.subarray(0, DPAPI_PREFIX.length).toString("latin1") !== DPAPI_PREFIX) return null;
  return buffer.subarray(DPAPI_PREFIX.length);
}

/** 用当前用户的 DPAPI 解一段密文（PowerShell 调 ProtectedData） */
export async function dpapiUnprotect(blob: Buffer): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), "kova-dpapi-"));
  const file = join(dir, "blob.bin");
  try {
    writeFileSync(file, blob);
    // 单引号字符串在 PowerShell 里不展开变量；路径里的单引号要按 PS 规则翻倍转义
    const quoted = file.replace(/'/g, "''");
    const script = [
      "$ErrorActionPreference='Stop'",
      "Add-Type -AssemblyName System.Security",
      `$b=[IO.File]::ReadAllBytes('${quoted}')`,
      "$d=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null," +
        "[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
      "[Convert]::ToBase64String($d)",
    ].join("; ");
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: DPAPI_TIMEOUT_MS, encoding: "utf8", maxBuffer: 64 * 1024, windowsHide: true },
    );
    const text = String(stdout ?? "").trim();
    if (!text) throw new Error("DPAPI returned no data");
    return Buffer.from(text, "base64");
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响导入 */
    }
  }
}

/** 读 `Local State` → master key；失败带可读原因（调用方拼进导入摘要的 notes） */
export async function readWindowsMasterKey(
  localStatePath: string,
): Promise<{ key: Buffer | null; note: string | null }> {
  if (!existsSync(localStatePath)) {
    return { key: null, note: `browser config not found: ${localStatePath}` };
  }
  let json = "";
  try {
    json = readFileSync(localStatePath, "utf8");
  } catch (err) {
    return { key: null, note: `cannot read Local State: ${String((err as Error)?.message ?? err)}` };
  }
  const encrypted = decodeOsCryptKey(json);
  if (!encrypted) {
    return { key: null, note: "Local State has no usable os_crypt.encrypted_key" };
  }
  try {
    const key = await dpapiUnprotect(encrypted);
    if (key.length !== WINDOWS_MASTER_KEY_BYTES) {
      return {
        key: null,
        note: `DPAPI returned a ${key.length}-byte key (expected ${WINDOWS_MASTER_KEY_BYTES})`,
      };
    }
    return { key, note: null };
  } catch (err) {
    return {
      key: null,
      note: `DPAPI decryption failed (run the app as the same Windows user): ${
        String((err as Error)?.message ?? err)
      }`,
    };
  }
}

/**
 * 解 Windows 的 `v10` 载荷：`v10` + 12 字节 nonce + 密文 + 16 字节 tag，AES-256-GCM。
 * 返回原始字节（明文可能带 host_key 前缀，不能先转字符串）。
 * 长度不够、tag 不对都会抛（调用方按"这一条跳过"处理）。
 */
export function decryptWindowsGcmBuffer(encrypted: Uint8Array, key: Buffer): Buffer {
  const payload = Buffer.from(encrypted);
  const minimum = VERSION_TAG_BYTES + GCM_NONCE_BYTES + GCM_TAG_BYTES;
  if (payload.length < minimum) {
    throw new Error(`encrypted payload is too short (${payload.length} bytes)`);
  }
  if (key.length !== WINDOWS_MASTER_KEY_BYTES) {
    throw new Error(`windows master key must be ${WINDOWS_MASTER_KEY_BYTES} bytes, got ${key.length}`);
  }
  const nonce = payload.subarray(VERSION_TAG_BYTES, VERSION_TAG_BYTES + GCM_NONCE_BYTES);
  const tag = payload.subarray(payload.length - GCM_TAG_BYTES);
  const body = payload.subarray(VERSION_TAG_BYTES + GCM_NONCE_BYTES, payload.length - GCM_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/** 同上，按 UTF-8 转字符串（密码这类明确没有前缀的字段用这个） */
export function decryptWindowsGcm(encrypted: Uint8Array, key: Buffer): string {
  return decryptWindowsGcmBuffer(encrypted, key).toString("utf8");
}
