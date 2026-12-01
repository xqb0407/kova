/**
 * 备份信封的流式编解码（纯 Node，不依赖 Electron，便于单测）：
 *
 * - sha256FileStream：大文件哈希，不整体读入内存
 * - encryptFileToFile / decryptFileToFile：AES-256-GCM + PBKDF2-SHA256，
 *   tag 尾接（同 aes-gcm crate），读写全程流式
 * - copyPayloadToFile：未加密负载从 payload 起点复制到 tar.gz 并同步哈希
 */
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { KdfParams } from "./backup-plan";

export const KDF_ITERATIONS = 600_000;

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return pbkdf2Sync(Buffer.from(passphrase, "utf8"), salt, KDF_ITERATIONS, 32, "sha256");
}

/** 流式 sha256：大 tar / 信封不进内存，避免几 GB 备份复制多份 */
export async function sha256FileStream(path: string): Promise<{ size: number; hash: string }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const buf = chunk as Buffer;
    size += buf.length;
    hash.update(buf);
  }
  return { size, hash: hash.digest("hex") };
}

/** 流式加密到独立 payload 文件，并同步算出密文（含尾接 tag）的 sha256 */
export async function encryptFileToFile(
  src: string,
  dest: string,
  passphrase: string,
): Promise<{ size: number; hash: string; kdf: KdfParams }> {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const hash = createHash("sha256");
  let size = 0;
  async function* cipherChunks(): AsyncGenerator<Buffer> {
    for await (const raw of createReadStream(src)) {
      const enc = cipher.update(raw as Buffer);
      if (enc.length) {
        hash.update(enc);
        size += enc.length;
        yield enc;
      }
    }
    const fin = cipher.final();
    if (fin.length) {
      hash.update(fin);
      size += fin.length;
      yield fin;
    }
    const tag = cipher.getAuthTag(); // tag 尾接，同 aes-gcm crate
    hash.update(tag);
    size += tag.length;
    yield tag;
  }
  await pipeline(cipherChunks(), createWriteStream(dest));
  return {
    size,
    hash: hash.digest("hex"),
    kdf: {
      algo: "PBKDF2-SHA256",
      salt: salt.toString("base64"),
      iterations: KDF_ITERATIONS,
      nonce: nonce.toString("base64"),
    },
  };
}

/**
 * 流式解密（载荷 = 密文 || 16B GCM tag）：读取时同时算密文 sha256，
 * 与 header.payloadSha256 比对后再解包。tag 在流结束时补进 decipher。
 */
export async function decryptFileToFile(
  src: string,
  start: number,
  dest: string,
  kdf: KdfParams,
  passphrase: string,
): Promise<{ size: number; hash: string }> {
  const key = deriveKey(passphrase, Buffer.from(kdf.salt, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(kdf.nonce, "base64"));
  let authFailed = false;
  decipher.once("error", () => {
    authFailed = true;
  });
  const hash = createHash("sha256");
  let size = 0;
  const hashTap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  // GCM tag 在流尾：始终扣留最后 16 字节，流结束时再设进 decipher
  let pending: Buffer = Buffer.alloc(0);
  const stripTag = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      if (pending.length <= 16) {
        cb();
        return;
      }
      const body = pending.subarray(0, pending.length - 16);
      pending = pending.subarray(pending.length - 16);
      cb(null, body);
    },
    flush(cb) {
      if (pending.length !== 16) {
        cb(new Error("口令错误或备份已损坏（GCM 校验失败）"));
        return;
      }
      try {
        decipher.setAuthTag(pending);
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
  });
  try {
    await pipeline(createReadStream(src, { start }), hashTap, stripTag, decipher, createWriteStream(dest));
  } catch (e) {
    if (authFailed) throw new Error("口令错误或备份已损坏（GCM 校验失败）");
    throw e;
  }
  return { size, hash: hash.digest("hex") };
}

/** 未加密负载：从 payload 起点流式复制到 tar.gz，同时算 sha256 */
export async function copyPayloadToFile(
  src: string,
  start: number,
  dest: string,
): Promise<{ size: number; hash: string }> {
  const hash = createHash("sha256");
  let size = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  await pipeline(createReadStream(src, { start }), tap, createWriteStream(dest));
  return { size, hash: hash.digest("hex") };
}
