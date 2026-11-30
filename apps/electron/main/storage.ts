/**
 * 存储管理（设置 → 存储空间 / 资源管理器 → 存储共用）。
 *
 * 只做两类事：
 * 1. 扫描：按互不重叠的类目统计应用数据占用（异步分批，不按住事件循环）；
 * 2. 清理：白名单动作，默认值写清保留期，全部由用户显式触发（无定时删除）。
 *
 * 需要 Electron 的只放在本模块；纯 fs 的截止线/遍历逻辑在 storage-utils.ts，
 * 那边可以直接在 bun test 下跑。
 */
import { app, session } from "electron";
import { existsSync, lstatSync, readdirSync, statfsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { appDataDir, appLogDir, sessionsDir } from "./paths";
import { cleanupLogDirs, logWarn } from "./logging";
import { clearStageDir } from "./fs-cmds";
import { browserClearData } from "./browser";
import { BROWSER_PARTITION } from "./browser-permissions";
import { sweepTrash } from "./worktrees";
import { getDb } from "./store";
import { libraryRoot } from "./library";
import { taskWorkspaceRoot } from "./task-workspace-root";
import { isChannelArg, makeChannelPusher, type CmdCtx } from "./ipc";
import {
  isDbBackupEntry,
  pathBytes,
  pruneDirsByNewestMtime,
  pruneFilesByMtime,
  prunePluginSourceEntries,
  walkStats,
} from "./storage-utils";

const DAY_MS = 24 * 60 * 60 * 1000;
/** "全部"清理时保留最近一小时动过的文件：正在跑的 run 还在写 .live.jsonl */
const ACTIVE_FILE_GUARD_MS = 60 * 60 * 1000;
/** 检查点「全部」的保护窗口：影子仓库/会话检查点可能被一个空闲但未关闭的
 *  会话继续使用，1 小时太短，统一放宽到 24 小时 */
const CHECKPOINT_ALL_GUARD_MS = 24 * 60 * 60 * 1000;

export type StorageGroup = "cache" | "data" | "personal";
export type CleanMode =
  | "rm"
  | "logs"
  | "attachments"
  | "traces"
  | "subagents"
  | "checkpoints"
  | "chromium"
  | "browser-data"
  | "db-backups"
  | "plugin-sources"
  | "worktree-trash";

export interface StorageCategory {
  id: string;
  label: string;
  hint: string;
  group: StorageGroup;
  bytes: number;
  paths: string[];
  cleanable: boolean;
  cleanOptions?: "all" | "retention";
  /** 可选保留天数；0 表示"全部"。未给 = 只有清理/清空 */
  retentionOptions?: number[];
  defaultRetentionDays?: number;
  truncated?: boolean;
}

export interface StorageScan {
  tsMs: number;
  appName: string;
  dataDir: string;
  totalBytes: number;
  truncated: boolean;
  disk: { mount: string; total: number; free: number };
  categories: StorageCategory[];
}

export interface CleanEntry {
  id: string;
  label: string;
  freedBytes: number;
  removed: string[];
  failed: string[];
}

export interface CleanResult {
  freedBytes: number;
  entries: CleanEntry[];
  warnings: string[];
}

interface CategorySpec {
  id: string;
  label: string;
  hint: string;
  group: StorageGroup;
  cleanable: boolean;
  cleanMode?: CleanMode;
  cleanOptions?: "all" | "retention";
  retentionOptions?: number[];
  defaultRetentionDays?: number;
  /** 展示/打开用（表里的路径列） */
  paths: () => string[];
  /** 扫描/清理用；缺省同 paths。sessions 这类"只算顶层文件"的类目靠它避开子目录 */
  scanPaths?: () => string[];
}

function isReal(p: string): boolean {
  return existsSync(p);
}

function readDirNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function dataSub(...parts: string[]): string {
  return join(appDataDir(), ...parts);
}

/** Chromium 主会话的磁盘缓存目录（不含 Local Storage/IndexedDB 等站点数据） */
function chromiumCacheDirs(): string[] {
  const data = appDataDir();
  return ["Cache", "Code Cache", "GPUCache", "GraphiteDawnCache", "DawnGraphiteCache", "DawnWebGPUCache", "DawnCache", "GrShaderCache", "ShaderCache"]
    .map((name) => join(data, name))
    .filter(isReal);
}

/** 插件目录只展示用户安装内容；sources 是单独的源缓存类目，避免重复计数 */
function pluginContentDirs(): string[] {
  const root = dataSub("plugins");
  return ["cache", "repos", "plugin-data", "catalogs", "dev-marketplace", "marketplaces.json"]
    .map((name) => join(root, name))
    .filter(isReal);
}

function skillDirs(): string[] {
  return [dataSub("skills"), dataSub("subagents"), join(homedir(), ".kova", "skills")].filter(isReal);
}

function topLevelSessionFiles(): string[] {
  return readDirNames(sessionsDir())
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => join(sessionsDir(), name));
}

function sessionDbFiles(): string[] {
  const data = appDataDir();
  return ["state.db", "state.db-wal", "state.db-shm"].map((name) => join(data, name)).filter(isReal);
}

function backupEntries(): string[] {
  const data = appDataDir();
  return readDirNames(data)
    .filter(isDbBackupEntry)
    .map((name) => join(data, name));
}

function safeRoot(fn: () => string): string[] {
  try {
    const p = fn();
    return p && isReal(p) ? [p] : [];
  } catch {
    return [];
  }
}

function categorySpecs(): CategorySpec[] {
  return [
    /* -------------------------------- 缓存 -------------------------------- */
    {
      id: "chromium-cache",
      label: "渲染缓存",
      hint: "Chromium 的 HTTP/代码/GPU 缓存，可安全清理；部分文件重启后释放",
      group: "cache",
      cleanable: true,
      cleanMode: "chromium",
      cleanOptions: "all",
      paths: chromiumCacheDirs,
    },
    {
      id: "browser-data",
      label: "浏览器站点数据",
      hint: "内置浏览器（persist:browser-panel）的 Cookie/缓存/站点存储",
      group: "cache",
      cleanable: true,
      cleanMode: "browser-data",
      cleanOptions: "all",
      paths: () => [dataSub("Partitions", "browser-panel"), dataSub("browser-panel")].filter(isReal),
    },
    {
      id: "logs",
      label: "磁盘日志",
      hint: "按日归档的 app/pi-agent/web 日志，默认只清 7 天前",
      group: "cache",
      cleanable: true,
      cleanMode: "logs",
      cleanOptions: "retention",
      retentionOptions: [7, 30, 0],
      defaultRetentionDays: 7,
      paths: () => [appLogDir()],
    },
    {
      id: "crashpad",
      label: "崩溃报告",
      hint: "Crashpad 崩溃转储，可安全清理",
      group: "cache",
      cleanable: true,
      cleanMode: "rm",
      cleanOptions: "all",
      paths: () => [dataSub("Crashpad")].filter(isReal),
    },
    {
      id: "db-backups",
      label: "数据库旧备份",
      hint: "版本迁移/恢复前自动留下的 state.db.bak-* / state.db.pre-*",
      group: "cache",
      cleanable: true,
      cleanMode: "db-backups",
      cleanOptions: "all",
      paths: backupEntries,
      scanPaths: backupEntries,
    },
    {
      id: "model-cache",
      label: "MCP 缓存与审计",
      hint: "MCP 工具清单缓存与调用审计（~/.kova/mcp-cache.json、mcp-audit.jsonl）",
      group: "cache",
      cleanable: true,
      cleanMode: "rm",
      cleanOptions: "all",
      paths: () =>
        [
          join(homedir(), ".kova", "cache"),
          join(homedir(), ".kova", "mcp-cache.json"),
          join(homedir(), ".kova", "mcp-audit.jsonl"),
        ].filter(isReal),
    },
    {
      id: "plugin-sources",
      label: "插件源缓存",
      hint: "插件市场 git source 缓存，可重新拉取；「全部」保留最近 1 小时",
      group: "cache",
      cleanable: true,
      cleanMode: "plugin-sources",
      cleanOptions: "retention",
      retentionOptions: [30, 90, 0],
      defaultRetentionDays: 30,
      paths: () => [dataSub("plugins", "sources")].filter(isReal),
    },
    {
      id: "worktree-trash",
      label: "Worktree 回收站",
      hint: "已删除的 Worktree 副本；有未提交改动/运行占用的目录会保留",
      group: "cache",
      cleanable: true,
      cleanMode: "worktree-trash",
      cleanOptions: "retention",
      retentionOptions: [7, 30, 0],
      defaultRetentionDays: 7,
      paths: () => [dataSub("worktrees", ".trash")].filter(isReal),
    },
    /* ------------------------------ 会话与历史 ------------------------------ */
    {
      id: "sessions",
      label: "会话记录",
      hint: "对话转录与索引；请在设置 → 备份与存储 → 存储空间按时间/归档清理",
      group: "data",
      cleanable: false,
      paths: () => [sessionsDir()],
      scanPaths: () => [...topLevelSessionFiles(), ...sessionDbFiles()],
    },
    {
      id: "traces",
      label: "调用轨迹",
      hint: "Agent 每轮的诊断轨迹；不含对话内容，默认只清 30 天前",
      group: "data",
      cleanable: true,
      cleanMode: "traces",
      cleanOptions: "retention",
      retentionOptions: [7, 30, 90, 0],
      defaultRetentionDays: 30,
      paths: () => [dataSub("sessions", "traces")].filter(isReal),
    },
    {
      id: "session-artifacts",
      label: "工具输出",
      hint: "超长工具结果的外置副本，随会话删除一起清理",
      group: "data",
      cleanable: false,
      paths: () => [dataSub("sessions", "artifacts")].filter(isReal),
    },
    {
      id: "subagents",
      label: "子代理运行记录",
      hint: "子代理委派的活动流与历史快照；默认只清 30 天前",
      group: "data",
      cleanable: true,
      cleanMode: "subagents",
      cleanOptions: "retention",
      retentionOptions: [30, 90, 0],
      defaultRetentionDays: 30,
      paths: () => [dataSub("sessions", "subagents")].filter(isReal),
    },
    {
      id: "session-state",
      label: "会话状态文件",
      hint: "收件箱、自动化与恢复日志等运行状态（sessions/inbox、automation、recovery）",
      group: "data",
      cleanable: false,
      paths: () =>
        [dataSub("sessions", "inbox"), dataSub("sessions", "automation"), dataSub("sessions", "recovery")].filter(
          isReal,
        ),
    },
    {
      id: "attachments",
      label: "附件中转",
      hint: "粘贴文档的落盘中转副本；清空后历史消息里的附件可能打不开，最近 1 小时的中转文件会保留",
      group: "data",
      cleanable: true,
      cleanMode: "attachments",
      cleanOptions: "all",
      paths: () => [dataSub("attachments")].filter(isReal),
    },
    {
      id: "checkpoints",
      label: "Git 检查点",
      hint: "轮次撤销/恢复用的影子仓库；默认只清 30 天未使用的项目；共享目录只清已删除会话的旧检查点",
      group: "data",
      cleanable: true,
      cleanMode: "checkpoints",
      cleanOptions: "retention",
      retentionOptions: [30, 90, 0],
      defaultRetentionDays: 30,
      paths: () => [dataSub("checkpoints"), join(homedir(), ".kova", "checkpoints")].filter(isReal),
    },
    /* ------------------------------- 个人内容 ------------------------------- */
    {
      id: "task-workspace",
      label: "任务产物",
      hint: "无目录任务的交付文件，可在设置 → 产物管理",
      group: "personal",
      cleanable: false,
      paths: () => safeRoot(taskWorkspaceRoot),
    },
    {
      id: "library",
      label: "资料库",
      hint: "笔记与项目资料，不参与清理",
      group: "personal",
      cleanable: false,
      paths: () => safeRoot(libraryRoot),
    },
    {
      id: "plugins",
      label: "插件",
      hint: "已安装插件与市场缓存（源缓存单独计）",
      group: "personal",
      cleanable: false,
      paths: () => [dataSub("plugins")].filter(isReal),
      scanPaths: pluginContentDirs,
    },
    {
      id: "skills",
      label: "技能与子智能体",
      hint: "用户安装的技能、子智能体定义",
      group: "personal",
      cleanable: false,
      paths: skillDirs,
    },
    {
      id: "pets",
      label: "桌宠",
      hint: "桌宠模型与资源",
      group: "personal",
      cleanable: false,
      paths: () => [dataSub("pets")].filter(isReal),
    },
  ];
}

async function sumBytes(paths: string[]): Promise<{ bytes: number; truncated: boolean }> {
  let bytes = 0;
  let truncated = false;
  for (const p of paths) {
    const r = await pathBytes(p);
    bytes += r.bytes;
    truncated ||= r.truncated;
  }
  return { bytes, truncated };
}

function diskInfo(): { mount: string; total: number; free: number } {
  const mount = appDataDir();
  try {
    const s = statfsSync(mount);
    return { mount, total: Number(s.bsize) * Number(s.blocks), free: Number(s.bsize) * Number(s.bavail) };
  } catch {
    return { mount, total: 0, free: 0 };
  }
}

function toCategory(spec: CategorySpec, bytes: number, truncated: boolean): StorageCategory {
  return {
    id: spec.id,
    label: spec.label,
    hint: spec.hint,
    group: spec.group,
    bytes,
    paths: spec.paths(),
    cleanable: spec.cleanable,
    ...(spec.cleanOptions ? { cleanOptions: spec.cleanOptions } : {}),
    ...(spec.retentionOptions ? { retentionOptions: spec.retentionOptions } : {}),
    ...(spec.defaultRetentionDays !== undefined ? { defaultRetentionDays: spec.defaultRetentionDays } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

export async function storageScan(args: Record<string, any> = {}, ctx?: CmdCtx): Promise<StorageScan> {
  const ch = args?.progress;
  const pushProgress = ctx && isChannelArg(ch) ? makeChannelPusher(ctx.sender, ch) : null;
  const specs = categorySpecs();
  const categories: StorageCategory[] = [];
  let total = 0;
  let truncated = false;
  let done = 0;
  for (const spec of specs) {
    const scanPaths = spec.scanPaths ? spec.scanPaths() : spec.paths();
    const { bytes, truncated: hit } = await sumBytes(scanPaths);
    total += bytes;
    truncated ||= hit;
    const category = toCategory(spec, bytes, hit);
    categories.push(category);
    done += 1;
    pushProgress?.({ done, total: specs.length, category });
  }
  return {
    tsMs: Date.now(),
    appName: app.getName(),
    dataDir: appDataDir(),
    totalBytes: total,
    truncated,
    disk: diskInfo(),
    categories,
  };
}

/* ------------------------------- 清理实现 ------------------------------- */

async function removePaths(paths: string[]): Promise<{ freedBytes: number; removed: string[]; failed: string[] }> {
  let freedBytes = 0;
  const removed: string[] = [];
  const failed: string[] = [];
  for (const p of paths) {
    if (!existsSync(p)) continue;
    const { bytes } = await pathBytes(p);
    try {
      // Windows 上文件可能仍被占用：重试几次再判失败
      await rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      freedBytes += bytes;
      removed.push(p);
    } catch (e: any) {
      failed.push(`${p}: ${e?.message ?? e}`);
    }
  }
  return { freedBytes, removed, failed };
}

function cutoffFor(spec: CategorySpec, args: { olderThanDays?: number; all?: boolean }): number | null {
  if (args.all === true) return null;
  const days = Number(args.olderThanDays ?? spec.defaultRetentionDays ?? 0);
  if (!Number.isFinite(days) || days <= 0) return null;
  return Date.now() - Math.trunc(days) * DAY_MS;
}

function retentionDaysFor(spec: CategorySpec, args: { olderThanDays?: number; all?: boolean }): number {
  if (args.all === true) return 0;
  const days = Number(args.olderThanDays ?? spec.defaultRetentionDays ?? 0);
  return Number.isFinite(days) && days > 0 ? Math.trunc(days) : 0;
}

async function cleanOne(
  spec: CategorySpec,
  args: { olderThanDays?: number; all?: boolean },
): Promise<{ freedBytes: number; removed: string[]; failed: string[]; warnings: string[] }> {
  const paths = spec.paths();
  const cutoff = cutoffFor(spec, args);
  const days = retentionDaysFor(spec, args);
  const warnings: string[] = [];

  switch (spec.cleanMode) {
    case "logs": {
      const r = await cleanupLogDirs(days);
      return {
        freedBytes: r.freedBytes,
        removed: r.removed > 0 ? [`${r.removed} 个日志日期目录`] : [],
        failed: r.failed,
        warnings,
      };
    }
    case "attachments": {
      const r = await clearStageDir(ACTIVE_FILE_GUARD_MS);
      return { freedBytes: r.freedBytes, removed: r.removed > 0 ? [`${r.removed} 个中转文件`] : [], failed: r.failed, warnings };
    }
    case "traces":
    case "subagents": {
      const root = paths[0];
      if (!root) return { freedBytes: 0, removed: [], failed: [], warnings };
      const r = await pruneFilesByMtime(root, cutoff, { skipRecentMs: ACTIVE_FILE_GUARD_MS });
      return { freedBytes: r.freedBytes, removed: r.removed > 0 ? [`${r.removed} 个文件`] : [], failed: r.failed, warnings };
    }
    case "checkpoints": {
      let freedBytes = 0;
      let removedCount = 0;
      const failed: string[] = [];
      const guard = cutoff === null ? CHECKPOINT_ALL_GUARD_MS : ACTIVE_FILE_GUARD_MS;
      const sharedRoot = join(homedir(), ".kova", "checkpoints");
      let sharedIds: Set<string> | null | undefined;
      for (const root of paths) {
        let keepDir: ((name: string) => boolean) | undefined;
        if (root === sharedRoot) {
          // ~/.kova/checkpoints 是 sidecar 的共享目录（dev/prod/ACP 共用）：
          // 只清"当前会话表里已不存在"的孤儿目录，绝不删仍存在会话的撤销历史。
          if (sharedIds === undefined) {
            try {
              sharedIds = new Set(
                getDb()
                  .prepare("SELECT id FROM sessions")
                  .all()
                  .map((row) => String(row.id)),
              );
            } catch {
              sharedIds = null;
            }
          }
          if (sharedIds === null) {
            warnings.push("无法读取会话清单，已跳过共享检查点目录。");
            continue;
          }
          const ids = sharedIds;
          keepDir = (name) => ids.has(name);
        }
        const r = await pruneDirsByNewestMtime(root, cutoff, {
          skipRecentMs: guard,
          ...(keepDir ? { keepDir } : {}),
        });
        freedBytes += r.freedBytes;
        removedCount += r.removed;
        failed.push(...r.failed);
      }
      return { freedBytes, removed: removedCount > 0 ? [`${removedCount} 个检查点目录`] : [], failed, warnings };
    }
    case "chromium": {
      const before = (await sumBytes(paths)).bytes;
      try {
        await session.defaultSession.clearCache();
      } catch (e: any) {
        warnings.push(`HTTP 缓存清理失败：${e?.message ?? e}`);
      }
      try {
        await session.defaultSession.clearCodeCaches({});
      } catch (e: any) {
        warnings.push(`代码缓存清理失败：${e?.message ?? e}`);
      }
      const r = await removePaths(paths);
      const after = (await sumBytes(paths)).bytes;
      // clearCache 与目录删除可能各清一部分：以"前后差"为准，避免重复计数
      const freedBytes = Math.max(0, before - after);
      if (r.failed.length > 0) warnings.push("部分缓存文件正被占用，重启应用后会释放。");
      return { freedBytes, removed: r.removed, failed: r.failed, warnings };
    }
    case "browser-data": {
      const before = (await sumBytes(paths)).bytes;
      try {
        await browserClearData();
      } catch (e: any) {
        return { freedBytes: 0, removed: [], failed: [`${BROWSER_PARTITION}: ${e?.message ?? e}`], warnings };
      }
      // 老版本把面板数据放在 <data>/browser-panel（非 Partitions/ 下）：
      // 这块目录会话已不再使用，直接删；新路径由 Chromium 自己回收。
      const legacy = paths.filter((p) => p === dataSub("browser-panel"));
      const legacyResult = legacy.length > 0 ? await removePaths(legacy) : { removed: [], failed: [] };
      const after = (await sumBytes(paths)).bytes;
      if (after > 0) warnings.push("部分站点缓存文件正被占用，重启应用后会释放。");
      return {
        freedBytes: Math.max(0, before - after),
        removed: ["内置浏览器站点数据", ...legacyResult.removed],
        failed: legacyResult.failed,
        warnings,
      };
    }
    case "db-backups": {
      const entries = spec.scanPaths ? spec.scanPaths() : paths;
      return { ...(await removePaths(entries)), warnings };
    }
    case "plugin-sources": {
      const root = paths[0];
      if (!root) return { freedBytes: 0, removed: [], failed: [], warnings };
      // 「全部」也保留最近 1 小时的条目：插件安装/预览可能正在读这份 source 缓存
      const maxAgeMs = cutoff === null ? ACTIVE_FILE_GUARD_MS : days * DAY_MS;
      const r = await prunePluginSourceEntries(root, { maxAgeMs });
      return { freedBytes: r.freedBytes, removed: r.removed > 0 ? [`${r.removed} 个源缓存目录`] : [], failed: r.failed, warnings };
    }
    case "worktree-trash": {
      const root = paths[0];
      if (!root) return { freedBytes: 0, removed: [], failed: [], warnings };
      const before = (await pathBytes(root)).bytes;
      let swept = 0;
      try {
        swept = await sweepTrash(cutoff === null ? 0 : days * DAY_MS);
      } catch (e: any) {
        return { freedBytes: 0, removed: [], failed: [`worktree trash: ${e?.message ?? e}`], warnings };
      }
      const after = (await pathBytes(root)).bytes;
      return {
        freedBytes: Math.max(0, before - after),
        removed: swept > 0 ? [`${swept} 个 Worktree`] : [],
        failed: [],
        warnings,
      };
    }
    case "rm":
    default: {
      return { ...(await removePaths(paths)), warnings };
    }
  }
}

export async function storageClean(args: {
  ids?: string[];
  olderThanDays?: number;
  all?: boolean;
}): Promise<CleanResult> {
  const byId = new Map(categorySpecs().map((s) => [s.id, s]));
  const entries: CleanEntry[] = [];
  const warnings: string[] = [];
  let freed = 0;
  const ids = Array.isArray(args.ids) ? args.ids : [];
  for (const raw of ids) {
    const id = String(raw);
    const spec = byId.get(id);
    if (!spec || !spec.cleanable || !spec.cleanMode) {
      entries.push({ id, label: spec?.label ?? id, freedBytes: 0, removed: [], failed: ["not-cleanable"] });
      continue;
    }
    try {
      const r = await cleanOne(spec, args);
      freed += r.freedBytes;
      warnings.push(...r.warnings);
      entries.push({ id, label: spec.label, freedBytes: r.freedBytes, removed: r.removed, failed: r.failed });
    } catch (e: any) {
      logWarn(`[storage] clean ${id} failed: ${e?.message ?? e}`);
      entries.push({ id, label: spec.label, freedBytes: 0, removed: [], failed: [`${e?.message ?? e}`] });
    }
  }
  return { freedBytes: freed, entries, warnings: [...new Set(warnings)] };
}

/* --------------------------- 会话体积与数据库整理 --------------------------- */

export interface SessionUsage {
  id: string;
  transcriptBytes: number;
  traceBytes: number;
  artifactBytes: number;
}

/** 每个会话的转录/轨迹/工具输出体积：设置页清理确认框用来估算释放量 */
export async function storageSessionUsage(): Promise<{ sessions: SessionUsage[]; totalBytes: number }> {
  const byId = new Map<string, SessionUsage>();
  const get = (id: string): SessionUsage => {
    let row = byId.get(id);
    if (!row) {
      row = { id, transcriptBytes: 0, traceBytes: 0, artifactBytes: 0 };
      byId.set(id, row);
    }
    return row;
  };

  for (const name of readDirNames(sessionsDir())) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -".jsonl".length);
    if (!id) continue;
    get(id).transcriptBytes += (await pathBytes(join(sessionsDir(), name))).bytes;
  }

  const traceDir = dataSub("sessions", "traces");
  for (const name of readDirNames(traceDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.replace(/\.live\.jsonl$/, "").replace(/\.jsonl$/, "");
    if (!id) continue;
    get(id).traceBytes += (await pathBytes(join(traceDir, name))).bytes;
  }

  const artifactDir = dataSub("sessions", "artifacts");
  for (const name of readDirNames(artifactDir)) {
    const p = join(artifactDir, name);
    try {
      const st = lstatSync(p);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    get(name).artifactBytes += (await walkStats(p)).bytes;
  }

  const sessions = [...byId.values()].sort(
    (a, b) =>
      b.transcriptBytes + b.traceBytes + b.artifactBytes - (a.transcriptBytes + a.traceBytes + a.artifactBytes),
  );
  const totalBytes = sessions.reduce((sum, s) => sum + s.transcriptBytes + s.traceBytes + s.artifactBytes, 0);
  return { sessions, totalBytes };
}

/** 会话批量删除后整理数据库：回收删除行留下的空闲页（失败不抛穿，留给界面提示） */
export function vacuumDb(): {
  ok: boolean;
  beforeBytes: number;
  afterBytes: number;
  freedBytes: number;
  error?: string;
} {
  const dbFile = join(appDataDir(), "state.db");
  const size = (): number => {
    let total = 0;
    for (const p of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
      try {
        total += statSync(p).size;
      } catch {
        /* 不存在则跳过 */
      }
    }
    return total;
  };
  const beforeBytes = size();
  try {
    const db = getDb();
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("VACUUM;");
  } catch (e: any) {
    return {
      ok: false,
      beforeBytes,
      afterBytes: size(),
      freedBytes: 0,
      error: e?.message ?? String(e),
    };
  }
  const afterBytes = size();
  return { ok: true, beforeBytes, afterBytes, freedBytes: Math.max(0, beforeBytes - afterBytes) };
}
