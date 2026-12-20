/**
 * 应用内更新的断点续传下载。
 *
 * electron-updater 自己下载失败时会清空 pending 目录并删掉临时文件（见
 * DownloadedUpdateHelper.clear），网络抖一下就得从 0 重下。这里接管
 * ElectronHttpExecutor.download：字节先写进独立缓存目录的 `.part`，旁边存
 * sha512 / ETag / 总大小的元数据；失败保留现场，下次带着 Range 续传。
 * 下载完整并通过 sha512 校验后才交给 electron-updater 的临时文件，后面的
 * 签名校验、NSIS / Squirrel 安装、差分下载逻辑都不变。
 *
 * 只有当 electron-updater 走整包下载（差分不可用或差分失败回退）时才会
 * 调用到这里；差分下载成功时本来就不需要续传。
 *
 * 依赖注入 `fetchImpl` 而不是直接 import electron：主进程里传 `net.fetch`
 * （走 Chromium 网络栈、系统代理与证书校验），单测里传本地 Bun/Node fetch。
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

/** 与 electron-updater 的 ProgressInfo 同形，渲染层只用到 transferred / total */
export type DownloadProgress = {
  total: number;
  delta: number;
  transferred: number;
  percent: number;
  bytesPerSecond: number;
};

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** 只声明用到的 CancellationToken 能力，避免把 builder-util-runtime 拉进依赖 */
export type CancellationLike = {
  readonly cancelled?: boolean;
  createPromise?: <R>(
    callback: (
      resolve: (value: R | PromiseLike<R>) => void,
      reject: (error: Error) => void,
      onCancel: (callback: () => void) => void,
    ) => void,
  ) => Promise<R>;
};

export type ResumableDownloadOptions = {
  url: string;
  /** electron-updater 的临时文件路径；完整校验通过后才复制到这里 */
  destination: string;
  /** 续传缓存目录（系统缓存目录下单独一层，跨应用重启保留） */
  cacheDir: string;
  sha512?: string | null;
  sha2?: string | null;
  headers?: Record<string, string | string[] | number | undefined> | null;
  cancellationToken?: CancellationLike | null;
  onProgress?: (progress: DownloadProgress) => void;
  /** 命中已有 `.part` 时回调（渲染层用来显示「正在续传」） */
  onResume?: (transferred: number, total: number) => void;
  /** 服务端不给总大小（chunked）时的硬上限；默认 2 GiB */
  maxBytes?: number;
  fetchImpl: FetchLike;
  log?: (message: string) => void;
};

/** 续传相关的错误：`retryable` 决定 update.ts 是否自动重试 */
export class DownloadError extends Error {
  readonly retryable: boolean;
  readonly statusCode: number | null;
  readonly code: string | null;

  constructor(
    message: string,
    options: {
      retryable?: boolean;
      statusCode?: number | null;
      code?: string | null;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DownloadError";
    this.retryable = options.retryable ?? false;
    this.statusCode = options.statusCode ?? null;
    this.code = options.code ?? null;
  }
}

export function isRetryableDownloadError(error: unknown): boolean {
  return error instanceof DownloadError && error.retryable;
}

const HEADER_TIMEOUT_MS = 60_000;
const IDLE_TIMEOUT_MS = 30_000;
const PROGRESS_INTERVAL_MS = 400;
/** 服务器反复忽略/拒绝 Range 时的重来次数，超过就交给上层重试 */
const MAX_RANGE_RESTARTS = 2;
const STALE_PART_MS = 7 * 24 * 3600 * 1000;
/** 服务端不给总大小（chunked）时的兜底上限，防止异常响应写满缓存盘 */
const DEFAULT_MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;

type ResumeMeta = {
  url: string;
  sha512: string | null;
  etag: string | null;
  lastModified: string | null;
  total: number;
};

export type ResumeArtifacts = {
  key: string;
  partPath: string;
  metaPath: string;
};

/** 一个下载任务对应一个稳定的 `.part` / `.json` 路径，跨进程重启也复用 */
export function resumeArtifacts(
  cacheDir: string,
  url: string,
  sha512: string | null,
  sha2: string | null = null,
): ResumeArtifacts {
  const key = createHash("sha256")
    .update(`${url}\n${sha512 ?? ""}\n${sha2 ?? ""}`)
    .digest("hex")
    .slice(0, 32);
  return {
    key,
    partPath: join(cacheDir, `${key}.part`),
    metaPath: join(cacheDir, `${key}.json`),
  };
}

/** `Content-Range: bytes start-end/total`；total 为 `*` 时记 0（未知） */
export function parseContentRange(
  value: string | null,
): { start: number; end: number; total: number } | null {
  if (!value) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? 0 : Number(match[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end, total };
}

async function readMeta(path: string): Promise<ResumeMeta | null> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    if (typeof raw?.url !== "string") return null;
    return {
      url: raw.url,
      sha512: typeof raw.sha512 === "string" ? raw.sha512 : null,
      etag: typeof raw.etag === "string" ? raw.etag : null,
      lastModified: typeof raw.lastModified === "string" ? raw.lastModified : null,
      total: Number.isFinite(raw.total) && raw.total >= 0 ? raw.total : 0,
    };
  } catch {
    return null;
  }
}

async function writeMeta(path: string, meta: ResumeMeta): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(meta));
  await rename(tmp, path);
}

async function fileSize(path: string): Promise<number> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

async function removeFile(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    /* 清理失败不影响下载 */
  }
}

async function removeArtifacts(artifacts: ResumeArtifacts): Promise<void> {
  await Promise.all([removeFile(artifacts.partPath), removeFile(artifacts.metaPath)]);
}

async function truncateFile(path: string): Promise<void> {
  const handle = await open(path, "w");
  await handle.close();
}

/**
 * 把校验完成的分片交给 electron-updater 的临时文件。
 *
 * 续传缓存与 pending 目录通常在同一个系统缓存卷上，优先 rename：原子、
 * 不额外占一份安装包空间；跨卷（EXDEV）或 Windows 目标已存在（EPERM/
 * EEXIST/EBUSY）时退回 copyFile。
 */
async function handOffFile(partPath: string, destination: string): Promise<void> {
  try {
    await rename(partPath, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EXDEV" || code === "EPERM" || code === "EEXIST" || code === "EBUSY") {
      await copyFile(partPath, destination);
      return;
    }
    throw error;
  }
}

/**
 * 清理超过 7 天的续传残留。`keepKey` 是当前正在下载的任务，不能动。
 *
 * 下载失败后分片会一直保留，等着用户下次重试；但如果用户放弃了这个版本，
 * 安装包大小的分片就会长期占着缓存。updateCheck 每次也会调一次（不传
 * keepKey），保证放弃的下载最迟在 7 天后被回收。
 */
export async function pruneResumeCache(cacheDir: string, keepKey?: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_PART_MS;
  await Promise.all(
    names.map(async (name) => {
      if (keepKey && name.startsWith(keepKey)) return;
      if (!/\.(part|json|tmp)$/.test(name)) return;
      const path = join(cacheDir, name);
      try {
        const info = await stat(path);
        if (info.mtimeMs < cutoff) await rm(path, { force: true });
      } catch {
        /* 并发删除/读取失败都忽略 */
      }
    }),
  );
}

function hashFile(
  path: string,
  algorithm: "sha512" | "sha256",
  encoding: "base64" | "hex",
): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash(algorithm);
    createReadStream(path)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest(encoding)));
  });
}

function numberHeader(value: string | null): number {
  if (!value) return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isHttpError(status: number): boolean {
  return status >= 400;
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function requestHeaders(
  base: Record<string, string>,
  offset: number,
  meta: ResumeMeta | null,
): Record<string, string> {
  const headers: Record<string, string> = { ...base, "accept-encoding": "identity" };
  // 调用方可能自带 Range（不该发生），先清掉再由这里统一生成
  for (const key of Object.keys(headers)) {
    if (/^(range|if-range)$/i.test(key)) delete headers[key];
  }
  if (offset > 0) {
    headers.range = `bytes=${offset}-`;
    // 弱 ETag 不能用于 If-Range；宁可不发，让服务器返回 200 后从头来
    const validator =
      meta?.etag && !meta.etag.startsWith("W/") ? meta.etag : (meta?.lastModified ?? null);
    if (validator) headers["if-range"] = validator;
  }
  return headers;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    /* 丢弃响应体失败不影响后续重试 */
  }
}

/**
 * Release 直链可能 302 到 CDN（GitHub/R2）；交给 Chromium 跟随即可，
 * Range 与自定义头会随重定向保留（语音模型下载用的是同一套写法）。
 */
async function requestOnce(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  return fetchImpl(url, {
    method: "GET",
    headers,
    redirect: "follow",
    // 更新包不需要 HTTP 缓存与站点 Cookie；避免默认 session 的缓存/Cookie
    // 干扰带 Range 的校验请求
    cache: "no-store",
    credentials: "omit",
    signal,
  });
}

type WriteBodyOptions = {
  startOffset: number;
  total: number;
  maxBytes: number;
  signal: AbortSignal;
  abort: (reason: unknown) => void;
  onProgress?: (progress: DownloadProgress) => void;
};

/** 把响应体追加/写入 `.part`，返回本次实际写入的字节数 */
async function writeBody(
  response: Response,
  partPath: string,
  options: WriteBodyOptions,
): Promise<number> {
  const body = response.body;
  if (!body) {
    throw new DownloadError("update response has no body", { retryable: true });
  }
  const reader = body.getReader();
  const handle = await open(partPath, options.startOffset > 0 ? "a" : "w");
  let received = 0;
  let lastEmitAt = Date.now();
  let lastTransferred = options.startOffset;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const emit = (force: boolean) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < PROGRESS_INTERVAL_MS) return;
    const transferred = options.startOffset + received;
    const delta = transferred - lastTransferred;
    const elapsed = Math.max(1, now - lastEmitAt) / 1000;
    options.onProgress?.({
      total: options.total,
      delta,
      transferred,
      percent: options.total > 0 ? Math.min(100, (transferred / options.total) * 100) : 0,
      bytesPerSecond: delta / elapsed,
    });
    lastEmitAt = now;
    lastTransferred = transferred;
  };

  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      options.abort(
        new DownloadError(`update download stalled (no data for ${IDLE_TIMEOUT_MS / 1000}s)`, {
          retryable: true,
        }),
      );
    }, IDLE_TIMEOUT_MS);
  };

  try {
    armIdleTimer();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (options.startOffset + received + value.byteLength > options.maxBytes) {
        throw new DownloadError(
          `update package exceeds the ${Math.round(options.maxBytes / (1024 * 1024))} MiB limit`,
          { retryable: false, code: "ERR_UPDATE_TOO_LARGE" },
        );
      }
      await handle.write(value);
      received += value.byteLength;
      emit(false);
      armIdleTimer();
    }
    if (options.signal.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof DownloadError
        ? reason
        : new DownloadError("update download aborted", { retryable: true });
    }
    emit(true);
    return received;
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    if (options.signal.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof DownloadError
        ? reason
        : new DownloadError("update download aborted", { retryable: true, cause: error });
    }
    throw new DownloadError(`update download interrupted: ${messageOf(error)}`, {
      retryable: true,
      cause: error,
    });
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    await handle.close().catch(() => {
      /* 句柄关闭失败不影响结果 */
    });
  }
}

/**
 * 校验返回 "ok" / "mismatch" / "unchecked"（feed 没给 checksum）。
 *
 * 编码与 electron-updater 的 DigestTransform 对齐：sha512 既可能是 base64，
 * 也可能是 128 位 hex（旧产物）；sha2 固定为 hex。空串视为「提供了但不可
 * 能匹配」，与原生实现一致，不能偷偷跳过校验。
 */
async function verifyChecksum(
  path: string,
  sha512: string | null,
  sha2: string | null,
): Promise<"ok" | "mismatch" | "unchecked"> {
  if (sha512 != null) {
    const encoding = /^[0-9a-f]{128}$/i.test(sha512) ? "hex" : "base64";
    return (await hashFile(path, "sha512", encoding)) === sha512 ? "ok" : "mismatch";
  }
  if (sha2 != null) {
    return (await hashFile(path, "sha256", "hex")) === sha2 ? "ok" : "mismatch";
  }
  return "unchecked";
}

async function runDownload(
  options: ResumableDownloadOptions,
  signal: AbortSignal,
  abort: (reason: unknown) => void,
  cancelled: () => boolean,
): Promise<void> {
  const log = options.log ?? (() => {});
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  await mkdir(options.cacheDir, { recursive: true });
  await mkdir(dirname(options.destination), { recursive: true });

  const artifacts = resumeArtifacts(
    options.cacheDir,
    options.url,
    options.sha512 ?? null,
    options.sha2 ?? null,
  );
  await pruneResumeCache(options.cacheDir, artifacts.key);

  let meta = await readMeta(artifacts.metaPath);
  if (meta && (meta.url !== options.url || meta.sha512 !== (options.sha512 ?? null))) {
    await removeArtifacts(artifacts);
    meta = null;
  }
  let size = await fileSize(artifacts.partPath);
  if (size > 0 && !meta) {
    // 没有元数据的分片无法判断来源，直接丢弃
    await removeFile(artifacts.partPath);
    size = 0;
  }
  if (meta && meta.total > 0 && size > meta.total) {
    await removeArtifacts(artifacts);
    meta = null;
    size = 0;
  }

  // 上次已经下完整（例如下载成功但安装器交接前失败）：校验通过就直接复用
  if (size > 0 && meta && meta.total > 0 && size === meta.total) {
    const verified = await verifyChecksum(
      artifacts.partPath,
      options.sha512 ?? null,
      options.sha2 ?? null,
    );
    if (verified === "ok") {
      log(`reusing completed update download (${size} bytes)`);
      options.onProgress?.({
        total: size,
        delta: 0,
        transferred: size,
        percent: 100,
        bytesPerSecond: 0,
      });
      try {
        await handOffFile(artifacts.partPath, options.destination);
      } catch (error) {
        throw new DownloadError(`cannot write the downloaded update: ${messageOf(error)}`, {
          retryable: true,
          cause: error,
        });
      }
      await removeArtifacts(artifacts);
      return;
    }
    if (verified === "mismatch") {
      await removeArtifacts(artifacts);
      meta = null;
      size = 0;
    }
  }

  if (size > 0) {
    log(`resuming update download at ${size} bytes`);
    options.onResume?.(size, meta?.total ?? 0);
  }

  const baseHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (value == null) continue;
    baseHeaders[key] = Array.isArray(value) ? value.join(", ") : String(value);
  }

  for (let attempt = 0; attempt <= MAX_RANGE_RESTARTS; attempt++) {
    if (cancelled()) {
      throw new DownloadError("update download cancelled", { retryable: false });
    }

    const headers = requestHeaders(baseHeaders, size, meta);
    let headerTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      abort(
        new DownloadError("timed out waiting for the update server", {
          retryable: true,
        }),
      );
    }, HEADER_TIMEOUT_MS);

    let response: Response;
    try {
      response = await requestOnce(options.fetchImpl, options.url, headers, signal);
    } catch (error) {
      if (cancelled()) {
        throw new DownloadError("update download cancelled", { retryable: false });
      }
      if (signal.aborted) {
        const reason = signal.reason;
        throw reason instanceof DownloadError
          ? reason
          : new DownloadError("update download aborted", {
              retryable: true,
              cause: error,
            });
      }
      throw new DownloadError(`cannot reach the update server: ${messageOf(error)}`, {
        retryable: true,
        cause: error,
      });
    } finally {
      if (headerTimer) clearTimeout(headerTimer);
      headerTimer = null;
    }

    const status = response.status;

    if (status === 416 && size > 0) {
      // Range 越界：本地分片比服务器文件还长，丢掉重来
      await discardBody(response);
      await removeArtifacts(artifacts);
      meta = null;
      size = 0;
      continue;
    }

    if (isHttpError(status)) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 200);
      } catch {
        /* 详情读不到不影响错误分类 */
      }
      throw new DownloadError(
        `update server responded ${status}${detail ? `: ${detail}` : ""}`,
        {
          retryable: retryableStatus(status),
          statusCode: status,
        },
      );
    }

    if (status !== 200 && status !== 206) {
      throw new DownloadError(`unexpected update server response ${status}`, {
        retryable: retryableStatus(status),
        statusCode: status,
      });
    }

    const etag = response.headers.get("etag");
    const lastModified = response.headers.get("last-modified");

    if (status === 200) {
      // 服务器忽略了 Range 或文件已变化：从头下载，不能把新响应当成续传追写
      if (size > 0) {
        log("update server returned 200, restarting from byte 0");
        await truncateFile(artifacts.partPath);
        size = 0;
      }
      meta = {
        url: options.url,
        sha512: options.sha512 ?? null,
        etag,
        lastModified,
        total: numberHeader(response.headers.get("content-length")),
      };
    } else {
      const contentRange = parseContentRange(response.headers.get("content-range"));
      if (!contentRange || contentRange.start !== size) {
        // 206 的起点和本地分片对不上：本地分片不可信，清掉重来
        log("update server returned an unexpected content-range, restarting");
        await discardBody(response);
        await removeArtifacts(artifacts);
        meta = null;
        size = 0;
        continue;
      }
      meta = {
        url: options.url,
        sha512: options.sha512 ?? null,
        etag: etag ?? meta?.etag ?? null,
        lastModified: lastModified ?? meta?.lastModified ?? null,
        total: contentRange.total || meta?.total || 0,
      };
    }

    if (meta.total > maxBytes) {
      await discardBody(response);
      await removeArtifacts(artifacts);
      throw new DownloadError(
        `update package exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
        { retryable: false, code: "ERR_UPDATE_TOO_LARGE" },
      );
    }

    try {
      await writeMeta(artifacts.metaPath, meta);
    } catch (error) {
      // 元数据写不进去最多失去跨重启续传，不应阻断本次下载
      log(`cannot persist resume metadata: ${messageOf(error)}`);
    }

    let received: number;
    try {
      received = await writeBody(response, artifacts.partPath, {
        startOffset: size,
        total: meta.total,
        maxBytes,
        signal,
        abort,
        onProgress: options.onProgress,
      });
    } catch (error) {
      // 超限的分片留着没有意义，避免下一次重试立刻再撞上限
      if (error instanceof DownloadError && error.code === "ERR_UPDATE_TOO_LARGE") {
        await removeArtifacts(artifacts);
      }
      throw error;
    }
    const finalSize = size + received;

    if (meta.total > 0 && finalSize < meta.total) {
      throw new DownloadError(
        `update download ended early (${finalSize}/${meta.total} bytes)`,
        { retryable: true },
      );
    }
    if (meta.total > 0 && finalSize > meta.total) {
      await removeArtifacts(artifacts);
      throw new DownloadError("update download is larger than expected", {
        retryable: true,
      });
    }

    const verified = await verifyChecksum(
      artifacts.partPath,
      options.sha512 ?? null,
      options.sha2 ?? null,
    );
    if (verified === "mismatch") {
      await removeArtifacts(artifacts);
      throw new DownloadError(
        `${options.sha512 ? "sha512" : "sha256"} checksum mismatch`,
        {
          retryable: false,
          code: "ERR_CHECKSUM_MISMATCH",
        },
      );
    }

    options.onProgress?.({
      total: finalSize,
      delta: 0,
      transferred: finalSize,
      percent: 100,
      bytesPerSecond: 0,
    });

    try {
      await handOffFile(artifacts.partPath, options.destination);
    } catch (error) {
      // 完整的分片留着，下次重试直接复制，不必再下
      throw new DownloadError(`cannot write the downloaded update: ${messageOf(error)}`, {
        retryable: true,
        cause: error,
      });
    }

    await removeArtifacts(artifacts);
    log(`update downloaded (${finalSize} bytes)`);
    return;
  }

  throw new DownloadError("update server keeps resetting the download", { retryable: true });
}

/**
 * 下载到 `.part` 并断点续传，成功后校验 checksum 再复制到 destination。
 * 失败时 `.part` 与元数据保留，下一次调用从已有字节继续。
 */
export async function downloadWithResume(options: ResumableDownloadOptions): Promise<void> {
  let cancelled = false;
  const controller = new AbortController();
  const abort = (reason: unknown) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };

  const token = options.cancellationToken;
  if (token && typeof token.createPromise === "function") {
    await token.createPromise<void>((resolve, reject, onCancel) => {
      onCancel(() => {
        cancelled = true;
        // 注意：electron-updater 只认 builder-util-runtime 的 CancellationError
        // 才会发 update-cancelled；目前没有取消入口，先按普通错误中止。
        abort(new DownloadError("update download cancelled", { retryable: false }));
      });
      runDownload(options, controller.signal, abort, () => cancelled || token.cancelled === true).then(
        resolve,
        reject,
      );
    });
    return;
  }

  await runDownload(options, controller.signal, abort, () => cancelled);
}
