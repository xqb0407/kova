import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  DownloadError,
  downloadWithResume,
  isRetryableDownloadError,
  parseContentRange,
  resumeArtifacts,
  pruneResumeCache,
  type DownloadProgress,
} from "../main/update-download";

const BODY = Buffer.alloc(512 * 1024);
for (let i = 0; i < BODY.length; i++) BODY[i] = i % 251;

function sha512Base64(data: Buffer | Uint8Array): string {
  return createHash("sha512").update(data).digest("base64");
}

function fetchImpl(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, init);
}

type TestServer = {
  baseUrl: string;
  requests: IncomingMessage[];
  close: () => Promise<void>;
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    requests.push(req);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server has no address");
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, close };
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kova-update-download-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function captureError(task: () => Promise<unknown>): Promise<unknown> {
  try {
    await task();
  } catch (err) {
    return err;
  }
  throw new Error("expected the download to fail");
}

/** 支持 Range 的服务器；rangePolicy 可模拟“忽略 Range” */
function rangeHandler(
  body: Buffer,
  options: { ignoreRange?: boolean; requests?: IncomingMessage[] } = {},
) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const range = req.headers.range;
    if (!range || options.ignoreRange) {
      res.writeHead(200, {
        "content-length": body.length,
        etag: '"v1"',
        "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT",
      });
      res.end(body);
      return;
    }
    const match = /^bytes=(\d+)-$/.exec(range);
    const start = match ? Number(match[1]) : 0;
    if (start >= body.length) {
      res.writeHead(416, { "content-range": `bytes */${body.length}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "content-length": body.length - start,
      "content-range": `bytes ${start}-${body.length - 1}/${body.length}`,
      etag: '"v1"',
    });
    res.end(body.subarray(start));
  };
}

describe("应用更新断点续传", () => {
  test("完整下载后校验 sha512 并清理分片", async () => {
    const server = await startServer(rangeHandler(BODY));
    const dir = await tempDir();
    const destination = join(dir, "pending", "update.zip");
    const progress: DownloadProgress[] = [];

    await downloadWithResume({
      url: `${server.baseUrl}/Kova.zip`,
      destination,
      cacheDir: join(dir, "resume"),
      sha512: sha512Base64(BODY),
      fetchImpl,
      onProgress: (p) => progress.push(p),
    });

    expect(Buffer.compare(await readFile(destination), BODY)).toBe(0);
    expect(progress.at(-1)?.percent).toBe(100);
    expect(progress.at(-1)?.transferred).toBe(BODY.length);

    const artifacts = resumeArtifacts(join(dir, "resume"), `${server.baseUrl}/Kova.zip`, sha512Base64(BODY));
    expect(await exists(artifacts.partPath)).toBe(false);
    expect(await exists(artifacts.metaPath)).toBe(false);
  });

  test("连接中断后保留分片，下次带 Range 续传", async () => {
    const server = await startServer(rangeHandler(BODY));
    const dir = await tempDir();
    const destination = join(dir, "pending", "update.zip");
    const cacheDir = join(dir, "resume");
    const url = `${server.baseUrl}/Kova.zip`;
    const sha512 = sha512Base64(BODY);
    const artifacts = resumeArtifacts(cacheDir, url, sha512);

    // 第一次请求用受控流模拟“发到一半连接断开”：精确产出 128 KiB 后让流
    // 报错，分片就是这 128 KiB。不用 socket.destroy() 模拟——undici 在连接
    // 被硬断时可能把 “Connection: close” 头混进 body，导致续传后校验偶发失败。
    let firstFetch = true;
    const fetchWithInterruption = (target: string, init: RequestInit): Promise<Response> => {
      if (firstFetch) {
        firstFetch = false;
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(BODY.subarray(0, 128 * 1024));
              return;
            }
            controller.error(new Error("connection reset"));
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { "content-length": String(BODY.length), etag: '"v1"' },
          }),
        );
      }
      return fetch(target, init);
    };

    const firstError = await downloadWithResume({
      url,
      destination,
      cacheDir,
      sha512,
      fetchImpl: fetchWithInterruption,
    }).then(
      () => {
        throw new Error("expected the interrupted download to fail");
      },
      (err: unknown) => err,
    );
    expect(firstError).toBeTruthy();
    expect(isRetryableDownloadError(firstError)).toBe(true);
    const partialSize = (await stat(artifacts.partPath)).size;
    expect(partialSize).toBe(128 * 1024);

    let resumedAt = -1;
    await downloadWithResume({
      url,
      destination,
      cacheDir,
      sha512,
      fetchImpl: fetchWithInterruption,
      onResume: (transferred) => {
        resumedAt = transferred;
      },
    });

    expect(resumedAt).toBe(partialSize);
    expect(server.requests.length).toBe(1);
    expect(server.requests[0]?.headers.range).toBe(`bytes=${partialSize}-`);
    expect(Buffer.compare(await readFile(destination), BODY)).toBe(0);
  });

  test("服务器忽略 Range 返回 200 时从头覆盖，不重复追加", async () => {
    const server = await startServer(rangeHandler(BODY, { ignoreRange: true }));
    const dir = await tempDir();
    const destination = join(dir, "pending", "update.zip");
    const cacheDir = join(dir, "resume");
    const url = `${server.baseUrl}/Kova.zip`;
    const sha512 = sha512Base64(BODY);
    const artifacts = resumeArtifacts(cacheDir, url, sha512);

    // 模拟上次中断留下的半截文件与元数据
    await mkdir(cacheDir, { recursive: true });
    await writeFile(artifacts.partPath, BODY.subarray(0, 4096));
    await writeFile(
      artifacts.metaPath,
      JSON.stringify({
        url,
        sha512,
        etag: '"v1"',
        lastModified: null,
        total: BODY.length,
      }),
    );

    await downloadWithResume({ url, destination, cacheDir, sha512, fetchImpl });

    expect(server.requests[0]?.headers.range).toBe("bytes=4096-");
    expect(Buffer.compare(await readFile(destination), BODY)).toBe(0);
    expect(await exists(artifacts.partPath)).toBe(false);
  });

  test("Range 越界（416）时清掉分片并从头下载", async () => {
    const server = await startServer(rangeHandler(BODY));
    const dir = await tempDir();
    const destination = join(dir, "pending", "update.zip");
    const cacheDir = join(dir, "resume");
    const url = `${server.baseUrl}/Kova.zip`;
    const sha512 = sha512Base64(BODY);
    const artifacts = resumeArtifacts(cacheDir, url, sha512);
    await mkdir(cacheDir, { recursive: true });
    const stale = Buffer.concat([BODY, Buffer.from("stale-bytes")]);
    await writeFile(artifacts.partPath, stale);
    await writeFile(
      artifacts.metaPath,
      JSON.stringify({
        url,
        sha512,
        etag: '"v1"',
        lastModified: null,
        total: stale.length + 1000,
      }),
    );

    await downloadWithResume({ url, destination, cacheDir, sha512, fetchImpl });

    expect(server.requests[0]?.headers.range).toBe(`bytes=${stale.length}-`);
    expect(server.requests[1]?.headers.range).toBeUndefined();
    expect(Buffer.compare(await readFile(destination), BODY)).toBe(0);
  });

  test("上次已下完整且校验通过时直接复用，不再请求服务器", async () => {
    let requests = 0;
    const server = await startServer((_req, res) => {
      requests += 1;
      res.writeHead(500);
      res.end();
    });
    const dir = await tempDir();
    const destination = join(dir, "pending", "update.zip");
    const cacheDir = join(dir, "resume");
    const url = `${server.baseUrl}/Kova.zip`;
    const sha512 = sha512Base64(BODY);
    const artifacts = resumeArtifacts(cacheDir, url, sha512);
    await mkdir(cacheDir, { recursive: true });
    await writeFile(artifacts.partPath, BODY);
    await writeFile(
      artifacts.metaPath,
      JSON.stringify({
        url,
        sha512,
        etag: '"v1"',
        lastModified: null,
        total: BODY.length,
      }),
    );

    await downloadWithResume({ url, destination, cacheDir, sha512, fetchImpl });

    expect(requests).toBe(0);
    expect(Buffer.compare(await readFile(destination), BODY)).toBe(0);
    expect(await exists(artifacts.partPath)).toBe(false);
    expect(await exists(artifacts.metaPath)).toBe(false);
  });

  test("兼容 hex sha512 与 sha2（hex），空 checksum 不能跳过校验", async () => {
    const server = await startServer(rangeHandler(BODY));
    const dir = await tempDir();
    const url = `${server.baseUrl}/Kova.zip`;

    const sha512Hex = createHash("sha512").update(BODY).digest("hex");
    await downloadWithResume({
      url,
      destination: join(dir, "sha512-hex.zip"),
      cacheDir: join(dir, "resume-hex"),
      sha512: sha512Hex,
      fetchImpl,
    });
    expect(Buffer.compare(await readFile(join(dir, "sha512-hex.zip")), BODY)).toBe(0);

    const sha2Hex = createHash("sha256").update(BODY).digest("hex");
    await downloadWithResume({
      url,
      destination: join(dir, "sha2.zip"),
      cacheDir: join(dir, "resume-sha2"),
      sha2: sha2Hex,
      fetchImpl,
    });
    expect(Buffer.compare(await readFile(join(dir, "sha2.zip")), BODY)).toBe(0);

    const error = await captureError(() =>
      downloadWithResume({
        url,
        destination: join(dir, "empty.zip"),
        cacheDir: join(dir, "resume-empty"),
        sha512: "",
        fetchImpl,
      }),
    );
    expect(error instanceof DownloadError).toBe(true);
    expect((error as DownloadError).code).toBe("ERR_CHECKSUM_MISMATCH");
  });

  test("sha512 不匹配时删除分片并拒绝交付", async () => {
    const server = await startServer(rangeHandler(BODY));
    const dir = await tempDir();
    const destination = join(dir, "pending", "update.zip");
    const cacheDir = join(dir, "resume");
    const url = `${server.baseUrl}/Kova.zip`;
    const wrongSha = sha512Base64(Buffer.from("not the update"));
    const artifacts = resumeArtifacts(cacheDir, url, wrongSha);

    const error = await captureError(() =>
      downloadWithResume({ url, destination, cacheDir, sha512: wrongSha, fetchImpl }),
    );

    expect(error instanceof DownloadError).toBe(true);
    expect((error as DownloadError).code).toBe("ERR_CHECKSUM_MISMATCH");
    expect(isRetryableDownloadError(error)).toBe(false);
    expect(await exists(artifacts.partPath)).toBe(false);
    expect(await exists(destination)).toBe(false);
  });

  test("302 跳转后仍能带 Range 续传", async () => {
    const assets = await startServer(rangeHandler(BODY));
    const redirector = await startServer((_req, res) => {
      res.writeHead(302, { location: `${assets.baseUrl}/Kova.zip` });
      res.end();
    });
    const dir = await tempDir();
    const destination = join(dir, "pending", "update.zip");
    const cacheDir = join(dir, "resume");
    const url = `${redirector.baseUrl}/download`;
    const sha512 = sha512Base64(BODY);
    const artifacts = resumeArtifacts(cacheDir, url, sha512);
    await mkdir(cacheDir, { recursive: true });
    await writeFile(artifacts.partPath, BODY.subarray(0, 64 * 1024));
    await writeFile(
      artifacts.metaPath,
      JSON.stringify({
        url,
        sha512,
        etag: '"v1"',
        lastModified: null,
        total: BODY.length,
      }),
    );

    await downloadWithResume({ url, destination, cacheDir, sha512, fetchImpl });

    expect(assets.requests[0]?.headers.range).toBe("bytes=65536-");
    expect(Buffer.compare(await readFile(destination), BODY)).toBe(0);
  });

  test("超过 maxBytes 上限时拒绝下载并清理分片", async () => {
    const server = await startServer(rangeHandler(BODY));
    const dir = await tempDir();
    const destination = join(dir, "pending", "update.zip");
    const cacheDir = join(dir, "resume");
    const url = `${server.baseUrl}/Kova.zip`;
    const sha512 = sha512Base64(BODY);
    const artifacts = resumeArtifacts(cacheDir, url, sha512);

    const error = await captureError(() =>
      downloadWithResume({ url, destination, cacheDir, sha512, fetchImpl, maxBytes: 1024 }),
    );

    expect(error instanceof DownloadError).toBe(true);
    expect((error as DownloadError).code).toBe("ERR_UPDATE_TOO_LARGE");
    expect(isRetryableDownloadError(error)).toBe(false);
    expect(await exists(artifacts.partPath)).toBe(false);
    expect(await exists(destination)).toBe(false);
  });

  test("服务端不给总大小时也受 maxBytes 约束", async () => {
    // 不设 Content-Length，走 chunked：总大小未知，只能靠流式上限兜底
    const server = await startServer((_req, res) => {
      res.writeHead(200, { etag: '"v1"' });
      res.end(BODY);
    });
    const dir = await tempDir();
    const url = `${server.baseUrl}/Kova.zip`;
    const artifacts = resumeArtifacts(join(dir, "resume"), url, sha512Base64(BODY));

    const error = await captureError(() =>
      downloadWithResume({
        url,
        destination: join(dir, "pending", "update.zip"),
        cacheDir: join(dir, "resume"),
        sha512: sha512Base64(BODY),
        maxBytes: 1024,
        fetchImpl,
      }),
    );

    expect(error instanceof DownloadError).toBe(true);
    expect((error as DownloadError).code).toBe("ERR_UPDATE_TOO_LARGE");
    expect(await exists(artifacts.partPath)).toBe(false);
  });

  test("回收过期残留，但保留当前任务的分片", async () => {
    const dir = await tempDir();
    const cacheDir = join(dir, "resume");
    await mkdir(cacheDir, { recursive: true });
    const stale = join(cacheDir, "stale.part");
    const current = join(cacheDir, "current.part");
    await writeFile(stale, "stale");
    await writeFile(current, "current");
    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    await utimes(stale, old, old);
    await utimes(current, old, old);

    await pruneResumeCache(cacheDir, "current");

    expect(await exists(stale)).toBe(false);
    expect(await exists(current)).toBe(true);

    await pruneResumeCache(cacheDir);
    expect(await exists(current)).toBe(false);
  });

  test("Content-Range 解析", () => {
    expect(parseContentRange("bytes 100-199/1000")).toEqual({ start: 100, end: 199, total: 1000 });
    expect(parseContentRange("bytes 0-9/*")).toEqual({ start: 0, end: 9, total: 0 });
    expect(parseContentRange("items 0-9/10")).toBeNull();
    expect(parseContentRange(null)).toBeNull();
  });
});
