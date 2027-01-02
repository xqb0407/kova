/**
 * 升级检查（对齐 update.rs 的清单协议与节流纪律）：
 * R2 latest.json（{channel}/latest.json）、渠道不串、12h 节流、失败静默、
 * 结果缓存进 kv。
 *
 * 安装动作（PORTING-NOTES 差异）：旧桌面壳用 minisign 包原地替换，格式与
 * Electron 产物不通用。现在 Windows 与 macOS 都走 electron-updater：从清单
 * 里的安装包直链推导 Release 目录，拉 latest.yml / latest-mac.yml → 下载 →
 * sha512 校验 → 安装（Windows 显示 NSIS 安装进度页）→ 自动重启。下载由
 * `update-download.ts` 接管为 Range 断点续传：electron-updater 自己失败时
 * 会清空 pending 目录，这里把分片存在独立缓存里，网络中断自动重试续传。
 *
 * macOS 走 Squirrel.Mac，它要求更新包的 designated requirement 与当前运行
 * 的应用一致。ad-hoc 签名的 requirement 是随构建变化的 cdhash，所以只有
 * 固定证书签名（Apple Development / 自签名）的包才走应用内更新；ad-hoc 包
 * （本地构建、旧版本）回退网页下载。
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { app, autoUpdater as nativeUpdater, BrowserWindow, net, shell } from "electron";
import { kvGet, kvSet, kvDelete } from "./store";
import { emitToWindows } from "./ipc";
import { logInfo, logWarn } from "./logging";
import { releaseDirUrl } from "./update-feed";
import {
  downloadWithResume,
  DownloadError,
  isRetryableDownloadError,
  pruneResumeCache,
  type CancellationLike,
  type DownloadProgress,
} from "./update-download";
import { waitForSquirrelHandoff } from "./update-handoff";

const ENDPOINT_KV_KEY = "update.endpoint";
/** 缓存与节流按渠道分 key：preview / stable 互不覆盖 */
const LAST_CHECK_KEY = "update.lastCheckAt";
const LAST_RESULT_KEY = "update.lastResult";
const SKIPPED_KEY = "update.skippedVersion";
const AUTO_KEY = "update.autoCheck";
const DEFAULT_BASE = "https://dl.openkova.site";
const CHECK_INTERVAL_MS = 12 * 3600 * 1000;
/**
 * macOS：Squirrel 取包 + 解包 + 校验 designated requirement 的耗时随包体增长
 * （262MB 包实测约 2s，慢盘更久）。交接等待给足上限，超时才报错回退；不能按
 * 固定 1s 强制退出，那会抢在 ShipIt 拉起之前把应用退掉。
 */
const SQUIRREL_HANDOFF_TIMEOUT_MS = 120_000;

function nowMs(): number {
  return Date.now();
}

interface CachedManifest {
  version: string;
  notes?: string | null;
  pageUrl?: string | null;
  downloads: Record<string, string>;
  /** Electron 版专用直链（downloadsElectron.<platformKey>）：与 旧桌面壳的 downloads 分键，
   *  否则把 Electron 产物写进 downloads 会把 旧桌面壳 老用户的"应用内更新"引到装不上的包 */
  downloadsElectron?: Record<string, string>;
  checkedAt: number;
}

function parseVersion(v: string): [number, number, number, string | null] | null {
  const s = v.trim().replace(/^v/, "");
  const dash = s.indexOf("-");
  const core = dash >= 0 ? s.slice(0, dash) : s;
  const pre = dash >= 0 ? s.slice(dash + 1) : null;
  const parts = core.split(".");
  const major = parseInt(parts[0] ?? "", 10);
  if (!Number.isFinite(major)) return null;
  const minor = Number.isFinite(parseInt(parts[1] ?? "0", 10)) ? parseInt(parts[1] ?? "0", 10) : 0;
  const patch = Number.isFinite(parseInt(parts[2] ?? "0", 10)) ? parseInt(parts[2] ?? "0", 10) : 0;
  return [major, minor, patch, pre];
}

function isNewer(latest: string, current: string): boolean {
  const l = parseVersion(latest);
  const c = parseVersion(current);
  if (!l || !c) return false;
  if (l[0] !== c[0]) return l[0] > c[0];
  if (l[1] !== c[1]) return l[1] > c[1];
  if (l[2] !== c[2]) return l[2] > c[2];
  if (l[3] === null && c[3] !== null) return true;
  if (l[3] !== null && c[3] === null) return false;
  if (l[3] !== null && c[3] !== null) return String(l[3]) > String(c[3]);
  return false;
}

function channelOf(version: string): string {
  return version.includes("-preview") ? "preview" : "stable";
}

function platformKey(): string {
  if (process.platform === "darwin") return process.arch === "arm64" ? "macos-aarch64" : "macos-x64";
  if (process.platform === "win32") return "windows-x64";
  return "linux-x64";
}

function endpointBase(): string {
  const raw = safeKv(ENDPOINT_KV_KEY);
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : DEFAULT_BASE;
}

function manifestUrl(channel: string): string {
  return `${endpointBase()}/${channel}/latest.json`;
}

function safeKv(key: string): string | null {
  try {
    return kvGet(key);
  } catch {
    return null;
  }
}

function autoCheckEnabled(): boolean {
  return safeKv(AUTO_KEY) !== "false";
}

function skippedVersion(): string | null {
  const v = safeKv(SKIPPED_KEY);
  return v && v.trim().length > 0 ? v.trim() : null;
}

function lastCheckedAt(channel: string): number | null {
  const raw = safeKv(`${LAST_CHECK_KEY}.${channel}`);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function cachedManifest(channel: string): CachedManifest | null {
  const raw = safeKv(`${LAST_RESULT_KEY}.${channel}`);
  if (!raw) return null;
  try {
    const m = JSON.parse(raw);
    if (typeof m?.version !== "string" || !m.version) return null;
    const dl = m.downloads ?? {};
    const dlElectron = m.downloadsElectron ?? {};
    return {
      version: m.version,
      notes: m.notes ?? null,
      pageUrl: m.pageUrl ?? null,
      downloads: { ...dl, ...dlElectron },
      downloadsElectron: dlElectron,
      checkedAt: Number(m.checkedAt ?? 0),
    };
  } catch {
    return null;
  }
}

function storeManifest(channel: string, m: CachedManifest): void {
  try {
    kvSet(`${LAST_RESULT_KEY}.${channel}`, JSON.stringify(m));
    kvSet(`${LAST_CHECK_KEY}.${channel}`, String(m.checkedAt));
  } catch {
    /* 缓存失败不影响本次结果 */
  }
}

async function fetchManifest(url: string): Promise<CachedManifest> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 10_000);
  let text: string;
  try {
    const resp = await fetch(url, { signal: ac.signal, headers: { "user-agent": "kova-desktop-update-check" }, redirect: "follow" });
    if (!resp.ok) throw new Error(`http error: ${resp.status}`);
    text = await resp.text();
  } catch (e: any) {
    clearTimeout(t);
    throw new Error(e?.name === "AbortError" ? "network error: timeout" : `network error: ${e?.message ?? e}`);
  }
  clearTimeout(t);
  let v: any;
  try {
    v = JSON.parse(text);
  } catch (e: any) {
    throw new Error(`invalid manifest json: ${e?.message ?? e}`);
  }
  const version = typeof v?.version === "string" ? v.version.trim() : "";
  if (!version) throw new Error("manifest has no version");
  const pickStrings = (src: unknown): Record<string, string> => {
    const out: Record<string, string> = {};
    if (src && typeof src === "object") {
      for (const [k, val] of Object.entries(src)) {
        if (typeof val === "string") out[k] = val;
      }
    }
    return out;
  };
  return {
    version,
    notes: typeof v?.notes === "string" ? v.notes : null,
    pageUrl: typeof v?.pageUrl === "string" ? v.pageUrl : null,
    downloads: pickStrings(v?.downloads),
    downloadsElectron: pickStrings(v?.downloadsElectron),
    checkedAt: nowMs(),
  };
}

function buildInfo(current: string, m: CachedManifest | null, fromCache: boolean): any {
  const latest = m ? m.version : null;
  const hasUpdate = latest ? isNewer(latest, current) : false;
  const skipped = latest !== null && skippedVersion() !== null && latest === skippedVersion();
  return {
    current,
    latest,
    hasUpdate,
    channel: channelOf(current),
    notes: m?.notes ?? null,
    pageUrl: m?.pageUrl ?? null,
    downloadUrl: m ? (m.downloadsElectron?.[platformKey()] ?? m.downloads[platformKey()]) ?? null : null,
    checkedAt: m ? m.checkedAt : null,
    skipped,
    autoCheck: autoCheckEnabled(),
    fromCache,
  };
}

export async function updateCheck(args: { force?: boolean | null }): Promise<any> {
  const force = Boolean(args?.force);
  // 失败后放弃的续传分片不应永久占缓存：每次检查顺手回收 7 天前的残留
  void pruneResumeCache(join(appCacheDir(), RESUME_CACHE_DIR)).catch(() => {});
  const current = app.getVersion();
  const channel = channelOf(current);
  const last = lastCheckedAt(channel);
  const throttled = last !== null && nowMs() - last < CHECK_INTERVAL_MS;
  if (!force && (!autoCheckEnabled() || throttled)) {
    return buildInfo(current, cachedManifest(channel), true);
  }
  const url = manifestUrl(channel);
  try {
    const m = await fetchManifest(url);
    storeManifest(channel, m);
    logInfo(`[update] manifest ${m.version} -> ${channel} (${url})`);
    return buildInfo(current, m, false);
  } catch (e: any) {
    if (force) throw e;
    logWarn(`[update] check failed (silent): ${e?.message ?? e}`);
    return buildInfo(current, cachedManifest(channel), true);
  }
}

export function updateSkipVersion(args: { version?: string | null }): null {
  const v = typeof args?.version === "string" ? args.version.trim() : "";
  if (v.length > 0) kvSet(SKIPPED_KEY, v);
  else kvDelete(SKIPPED_KEY);
  return null;
}

export function updateSetAutoCheck(args: { enabled: boolean }): null {
  kvSet(AUTO_KEY, args?.enabled ? "true" : "false");
  return null;
}

/**
 * 安装进度快照：下载/安装跑在主进程，渲染层页面切走再回来时只能靠这里
 * 续上进度（事件是瞬时的，组件卸载期间会错过）。`seq` 让渲染层丢弃比本地
 * 已应用事件更旧的查询结果。
 */
export type UpdateInstallState = {
  running: boolean;
  phase: string;
  done: number;
  total: number;
  message: string;
  error: string | null;
  seq: number;
};

let installState: UpdateInstallState = {
  running: false,
  phase: "idle",
  done: 0,
  total: 0,
  message: "",
  error: null,
  seq: 0,
};

function emitProgress(phase: string, done: number, total: number, message: string): void {
  installState = {
    running: phase === "download" || phase === "install",
    phase,
    done,
    total,
    message,
    error: phase === "error" ? message : null,
    seq: installState.seq + 1,
  };
  emitToWindows("update:progress", { ...installState });
}

/** 当前平台安装包直链：Electron 专用键优先，退回旧壳通用键 */
function platformDownloadUrl(m: CachedManifest | null): string | null {
  if (!m) return null;
  return m.downloadsElectron?.[platformKey()] ?? m.downloads?.[platformKey()] ?? null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** feed 清单不存在（Release 没带上 latest.yml / latest-mac.yml）：不是网络错误，直接回退网页下载 */
function isMissingFeed(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e?.code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND") return true;
  // electron-updater 在不同平台/版本上报的缺文件错误码不完全一致，消息兜底
  const message = typeof e?.message === "string" ? e.message : String(err ?? "");
  return /latest(-mac)?\.yml|channel file not found/i.test(message);
}

/** 日志里对象直接 String() 会变成 [object Object] */
function logText(message: unknown): string {
  if (typeof message === "string") return message;
  if (message instanceof Error) return message.message;
  try {
    return JSON.stringify(message);
  } catch {
    return String(message);
  }
}

/** 回退：打开当前平台下载直链（无直链退回下载页） */
async function openDownloadPage(m: CachedManifest | null, current: string): Promise<null> {
  const url = platformDownloadUrl(m) ?? m?.pageUrl ?? `${endpointBase()}/${channelOf(current)}/`;
  emitProgress("download", 0, 0, "打开下载页…");
  if (!/^https?:\/\//.test(url)) throw new Error("当前平台没有可用的安装包");
  await shell.openExternal(url);
  emitProgress("done", 1, 1, "已在浏览器中打开下载页，下载后替换应用即可");
  return null;
}

let installing = false;

/**
 * 当前 .app 是否是 ad-hoc 签名。
 *
 * Squirrel.Mac 安装更新前会把新包的 designated requirement 与正在运行的应用
 * 比对。ad-hoc 签名的 requirement 是 cdhash（每次构建都会变），更新包必然
 * 校验失败；所以只有固定证书签名的包才走 electron-updater。未签名/读不到
 * 签名信息时也按 ad-hoc 处理，宁可回退下载页，不要触发必然失败的更新。
 */
function isAdHocSigned(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    const bundle = dirname(dirname(dirname(app.getPath("exe"))));
    const result = spawnSync("/usr/bin/codesign", ["-dvv", bundle], { encoding: "utf8" });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (result.status !== 0) return true;
    return /Signature=adhoc/i.test(output);
  } catch {
    return true;
  }
}

/** 断点续传失败后的自动重试：次数与退避（毫秒），总窗口约 67s */
const DOWNLOAD_ATTEMPTS = 6;
const DOWNLOAD_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];
/** 续传分片放在系统缓存目录，跨应用重启保留 */
const RESUME_CACHE_DIR = "kova-updater";

/** 当前这一轮下载是否命中续传（只影响进度文案） */
let resumingDownload = false;

/** 系统缓存目录：与 electron-updater 的 getAppCacheDir 同口径 */
function appCacheDir(): string {
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  }
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches");
  return process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
}

/** electron-updater 的 DownloadOptions 子集（内部 API，不引入 builder-util-runtime 类型） */
type UpdaterDownloadOptions = {
  headers?: Record<string, string | string[] | number | undefined> | null;
  sha2?: string | null;
  sha512?: string | null;
  cancellationToken?: CancellationLike | null;
  onProgress?: (progress: DownloadProgress) => void;
};

type UpdaterHttpExecutor = {
  download: (
    url: URL,
    destination: string,
    options: UpdaterDownloadOptions,
  ) => Promise<string>;
  __kovaResumePatch?: boolean;
};

/**
 * 给 electron-updater 的 httpExecutor 换上支持 Range 续传的下载实现。
 *
 * electron-updater 在下载失败时会清空 pending 目录，自己不做续传；这里只在
 * 实例上替换 `download`：feed 解析、差分下载、Windows 签名校验与 NSIS /
 * Squirrel 安装流程仍由它负责，sha512 校验由续传模块按原语义完成。
 */
function enableResumableDownload(updater: {
  httpExecutor?: UpdaterHttpExecutor | null;
}): void {
  const executor = updater?.httpExecutor;
  if (!executor || typeof executor.download !== "function") {
    logWarn("[update] electron-updater httpExecutor unavailable, using native download");
    return;
  }
  if (executor.__kovaResumePatch) return;
  // 老 Electron 没有 net.fetch 时保持原生下载，避免把更新链路弄断
  if (typeof net?.fetch !== "function") {
    logWarn("[update] net.fetch unavailable, resumable download disabled");
    return;
  }
  const fallback = executor.download.bind(executor);
  const cacheDir = join(appCacheDir(), RESUME_CACHE_DIR);
  executor.__kovaResumePatch = true;
  executor.download = async (url, destination, options) => {
    try {
      await downloadWithResume({
        url: url.toString(),
        destination,
        cacheDir,
        sha512: options?.sha512 ?? null,
        sha2: options?.sha2 ?? null,
        headers: options?.headers ?? null,
        cancellationToken: options?.cancellationToken ?? null,
        onProgress: options?.onProgress,
        onResume: (transferred) => {
          if (transferred > 0) resumingDownload = true;
        },
        fetchImpl: (input, init) => net.fetch(input, init),
        log: (message) => logInfo(`[update] ${message}`),
      });
      return destination;
    } catch (err) {
      if (err instanceof DownloadError) throw err;
      // 缓存目录/宿主 API 等意外问题：退回原生下载，保证升级仍可用
      logWarn(`[update] resumable downloader unavailable, fallback: ${errorText(err)}`);
      return fallback(url, destination, options);
    }
  };
}

/**
 * Windows / macOS 应用内升级：electron-updater。
 * latest.yml（Windows）与 latest-mac.yml（macOS）由 electron-builder 随包
 * 生成，发布时与安装包一起传到同一个 Release；feed 目录从清单里的安装包
 * 直链推导，天然跟随 preview/stable 与具体版本，不需要在构建时硬编码渠道地址。
 */
async function installInAppUpdate(): Promise<null> {
  installing = true;
  // 只有真正交给安装器（NSIS / Squirrel）后才保持锁；回退网页下载 / 失败都要解锁。
  // restoreAutomation 是提前杀 sidecar 后的补偿：没交接成功就把调度器
  // 的 shuttingDown 位复位，否则本次会话的自动化会一直停摆。
  let handedOff = false;
  let restoreAutomation: (() => void) | null = null;
  try {
    if (!app.isPackaged) throw new Error("开发模式下不支持应用内升级");
    emitProgress("download", 0, 0, "准备下载更新…");
    const current = app.getVersion();
    const channel = channelOf(current);
    let m = cachedManifest(channel);
    if (!m || !isNewer(m.version, current)) {
      await updateCheck({ force: true });
      m = cachedManifest(channel);
    }
    // ad-hoc 包的 Squirrel 更新一定校验失败，直接回退下载页（旧版本升级到
    // 第一个固定签名版本时走的就是这条路）
    if (process.platform === "darwin" && isAdHocSigned()) {
      logWarn("[update] ad-hoc signed build, fallback to download page");
      return openDownloadPage(m, current);
    }
    const feedUrl = releaseDirUrl(platformDownloadUrl(m));
    if (!feedUrl) return openDownloadPage(m, current);

    // electron-updater 是 CJS，且 autoUpdater 用 Object.defineProperty 的 getter
    // 挂在 exports 上（ESM 具名导出识别不到）；宿主 bundle 本身是 CJS，直接
    // require 最稳，也避开 asar 内动态 import 的解析差异。
    const { autoUpdater } = require("electron-updater") as typeof import("electron-updater");
    // 只替换实例上的下载实现；失败重试与进度文案仍由这里统一控制
    enableResumableDownload(
      autoUpdater as unknown as { httpExecutor?: UpdaterHttpExecutor | null },
    );
    // 重试等待期间沿用最后一次字节数，进度条不会因为重连被打回 0
    let downloadDone = 0;
    let downloadTotal = 0;
    const onProgress = (p: { transferred?: number; total?: number }) => {
      downloadDone = Math.max(0, p.transferred ?? 0);
      downloadTotal = Math.max(0, p.total ?? 0);
      emitProgress(
        "download",
        downloadDone,
        downloadTotal,
        resumingDownload ? "正在续传更新" : "正在下载更新",
      );
    };
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.logger = {
      info: (message?: unknown) => logInfo(`[update] ${logText(message)}`),
      warn: (message?: unknown) => logWarn(`[update] ${logText(message)}`),
      error: (message?: unknown) => logWarn(`[update] ${logText(message)}`),
    };
    // 安装器 spawn 失败只会走 electron-updater 的 error 事件，不在
    // quitAndInstall 的返回值里；挂上监听至少能把失败原因写进日志。
    const onError = (err: Error) => logWarn(`[update] updater error: ${err.message}`);
    autoUpdater.setFeedURL({ provider: "generic", url: feedUrl });
    autoUpdater.on("download-progress", onProgress);
    autoUpdater.on("error", onError);
    try {
      let check: Awaited<ReturnType<typeof autoUpdater.checkForUpdates>> = null;
      try {
        check = await autoUpdater.checkForUpdates();
      } catch (err) {
        // Release 没带上 feed 清单不是网络错误：自动退回网页下载，别把
        // “Cannot find channel …” 这种技术报错甩给用户
        if (isMissingFeed(err)) {
          logWarn(`[update] feed manifest missing, fallback to download page: ${errorText(err)}`);
          return openDownloadPage(m, current);
        }
        logWarn(`[update] checkForUpdates failed: ${errorText(err)}`);
        throw new Error("检查更新包失败，请重试或使用网页下载");
      }
      // 清单（latest.json）说有新版、feed 清单却说没有：发版产物不一致，
      // 站内装不了，退回网页下载仍能拿到安装包
      if (!check?.isUpdateAvailable) {
        logWarn("[update] feed has no newer version, fallback to download page");
        return openDownloadPage(m, current);
      }
      emitProgress("download", 0, 0, "开始下载更新…");
      resumingDownload = false;
      downloadDone = 0;
      downloadTotal = 0;
      let downloadFailure: unknown = null;
      let checksumRetried = false;
      for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
        resumingDownload = false;
        try {
          await autoUpdater.downloadUpdate(check.cancellationToken);
          downloadFailure = null;
          break;
        } catch (err) {
          downloadFailure = err;
          const checksumMismatch =
            err instanceof DownloadError && err.code === "ERR_CHECKSUM_MISMATCH";
          // 校验失败时续传模块已经删掉分片；允许自动重下一次，连续不匹配
          // 说明发布产物或链路有问题，继续重试只会重复消耗带宽
          if (checksumMismatch) {
            if (checksumRetried || attempt === DOWNLOAD_ATTEMPTS) break;
            checksumRetried = true;
            logWarn(`[update] checksum mismatch, retrying download once: ${errorText(err)}`);
            emitProgress("download", 0, 0, "更新包校验失败，正在重新下载…");
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            continue;
          }
          // 只有网络中断/服务器 5xx 这类可恢复错误才自动重试；签名失败、
          // feed 缺文件等确定性错误重试只会再失败一次
          if (!isRetryableDownloadError(err) || attempt === DOWNLOAD_ATTEMPTS) break;
          const delay = DOWNLOAD_RETRY_DELAYS_MS[attempt - 1] ?? 30_000;
          logWarn(
            `[update] download attempt ${attempt}/${DOWNLOAD_ATTEMPTS} failed, resuming in ${delay}ms: ${errorText(err)}`,
          );
          resumingDownload = true;
          emitProgress(
            "download",
            downloadDone,
            downloadTotal,
            `${Math.ceil(delay / 1_000)} 秒后自动续传…`,
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
      if (downloadFailure) {
        logWarn(`[update] download failed: ${errorText(downloadFailure)}`);
        const pct =
          downloadTotal > 0 ? Math.floor((downloadDone / downloadTotal) * 100) : null;
        // 只有网络类失败才保证分片还在；校验失败等错误会清掉分片，不能承诺续传
        const kept =
          isRetryableDownloadError(downloadFailure) && pct !== null && pct > 0
            ? `（已下载 ${pct}%，重试会从断点继续）`
            : "";
        const checksumMismatch =
          downloadFailure instanceof DownloadError &&
          downloadFailure.code === "ERR_CHECKSUM_MISMATCH";
        throw new Error(
          checksumMismatch
            ? "更新包完整性校验失败，请重试或使用网页下载"
            : `更新包下载失败${kept}，请重试或使用网页下载`,
        );
      }
      // Windows：NSIS 的 --updated 模式发现主进程仍存活时，约 1.3s 后会
      // taskkill；macOS：Squirrel 在应用退出后替换 bundle。两边都先立即收掉
      // sidecar 与后台任务进程组，避免它们继续握着旧 resources；正常退出收尾
      // 要等 automation 最多 2s、worker 最多 6s，提前收能让替换立即进行。
      const [{ killAutomationNow, endAutomationShutdown }, { piKillNow }, { stopAllBgTasks }] =
        await Promise.all([
          import("./automation-service"),
          import("./pi-agent"),
          import("./tool-exec"),
        ]);
      killAutomationNow();
      restoreAutomation = endAutomationShutdown;
      piKillNow();
      try {
        stopAllBgTasks();
      } catch {
        /* 收尾兜底，失败不阻断安装 */
      }
      emitProgress(
        "install",
        0,
        0,
        process.platform === "darwin" ? "正在校验更新包…" : "正在启动安装程序，请按提示完成安装…",
      );
      // 本应用关窗 = 收进托盘；交接前把窗口标记为真退出，避免 Electron
      // CloseAllWindows 被 close 拦截后又把窗口藏回去。
      for (const win of BrowserWindow.getAllWindows()) {
        (win as any).__quitting = true;
      }
      // isSilent=false：Windows 上让 NSIS 显示安装进度页。静默模式 (/S) 会把
      // 整个替换过程藏起来，用户只能等应用自己重启，不知道装到哪一步。
      // --updated 会跳过许可/目录页，只保留安装进度与完成页；macOS 由
      // Squirrel 处理，该参数不会产生额外 UI。
      // macOS 的监听要在 quitAndInstall 之前挂好：后者会立刻开始让 Squirrel
      // 取包，原生事件不能漏接。
      const handoffWait =
        process.platform === "darwin"
          ? waitForSquirrelHandoff(nativeUpdater, app, SQUIRREL_HANDOFF_TIMEOUT_MS)
          : null;
      autoUpdater.quitAndInstall(false, true);
      if (handoffWait) {
        // macOS 的 quitAndInstall 只是把本地代理地址递给 Squirrel：取包、解包、
        // 校验 designated requirement 都在原生侧，通过后才 emit update-downloaded
        // 并拉起 ShipIt（见 update-handoff.ts）。必须等交接真正完成再退出；
        // 以前按固定 1s 强退会抢在校验完成前结束进程，ShipIt 起不来、应用静默
        // 关闭、更新不生效。超时说明 Squirrel 侧没走通，报错让前端回退网页下载。
        const handoff = await handoffWait;
        if (handoff === "timeout") {
          logWarn("[update] Squirrel handoff timed out; aborting in-app install");
          throw new Error("更新包校验超时，请重试或使用网页下载");
        }
        // 交接已完成（ShipIt 已被拉起）：实测 Squirrel 的 relaunchToInstallUpdate
        // 有时只启动 ShipIt、不触发 terminate，应用一直存活会让 ShipIt 空等。
        // 仍留强退兜底，避免 before-quit 收尾卡住时 ShipIt 永远等不到进程结束。
        // Windows 由 NSIS 自己 taskkill，不需要这一步。
        setTimeout(() => {
          logWarn("[update] app still alive 12s after Squirrel handoff; forcing exit");
          app.exit(0);
        }, 12_000).unref();
      }
      handedOff = true;
      return null;
    } finally {
      autoUpdater.removeListener("download-progress", onProgress);
      autoUpdater.removeListener("error", onError);
    }
  } finally {
    if (!handedOff) {
      installing = false;
      restoreAutomation?.();
    }
  }
}

/**
 * 应用内升级入口：Windows / macOS 下载并安装（Windows 显示 NSIS 进度页，
 * 成功自动重启）；Linux 回退打开下载直链。macOS 的 ad-hoc 包会退回下载页
 * （见 isAdHocSigned）。失败时按前端语义抛错，前端会退回清单里的下载直链 /
 * Release 页。
 */
export async function updateInstall(): Promise<null> {
  if (process.platform === "win32" || process.platform === "darwin") {
    // 重复触发（典型是页面切回来后又点了一次）不能报错：用户要的是继续
    // 挂到已有下载上，而不是看到“下载失败、去网页下载”。进度快照照常
    // 由事件与 `update_install_status` 提供。
    if (installing) {
      logInfo("[update] install already in progress, ignoring duplicate request");
      return null;
    }
    try {
      return await installInAppUpdate();
    } catch (err) {
      emitProgress("error", 0, 0, errorText(err));
      throw err;
    }
  }
  const current = app.getVersion();
  const channel = channelOf(current);
  let m = cachedManifest(channel);
  if (!m) {
    await updateCheck({ force: true });
    m = cachedManifest(channel);
  }
  try {
    return await openDownloadPage(m, current);
  } catch (err) {
    emitProgress("error", 0, 0, errorText(err));
    throw err;
  }
}

/** 当前安装进度（关于页挂载时补齐卸载期间错过的 `update:progress` 事件） */
export function updateInstallStatus(): UpdateInstallState {
  return { ...installState };
}

export function setupUpdateCommands(register: (name: string, fn: (args: any) => any) => void): void {
  register("update_check", (a) => updateCheck(a));
  register("update_skip_version", (a) => updateSkipVersion(a));
  register("update_set_auto_check", (a) => updateSetAutoCheck(a));
  register("update_install", () => updateInstall());
  register("update_install_status", () => updateInstallStatus());
}
