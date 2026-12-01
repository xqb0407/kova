import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  copyPayloadToFile,
  decryptFileToFile,
  encryptFileToFile,
  sha256FileStream,
} from "../main/backup-stream";

const PASSPHRASE = "口令-pass-42";

function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "kova-bk-stream-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** bun expect 的类型里没有 .rejects：手动断言拒绝原因，避免 tsc 报错 */
async function expectFriendlyFailure(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (e) {
    expect(e instanceof Error ? e.message : String(e)).toContain("口令错误或备份已损坏");
    return;
  }
  throw new Error("expected the promise to reject");
}

describe("encryptFileToFile / decryptFileToFile", () => {
  test("往返：多块大文件逐字节一致，返回值 hash/size 与密文一致", async () => {
    await withTmp(async (dir) => {
      const src = join(dir, "payload.tar.gz");
      const enc = join(dir, "payload.enc");
      const out = join(dir, "payload.out");
      // 3MB + 尾数，确保跨多个 64KB 块且最后一块不齐
      const content = randomBytes(3 * 1024 * 1024 + 123);
      writeFileSync(src, content);

      const encrypted = await encryptFileToFile(src, enc, PASSPHRASE);
      expect(encrypted.size).toBe(statSync(enc).size);
      const encHash = await sha256FileStream(enc);
      expect(encrypted.hash).toBe(encHash.hash);

      const decrypted = await decryptFileToFile(enc, 0, out, encrypted.kdf, PASSPHRASE);
      expect(decrypted.size).toBe(encrypted.size);
      expect(decrypted.hash).toBe(encrypted.hash);
      expect(readFileSync(out).equals(content)).toBe(true);
    });
  });

  test("payload 前有 header 前缀时按 offset 解密", async () => {
    await withTmp(async (dir) => {
      const src = join(dir, "payload");
      const enc = join(dir, "payload.enc");
      const envelope = join(dir, "envelope.kovabk");
      const out = join(dir, "payload.out");
      const content = randomBytes(256 * 1024);
      writeFileSync(src, content);
      const encrypted = await encryptFileToFile(src, enc, PASSPHRASE);
      const header = Buffer.from('KOVABK1\n{"schemaVersion":2}\n', "utf8");
      writeFileSync(envelope, Buffer.concat([header, readFileSync(enc)]));

      await decryptFileToFile(envelope, header.length, out, encrypted.kdf, PASSPHRASE);
      expect(readFileSync(out).equals(content)).toBe(true);
    });
  });

  test("空负载：只有 GCM tag 也能往返", async () => {
    await withTmp(async (dir) => {
      const src = join(dir, "empty");
      const enc = join(dir, "empty.enc");
      const out = join(dir, "empty.out");
      writeFileSync(src, Buffer.alloc(0));
      const encrypted = await encryptFileToFile(src, enc, PASSPHRASE);
      expect(encrypted.size).toBe(16); // 只有 tag
      await decryptFileToFile(enc, 0, out, encrypted.kdf, PASSPHRASE);
      expect(readFileSync(out).length).toBe(0);
    });
  });

  test("错误口令 / 篡改 tag / 截断都报统一的损坏文案", async () => {
    await withTmp(async (dir) => {
      const src = join(dir, "payload");
      const enc = join(dir, "payload.enc");
      const out = join(dir, "payload.out");
      writeFileSync(src, randomBytes(1024));
      const encrypted = await encryptFileToFile(src, enc, PASSPHRASE);

      await expectFriendlyFailure(
        decryptFileToFile(enc, 0, out, encrypted.kdf, "wrong-pass"),
      );

      const tampered = join(dir, "tampered.enc");
      const bytes = readFileSync(enc);
      bytes[bytes.length - 1] ^= 0xff; // 篡改 GCM tag
      writeFileSync(tampered, bytes);
      await expectFriendlyFailure(
        decryptFileToFile(tampered, 0, out, encrypted.kdf, PASSPHRASE),
      );

      const truncated = join(dir, "truncated.enc");
      writeFileSync(truncated, bytes.subarray(0, 8)); // 不足 16B tag
      await expectFriendlyFailure(
        decryptFileToFile(truncated, 0, out, encrypted.kdf, PASSPHRASE),
      );
    });
  });
});

describe("copyPayloadToFile / sha256FileStream", () => {
  test("从 payload 起点复制并算出同一 sha256，header 不参与", async () => {
    await withTmp(async (dir) => {
      const envelope = join(dir, "envelope.kovabk");
      const dest = join(dir, "payload.tar.gz");
      const header = Buffer.from('KOVABK1\n{"formatVersion":1}\n', "utf8");
      const payload = randomBytes(1024 * 1024 + 7);
      writeFileSync(envelope, Buffer.concat([header, payload]));

      const copied = await copyPayloadToFile(envelope, header.length, dest);
      expect(copied.size).toBe(payload.length);
      expect(copied.hash).toBe(createHash("sha256").update(payload).digest("hex"));
      expect(readFileSync(dest).equals(payload)).toBe(true);
      expect((await sha256FileStream(dest)).hash).toBe(copied.hash);
    });
  });
});
