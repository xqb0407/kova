"use client";

/**
 * 设置 → 产物：AI 产物（task-workspace）的独立入口。
 *
 * 一级 = 会话产物列表（卡片 / 表格两种视图，Finder 式切换）：
 * libraryScan({scope:"artifacts"}) 按顶层目录分组——根层目录即会话产物目录
 * （<task-workspace>/<sessionId>），标题用 piSessionPrefsMap 的会话名（无记录
 * 退目录名）；footer 左 = piSessionCwdMap 的项目目录名（无 cwd = 无目录任务），
 * 右 = 「更新于 {date}」。「打开产物位置」收进工具条，不再占卡片位。
 *
 * 二级 = 会话详情（对齐参考图 2）：顶栏返回 + 标题 + 本会话搜索 + 在系统中
 * 显示；左栏 FileExplorer（常态）/ SearchList（搜索态），右栏 FileViewer。
 * 键：explorer/搜索结果用会话目录相对 rel，FileViewer cwd = 会话目录（fs
 * 可信根包含 <task-workspace>/<sessionId> 子树）；libraryScan 结果按
 * `<dir>/` 前缀过滤剥壳。根层散文件（无目录直接落盘的少数情况）没有子树，
 * 恒用扁平列表。
 */

import { useCallback, useEffect, useMemo, useState, type FC } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeftIcon,
  FileStackIcon,
  FolderOpenIcon,
  LayoutGridIcon,
  ListIcon,
  Loader2Icon,
  RefreshCwIcon,
  SearchXIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/custom-ui/segmented";
import { toast } from "@/components/ui/toast";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useT, getLocale } from "@/lib/i18n";
import { isDesktop } from "@/lib/desktop-env";
import { cn } from "@/lib/utils";
import {
  libraryScan,
  type LibraryScanEntry,
} from "@/lib/workspace/library-files";
import {
  piSessionCwdMap,
  piSessionPrefsMap,
  useSessionPrefsVersion,
} from "@/lib/pi/pi-thread-adapter";
import { pathBasename } from "@/lib/workspace/workspace-store";
import { fsErrorText, projectReveal } from "@/lib/workspace/fs";
import { useTaskWorkspaceRoot } from "@/lib/workspace/task-workspace";
import { joinFsPath } from "@/lib/composer/library-reference";
import { FileExplorer } from "@/components/files/file-explorer";
import { FileViewer } from "@/components/files/file-viewer";
import { SearchList } from "@/components/files/search-list";
import { FileManagerIcon } from "@/components/files/file-manager-icon";

/** 一级列表视图（Finder 式）：卡片 / 表格；选择会记住 */
type ArtifactsView = "grid" | "list";
const ARTIFACTS_VIEW_KEY = "settings.artifacts.view";

/** 一张会话产物卡 */
interface SessionCard {
  /** task-workspace 顶层的目录名（sessionId）；"" = 根层散文件 */
  dir: string;
  title: string;
  count: number;
  modifiedAt: number;
  /** footer 左侧：项目目录名（无 cwd = 任务产物） */
  projectHint: string;
  /** 预拼好的小写检索串（会话标题 + 全部文件名）：搜索时不再 O(会话×文件) 重扫 */
  searchText: string;
}

/** 一次渲染的会话数（数据多时避免一次性挂几百张卡片；滚到底点「显示更多」） */
const ARTIFACTS_PAGE_SIZE = 60;

/** 日期（不带时间） */
function formatDay(ts: number, locale: string): string {
  return new Date(ts).toLocaleDateString(locale === "zh" ? "zh-CN" : "en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

export const ArtifactsSettings: FC = () => {
  const t = useT();
  const rootInfo = useTaskWorkspaceRoot();
  const root = rootInfo?.root ?? null;
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query, 200);
  /** 非空 = 进入该会话的详情页 */
  const [detail, setDetail] = useState<{ dir: string; title: string } | null>(
    null,
  );
  const [scan, setScan] = useState<{
    loading: boolean;
    entries: LibraryScanEntry[];
    truncated: boolean;
  }>({ loading: false, entries: [], truncated: false });
  /** 列表视图偏好：localStorage 记忆（Finder 式卡片/表格切换） */
  const [view, setView] = useState<ArtifactsView>("grid");
  useEffect(() => {
    try {
      const stored = localStorage.getItem(ARTIFACTS_VIEW_KEY);
      if (stored === "grid" || stored === "list") setView(stored);
    } catch {
      /* 隐私模式：用默认卡片视图 */
    }
  }, []);
  const changeView = useCallback((next: ArtifactsView) => {
    setView(next);
    try {
      localStorage.setItem(ARTIFACTS_VIEW_KEY, next);
    } catch {
      /* 隐私模式：本次生效即可 */
    }
  }, []);

  const bump = () => setRefreshSignal((n) => n + 1);

  useEffect(() => {
    if (!isDesktop()) {
      setScan({ loading: false, entries: [], truncated: false });
      return;
    }
    // 任务产物根是异步镜像：首帧还在解析时保持 loading，别闪一下空态
    if (!root) {
      setScan((s) => (s.loading ? s : { ...s, loading: true }));
      return;
    }
    let stale = false;
    setScan((s) => ({ ...s, loading: true }));
    libraryScan({ scope: "artifacts" })
      .then((r) => {
        if (!stale) {
          setScan({ loading: false, entries: r.entries, truncated: r.truncated });
        }
      })
      .catch(() => {
        if (!stale) setScan({ loading: false, entries: [], truncated: false });
      });
    return () => {
      stale = true;
    };
  }, [root, refreshSignal]);

  // 会话标题/项目归属的镜像随快照更新：卡片重算时订阅版本号
  const prefsVersion = useSessionPrefsVersion();
  void prefsVersion;

  const cards = useMemo<SessionCard[]>(() => {
    const byDir = new Map<
      string,
      { count: number; modifiedAt: number; names: string[] }
    >();
    for (const e of scan.entries) {
      const dir = e.rel.includes("/") ? e.rel.slice(0, e.rel.indexOf("/")) : "";
      const at = e.modified ? Date.parse(e.modified) : 0;
      const b = byDir.get(dir) ?? { count: 0, modifiedAt: 0, names: [] };
      b.count += 1;
      b.modifiedAt = Math.max(b.modifiedAt, at);
      b.names.push(e.name.toLowerCase());
      byDir.set(dir, b);
    }
    return [...byDir.entries()]
      .map(([dir, b]) => {
        const cwd = dir === "" ? null : (piSessionCwdMap.get(dir) ?? null);
        const title =
          dir === ""
            ? t("settings.artifacts.rootFiles")
            : (piSessionPrefsMap.get(dir)?.name || dir);
        return {
          dir,
          title,
          count: b.count,
          modifiedAt: b.modifiedAt,
          projectHint: cwd
            ? pathBasename(cwd)
            : t("settings.artifacts.taskScoped"),
          searchText: `${title}\n${b.names.join("\n")}`.toLowerCase(),
        };
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt);
  }, [scan.entries, prefsVersion, t]);

  const needle = debouncedQuery.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!needle) return cards;
    return cards.filter((card) => card.searchText.includes(needle));
  }, [cards, needle]);
  /** 分页：切视图/改搜索/刷新时回到第一页，避免一次挂满全部卡片 */
  const [visibleCount, setVisibleCount] = useState(ARTIFACTS_PAGE_SIZE);
  useEffect(() => {
    setVisibleCount(ARTIFACTS_PAGE_SIZE);
  }, [needle, view, refreshSignal]);
  const visible = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount],
  );

  const openLocation = async () => {
    if (!root) return;
    const err = await projectReveal(root);
    if (err) toast.error(fsErrorText(err));
  };

  if (!isDesktop()) {
    return (
      <div className="flex h-full items-center justify-center px-8 text-sm text-muted-foreground">
        {t("library.explorer.desktopOnly")}
      </div>
    );
  }

  if (detail) {
    return (
      <ArtifactsDetail
        // key=dir：从一个会话直接切进另一个会话详情时强制重挂载，
        // 否则 selection/搜索词残留上一个会话
        key={detail.dir || "root"}
        dir={detail.dir}
        title={detail.title}
        root={root}
        scanEntries={scan.entries}
        refreshSignal={refreshSignal}
        onRefresh={bump}
        onBack={() => {
          // 返回列表不做重扫：详情里没改内容（只读视图），列表数据仍新鲜
          setDetail(null);
        }}
      />
    );
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="flex w-full max-w-5xl flex-col gap-5 self-center px-8 py-8">
        <header className="flex flex-wrap items-start gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-semibold tracking-tight">
              {t("settings.artifacts.title")}
            </h1>
            <p className="text-muted-foreground mt-1 text-xs">
              {t("settings.artifacts.desc")}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("settings.artifacts.searchPlaceholder")}
              className="h-8 w-48 rounded-md bg-muted/60 text-sm"
            />
            <Segmented
              value={view}
              onChange={changeView}
              ariaLabel={t("settings.artifacts.viewMode")}
              options={[
                {
                  value: "grid",
                  title: t("settings.artifacts.viewGrid"),
                  label: <LayoutGridIcon className="size-3.5" />,
                },
                {
                  value: "list",
                  title: t("settings.artifacts.viewList"),
                  label: <ListIcon className="size-3.5" />,
                },
              ]}
            />
            <Button
              variant="ghost"
              size="sm"
              className="h-8 gap-1.5 px-2 text-xs"
              title={t("settings.artifacts.openLocation")}
              onClick={() => void openLocation()}
            >
              <FolderOpenIcon className="size-4" />
              <span className="hidden sm:inline">
                {t("settings.artifacts.openLocation")}
              </span>
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8 shrink-0"
              title={t("library.common.refresh")}
              onClick={bump}
            >
              <RefreshCwIcon className="size-4" />
            </Button>
          </div>
        </header>

        {scan.truncated && (
          <p className="text-muted-foreground text-xs">
            {t("settings.artifacts.truncated")}
          </p>
        )}

        {scan.loading && scan.entries.length === 0 ? (
          <div className="text-muted-foreground flex items-center justify-center gap-2 py-16 text-sm">
            <Loader2Icon className="size-4 animate-spin" />
            {t("library.common.searching")}
          </div>
        ) : cards.length === 0 ? (
          <EmptyState
            frame="dashed"
            icon={<FileStackIcon />}
            title={t("settings.artifacts.empty")}
            action={
              <Button
                variant="outline"
                size="sm"
                onClick={() => void openLocation()}
              >
                <FolderOpenIcon className="size-4" />
                {t("settings.artifacts.openLocation")}
              </Button>
            }
          />
        ) : needle && filtered.length === 0 ? (
          <div className="text-muted-foreground flex flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed p-10 text-sm">
            <SearchXIcon className="size-4" />
            {t("library.search.noMatch", { query: needle })}
          </div>
        ) : view === "grid" ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {visible.map((card) => (
              <button
                key={card.dir || "root"}
                type="button"
                onClick={() => setDetail({ dir: card.dir, title: card.title })}
                className="group border-border/60 bg-card hover:bg-muted/40 flex min-h-[104px] flex-col justify-between gap-3 rounded-xl border p-4 text-left transition-colors [contain-intrinsic-size:104px] [content-visibility:auto]"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <span className="bg-muted text-muted-foreground group-hover:text-foreground grid size-8 shrink-0 place-items-center rounded-lg transition-colors">
                    <FileStackIcon className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{card.title}</p>
                    <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                      {t("settings.artifacts.fileCount", { count: card.count })}
                    </p>
                  </div>
                </div>
                <div className="text-muted-foreground/80 flex items-center justify-between gap-2 text-2xs">
                  <span className="min-w-0 truncate" title={card.projectHint}>
                    {card.projectHint}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {card.modifiedAt
                      ? t("settings.artifacts.updatedAt", {
                          date: formatDay(card.modifiedAt, getLocale()),
                        })
                      : ""}
                  </span>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <div className="border-border/60 overflow-hidden rounded-xl border">
            <div className="text-muted-foreground bg-muted/30 grid grid-cols-[minmax(0,1fr)_72px_120px] items-center gap-3 border-b px-3 py-2 text-xs font-medium">
              <span>{t("settings.artifacts.colName")}</span>
              <span className="text-right">
                {t("settings.artifacts.colCount")}
              </span>
              <span className="text-right">
                {t("settings.artifacts.colModified")}
              </span>
            </div>
            {visible.map((card) => (
              <button
                key={card.dir || "root"}
                type="button"
                onClick={() => setDetail({ dir: card.dir, title: card.title })}
                className="hover:bg-muted/40 border-border/40 grid w-full grid-cols-[minmax(0,1fr)_72px_120px] items-center gap-3 border-b px-3 py-2.5 text-left transition-colors last:border-b-0 [contain-intrinsic-size:56px] [content-visibility:auto]"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="bg-muted text-muted-foreground grid size-7 shrink-0 place-items-center rounded-md">
                    <FileStackIcon className="size-3.5" />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">
                      {card.title}
                    </span>
                    <span className="text-muted-foreground/70 block truncate text-2xs">
                      {card.projectHint}
                    </span>
                  </span>
                </span>
                <span className="text-muted-foreground text-right text-xs tabular-nums">
                  {card.count}
                </span>
                <span className="text-muted-foreground text-right text-xs tabular-nums">
                  {card.modifiedAt
                    ? formatDay(card.modifiedAt, getLocale())
                    : "—"}
                </span>
              </button>
            ))}
          </div>
        )}

        {filtered.length > visible.length ? (
          <div className="flex justify-center">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setVisibleCount((n) => n + ARTIFACTS_PAGE_SIZE)}
            >
              {t("settings.artifacts.loadMore", {
                shown: visible.length,
                total: filtered.length,
              })}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
};

/** 二级页：单个会话的产物列表 + 预览（对齐参考图 2） */
const ArtifactsDetail: FC<{
  dir: string;
  title: string;
  root: string | null;
  /** 一级页已拉到的全量清单（无关键词时根层散文件直接复用，不重扫） */
  scanEntries: LibraryScanEntry[];
  refreshSignal: number;
  onRefresh: () => void;
  onBack: () => void;
}> = ({ dir, title, root, scanEntries, refreshSignal, onRefresh, onBack }) => {
  const t = useT();
  const sessionCwd = root && dir ? joinFsPath(root, dir) : root;
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query, 200);
  const dq = debouncedQuery.trim();
  /** 会话相对 rel（viewer/explorer 的键） */
  const [selection, setSelection] = useState<{
    rel: string;
    name: string;
  } | null>(null);
  /** 稳定回调：父级重渲染时不弄丢 FileExplorer 的 children memo */
  const handleSelectedChange = useCallback(
    (rel: string | null) => {
      if (rel === null) setSelection(null);
    },
    [setSelection],
  );
  const [searchEntries, setSearchEntries] = useState<LibraryScanEntry[] | null>(
    null,
  );

  // 会话内搜索：复用父级已拉到的全量清单在本地过滤，避免每个按键都重扫目录
  // （大产物目录下逐键 library_scan 是主要卡顿源；清单在刷新时会跟着更新）
  useEffect(() => {
    if (!dq) {
      setSearchEntries(null);
      return;
    }
    const needle = dq.toLowerCase();
    const prefix = dir ? `${dir}/` : "";
    setSearchEntries(
      scanEntries
        .filter((e) =>
          dir ? e.rel.startsWith(prefix) : !e.rel.includes("/"),
        )
        .filter((e) => e.name.toLowerCase().includes(needle))
        .map((e) => ({
          ...e,
          rel: dir ? e.rel.slice(prefix.length) : e.rel,
        })),
    );
  }, [dir, dq, scanEntries]);

  const rootFiles = useMemo(
    () => scanEntries.filter((e) => !e.rel.includes("/")),
    [scanEntries],
  );

  const revealSession = async () => {
    if (!sessionCwd) return;
    const err = await projectReveal(sessionCwd);
    if (err) toast.error(fsErrorText(err));
  };

  // 顶栏动作 portal 进设置页顶栏槽位（settings-page 的 settings-top-actions）：
  // 详情是全高视图，自己再画一条 header 会在设置页 48px 拖拽区下方多出一块
  // 空白带——顶栏只有一条，动作（返回/标题/搜索/显示）全部并入。
  const [topSlot, setTopSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setTopSlot(
      document.querySelector<HTMLElement>('[data-slot="settings-top-actions"]'),
    );
  }, []);

  const headerContent = (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0"
        onClick={onBack}
        data-drag-region="false"
      >
        <ArrowLeftIcon />
        {t("settings.artifacts.back")}
      </Button>
      <span
        data-drag-region="false"
        className="min-w-0 max-w-60 truncate text-sm font-semibold tracking-tight"
        title={title}
      >
        {title}
      </span>
      <span className="min-w-0 flex-1" />
      <Input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("settings.artifacts.searchInSession")}
        className="h-8 w-44 shrink-0 rounded-md bg-muted/60 text-sm"
      />
      <Button
        variant="ghost"
        size="icon"
        className="size-8 shrink-0"
        title={t("library.common.refresh")}
        onClick={onRefresh}
      >
        <RefreshCwIcon className="size-4" />
      </Button>
      {/* 选中文件时 FileViewer 自己的文件头已有「在系统中显示」（定位当前文件）;
          这里只在该按钮缺席（未选中文件）时提供会话目录入口，避免两个访达图标并排 */}
      {!selection ? (
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0 gap-1.5"
          onClick={() => void revealSession()}
        >
          <FileManagerIcon className="size-4" />
          {t("settings.artifacts.reveal")}
        </Button>
      ) : null}
    </>
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {topSlot ? createPortal(headerContent, topSlot) : null}

      <div className="border-border/60 flex min-h-0 flex-1 border-t">
        <div
          className={cn(
            "border-border/60 flex w-72 min-h-0 shrink-0 flex-col border-r",
          )}
        >
          {dq || dir === "" ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <SearchList
                entries={dq ? (searchEntries ?? []) : rootFiles}
                loading={Boolean(dq) && searchEntries === null}
                truncated={false}
                query={dq}
                selected={selection?.rel ?? null}
                emptyText={t("settings.artifacts.empty")}
                onSelect={(e) => setSelection({ rel: e.rel, name: e.name })}
              />
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <FileExplorer
                rootCwd={sessionCwd}
                multiSelect
                onOpenFile={(file) =>
                  setSelection({ rel: file.rel, name: file.name })
                }
                selected={selection?.rel ?? null}
                onSelectedChange={handleSelectedChange}
                stateKey="settings-artifacts"
                refreshSignal={refreshSignal}
                ariaLabel={t("settings.artifacts.treeAria")}
              />
            </div>
          )}
        </div>

        <FileViewer
          className="flex-1"
          cwd={sessionCwd}
          rel={selection?.rel ?? null}
          name={selection?.name ?? ""}
          reloadSignal={refreshSignal}
          onRenamed={
            selection
              ? (newRel, newName) => setSelection({ rel: newRel, name: newName })
              : undefined
          }
        />
      </div>
    </div>
  );
};
