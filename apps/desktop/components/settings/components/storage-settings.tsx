"use client";

/**
 * 设置 → 存储空间：集中看应用数据占用并手动清理。
 *
 * 两类入口共用主进程 storage.ts 的同一份类目白名单：
 * - 缓存与日志：渲染缓存、浏览器站点数据、日志、崩溃报告、数据库旧备份、
 *   模型缓存、插件源缓存、Worktree 回收站；
 * - 会话与历史：会话转录、调用轨迹、工具输出、子代理记录、附件中转、检查点；
 * - 个人内容：任务产物/资料库/插件/技能/桌宠只展示与打开，不提供删除。
 *
 * 批量删会话需要侧栏会话列表与运行态，因此放在这里而不是资源管理器窗口：
 * - 候选筛选走 lib/storage/session-cleanup 的纯函数（单测覆盖）；
 * - 删除逐条走 aui.threads.item().delete() → sidecar delete_session，级联清
 *   转录/轨迹/产物/检查点/隐藏子会话；
 * - 跑完调 resource_vacuum_db 回收 SQLite 空闲页，否则删了行文件不缩。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode,
} from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Segmented } from "@/components/custom-ui/segmented";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { toast } from "@/components/ui/toast";
import { FolderOpenIcon, HardDriveIcon, Loader2Icon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useT } from "@/lib/i18n";
import { isDesktop } from "@/lib/desktop-env";
import { isSessionRunning, subscribeRunningSessions } from "@/lib/pi/pi-running";
import { usePinnedSessionIds } from "@/lib/pi/pi-pinned-sessions";
import { useThreadItems } from "@/lib/thread-list/thread-items";
import {
  collectSessionCleanupCandidates,
  type SessionCleanupScope,
} from "@/lib/storage/session-cleanup";
import {
  cleanStorage,
  fetchSessionUsage,
  fetchStorage,
  vacuumStorage,
} from "@/lib/resource/api";
import { diskUsedPct, formatBytes, shortenHome } from "@/lib/resource/format";
import type { Category, SessionUsage, Storage } from "@/lib/resource/types";
import { fsErrorText, projectReveal } from "@/lib/workspace/fs";
import { cn } from "@/lib/utils";

/** 「清理全部缓存」覆盖的类目：不含浏览器站点数据（会退出登录）与会话 */
const BULK_CACHE_IDS = [
  "chromium-cache",
  "logs",
  "crashpad",
  "db-backups",
  "model-cache",
  "plugin-sources",
  "worktree-trash",
] as const;

/** 会话清理范围：归档 / 30 / 90 / 180 天未活动 */
const SESSION_SCOPE_VALUES = ["archived", "30", "90", "180"] as const;
type SessionScopeValue = (typeof SESSION_SCOPE_VALUES)[number];

type PendingClean = {
  ids: string[];
  /** 单类目时给出，用于文案与保留期选项；批量清理时为空 */
  category?: Category;
  label: string;
  bytes: number;
};

function sumBytes(categories: readonly Category[]): number {
  return categories.reduce((sum, c) => sum + c.bytes, 0);
}

/** 运行集合变化时触发候选重算（isSessionRunning 本身不是响应式的） */
function useRunningVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => subscribeRunningSessions(() => setVersion((v) => v + 1)), []);
  return version;
}

function categoryLabel(
  t: ReturnType<typeof useT>,
  id: string,
  fallback?: string,
): string {
  const key = `settings.storage.categories.${id}.label`;
  const value = t(key);
  return value === key ? (fallback ?? id) : value;
}

function categoryHint(t: ReturnType<typeof useT>, id: string, fallback: string): string {
  const key = `settings.storage.categories.${id}.hint`;
  const value = t(key);
  return value === key ? fallback : value;
}

export const StorageSettings: FC = () => {
  const t = useT();
  const aui = useAui();
  const items = useThreadItems();
  /** 预渲染首帧不判定环境：桌面/网页分支等挂载后再切，避免注水不一致 */
  const [desktop, setDesktop] = useState<boolean | null>(null);
  const [storage, setStorage] = useState<Storage | null>(null);
  /** 扫描进度里已完成的类目：首轮扫描时先亮出这些行，别让页面空着等整轮结束 */
  const [liveCategories, setLiveCategories] = useState<Category[]>([]);
  const [usage, setUsage] = useState<SessionUsage | null>(null);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cleaningId, setCleaningId] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingClean | null>(null);
  const [retention, setRetention] = useState(0);
  const [sessionOpen, setSessionOpen] = useState(false);
  const [sessionScope, setSessionScope] = useState<SessionScopeValue>("archived");
  const [nowMs, setNowMs] = useState(0);
  const [deleting, setDeleting] = useState<{ done: number; total: number } | null>(null);
  const [finalizing, setFinalizing] = useState(false);
  const scanningRef = useRef(false);
  /** 扫描期间又请求了一次（清理完成后的重扫）：等当前这轮结束再补一轮，
   *  否则清理后的结果会被"已在扫描"直接丢掉，界面停在清理前的数字。 */
  const scanQueuedRef = useRef(false);
  const runningVersion = useRunningVersion();

  useEffect(() => {
    setDesktop(isDesktop());
    setNowMs(Date.now());
  }, []);

  const scan = useCallback(async () => {
    if (scanningRef.current) {
      scanQueuedRef.current = true;
      return;
    }
    scanningRef.current = true;
    setScanning(true);
    setError(null);
    setLiveCategories([]);
    try {
      do {
        scanQueuedRef.current = false;
        const next = await fetchStorage((p) => {
          setProgress({ done: p.done, total: p.total });
          setLiveCategories((prev) => [
            ...prev.filter((c) => c.id !== p.category.id),
            p.category,
          ]);
        });
        if (next) {
          setStorage(next);
          setLiveCategories([]);
        }
      } while (scanQueuedRef.current);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      scanningRef.current = false;
      setScanning(false);
      setProgress(null);
    }
  }, []);

  const refreshUsage = useCallback(async () => {
    try {
      setUsage(await fetchSessionUsage());
    } catch {
      /* 体积统计是辅助信息：失败保持旧值 */
    }
  }, []);

  useEffect(() => {
    if (desktop !== true) return;
    void scan();
    void refreshUsage();
  }, [desktop, scan, refreshUsage]);

  const mainThreadId = useAuiState((s) => s.threads.mainThreadId);
  const archivedIds = useAuiState((s) => s.threads.archivedThreadIds);
  const pinned = usePinnedSessionIds();

  const sessionCandidates = useMemo(() => {
    const archived = new Set(archivedIds);
    const keep = new Set<string>();
    if (mainThreadId) keep.add(mainThreadId);
    const current = items.find((item) => item.id === mainThreadId);
    if (current?.remoteId) keep.add(current.remoteId);
    const scope: SessionCleanupScope = sessionScope === "archived" ? "archived" : "older";
    const retentionDays = sessionScope === "archived" ? 0 : Number(sessionScope);
    void runningVersion; // 依赖：运行集合变化时重算
    return collectSessionCleanupCandidates({
      items: items.map((item) => ({
        id: item.id,
        remoteId: item.remoteId,
        status: archived.has(item.id) ? "archived" : item.status,
        lastMessageAt: item.lastMessageAt,
      })),
      scope,
      retentionDays,
      nowMs: nowMs || Date.now(),
      isRunning: isSessionRunning,
      pinnedIds: new Set(pinned),
      keepIds: keep,
    });
  }, [items, archivedIds, mainThreadId, pinned, sessionScope, nowMs, runningVersion]);

  const usageById = useMemo(() => {
    const map = new Map<string, SessionUsage["sessions"][number]>();
    for (const row of usage?.sessions ?? []) map.set(row.id, row);
    return map;
  }, [usage]);

  const sessionEstimate = useMemo(
    () =>
      sessionCandidates.reduce((sum, c) => {
        const row = usageById.get(c.remoteId);
        return sum + (row ? row.transcriptBytes + row.traceBytes + row.artifactBytes : 0);
      }, 0),
    [sessionCandidates, usageById],
  );

  const labelOf = useCallback(
    (category: Category) => categoryLabel(t, category.id, category.label),
    [t],
  );

  /** 首轮扫描按进度逐类目亮行；扫描结束后用最终快照整体替换 */
  const categories = useMemo(
    () => storage?.categories ?? liveCategories,
    [storage, liveCategories],
  );

  const grouped = useMemo(() => {
    const of = (group: Category["group"]) => categories.filter((c) => c.group === group);
    return { cache: of("cache"), data: of("data"), personal: of("personal") };
  }, [categories]);

  const bulkCategories = useMemo(
    () => categories.filter((c) => c.cleanable && (BULK_CACHE_IDS as readonly string[]).includes(c.id)),
    [categories],
  );

  /** 首轮还没有任何类目：整页用加载/错误面板，不先摆三个空卡片 */
  const initialLoading = !storage && categories.length === 0;
  const displayTotal = storage?.totalBytes ?? sumBytes(categories);

  const reveal = useCallback(async (path: string | undefined) => {
    if (!path) return;
    const err = await projectReveal(path);
    if (err) toast.error(fsErrorText(err));
  }, []);

  const requestClean = useCallback(
    (category: Category) => {
      setRetention(category.defaultRetentionDays ?? 0);
      setPending({
        ids: [category.id],
        category,
        label: categoryLabel(t, category.id, category.label),
        bytes: category.bytes,
      });
    },
    [t],
  );

  const requestBulkClean = useCallback(() => {
    if (bulkCategories.length === 0) return;
    setRetention(0);
    setPending({
      ids: bulkCategories.map((c) => c.id),
      label: t("settings.storage.cleanAll"),
      bytes: sumBytes(bulkCategories),
    });
  }, [bulkCategories, t]);

  const cleanAfter = useCallback(
    async (includeUsage = false) => {
      await scan();
      // 只有轨迹清理会影响会话体积估算；纯缓存清理不必再走一遍会话目录
      if (includeUsage) void refreshUsage();
    },
    [scan, refreshUsage],
  );

  const runClean = useCallback(async () => {
    if (!pending || cleaningId) return;
    const target = pending;
    setCleaningId(target.category?.id ?? "__bulk__");
    setError(null);
    try {
      const opts =
        target.category?.cleanOptions === "retention"
          ? retention > 0
            ? { olderThanDays: retention }
            : { all: true }
          : {};
      const result = await cleanStorage(target.ids, opts);
      if (!result) return;
      const failed = result.entries.reduce((n, e) => n + e.failed.length, 0);
      if (failed > 0) {
        toast.error(
          t("settings.storage.cleanResultPartial", {
            size: formatBytes(result.freedBytes),
            failed,
          }),
        );
      } else {
        toast.success(t("settings.storage.cleanResult", { size: formatBytes(result.freedBytes) }));
      }
      if (result.warnings.length > 0) {
        toast.info(result.warnings.join("；"));
      }
      setPending(null);
      await cleanAfter(target.ids.includes("traces"));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(t("settings.storage.cleanFailed", { error: message }));
      toast.error(t("settings.storage.cleanFailed", { error: message }));
    } finally {
      setCleaningId(null);
    }
  }, [pending, cleaningId, retention, t, cleanAfter]);

  const deleteSessions = useCallback(async () => {
    if (deleting || sessionCandidates.length === 0) return;
    const targets = sessionCandidates;
    setDeleting({ done: 0, total: targets.length });
    let ok = 0;
    const failed: string[] = [];
    for (let i = 0; i < targets.length; i += 1) {
      try {
        await aui.threads.item({ id: targets[i].id }).delete();
        ok += 1;
      } catch {
        failed.push(targets[i].id);
      }
      setDeleting({ done: i + 1, total: targets.length });
    }
    setDeleting(null);
    // 删行只释放页内空洞：整理一次数据库，文件才会真的变小。整理期间禁用
    // 操作，避免用户在 VACUUM 未结束时再次发起删除。
    setFinalizing(true);
    let vacuumOk = true;
    try {
      const vacuum = await vacuumStorage();
      if (vacuum && !vacuum.ok) vacuumOk = false;
    } catch {
      // 整理失败不影响删除结果
      vacuumOk = false;
    } finally {
      setFinalizing(false);
    }
    if (!vacuumOk) {
      toast.info(t("settings.storage.sessions.vacuumFailed"));
    }
    if (failed.length === 0) {
      toast.success(t("settings.storage.sessions.deleted", { count: ok }));
      setSessionOpen(false);
    } else {
      toast.error(
        t("settings.storage.sessions.deletePartial", {
          ok,
          total: targets.length,
          failed: failed.length,
        }),
      );
    }
    await cleanAfter(true);
  }, [deleting, sessionCandidates, aui, t, cleanAfter]);

  if (desktop === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2Icon className="text-muted-foreground size-5 animate-spin" />
      </div>
    );
  }

  if (!desktop) {
    return (
      <div className="flex h-full items-center justify-center px-8">
        <EmptyState
          frame="dashed"
          icon={<HardDriveIcon />}
          title={t("settings.storage.desktopOnly")}
        />
      </div>
    );
  }

  const anyBusy = cleaningId !== null || deleting !== null || finalizing;
  const retentionOptions = pending?.category?.retentionOptions ?? [];

  return (
    <div className="flex h-full flex-col overflow-y-auto" aria-busy={scanning}>
      <div className="flex w-full max-w-5xl flex-col gap-8 self-center px-8 py-8">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-bold tracking-tight">{t("settings.storage.title")}</h1>
          <p className="text-muted-foreground text-sm">{t("settings.storage.subtitle")}</p>
        </div>

        {/* 概览：数据目录、类目合计、磁盘剩余、重扫 */}
        <section className="flex flex-col gap-3">
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            <SettingRow
              label={t("settings.storage.dataDir")}
              desc={storage ? shortenHome(storage.dataDir) : "—"}
            >
              <Button
                size="sm"
                variant="outline"
                disabled={!storage}
                onClick={() => void reveal(storage?.dataDir)}
              >
                <FolderOpenIcon className="size-4" />
                {t("settings.storage.open")}
              </Button>
            </SettingRow>

            <div className="px-3 py-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium">{t("settings.storage.totalUsage")}</span>
                <span className="font-mono text-sm tabular-nums">
                  {initialLoading ? "—" : formatBytes(displayTotal)}
                </span>
              </div>
              {storage && storage.disk.total > 0 && (
                <>
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(diskUsedPct(storage.disk))}
                    aria-label={t("settings.storage.disk", {
                      free: formatBytes(storage.disk.free),
                      total: formatBytes(storage.disk.total),
                    })}
                    className="bg-foreground/10 mt-2 h-1.5 overflow-hidden rounded-full"
                  >
                    <div
                      className="bg-foreground/60 h-full rounded-full"
                      style={{ width: `${diskUsedPct(storage.disk)}%` }}
                    />
                  </div>
                  <div className="text-muted-foreground mt-1.5 text-xs">
                    {t("settings.storage.disk", {
                      free: formatBytes(storage.disk.free),
                      total: formatBytes(storage.disk.total),
                    })}
                  </div>
                </>
              )}
            </div>

            <div className="flex items-center justify-end gap-3 px-3 pb-1">
              {scanning && (
                <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
                  <Loader2Icon className="size-3.5 animate-spin" />
                  {progress
                    ? t("settings.storage.scanning", { done: progress.done, total: progress.total })
                    : t("settings.storage.scanningShort")}
                </span>
              )}
              <Button size="sm" variant="outline" disabled={scanning || anyBusy} onClick={() => void scan()}>
                <RefreshCwIcon className={cn("size-4", scanning && "animate-spin")} />
                {t("settings.storage.rescan")}
              </Button>
            </div>
          </div>
          {storage?.truncated && (
            <p className="text-muted-foreground px-1 text-xs">{t("settings.storage.truncated")}</p>
          )}
          {error && !initialLoading && (
            <p className="text-destructive px-1 text-xs">{error}</p>
          )}
        </section>

        {initialLoading ? (
          <section className="flex flex-col gap-3">
            <div
              role={error ? "alert" : "status"}
              aria-live={error ? "assertive" : "polite"}
              className="bg-muted/50 flex min-h-48 flex-col items-center justify-center gap-3 rounded-2xl p-6 text-center"
            >
              {error ? (
                <>
                  <p className="text-destructive text-sm">{error}</p>
                  <Button size="sm" variant="outline" disabled={scanning} onClick={() => void scan()}>
                    <RefreshCwIcon className={cn("size-4", scanning && "animate-spin")} />
                    {t("settings.storage.rescan")}
                  </Button>
                </>
              ) : (
                <>
                  <Loader2Icon className="text-muted-foreground size-5 animate-spin" />
                  <p className="text-muted-foreground text-sm">
                    {progress
                      ? t("settings.storage.scanning", {
                          done: progress.done,
                          total: progress.total,
                        })
                      : t("settings.storage.scanningShort")}
                  </p>
                  <div className="bg-foreground/10 h-1 w-48 overflow-hidden rounded-full">
                    <div
                      className="bg-foreground/60 h-full rounded-full transition-[width] duration-300"
                      style={{
                        width: progress
                          ? `${Math.max(4, (progress.done / Math.max(progress.total, 1)) * 100)}%`
                          : "8%",
                      }}
                    />
                  </div>
                </>
              )}
            </div>
          </section>
        ) : (
          <>
        {/* 缓存与日志 */}
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex flex-col gap-0.5">
              <h2 className="text-base font-semibold">{t("settings.storage.cacheTitle")}</h2>
              <p className="text-muted-foreground text-ui leading-5">{t("settings.storage.cacheDesc")}</p>
            </div>
            <Button
              className="ml-auto"
              size="sm"
              variant="outline"
              disabled={anyBusy || scanning || bulkCategories.length === 0}
              onClick={requestBulkClean}
            >
              {cleaningId === "__bulk__" ? (
                <>
                  <Loader2Icon className="size-4 animate-spin" />
                  {t("settings.storage.cleaning")}
                </>
              ) : (
                <>
                  <Trash2Icon className="size-4" />
                  {t("settings.storage.cleanAll")}
                </>
              )}
            </Button>
          </div>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            {grouped.cache.map((category) => (
              <StorageRow
                key={category.id}
                label={labelOf(category)}
                hint={categoryHint(t, category.id, category.hint)}
                bytes={category.bytes}
                actions={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={anyBusy}
                    aria-label={`${t("settings.storage.clean")} ${labelOf(category)}`}
                    onClick={() => requestClean(category)}
                  >
                    {cleaningId === category.id ? t("settings.storage.cleaning") : t("settings.storage.clean")}
                  </Button>
                }
              />
            ))}
            {scanning && grouped.cache.length === 0 && <PendingRow />}
          </div>
        </section>

        {/* 会话与历史 */}
        <section className="flex flex-col gap-3">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-base font-semibold">{t("settings.storage.dataTitle")}</h2>
            <p className="text-muted-foreground text-ui leading-5">{t("settings.storage.dataDesc")}</p>
          </div>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            {grouped.data.map((category) => {
              if (category.id === "sessions") {
                return (
                  <StorageRow
                    key={category.id}
                    label={labelOf(category)}
                    hint={t("settings.storage.categories.sessions.hint", {
                      count: usage?.sessions.length ?? 0,
                    })}
                    bytes={category.bytes}
                    actions={
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={anyBusy}
                        onClick={() => {
                          setNowMs(Date.now());
                          setSessionOpen(true);
                        }}
                      >
                        {t("settings.storage.sessions.action")}
                      </Button>
                    }
                  />
                );
              }
              return (
                <StorageRow
                  key={category.id}
                  label={labelOf(category)}
                  hint={categoryHint(t, category.id, category.hint)}
                  bytes={category.bytes}
                  actions={
                    category.cleanable ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={anyBusy}
                        aria-label={`${t("settings.storage.clean")} ${labelOf(category)}`}
                        onClick={() => requestClean(category)}
                      >
                        {cleaningId === category.id
                          ? t("settings.storage.cleaning")
                          : t("settings.storage.clean")}
                      </Button>
                    ) : undefined
                  }
                />
              );
            })}
            {scanning && grouped.data.length === 0 && <PendingRow />}
          </div>
        </section>

        {/* 个人内容：只展示与打开 */}
        <section className="flex flex-col gap-3">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-base font-semibold">{t("settings.storage.personalTitle")}</h2>
            <p className="text-muted-foreground text-ui leading-5">{t("settings.storage.personalDesc")}</p>
          </div>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            {grouped.personal.map((category) => (
              <StorageRow
                key={category.id}
                label={labelOf(category)}
                hint={categoryHint(t, category.id, category.hint)}
                bytes={category.bytes}
                actions={
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!category.paths[0]}
                    aria-label={`${t("settings.storage.open")} ${labelOf(category)}`}
                    onClick={() => void reveal(category.paths[0])}
                  >
                    <FolderOpenIcon className="size-3.5" />
                    {t("settings.storage.open")}
                  </Button>
                }
              />
            ))}
            {scanning && grouped.personal.length === 0 && <PendingRow />}
          </div>
        </section>
        <p className="text-muted-foreground px-1 text-xs">
          {t("settings.storage.sizeNote")}
        </p>
          </>
        )}
      </div>

      {/* 通用清理确认 */}
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !cleaningId) setPending(null);
        }}
      >
        <AlertDialogContent hideClose={cleaningId !== null}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending?.category
                ? t("settings.storage.cleanTitle", { label: pending.label })
                : t("settings.storage.cleanAllTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending?.category
                ? categoryHint(t, pending.category.id, pending.category.hint)
                : t("settings.storage.cleanAllDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {retentionOptions.length > 0 && (
            <div className="flex flex-col gap-2 py-1">
              <span className="text-sm">{t("settings.storage.retentionLabel")}</span>
              <Segmented
                value={String(retention)}
                options={retentionOptions.map((days) => ({
                  value: String(days),
                  label:
                    days > 0
                      ? t("settings.storage.retentionDays", { days })
                      : t("settings.storage.retentionAll"),
                }))}
                onChange={(v) => setRetention(Number(v))}
                disabled={cleaningId !== null}
                size="md"
                stretch
                ariaLabel={t("settings.storage.retentionLabel")}
              />
            </div>
          )}

          <p className="text-muted-foreground text-xs">
            {pending?.category
              ? t("settings.storage.currentUsage", { size: formatBytes(pending?.bytes ?? 0) })
              : t("settings.storage.bulkUsage", { size: formatBytes(pending?.bytes ?? 0) })}
            {" "}
            {t("settings.storage.irreversible")}
          </p>

          <AlertDialogFooter>
            <AlertDialogCancel size="default" disabled={cleaningId !== null}>
              {t("settings.storage.cancel")}
            </AlertDialogCancel>
            <Button
              variant="destructive"
              size="default"
              disabled={cleaningId !== null}
              onClick={() => void runClean()}
            >
              {cleaningId !== null ? (
                <>
                  <Loader2Icon className="size-4 animate-spin" />
                  {t("settings.storage.cleaning")}
                </>
              ) : (
                t("settings.storage.clean")
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 批量清理旧会话 */}
      <AlertDialog
        open={sessionOpen}
        onOpenChange={(open) => {
          if (!open && !deleting && !finalizing) setSessionOpen(false);
        }}
      >
        <AlertDialogContent hideClose={deleting !== null || finalizing}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.storage.sessions.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.storage.sessions.desc")}</AlertDialogDescription>
          </AlertDialogHeader>

          <div className="flex flex-col gap-2 py-1">
            <span className="text-sm">{t("settings.storage.sessions.scopeLabel")}</span>
            <Segmented
              value={sessionScope}
              options={[
                { value: "archived", label: t("settings.storage.sessions.scopeArchived") },
                { value: "30", label: t("settings.storage.sessions.scopeDays", { days: 30 }) },
                { value: "90", label: t("settings.storage.sessions.scopeDays", { days: 90 }) },
                { value: "180", label: t("settings.storage.sessions.scopeDays", { days: 180 }) },
              ]}
              onChange={(v) => setSessionScope(v as SessionScopeValue)}
              disabled={deleting !== null || finalizing}
              size="md"
              stretch
              ariaLabel={t("settings.storage.sessions.scopeLabel")}
            />
          </div>

          <div className="flex flex-col gap-1 text-sm" aria-live="polite">
            <span>
              {t("settings.storage.sessions.count", { count: sessionCandidates.length })}
            </span>
            {sessionCandidates.length === 0 ? (
              <span className="text-muted-foreground text-xs">
                {t("settings.storage.sessions.empty")}
              </span>
            ) : (
              <>
                <span className="text-muted-foreground text-xs">
                  {t("settings.storage.sessions.estimate", { size: formatBytes(sessionEstimate) })}
                </span>
                <span className="text-muted-foreground text-xs">
                  {t("settings.storage.sessions.guarded")}
                </span>
                <span className="text-destructive text-xs">
                  {t("settings.storage.irreversible")}
                </span>
              </>
            )}
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel size="default" disabled={deleting !== null || finalizing}>
              {t("settings.storage.cancel")}
            </AlertDialogCancel>
            <Button
              variant="destructive"
              size="default"
              disabled={deleting !== null || finalizing || sessionCandidates.length === 0}
              onClick={() => void deleteSessions()}
            >
              {finalizing ? (
                <>
                  <Loader2Icon className="size-4 animate-spin" />
                  {t("settings.storage.sessions.vacuuming")}
                </>
              ) : deleting ? (
                <>
                  <Loader2Icon className="size-4 animate-spin" />
                  {t("settings.storage.sessions.deleting", {
                    done: deleting.done,
                    total: deleting.total,
                  })}
                </>
              ) : (
                t("settings.storage.sessions.confirm", { count: sessionCandidates.length })
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

/** 一行：名称/说明 + 占用 + 操作。data-setting-label 供设置搜索滚动定位 */
const StorageRow: FC<{
  label: string;
  hint: string;
  bytes: number;
  actions?: ReactNode;
}> = ({ label, hint, bytes, actions }) => (
  <SettingRow label={label} desc={hint}>
    <div className="flex items-center gap-3">
      <span className="text-muted-foreground w-20 shrink-0 truncate text-right font-mono text-sm tabular-nums">
        {formatBytes(bytes)}
      </span>
      {actions}
    </div>
  </SettingRow>
);

/** 首轮扫描时尚未到达的类目占位：保持行高，避免区块高度在逐类目亮行时跳来跳去 */
const PendingRow: FC = () => (
  <div aria-hidden className="flex min-h-11 items-center justify-between gap-4 rounded-xl px-3 py-2">
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <div className="bg-foreground/10 h-3 w-24 animate-pulse rounded" />
      <div className="bg-foreground/5 h-2.5 w-64 max-w-full animate-pulse rounded" />
    </div>
    <div className="bg-foreground/10 h-3 w-16 shrink-0 animate-pulse rounded" />
  </div>
);
