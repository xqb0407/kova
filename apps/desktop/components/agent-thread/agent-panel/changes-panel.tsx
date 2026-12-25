"use client";

import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode,
} from "react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FolderIcon,
  FolderOpenIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  SearchIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import type { FileDiffContentsLoader } from "@pierre/diffs/react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "@/components/ui/toast";
import { PanelDiffPool, PanelPatchDiff } from "@/components/code/panel-diff";
import { insertIntoComposer } from "@/components/agent-thread/cm-composer-input";
import { FileTypeIcon } from "./file-type-icon";
import { StatusDot } from "./git-file-status";
import { useReviewFindings } from "./use-review-findings";
import {
  gitCheckpointShow,
  gitDiff,
  gitShow,
  gitWorktreeRead,
  type GitDiffFile,
  type GitDiffResult,
} from "@/lib/git/git";
import { onGitChanged } from "@/lib/git/git-status";
import {
  loadReviewPrefs,
  saveReviewPrefs,
  type ReviewPrefs,
} from "@/lib/git/review-prefs";
import {
  fetchFsTrustedRoots,
  resolveReviewFileTabTarget,
} from "@/lib/git/review-file-target";
import { pathMatches } from "@/lib/panels/tool-panel";
import { openOrFocusFileTab } from "@/lib/panels/panel-tabs";
import { scrollIntoScroller } from "@/lib/motion/scroll";
import {
  buildCodeCommentChip,
  type CodeCommentRange,
} from "@/lib/composer/code-comment";
import {
  createCodeCommentEntry,
  putCodeComment,
  removeCodeComment,
  type CodeCommentEntry,
} from "@/lib/composer/code-comment-store";
import { reviewFindingsToCodeComments } from "@/lib/composer/review-findings";
import { toWorkspaceRelative } from "@/lib/composer/code-reference";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { splitPath } from "./git-file-status";

/** 小 diff 默认展开全部非删除文件；超过此数量默认收起，避免一次性挂太多 diff。 */
const AUTO_EXPAND_FILES = 12;

type DiffScope = "unstaged" | "staged" | "all";

const SCOPE_LABELS: Record<DiffScope, string> = {
  unstaged: "未暂存",
  staged: "已暂存",
  all: "全部改动",
};

/** 统计一组文件的增删行数（文件树/工具条共用）。 */
function countLines(files: readonly GitDiffFile[]): {
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const f of files) {
    if (f.binary) continue;
    added += f.added;
    removed += f.removed;
  }
  return { added, removed };
}

/* ------------------------------ 文件树 ------------------------------ */

type TreeDir = {
  name: string;
  path: string;
  dirs: Map<string, TreeDir>;
  files: GitDiffFile[];
};

function buildTree(files: readonly GitDiffFile[]): TreeDir {
  const root: TreeDir = { name: "", path: "", dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.replace(/\\/g, "/").split("/");
    let dir = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i]!;
      const path = dir.path ? `${dir.path}/${name}` : name;
      let next = dir.dirs.get(name);
      if (!next) {
        next = { name, path, dirs: new Map(), files: [] };
        dir.dirs.set(name, next);
      }
      dir = next;
    }
    dir.files.push(f);
  }
  return root;
}

const FileTreeRow: FC<{
  file: GitDiffFile;
  depth: number;
  selected: boolean;
  onSelect: () => void;
}> = ({ file, depth, selected, onSelect }) => {
  const { base } = splitPath(file.path);
  return (
    <div
      className={cn(
        "group flex min-h-7 items-center gap-1.5 rounded-md pr-1.5 text-sm",
        selected ? "bg-muted text-foreground" : "hover:bg-muted/50",
      )}
      style={{ paddingLeft: 8 + depth * 12 }}
      data-slot="review-file-tree-row"
    >
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left"
        title={file.path}
      >
        <StatusDot status={file.status} className="size-3.5" />
        <FileTypeIcon path={file.path} className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{base}</span>
        {file.binary ? (
          <span className="text-muted-foreground shrink-0 text-2xs">二进制</span>
        ) : (
          <span className="flex shrink-0 items-center gap-1 text-2xs tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">
              +{file.added}
            </span>
            <span className="text-rose-500 dark:text-rose-400">
              -{file.removed}
            </span>
          </span>
        )}
      </button>
    </div>
  );
};

const FileTreeDir: FC<{
  dir: TreeDir;
  depth: number;
  query: string;
  selectedPath: string | null;
  collapsedDirs: Set<string>;
  onToggleDir: (path: string) => void;
  onSelectFile: (file: GitDiffFile) => void;
}> = ({
  dir,
  depth,
  query,
  selectedPath,
  collapsedDirs,
  onToggleDir,
  onSelectFile,
}) => {
  const open = Boolean(query) || !collapsedDirs.has(dir.path);
  return (
    <div>
      <button
        type="button"
        onClick={() => onToggleDir(dir.path)}
        className="hover:bg-muted/50 flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-sm"
        style={{ paddingLeft: 8 + depth * 12 }}
      >
        {open ? (
          <FolderOpenIcon className="text-muted-foreground size-3.5 shrink-0" />
        ) : (
          <FolderIcon className="text-muted-foreground size-3.5 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate">{dir.name}</span>
        <ChevronDownIcon
          className={cn(
            "text-muted-foreground size-3.5 shrink-0 transition-transform",
            !open && "-rotate-90",
          )}
        />
      </button>
      {open ? (
        <>
          {[...dir.dirs.values()].map((child) => (
            <FileTreeDir
              key={child.path}
              dir={child}
              depth={depth + 1}
              query={query}
              selectedPath={selectedPath}
              collapsedDirs={collapsedDirs}
              onToggleDir={onToggleDir}
              onSelectFile={onSelectFile}
            />
          ))}
          {dir.files.map((file) => (
            <FileTreeRow
              key={file.path}
              file={file}
              depth={depth + 1}
              selected={selectedPath === file.path}
              onSelect={() => onSelectFile(file)}
            />
          ))}
        </>
      ) : null}
    </div>
  );
};

const ChangedFilesTree: FC<{
  files: readonly GitDiffFile[];
  query: string;
  selectedPath: string | null;
  onSelectFile: (file: GitDiffFile) => void;
}> = ({ files, query, selectedPath, onSelectFile }) => {
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  const tree = useMemo(() => buildTree(files), [files]);
  const toggleDir = useCallback((path: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  return (
    <aside
      data-slot="review-file-tree"
      className="flex w-52 shrink-0 flex-col overflow-hidden border-l border-border/60 bg-background"
    >
      <div className="text-muted-foreground flex h-9 shrink-0 items-center justify-between border-b border-border/60 px-3 text-xs">
        <span>已更改的文件</span>
        <span className="tabular-nums">{files.length}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {files.length === 0 ? (
          <p className="text-muted-foreground px-1.5 py-2 text-xs">
            {query ? "没有匹配的文件" : "暂无变更文件"}
          </p>
        ) : (
          <>
            {[...tree.dirs.values()].map((dir) => (
              <FileTreeDir
                key={dir.path}
                dir={dir}
                depth={0}
                query={query}
                selectedPath={selectedPath}
                collapsedDirs={collapsedDirs}
                onToggleDir={toggleDir}
                onSelectFile={onSelectFile}
              />
            ))}
            {tree.files.map((file) => (
              <FileTreeRow
                key={file.path}
                file={file}
                depth={0}
                selected={selectedPath === file.path}
                onSelect={() => onSelectFile(file)}
              />
            ))}
          </>
        )}
      </div>
    </aside>
  );
};

/* ------------------------------ 单个文件 ------------------------------ */

const ReviewFileSection: FC<{
  file: GitDiffFile;
  open: boolean;
  focused: boolean;
  wrap: boolean;
  loadFiles: FileDiffContentsLoader;
  pooled?: boolean;
  commentPath: string;
  reviewComments: readonly CodeCommentEntry[];
  onComment?: (
    path: string,
    range: CodeCommentRange,
    comment: string,
    selectedText: string,
  ) => boolean;
  onToggle: () => void;
  onOpenInTab: () => void;
  registerFileRef: (path: string, node: HTMLDivElement | null) => void;
}> = ({
  file: f,
  open,
  focused,
  wrap,
  loadFiles,
  pooled = false,
  commentPath,
  reviewComments,
  onComment,
  onToggle,
  onOpenInTab,
  registerFileRef,
}) => {
  const { dir, base } = splitPath(f.path);
  const rootRef = useRef<HTMLDivElement>(null);
  const [diffMounted, setDiffMounted] = useState(false);

  useEffect(() => {
    registerFileRef(f.path, rootRef.current);
    return () => registerFileRef(f.path, null);
  }, [registerFileRef, f.path]);

  useEffect(() => {
    if (!open) {
      setDiffMounted(false);
      return;
    }
    const frame = requestAnimationFrame(() =>
      startTransition(() => setDiffMounted(true)),
    );
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!focused) return;
    const frame = requestAnimationFrame(() => {
      if (rootRef.current) scrollIntoScroller(rootRef.current, "start");
    });
    return () => cancelAnimationFrame(frame);
  }, [focused]);

  const copyPath = () => {
    void navigator.clipboard
      .writeText(f.path)
      .then(() => toast.add({ title: "已复制路径", type: "success" }))
      .catch(() => toast.add({ title: "复制失败", type: "warning" }));
  };

  return (
    <div
      ref={rootRef}
      data-review-file={f.path}
      data-slot="review-file-section"
      className="scroll-mt-0"
    >
      <div
        className={cn(
          "sticky top-0 z-10 flex items-center gap-2 px-3 py-2",
          open ? "bg-muted" : "bg-background hover:bg-muted/40",
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {open ? (
            <ChevronUpIcon className="text-muted-foreground size-3.5 shrink-0" />
          ) : (
            <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" />
          )}
          <FileTypeIcon path={f.path} />
          <span className="shrink-0 truncate text-sm font-medium text-foreground/90">
            {base}
          </span>
          {dir ? (
            <span className="min-w-0 truncate text-ui text-muted-foreground">
              {dir}
            </span>
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-1.5 text-ui tabular-nums">
            {f.binary ? (
              <span className="text-muted-foreground">二进制</span>
            ) : (
              <>
                <span className="text-emerald-600 dark:text-emerald-400">
                  +{f.added}
                </span>
                <span className="text-rose-500 dark:text-rose-400">
                  -{f.removed}
                </span>
              </>
            )}
          </span>
        </button>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label="在标签页打开"
                onClick={onOpenInTab}
                className="text-muted-foreground hover:bg-muted/70 hover:text-foreground inline-flex size-7 shrink-0 items-center justify-center rounded-md"
              >
                <ExternalLinkIcon className="size-3.5" />
              </button>
            }
          />
          <TooltipContent side="bottom">
            <p>在标签页打开</p>
          </TooltipContent>
        </Tooltip>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                aria-label="文件操作"
                className="text-muted-foreground hover:bg-muted/70 hover:text-foreground inline-flex size-7 shrink-0 items-center justify-center rounded-md"
              >
                <MoreHorizontalIcon className="size-4" />
              </button>
            }
          />
          <DropdownMenuContent align="end" className="min-w-36">
            <DropdownMenuItem onClick={onOpenInTab}>在标签页打开</DropdownMenuItem>
            <DropdownMenuItem onClick={copyPath}>复制路径</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {open ? (
        f.binary || f.patch.length === 0 ? (
          <div className="px-3 py-2 font-mono text-xs text-muted-foreground">
            {f.binary ? "（二进制文件，无文本 diff）" : "（diff 超出体积上限，未展开）"}
          </div>
        ) : diffMounted ? (
          <PanelPatchDiff
            patch={f.patch}
            loadFiles={loadFiles}
            pooled={pooled}
            fileLabel={base}
            commentPath={commentPath}
            reviewComments={reviewComments}
            wrap={wrap}
            commentAction={
              onComment
                ? {
                    onSubmit: (range, comment, selectedText) =>
                      onComment(f.path, range, comment, selectedText),
                  }
                : undefined
            }
          />
        ) : null
      ) : null}
    </div>
  );
};

/* ------------------------------ 主面板 ------------------------------ */

export const ChangesPanel: FC<{
  cwd: string;
  /** git rev-parse --show-toplevel（相对 cwd 可能在上层；用于把仓库相对路径
   *  换算成文件标签可读取的「可信根 + 根相对路径」）。缺省视为 cwd 就是仓库根 */
  repoRoot?: string;
  checkpoint?: string;
  checkpointToHash?: string;
  checkpointPaths?: readonly string[];
  focusPath?: string;
  headerSlot?: ReactNode;
}> = ({
  cwd,
  repoRoot,
  checkpoint,
  checkpointToHash,
  checkpointPaths,
  focusPath,
  headerSlot,
}) => {
  const t = useT();
  const [scope, setScope] = useState<DiffScope>(
    focusPath && !checkpoint ? "all" : "unstaged",
  );
  useEffect(() => {
    if (focusPath && !checkpoint) setScope("all");
  }, [focusPath, checkpoint]);

  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const diffRef = useRef<GitDiffResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const requestSeq = useRef(0);
  // diff 回来携带主进程 rev-parse 的仓库根：即使 useGitRepos 还没扫完，
  // 单仓库/子目录场景也能一次拿到准确 repoRoot，避免首点落回错误路径。
  const effectiveRepoRoot = diff?.repoRoot ?? repoRoot;
  const openReviewFile = useCallback(
    async (file: GitDiffFile) => {
      const trustedRoots = await fetchFsTrustedRoots();
      if (trustedRoots === null) {
        toast.add({
          title: "无法打开文件",
          description: "无法读取当前项目的可信目录，请重试",
          type: "warning",
        });
        return;
      }
      const target = resolveReviewFileTabTarget({
        filePath: file.path,
        cwd,
        repoRoot: effectiveRepoRoot,
        trustedRoots,
      });
      if (!target) {
        toast.add({
          title: "无法打开文件",
          description: "该文件不在当前项目可信目录内",
          type: "warning",
        });
        return;
      }
      openOrFocusFileTab(target.cwd, target.rel, splitPath(file.path).base);
    },
    [cwd, effectiveRepoRoot],
  );

  const [prefs, setPrefs] = useState<ReviewPrefs>(() => loadReviewPrefs());
  const updatePrefs = useCallback((patch: Partial<ReviewPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveReviewPrefs(next);
      return next;
    });
  }, []);

  const [treeOpen, setTreeOpen] = useState(true);
  const [treeUserSet, setTreeUserSet] = useState(false);
  const [panelWidth, setPanelWidth] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const fileRefs = useRef(new Map<string, HTMLDivElement>());
  const registerFileRef = useCallback(
    (path: string, node: HTMLDivElement | null) => {
      if (node) fileRefs.current.set(path, node);
      else fileRefs.current.delete(path);
    },
    [],
  );

  const findings = useReviewFindings();

  const handleComment = useCallback(
    (
      path: string,
      range: CodeCommentRange,
      comment: string,
      selectedText: string,
    ) => {
      const entry = createCodeCommentEntry(
        {
          path: toWorkspaceRelative(path, cwd),
          startLine: range.startLine,
          endLine: range.endLine,
          ...(range.deleted ? { deleted: true } : {}),
        },
        comment,
        selectedText,
      );
      putCodeComment(entry);
      const inserted = insertIntoComposer(buildCodeCommentChip(entry));
      if (!inserted) {
        removeCodeComment(entry.id);
        toast.error(t("chat.codeComment.composerUnavailable"));
      }
      return inserted;
    },
    [cwd, t],
  );

  const scopeKey =
    checkpointPaths && checkpointPaths.length > 0
      ? checkpointPaths.join("\u0000")
      : "";
  const emptyScope = Boolean(
    checkpoint && checkpointPaths && checkpointPaths.length === 0,
  );

  const load = useCallback(() => {
    const seq = ++requestSeq.current;
    setLoading(true);
    if (emptyScope) {
      const empty: GitDiffResult = { files: [], truncated: false };
      diffRef.current = empty;
      setDiff(empty);
      setLoading(false);
      setError(false);
      setRefreshFailed(false);
      return;
    }
    const paths = scopeKey && checkpoint ? scopeKey.split("\u0000") : undefined;
    gitDiff(
      cwd,
      checkpoint
        ? {
            checkpoint,
            ...(paths ? { paths } : {}),
            ...(checkpointToHash ? { toHash: checkpointToHash } : {}),
          }
        : undefined,
    )
      .then((next) => {
        if (seq !== requestSeq.current) return;
        if (next) {
          diffRef.current = next;
          setDiff(next);
          setError(false);
          setRefreshFailed(false);
        } else if (diffRef.current) {
          setRefreshFailed(true);
        } else {
          setError(true);
        }
      })
      .catch(() => {
        if (seq !== requestSeq.current) return;
        if (diffRef.current) setRefreshFailed(true);
        else setError(true);
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false);
      });
  }, [cwd, checkpoint, checkpointToHash, scopeKey, emptyScope]);

  useEffect(() => {
    diffRef.current = null;
    setDiff(null);
    setError(false);
    setRefreshFailed(false);
    load();
    const unsub = onGitChanged((changed) => {
      if (changed === cwd) load();
    });
    return () => {
      requestSeq.current += 1;
      unsub();
    };
  }, [load, cwd]);

  // 窄面板默认收起文件树（否则 diff 只剩不到 300px 可读）；用户手动切换后
  // 以用户选择为准。宽面板（≥640px）默认展开，接近 Codex 的并排形态。
  useEffect(() => {
    const el = panelRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      setPanelWidth(entries[0]?.contentRect.width ?? 0);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const showTree = treeUserSet ? treeOpen : panelWidth >= 640;

  const loadFiles = useCallback<FileDiffContentsLoader>(
    async (meta) => {
      const newPath = meta.name;
      const oldPath = meta.prevName ?? meta.name;
      const oldRes = checkpoint
        ? await gitCheckpointShow(cwd, checkpoint, oldPath)
        : await gitShow(cwd, "HEAD", oldPath);
      const newRes =
        checkpoint && checkpointToHash
          ? await gitCheckpointShow(cwd, checkpointToHash, newPath)
          : await gitWorktreeRead(cwd, newPath);
      if (
        !oldRes ||
        !newRes ||
        oldRes.binary ||
        newRes.binary ||
        oldRes.truncated ||
        newRes.truncated
      ) {
        throw new Error("diff-files-unavailable");
      }
      return {
        oldFile: { name: oldPath, contents: oldRes.content },
        newFile: { name: newPath, contents: newRes.content },
      };
    },
    [cwd, checkpoint, checkpointToHash],
  );

  const allFiles = diff?.files ?? [];
  const sourceFiles = useMemo(() => {
    if (checkpoint) return allFiles;
    if (scope === "all") return allFiles;
    return allFiles.filter((f) => (scope === "staged" ? f.staged : !f.staged));
  }, [allFiles, checkpoint, scope]);

  const pathKey = useMemo(
    () => sourceFiles.map((f) => f.path).join("\u0000"),
    [sourceFiles],
  );

  const stats = useMemo(() => countLines(sourceFiles), [sourceFiles]);

  const query = searchQuery.trim().toLowerCase();
  const searchFiltered = useMemo(() => {
    if (!query) return sourceFiles;
    return sourceFiles.filter((f) => f.path.toLowerCase().includes(query));
  }, [sourceFiles, query]);

  // 新 diff 到达时为新增文件补默认展开态；已有文件保留用户手动开合。
  useEffect(() => {
    setExpanded((prev) => {
      const next = { ...prev };
      const defaultOpen = sourceFiles.length <= AUTO_EXPAND_FILES;
      const present = new Set(sourceFiles.map((f) => f.path));
      for (const f of sourceFiles) {
        if (!(f.path in next)) {
          next[f.path] =
            defaultOpen &&
            !f.binary &&
            f.patch.length > 0 &&
            f.status !== "D";
        }
      }
      for (const key of Object.keys(next)) {
        if (!present.has(key)) delete next[key];
      }
      return next;
    });
    // pathKey/sourceFiles 内容变化时重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathKey]);

  // 消息里「编辑/写入」定位进来：展开目标文件。
  useEffect(() => {
    if (!focusPath) return;
    const match = sourceFiles.find((f) => pathMatches(focusPath, f.path));
    if (!match) return;
    setExpanded((prev) => ({ ...prev, [match.path]: true }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusPath, pathKey]);

  const selectFile = useCallback((file: GitDiffFile) => {
    setSelectedPath(file.path);
    setExpanded((prev) => ({ ...prev, [file.path]: true }));
    requestAnimationFrame(() => {
      const el = fileRefs.current.get(file.path);
      if (el) scrollIntoScroller(el, "start");
    });
  }, []);

  const expandAll = () => {
    setExpanded((prev) => {
      const next = { ...prev };
      for (const f of sourceFiles) {
        if (!f.binary && f.patch.length > 0) next[f.path] = true;
      }
      return next;
    });
  };
  const collapseAll = () => setExpanded({});

  return (
    <div
      ref={panelRef}
      data-slot="changes-panel"
      className="flex h-full min-h-0 flex-col bg-background"
    >
      {/* 顶部工具条：仓库/来源/统计/搜索/刷新/选项/文件树开关 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
        {headerSlot}
        {checkpoint ? (
          <span className="text-sm font-medium text-foreground/80">
            检查点改动
          </span>
        ) : (
          <Select
            value={scope}
            onValueChange={(v) => setScope(v as DiffScope)}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-[92px] gap-1.5 border-border/60 px-2 text-ui shadow-none"
            >
              <SelectValue>{SCOPE_LABELS[scope]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部改动</SelectItem>
              <SelectItem value="unstaged">未暂存</SelectItem>
              <SelectItem value="staged">已暂存</SelectItem>
            </SelectContent>
          </Select>
        )}
        <span className="flex shrink-0 items-center gap-1.5 text-ui tabular-nums">
          <span className="text-emerald-600 dark:text-emerald-400">
            +{stats.added}
          </span>
          <span className="text-rose-500 dark:text-rose-400">
            -{stats.removed}
          </span>
        </span>
        <div className="ml-auto flex min-w-0 items-center gap-1">
          {searchOpen ? (
            <div className="relative flex h-8 w-44 items-center">
              <SearchIcon className="text-muted-foreground pointer-events-none absolute left-2.5 size-3.5" />
              <input
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setSearchQuery("");
                    setSearchOpen(false);
                  }
                }}
                aria-label="搜索文件"
                placeholder="搜索文件…"
                className="bg-background h-8 w-full rounded-md border border-border/60 pr-7 pl-8 text-sm outline-none focus-visible:border-ring"
              />
              {searchQuery ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery("")}
                  className="text-muted-foreground hover:text-foreground absolute right-1.5 inline-flex size-5 items-center justify-center"
                >
                  <XIcon className="size-3.5" />
                </button>
              ) : null}
            </div>
          ) : (
            <button
              type="button"
              aria-label="搜索文件"
              title="搜索文件"
              onClick={() => setSearchOpen(true)}
              className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-7 items-center justify-center rounded-md"
            >
              <SearchIcon className="size-4" />
            </button>
          )}
          <button
            type="button"
            aria-label="刷新"
            title="刷新"
            onClick={load}
            className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-7 items-center justify-center rounded-md"
          >
            <RefreshCwIcon className={cn("size-4", loading && "animate-spin")} />
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  aria-label="审查选项"
                  title="审查选项"
                  className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-7 items-center justify-center rounded-md"
                >
                  <MoreHorizontalIcon className="size-4" />
                </button>
              }
            />
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuCheckboxItem
                checked={prefs.wrap}
                closeOnClick
                onCheckedChange={(checked) =>
                  updatePrefs({ wrap: checked === true })
                }
              >
                自动换行
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={sourceFiles.length === 0} onClick={expandAll}>
                全部展开
              </DropdownMenuItem>
              <DropdownMenuItem disabled={sourceFiles.length === 0} onClick={collapseAll}>
                全部收起
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <button
            type="button"
            aria-label={showTree ? "隐藏文件树" : "显示文件树"}
            title={showTree ? "隐藏文件树" : "显示文件树"}
            aria-pressed={showTree}
            onClick={() => {
              setTreeUserSet(true);
              setTreeOpen(!showTree);
            }}
            className={cn(
              "text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-7 items-center justify-center rounded-md",
              showTree && "bg-muted text-foreground",
            )}
          >
            <FolderOpenIcon className="size-4" />
          </button>
        </div>
      </div>

      {refreshFailed ? (
        <div
          role="status"
          className="mx-3 mt-2 flex shrink-0 items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          <TriangleAlertIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">刷新失败，显示上一次的 diff</span>
          <button
            type="button"
            onClick={load}
            className="shrink-0 font-medium underline-offset-2 hover:underline"
          >
            重试
          </button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto py-2 pt-0">
          {loading && !diff ? (
            <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 px-6 text-xs">
              <RefreshCwIcon className="size-3.5 animate-spin" />
              读取 git diff…
            </div>
          ) : error && !diff ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
              <TriangleAlertIcon className="size-6" />
              <p>读取 git diff 失败</p>
              <button
                type="button"
                onClick={load}
                className="text-foreground hover:bg-muted rounded-md border border-border/60 px-2.5 py-1 text-xs"
              >
                重试
              </button>
            </div>
          ) : sourceFiles.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
              <FileCodeIcon className="size-6" />
              <p>
                {loading
                  ? "读取 git diff…"
                  : checkpoint
                    ? "该检查点已撤销或没有改动"
                    : allFiles.length > 0
                      ? "该范围内没有文件"
                      : "工作区干净，没有未提交的改动"}
              </p>
            </div>
          ) : searchFiltered.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
              <SearchIcon className="size-6" />
              <p>没有匹配的文件</p>
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="text-foreground hover:bg-muted rounded-md border border-border/60 px-2.5 py-1 text-xs"
              >
                清空搜索
              </button>
            </div>
          ) : (
            <PanelDiffPool>
              <div className="flex flex-col">
                {diff?.truncated ? (
                  <div className="mx-3 mb-2 flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-ui text-amber-700 dark:text-amber-300">
                    <TriangleAlertIcon className="size-4 shrink-0" />
                    改动过多，diff 已部分截断
                  </div>
                ) : null}
                {searchFiltered.map((f) => {
                  const rel = toWorkspaceRelative(f.path, cwd);
                  const open = Boolean(expanded[f.path]);
                  return (
                    <ReviewFileSection
                      key={f.path}
                      file={f}
                      open={open}
                      focused={!!focusPath && pathMatches(focusPath, f.path)}
                      wrap={prefs.wrap}
                      loadFiles={loadFiles}
                      pooled
                      commentPath={rel}
                      reviewComments={reviewFindingsToCodeComments(
                        findings,
                        rel,
                        cwd,
                      )}
                      onComment={handleComment}
                      onToggle={() =>
                        setExpanded((prev) => ({
                          ...prev,
                          [f.path]: !prev[f.path],
                        }))
                      }
                      onOpenInTab={() => void openReviewFile(f)}
                      registerFileRef={registerFileRef}
                    />
                  );
                })}
              </div>
            </PanelDiffPool>
          )}
        </div>
        {showTree ? (
          <ChangedFilesTree
            files={searchFiltered}
            query={query}
            selectedPath={selectedPath}
            onSelectFile={selectFile}
          />
        ) : null}
      </div>
    </div>
  );
};

export default ChangesPanel;
