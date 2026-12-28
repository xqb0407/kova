"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FC,
} from "react";
import { useAuiState } from "@assistant-ui/react";
import {
  ChevronDownIcon,
  CopyIcon,
  EyeIcon,
  FolderOpenIcon,
  GitCompareArrowsIcon,
  Loader2Icon,
  SquareArrowOutUpRightIcon,
  TriangleAlertIcon,
  Undo2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { OpenWithMenuItems } from "@/components/files/open-with/open-with";
import { toast } from "@/components/ui/toast";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import { FOLD_ANIMATION_MS, FOLD_EASE } from "@/lib/motion/fold";
import {
  gitCheckpointRestore,
  gitErrorCode,
  gitCheckpointDiff,
  type GitDiffFile,
  type GitDiffResult,
} from "@/lib/git/git";
import { refreshGitStatus } from "@/lib/git/git-status";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import { useThreadAppMode } from "@/lib/pi/pi-session-app-mode";
import {
  packTurnSlot,
  parseTurnSlot,
  turnAnchorUserId,
} from "@/lib/panels/message-turns";
import { focusPanelTab, openOrFocusFileTab } from "@/lib/panels/panel-tabs";
import {
  checkpointEntryKey,
  clearRunCheckpoint,
  useRunCheckpoints,
  type CheckpointEntry,
} from "@/lib/pi/pi-checkpoints";
import {
  fetchTurnEdits,
  isPrimaryTurnEdit,
  turnEditKey,
  turnEditUndoError,
  undoTurnEdit,
  type TurnEdit,
  type TurnEditMap,
} from "@/lib/pi/pi-edits";
import { DiffStats } from "@/components/agent-thread/agent-panel/section-shell";
import { splitPath, StatusLetter } from "@/components/agent-thread/agent-panel/git-files";
import { FileTypeIcon } from "@/components/agent-thread/agent-panel/file-type-icon";
import { cn } from "@/lib/utils";

/** checkpoint 行状态 → git 字母徽标的可读说明（字母本身与 git 视图同口径） */
const FILE_STATUS_TITLE: Record<string, string> = {
  A: "新增",
  U: "未跟踪",
  "?": "未跟踪",
  M: "修改",
  D: "删除",
  R: "重命名",
  C: "复制",
};
const fileStatusTitle = (status: string): string =>
  FILE_STATUS_TITLE[status] ?? status;
/** sidecar 所有权层的状态只有 added/modified，映射成 git 习惯的 A/M。
 *  用全量 Record 固化：未来新增状态会先触发类型错误，而不是静默落成 M。 */
const EDIT_STATUS_LETTER: Record<TurnEdit["status"], string> = {
  added: "A",
  modified: "M",
};
const editStatusLetter = (status: TurnEdit["status"]): string =>
  EDIT_STATUS_LETTER[status];

/**
 * 检查点卡（git 集成 M2）：和产物卡一样按轮渲染——每轮改了文件就在该轮
 * assistant 消息体内钉一张（挂载点见 assistant-message.tsx，产物卡之后、
 * 操作栏之上），历史轮次的卡各归各轮、互不覆盖。汇总"本回合改动了多少"，
 * 可展开逐文件列表
 * （+N -N / 审查 / 打开），只有 撤销 一个出口——改动默认就是保留的，
 * 卡片是"反悔入口"而非决策门。
 * 撤销是破坏性操作：两步式（先转成确认态再执行），且 Rust 侧对
 * "运行结束时刻"存档的 patch 做 --check 前置，用户事后手改过相关
 * 文件时以 apply-conflict 中止，绝不部分覆盖。
 */

/** 展开/收起动画：与轮次折叠（turn-summary）/reasoning/工具组同一套——
 *  globals.css 的 collapsible-down/up 高度关键帧 + 同款缓动，chevron 与
 *  内层 fade/slide/blur 同拍，动画期间钉住滚动位置 */
/** 加载本卡片的逐文件 diff。
 *  - v2（afterHash 存在）：读取 base → after 两端静态快照，旧卡不会随之后
 *    同工作区其它会话的改动而变化；
 *  - v2 但 after 快照缺失（degraded）：隐藏明细，避免把活工作区当结算刻；
 *  - v1 旧条目：隐藏明细（无法按会话归属），不再走 legacy 全仓 diff；
 *  - 空作用域：直接空列表，不调 git。 */
function loadCheckpointDiff(cp: CheckpointEntry): Promise<GitDiffResult | null> {
  if (!cp.hash) return Promise.resolve(null);
  if (cp.version !== 2 || !cp.afterHash || cp.degraded) {
    return Promise.resolve(null);
  }
  const paths = cardScopePaths(cp);
  // v2 必须带归属/工作区清单；两者都缺是脏数据，不能退回全仓 diff
  if (!paths) return Promise.resolve(null);
  if (paths.length === 0) {
    return Promise.resolve({ files: [], truncated: false });
  }
  return gitCheckpointDiff(cp.cwd, cp.hash, {
    paths,
    toHash: cp.afterHash,
  }).catch(() => null);
}

/** 本卡在 base→after 快照上可见的文件作用域：非 shared 用全量快照清单
 *  （含 bash/脚本新建文件），shared 收敛到本会话 write/edit 证据。 */
function cardScopePaths(cp: CheckpointEntry): string[] | undefined {
  if (cp.shared) return cp.paths ?? [];
  return cp.diffPaths && cp.diffPaths.length > 0 ? cp.diffPaths : cp.paths;
}

/** 逐文件「打开」分段按钮：主按钮直接在右侧面板打开；下箭头单独弹出菜单
 *  （打开方式子菜单 + 复制相对路径）。形态与顶栏终端动作、打开方式按钮同构
 *  （ButtonGroup + outline 按钮）。 */
const CheckpointOpenMenu: FC<{
  cwd: string;
  rel: string;
  onOpenPanel: () => void;
}> = ({ cwd, rel, onOpenPanel }) => {
  const copyRelativePath = async () => {
    try {
      await navigator.clipboard.writeText(rel);
      toast.add({ title: "已复制相对路径", type: "success" });
    } catch {
      toast.add({ title: "复制失败", type: "warning" });
    }
  };
  return (
    <ButtonGroup orientation="horizontal" className="h-7 shrink-0">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="border-border/60 bg-background hover:bg-muted/60 h-7 gap-1.5 border px-3 text-ui"
        onClick={onOpenPanel}
        title="在面板中打开"
      >
        <SquareArrowOutUpRightIcon className="size-4" />
        打开
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              className="border-border/60 bg-background hover:bg-muted/60 h-7 w-7 px-0 text-ui"
              aria-label="更多打开方式"
              title="更多打开方式"
            />
          }
        >
          <ChevronDownIcon className="text-muted-foreground size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={4} className="w-72">
          {/* 二级菜单：打开方式（文件管理器 + 已安装编辑器），避免一级菜单
              被编辑器列表撑成一长条 */}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <FolderOpenIcon className="size-4" />
              打开方式
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-72">
              <OpenWithMenuItems
                target={{ cwd, path: rel, pathKind: "file" }}
                variant="dropdown"
              />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => void copyRelativePath()}>
            <CopyIcon className="size-4" />
            复制相对路径
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
};

/** 展开区的逐文件行：状态徽标 + 路径 + 行数统计 + 审查/打开（+ 单文件回滚） */
const CheckpointFileRow: FC<{
  cwd: string;
  checkpoint: string;
  /** 结算刻定格的归属清单：审查视图同样只显示本轮自己的文件 */
  checkpointPaths?: string[];
  /** v2：审查标签读取 base → after 的目标端 */
  checkpointToHash?: string;
  file: GitDiffFile;
  /** 条目所有权层该文件本轮记录（无 = 侧车没这条/非结构化编辑来源） */
  edit?: TurnEdit;
  /** 是否提供单文件回滚（sidecar 编辑记录或检查点快照两条通道任一可用） */
  canUndo?: boolean;
  /** 回滚按钮的说明文案（两条通道的语义不同） */
  undoTitle?: string;
  /** 该文件回滚请求在飞 */
  undoing?: boolean;
  onUndo?: (rel: string) => void;
}> = ({
  cwd,
  checkpoint,
  checkpointPaths,
  checkpointToHash,
  file,
  edit,
  canUndo = false,
  undoTitle,
  undoing,
  onUndo,
}) => {
  const { dir, base } = splitPath(file.path);
  const review = () => {
    // 定向打开审查标签：diff = 本回合改动 vs 运行前快照；focus 让右侧面板
    // 直接定位到本文件（审查 → 右侧 panel 看这个文件的改动）。
    // 走 focusPanelTab 复用同一个 review 标签，连点多个文件不堆一排审查页。
    focusPanelTab("review", {
      cwd,
      checkpoint,
      ...(checkpointPaths ? { checkpointPaths } : {}),
      ...(checkpointToHash ? { checkpointToHash } : {}),
      focus: file.path,
    });
    window.dispatchEvent(new Event("agent-panel:open"));
  };
  const openInPanel = () => {
    // 右侧「文件」标签磁盘实时模式打开（与文件树点击同构）：按 (cwd, path)
    // 复用已有标签、没有才新开——不能按类型复用第一个，否则点另一个文件会
    // 把正在看的文件标签顶掉
    openOrFocusFileTab(cwd, file.path, base);
    window.dispatchEvent(new Event("agent-panel:open"));
  };
  return (
    <div className="group/row hover:bg-muted/60 flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors">
      <span className="inline-grid w-4 shrink-0 place-items-center">
        <StatusLetter
          status={file.status}
          title={fileStatusTitle(file.status)}
        />
      </span>
      <FileTypeIcon path={file.path} />
      <span
        className="text-foreground/90 min-w-0 shrink truncate text-sm font-medium"
        title={file.path}
      >
        {base}
      </span>
      <span className="text-muted-foreground min-w-0 flex-1 truncate">
        {dir}
      </span>
      {file.binary ? (
        <span className="text-muted-foreground shrink-0 text-xs">
          二进制
        </span>
      ) : (
        <DiffStats
          added={file.added}
          removed={file.removed}
          className="text-ui"
        />
      )}
      <span className="ml-1 flex shrink-0 items-center gap-1">
        {canUndo && onUndo ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="border-border/60 bg-background hover:bg-muted/60 h-7 gap-1.5 rounded-lg border px-3 text-ui"
            disabled={undoing}
            onClick={() => onUndo(file.path)}
            title={
              undoTitle ??
              (edit?.exact
                ? "仅回滚此文件到本轮开始前的状态，其余改动保留"
                : "回滚此文件到本轮开始前；该文件还含非 agent 改动时会一并退回")
            }
          >
            {undoing ? (
              <Loader2Icon className="size-4 animate-spin" />
            ) : (
              <Undo2Icon className="size-4" />
            )}
            回滚
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="border-border/60 bg-background hover:bg-muted/60 h-7 gap-1.5 rounded-lg border px-3 text-ui"
          onClick={review}
        >
          <EyeIcon className="size-4" />
          审查
        </Button>
        <CheckpointOpenMenu
          cwd={cwd}
          rel={file.path}
          onOpenPanel={openInPanel}
        />
      </span>
    </div>
  );
};

/**
 * 项目附加根的逐文件行：影子仓库整轮 diff 只覆盖会话 cwd，附加根的文件
 * 来自条目所有权层（root + rel），因此这里只提供「打开」与「回滚」，
 * 不提供依赖影子仓库的「审查」。
 */
const ExternalCheckpointRow: FC<{
  edit: TurnEdit;
  undoing?: boolean;
  onUndo: (root: string, rel: string) => void;
  /** 降级卡（无结算刻快照）主根文件：允许审查「运行前快照 → 当前工作区」 */
  onReview?: () => void;
  /** 是否显示根目录徽标：主目录行（detachedPrimaryEdits）已有分组标题，
   *  不再把 cwd 的 basename 贴出来（无项目任务会话会露出一串 session UUID） */
  showRootLabel?: boolean;
}> = ({ edit, undoing, onUndo, onReview, showRootLabel = true }) => {
  const { dir, base } = splitPath(edit.rel);
  const status = editStatusLetter(edit.status);
  const rootLabel =
    edit.root.split(/[\\/]/).filter(Boolean).at(-1) ?? edit.root;
  const openFile = () => {
    // 按 (cwd, rel) 复用/新开文件标签：附加根文件也要能在面板里持续打开
    openOrFocusFileTab(edit.root, edit.rel, base);
    window.dispatchEvent(new Event("agent-panel:open"));
  };
  return (
    <div className="group/row hover:bg-muted/60 flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors">
      <span className="inline-grid w-4 shrink-0 place-items-center">
        <StatusLetter status={status} title={fileStatusTitle(status)} />
      </span>
      <FileTypeIcon path={edit.rel} />
      <span
        className="text-foreground/90 min-w-0 shrink truncate text-sm font-medium"
        title={edit.rel}
      >
        {base}
      </span>
      <span className="text-muted-foreground min-w-0 flex-1 truncate">
        {showRootLabel ? (
          <span className="bg-muted mr-1 rounded px-1 text-2xs leading-4">
            {rootLabel}
          </span>
        ) : null}
        {dir}
      </span>
      {edit.additions >= 0 ? (
        <DiffStats
          added={edit.additions}
          removed={edit.deletions}
          className="text-ui"
        />
      ) : null}
      <span className="ml-1 flex shrink-0 items-center gap-1">
        {onReview ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="border-border/60 bg-background hover:bg-muted/60 h-7 gap-1.5 rounded-lg border px-3 text-ui"
            onClick={onReview}
            title="无结算刻快照：审查将对比运行前快照与当前工作区（可能包含后续改动）"
          >
            <EyeIcon className="size-4" />
            审查
          </Button>
        ) : null}
        {edit.undoable ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="border-border/60 bg-background hover:bg-muted/60 h-7 gap-1.5 rounded-lg border px-3 text-ui"
            disabled={undoing}
            onClick={() => onUndo(edit.root, edit.rel)}
            title={
              edit.exact
                ? "仅回滚此文件到本轮开始前的状态，其余改动保留"
                : "本轮该文件还含非 agent 改动；回滚将一并退回"
            }
          >
            {undoing ? (
              <Loader2Icon className="size-4 animate-spin" />
            ) : (
              <Undo2Icon className="size-4" />
            )}
            回滚
          </Button>
        ) : null}
        <CheckpointOpenMenu
          cwd={edit.root}
          rel={edit.rel}
          onOpenPanel={openFile}
        />
      </span>
    </div>
  );
};

/** 单张检查点卡：一条结算条目对应一轮，产物卡同款外观 */
const CheckpointCardEntry: FC<{ entry: CheckpointEntry; threadId: string }> = ({
  entry: cp,
  threadId,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [files, setFiles] = useState<GitDiffFile[] | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 整轮撤销后仍有附加根改动：卡片保留，提示逐文件回滚 */
  const [revertNote, setRevertNote] = useState<string | null>(null);
  /** 条目所有权层（sidecar checkpoint store）：rel → 本轮编辑资格；
   *  老条目无 turnId / sidecar 不可达时为空 Map——行不挂回滚钮，卡片照常 */
  const [edits, setEdits] = useState<TurnEditMap>(new Map());
  const [undoingRel, setUndoingRel] = useState<string | null>(null);
  /** 卡片可见/审查的归属文件清单（非 shared = 全量快照清单，shared = 本会话证据） */
  const scopePaths = useMemo(() => cardScopePaths(cp), [cp]);
  /** v2 才有的不可变快照：base → after；v1 旧条目/after 缺失一律 fail closed */
  const canReview =
    cp.version === 2 &&
    !!cp.hash &&
    !!cp.afterHash &&
    !cp.degraded &&
    scopePaths !== undefined &&
    scopePaths.length > 0;
  /** 降级卡（after 快照缺失/读取失败）仍可用运行前快照对比当前工作区审查；
   *  明确标注「可能包含后续改动」，只做只读审查，不提供整轮撤销。 */
  const canReviewDegraded =
    cp.version === 2 &&
    !!cp.hash &&
    scopePaths !== undefined &&
    scopePaths.length > 0 &&
    !canReview;
  /** 含 bash/脚本/非结构化来源改动（unattributedPaths 非空）或并发会话时禁用整轮撤销：
   *  restore 回放的是整仓 base→after patch，会把 bash 改动一并退回；
   *  逐文件回滚（sidecar 精确记录或带 --check 的快照 patch）不受影响。 */
  const canRevertAll =
    canReview &&
    cp.turnId != null &&
    cp.diffPaths !== undefined &&
    !cp.shared &&
    (cp.unattributedPaths?.length ?? 0) === 0;

  /** 主根记录按 rel 索引（影子仓库 diff 行用 rel 匹配） */
  const primaryEdits = useMemo(() => {
    const map = new Map<string, TurnEdit>();
    for (const edit of edits.values()) {
      if (isPrimaryTurnEdit(edit, cp.cwd)) map.set(edit.rel, edit);
    }
    return map;
  }, [edits, cp.cwd]);

  /** 本会话已成功回滚的主根文件 rel 集合（快照 diff 是 base→after 静态快照，
   *  磁盘回滚后重拉 diff 依然包含该文件——必须用本地已回滚集把它从展示中剔除，
   *  否则用户点完回滚行还留在原地、再点第二次才报 apply-conflict）。 */
  const [revertedPaths, setRevertedPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  /** 快照行是否已就绪（null = 未加载或无快照卡 hash=""）：无快照卡的 files 字段
   *  不能用空数组覆盖 cp.files，否则只改附加根的非 git 目录卡头部会掉成 0。 */
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  const remainingFiles = useMemo(
    () => (files ?? []).filter((f) => !revertedPaths.has(f.path)),
    [files, revertedPaths],
  );

  /** 影子仓库 diff 覆盖不到的主根文件（gitignored / 主目录不是 git 仓库）：
   *  逐文件检查点仍有效，单独列出以便回滚。 */
  const detachedPrimaryEdits = useMemo(() => {
    const shadowPaths = new Set(remainingFiles.map((f) => f.path));
    const out: TurnEdit[] = [];
    for (const edit of primaryEdits.values()) {
      if (revertedPaths.has(edit.rel)) continue;
      if (!shadowPaths.has(edit.rel)) out.push(edit);
    }
    return out.sort((a, b) => a.rel.localeCompare(b.rel));
  }, [primaryEdits, remainingFiles, revertedPaths]);

  /** 附加根的逐文件记录（主根行仍与影子仓库 diff 按 rel 合并） */
  const externalEdits = useMemo(() => {
    const out: TurnEdit[] = [];
    const seen = new Set<string>();
    for (const edit of edits.values()) {
      if (isPrimaryTurnEdit(edit, cp.cwd)) continue;
      const key = turnEditKey(edit.root, edit.rel);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(edit);
    }
    return out.sort(
      (a, b) => a.root.localeCompare(b.root) || a.rel.localeCompare(b.rel),
    );
  }, [edits, cp.cwd]);

  // 逐文件统计按需加载：折叠态只展示聚合数字，不额外 invoke
  const loadAll = useCallback(
    async (force = false) => {
      if ((files || filesLoading) && !force) return;
      setFilesLoading(true);
      try {
        // hash 为空（主目录不是 git 仓库）时不去调影子仓库；附加根记录照常拉，
        // 不能因为整轮 diff 失败把逐文件回滚入口一起吞掉。
        const [diff, ed] = await Promise.all([
          loadCheckpointDiff(cp),
          fetchTurnEdits(threadId, cp.cwd, cp.turnId, cp.turnIds),
        ]);
        setFiles(diff?.files ?? []);
        setSnapshotLoaded(diff !== null);
        setEdits(ed);
      } catch {
        setFiles([]);
        setSnapshotLoaded(false);
        setEdits(new Map());
      } finally {
        setFilesLoading(false);
      }
    },
    [cp, files, filesLoading, threadId],
  );

  useEffect(() => {
    if (expanded) void loadAll();
  }, [expanded, loadAll]);

  /** 单文件回滚：优先走 sidecar 编辑记录（精确到该轮首次编辑前，且挡运行后
   *  手改）；没有记录（bash/脚本等非结构化来源）时退化为检查点快照的单文件
   *  恢复（git apply -R --check 冲突保护）。成功后更新本地已回滚集与所有权清单，
   *  行立即消失；本轮所有可回滚改动都清零时收掉整张卡。 */
  const undoFile = useCallback(
    async (rel: string, root?: string) => {
      if (undoingRel) return;
      const turnId = cp.turnId ?? null;
      // 主根行按 rel 匹配；附加根行必须按 (root, rel) 查，否则 rel 撞名时会
      // 读到主根记录（回滚按钮点了没反应，甚至回滚错文件）。
      const edit = root
        ? edits.get(turnEditKey(root, rel))
        : primaryEdits.get(rel);
      const viaEdit = turnId !== null && edit?.undoable === true;
      const viaSnapshot = !root && canReview && !cp.shared && !edit;
      if (!viaEdit && !viaSnapshot) return;
      const key = turnEditKey(root, rel);
      setUndoingRel(key);
      setError(null);
      let partialRevert = false;
      if (viaEdit && turnId) {
        const res = await undoTurnEdit(
          threadId,
          cp.cwd,
          turnId,
          rel,
          root,
          cp.turnIds,
        );
        if (!res.ok) {
          setUndoingRel(null);
          // 多段回滚中靠后段已退、更早段被拒：磁盘已部分回退，重拉所有权清单同步按钮态
          if (res.partial) {
            partialRevert = true;
            setError(
              `部分改动已回滚，但更早的修改未能回退：${turnEditUndoError(res.error)}`,
            );
          } else {
            setError(turnEditUndoError(res.error));
            return;
          }
        }
      } else {
        try {
          await gitCheckpointRestore(cp.cwd, cp.hash, [rel], cp.afterHash);
        } catch (err) {
          setUndoingRel(null);
          const code = gitErrorCode(err);
          setError(
            code === "apply-conflict"
              ? "该文件在运行结束后又被手动改过，为避免误伤已中止回滚。请在审查标签中手动处理。"
              : `回滚失败：${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
      }
      setUndoingRel(null);
      // 主根有 git 状态面板；附加根不在影子仓库里，不需要刷
      if (!root || root === cp.cwd) refreshGitStatus(cp.cwd);
      const [diff, ed] = await Promise.all([
        loadCheckpointDiff(cp),
        fetchTurnEdits(threadId, cp.cwd, cp.turnId, cp.turnIds),
      ]);
      setEdits(ed);
      if (partialRevert) {
        // 部分回退：磁盘现值不等于完整 before，保留该行供查看/审查（重拉的 ed 已更新 undoable）
        if (diff) setFiles(diff.files);
        return;
      }
      // 完整回滚：快照行是静态 base→after，本地标记剔除
      const nextReverted = new Set(revertedPaths);
      if (!root) nextReverted.add(rel);
      setRevertedPaths(nextReverted);
      const baseFiles = diff?.files ?? files ?? [];
      const nextRemaining = baseFiles.filter(
        (f) => !nextReverted.has(f.path),
      );
      // 判断剩余可回滚内容：未进快照的主根记录（gitignored 等）+ 附加根可回滚记录
      const remainingPrimary = [...ed.values()].filter(
        (e) =>
          isPrimaryTurnEdit(e, cp.cwd) &&
          !nextReverted.has(e.rel) &&
          !nextRemaining.some((f) => f.path === e.rel),
      );
      const remainingExternal = [...ed.values()].filter(
        (e) => !isPrimaryTurnEdit(e, cp.cwd) && e.undoable,
      );
      if (
        nextRemaining.length === 0 &&
        remainingPrimary.length === 0 &&
        remainingExternal.length === 0
      ) {
        clearRunCheckpoint(threadId, cp.hash, cp.afterHash);
      }
    },
    [cp, edits, primaryEdits, revertedPaths, threadId, undoingRel, canReview, files],
  );

  // 折叠滚动由共享 Collapsible 统一登记给协调器，组件自己只管动画与节流
  const panelRef = useRef<HTMLDivElement>(null);
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  const toggleExpanded = () => {
    if (!allowToggle()) return;
    setExpanded((v) => !v);
  };
  const prevExpanded = useRef(expanded);
  useLayoutEffect(() => {
    if (prevExpanded.current === expanded) return;
    prevExpanded.current = expanded;
    // 程序化展开（如 diff 到达后自动铺开）也占住节流窗口
    allowToggle.mark();
  }, [expanded, allowToggle]);

  const revert = async () => {
    // v2 才有无歧义的结算刻 patch；v1/降级/共享/含未归属文件一律不提供整轮撤销
    // （按钮已隐藏，这里再挡一次程序化/键盘路径）。逐文件回滚仍可走条目层。
    if (!canRevertAll || busy) return;
    setBusy(true);
    setError(null);
    setRevertNote(null);
    // 撤销前预检：整轮 patch 是 base→after，某个证据文件若在本轮结束后又被
    // 别的会话/手动改过，patch 的预期状态可能仍匹配（外部改动已被拍进 after），
    // `apply -R --check` 分不清作者。用 ownership 的 undoable（当前内容 ===
    // 该轮 after）逐文件兜底；任一不符就整轮拒绝，不做部分回滚。
    const [diffSnapshot, allEdits] = await Promise.all([
      loadCheckpointDiff(cp),
      fetchTurnEdits(threadId, cp.cwd, cp.turnId, cp.turnIds),
    ]);
    const primary = new Map<string, TurnEdit>();
    for (const edit of allEdits.values()) {
      if (isPrimaryTurnEdit(edit, cp.cwd)) primary.set(edit.rel, edit);
    }
    // 按快照 diff 当前端路径核对（不把改名前的 oldPath 当缺失归属）
    const checkPaths = diffSnapshot
      ? diffSnapshot.files.map((f) => f.path)
      : (scopePaths ?? []);
    const unsafe = checkPaths.filter(
      (rel) => !primary.get(rel)?.undoable,
    );
    if (unsafe.length > 0) {
      setBusy(false);
      setConfirming(false);
      setError(
        `以下文件缺少本轮归属记录或在本轮结束后被改动过，已拒绝整轮撤销：${unsafe.join("、")}。可逐文件回滚或审查。`,
      );
      return;
    }
    try {
      await gitCheckpointRestore(cp.cwd, cp.hash, undefined, cp.afterHash);
      refreshGitStatus(cp.cwd);
      // 整轮撤销只覆盖会话 cwd 的影子仓库；影子仓库没收录的文件（gitignored、
      // 主目录非 git、项目附加根）改动仍在时必须保留卡片，否则会连同逐文件
      // 回滚入口一起消失。sidecar 的编辑记录不会随 restore 删除，所以不能只看
      // 条数：undoable = 磁盘现值仍等于该轮 after（未被 restore 覆盖）。
      const allRemaining = await fetchTurnEdits(
        threadId,
        cp.cwd,
        cp.turnId,
        cp.turnIds,
      );
      const remaining = new Map(
        [...allRemaining].filter(([, edit]) => edit.undoable),
      );
      if (remaining.size > 0) {
        setFiles([]);
        setEdits(remaining);
        setExpanded(true);
        setRevertNote(
          "整轮撤销只覆盖工作区仓库；未进入整轮快照的文件（gitignored / 附加根）改动仍在，请在下方逐文件回滚。",
        );
        setConfirming(false);
        return;
      }
      clearRunCheckpoint(threadId, cp.hash, cp.afterHash);
      // 撤销成功即消失；状态/审查视图经 git-changed 事件与这里的显式刷新收敛
    } catch (err) {
      const code = gitErrorCode(err);
      setError(
        code === "apply-conflict"
          ? "运行结束后相关文件又被手动改过，为避免误伤已中止撤销。请在审查标签中手动处理。"
          : `撤销失败：${err instanceof Error ? err.message : String(err)}`,
      );
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  /** 整轮审查：折叠态也能直接跳到右侧 review 标签看本回合全部改动
   *  （与逐文件「审查」同一条路，只是不带 focus——显式清空 focus，否则复用
   *  标签会保留上一次逐文件审查的定位，滚动/高亮停在旧文件上） */
  const reviewTurn = () => {
    focusPanelTab("review", {
      cwd: cp.cwd,
      checkpoint: cp.hash,
      ...(cp.afterHash && !cp.degraded
        ? { checkpointToHash: cp.afterHash }
        : {}),
      focus: undefined,
      ...(scopePaths ? { checkpointPaths: scopePaths } : {}),
    });
    window.dispatchEvent(new Event("agent-panel:open"));
  };

  /** 降级卡逐文件审查：运行前快照 → 当前工作区（无 after 快照） */
  const reviewFile = (rel: string) => {
    if (!cp.hash) return;
    focusPanelTab("review", {
      cwd: cp.cwd,
      checkpoint: cp.hash,
      focus: rel,
      checkpointPaths: [rel],
      ...(cp.afterHash && !cp.degraded
        ? { checkpointToHash: cp.afterHash }
        : {}),
    });
    window.dispatchEvent(new Event("agent-panel:open"));
  };

  /** v1 旧条目：没有可归因清单与 after 快照，只能保留头部统计 */
  const legacy = cp.version !== 2;
  /** 旧记录没有逐文件明细可展开：不渲染折叠开关与空的展开面板 */
  const expandable = !legacy;
  /** v2 但 after 快照创建失败：读侧隐藏影子明细，避免把活工作区当结算刻；
   *  hash 为空（非 git 主目录）不算降级——附加根/所有权层文件仍要展示。 */
  const degraded = cp.version === 2 && cp.degraded === true;
  /** 展开列表渲染本卡归属作用域内的剩余快照文件（非 shared 即工作区快照全量改动，
   *  含 bash/脚本新建文件；shared 只含本会话证据文件；剔除本地已回滚行）。 */
  const ownedFiles = useMemo(() => {
    if (cp.shared) {
      const scopeSet = new Set(scopePaths ?? []);
      return remainingFiles.filter((file) => scopeSet.has(file.path));
    }
    return remainingFiles;
  }, [cp.shared, remainingFiles, scopePaths]);

  /** 头部计数：快照 diff 加载后用剩余行数（实时反映单文件回滚）；未加载时回落条目统计。
   *  兼容旧持久化条目：旧版把 bash/脚本改动排除在 files 之外（files=0 但 diffPaths 非空），
   *  这类条目展开时走 remainingFiles.length，未展开时按 scopePaths 计数，不再误写「未进入快照」。 */
  const ownedPathCount = scopePaths?.length ?? 0;
  const remainingScopeCount = (scopePaths ?? []).filter(
    (p) => !revertedPaths.has(p),
  ).length;
  /** 当前展开列表里可见的总文件行数（快照剩余行 + 未进快照的主根/附加根记录） */
  const totalVisibleRows =
    ownedFiles.length + detachedPrimaryEdits.length + externalEdits.length;
  const displayFileCount = snapshotLoaded
    ? totalVisibleRows
    : cp.files > 0
      ? cp.files
      : !cp.shared
        ? Math.max(ownedPathCount, totalVisibleRows)
        : totalVisibleRows;
  const headerLabel = (() => {
    if (snapshotLoaded && totalVisibleRows === 0) {
      return revertedPaths.size > 0 ? "本轮快照改动已回滚" : "本轮无会话编辑";
    }
    if (displayFileCount > 0) return `${displayFileCount} 个文件已更改`;
    const offSnapshot = Math.max(
      detachedPrimaryEdits.length + externalEdits.length,
      remainingScopeCount,
    );
    if (offSnapshot > 0) return `${offSnapshot} 个文件编辑未进入快照`;
    return revertedPaths.size > 0 ? "本轮快照改动已回滚" : "本轮无会话编辑";
  })();

  /** 所有权层里影子仓库覆盖不到的记录：降级卡（after 快照失败/缺失）虽然
   *  拿不到整轮 diff，但这些记录仍可逐文件回滚，不能跟着降级提示一起藏掉。
   *  `afterContent` 控制顶部是否加分隔线（上方有 diff 行/降级说明时）。 */
  const renderOwnershipSections = (
    afterContent: boolean,
    allowPrimaryReview = false,
  ) => (
    <>
      {detachedPrimaryEdits.length > 0 ? (
        <div
          className={cn(
            "flex flex-col gap-0.5",
            afterContent && "border-border/60 mt-1 border-t pt-1.5",
          )}
        >
          {/* 没有影子快照（工作目录不是 git 仓库）与「有快照但被 gitignore/影子
              规则排除」是两回事，文案分开说 */}
          <div className="text-muted-foreground px-2 text-xs">
            {cp.hash
              ? "主目录（未进入整轮快照，可逐文件回滚）"
              : "工作目录不是 Git 仓库（无整轮快照，可逐文件回滚）"}
          </div>
          {detachedPrimaryEdits.map((edit) => (
            <ExternalCheckpointRow
              key={edit.rel}
              edit={edit}
              undoing={undoingRel === edit.rel}
              showRootLabel={false}
              onReview={
                allowPrimaryReview && cp.hash
                  ? () => reviewFile(edit.rel)
                  : undefined
              }
              onUndo={(_root, rel) => void undoFile(rel)}
            />
          ))}
        </div>
      ) : null}
      {externalEdits.length > 0 ? (
        <div
          className={cn(
            "flex flex-col gap-0.5",
            (afterContent || detachedPrimaryEdits.length > 0) &&
              "border-border/60 mt-1 border-t pt-1.5",
          )}
        >
          <div className="text-muted-foreground px-2 text-xs">
            项目附加根（整轮撤销不覆盖，可逐文件回滚）
          </div>
          {externalEdits.map((edit) => {
            const key = turnEditKey(edit.root, edit.rel);
            return (
              <ExternalCheckpointRow
                key={key}
                edit={edit}
                undoing={undoingRel === key}
                onUndo={(root, rel) => void undoFile(rel, root)}
              />
            );
          })}
        </div>
      ) : null}
    </>
  );

  return (
    <div
      data-slot="aui_message-checkpoint"
      className={cn("animate-in fade-in-0 duration-200")}
    >
      <div className="bg-card border-border/60 rounded-xl border text-ui">
        {/* 可展开记录的整行头部即折叠开关：hover 底色铺满整行（含撤销按钮一侧），
            按压时底色加深；右侧操作区 stopPropagation 不触发开合。
            旧记录（legacy）没有逐文件明细，只做普通头部，不显示折叠控件 */}
        <div
          role={expandable ? "button" : undefined}
          tabIndex={expandable ? 0 : undefined}
          aria-expanded={expandable ? expanded : undefined}
          className={cn(
            // 通栏底色块不做按压缩放：缩放会让行宽缩 1%，两侧露出卡片底色成缝，
            // 按压反馈只走底色加深。
            // min-h 钉住「有操作按钮时」的高度：右侧只有审查/撤销时才到 h-7，
            // 无按钮的卡片头部不能随之矮一截（p-2 ×2 + h-7 = 2.75rem）。
            "flex min-h-[2.75rem] items-center gap-x-2.5 p-2",
            expandable &&
              "hover:bg-muted/60 active:bg-muted/80 cursor-pointer transition-colors focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none",
            // 展开时底色块下沿改直角，与逐文件面板连成一片；收起时四角全圆
            expanded ? "rounded-t-xl rounded-b-none" : "rounded-xl",
          )}
          onClick={expandable ? toggleExpanded : undefined}
          // 悬浮即预取逐文件明细：首次展开时数据多半已就位，面板不再按
          // 「读取文件变更…」占位行量高度、加载完成后中途换内容顶出跳变
          onMouseEnter={expandable ? () => void loadAll() : undefined}
          onKeyDown={
            expandable
              ? (e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    toggleExpanded();
                  }
                }
              : undefined
          }
        >
          {expandable ? (
            <ChevronDownIcon
              className={cn(
                "text-muted-foreground size-4 shrink-0 transition-transform",
                FOLD_EASE,
                expanded && "rotate-180",
              )}
              style={{ transitionDuration: `${FOLD_ANIMATION_MS}ms` }}
            />
          ) : null}
          <GitCompareArrowsIcon className="text-muted-foreground size-4 shrink-0" />
          <span className="text-foreground/90 shrink-0 text-sm font-medium">
            {headerLabel}
          </span>
          {!snapshotLoaded && cp.files > 0 ? (
            <DiffStats
              added={cp.added}
              removed={cp.removed}
              className="text-sm"
            />
          ) : snapshotLoaded && ownedFiles.length > 0 ? (
            <DiffStats
              added={ownedFiles.reduce((sum, f) => sum + (f.binary ? 0 : f.added), 0)}
              removed={ownedFiles.reduce((sum, f) => sum + (f.binary ? 0 : f.removed), 0)}
              className="text-sm"
            />
          ) : null}
          {cp.shared ? (
            <span
              className="text-muted-foreground shrink-0 text-2xs"
              title="同一工作区有另一个会话在同时运行：整仓 diff 无法区分归属，这里只显示本会话编辑过的文件；整轮撤销已禁用，可用逐文件回滚。"
            >
              并发会话
            </span>
          ) : null}

          <span
            className="ml-auto flex shrink-0 cursor-default items-center gap-1.5 pr-1"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {/* 整轮审查：不等展开，直接跳右侧 review 标签看本回合改动 */}
            {canReview || canReviewDegraded ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2 text-ui"
                onClick={reviewTurn}
                title={
                  canReview
                    ? undefined
                    : "无结算刻快照：审查将对比运行前快照与当前工作区（可能包含后续改动）"
                }
              >
                <EyeIcon className="size-3.5" />
                审查
              </Button>
            ) : null}
            {canRevertAll ? (
              confirming ? (
                <>
                  <span className="text-muted-foreground">撤销本轮改动？</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className="h-7 px-2 text-ui"
                    disabled={busy}
                    onClick={revert}
                  >
                    {busy ? (
                      <Loader2Icon className="size-3.5 animate-spin" />
                    ) : (
                      <Undo2Icon className="size-3.5" />
                    )}
                    确认撤销
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-ui"
                    disabled={busy}
                    onClick={() => setConfirming(false)}
                  >
                    取消
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 px-2 text-ui"
                  onClick={() => setConfirming(true)}
                >
                  <Undo2Icon className="size-3.5" />
                  撤销
                </Button>
              )
            ) : null}
          </span>
        </div>

        {/* 展开/收起动画：高度走 Base UI Collapsible 的 collapsible-down/up
            关键帧（轮次折叠同款），内层只做 fade——slide/blur 已去掉：slide
            让面板文字整体从下方 4px 处上浮、blur 让文字由糊变清，观感就是
            「文字被压了一下、有点抖」（2026-12-23 用户报）。收起态面板钉在
            高度 0 且不响应指针，逐文件列表照常按需加载（悬浮头部即预取）。
            旧记录没有可展开的明细，直接不渲染折叠容器。 */}
        {expandable ? (
        <Collapsible
          ref={panelRef}
          open={expanded}
          style={{
            ["--animation-duration" as string]: `${FOLD_ANIMATION_MS}ms`,
          }}
        >
          <CollapsibleContent
            className={cn(
              "group/cp-content overflow-hidden outline-none",
              FOLD_EASE,
              "motion-reduce:animate-none",
              "data-closed:animate-collapsible-up",
              "data-open:animate-collapsible-down",
              "data-closed:fill-mode-forwards",
              "data-closed:pointer-events-none",
              "[--tw-duration:var(--animation-duration)]",
            )}
          >
            <div
              className={cn(
                FOLD_EASE,
                "motion-reduce:animate-none",
                "group-data-open/cp-content:animate-in",
                "group-data-closed/cp-content:animate-out",
                "group-data-open/cp-content:fade-in-0",
                "group-data-closed/cp-content:fade-out-0",
                "group-data-open/cp-content:animation-duration-(--animation-duration)",
                "group-data-closed/cp-content:animation-duration-(--animation-duration)",
              )}
            >
              <div className="border-border/60 border-t px-1.5 py-1.5">
                {filesLoading ? (
                  <div className="text-muted-foreground flex items-center gap-1.5 px-2 py-1.5">
                    <Loader2Icon className="size-3.5 animate-spin" />
                    读取文件变更…
                  </div>
                ) : degraded ? (
                  detachedPrimaryEdits.length === 0 &&
                  externalEdits.length === 0 ? (
                    <div className="text-muted-foreground px-2 py-1.5">
                      无逐文件明细
                    </div>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      {renderOwnershipSections(false, true)}
                    </div>
                  )
                ) : ownedFiles.length === 0 &&
                  detachedPrimaryEdits.length === 0 &&
                  externalEdits.length === 0 ? (
                  <div className="text-muted-foreground px-2 py-1.5">
                    读取不到逐文件变更（快照可能已过期）
                  </div>
                ) : (
                  <div className="flex flex-col gap-0.5">
                    {ownedFiles.map((f) => {
                      const edit = primaryEdits.get(f.path);
                      // 两条回滚通道：sidecar 有该文件本轮记录且未手改（精确），
                      // 或 v2 结算刻 base→after 快照可恢复；共享/旧条目/降级
                      // 不提供快照回滚（无法归因或会退回活工作区）
                      // 快照兜底只在所有权层没有该文件记录时使用：有记录但
                      // undoable=false（无边界/被第三方改过/已回滚）时不再
                      // 提供第二次快照回滚，避免重复点击才报 apply-conflict。
                      const snapshotUndoable = canReview && !cp.shared && !edit;
                      return (
                        <CheckpointFileRow
                          key={f.path}
                          cwd={cp.cwd}
                          checkpoint={cp.hash}
                          checkpointPaths={scopePaths}
                          checkpointToHash={cp.afterHash}
                          file={f}
                          edit={edit}
                          canUndo={edit?.undoable === true || snapshotUndoable}
                          undoTitle={
                            edit?.undoable
                              ? edit.exact
                                ? "仅回滚此文件到本轮开始前的状态，其余改动保留"
                                : "回滚此文件到本轮开始前；该文件还含非 agent 改动时会一并退回"
                              : snapshotUndoable
                                ? "按结算刻快照把该文件回滚到本轮开始前（运行后的手改会触发冲突并中止）"
                                : undefined
                          }
                          undoing={undoingRel === f.path}
                          onUndo={(rel) => void undoFile(rel)}
                        />
                      );
                    })}
                    {renderOwnershipSections(ownedFiles.length > 0)}
                  </div>
                )}
                {revertNote ? (
                  <div className="text-muted-foreground flex items-start gap-1.5 border-t border-border/60 px-2 pt-1.5 text-[0.75rem] leading-relaxed">
                    <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    {revertNote}
                  </div>
                ) : null}
                {error ? (
                  <div className="text-destructive flex items-start gap-1.5 border-t border-border/60 px-2 pt-1.5 leading-relaxed">
                    <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                    {error}
                  </div>
                ) : null}
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
        ) : null}
        {/* 折叠态的撤销报错条：不进动画面板，常驻可见 */}
        {!expanded && error ? (
          <div className="text-destructive flex items-start gap-1.5 border-t border-border/60 px-3 py-1.5 leading-relaxed">
            <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
            {error}
          </div>
        ) : null}
      </div>
    </div>
  );
};

/**
 * 条目是否值得出卡：归属清单为空且快照 diff 也没统计到文件时（files=0 且
 * paths/diffPaths 皆空），卡片只剩「本轮无会话编辑」——没有可审查/可撤销的内容。
 * 非 shared 轮只要工作区快照有改动（files>0 或 diffPaths/paths 非空，含 bash/
 * 脚本新建文件）就出卡；shared 轮仅在本会话有 write/edit 证据时出卡。
 */
function hasSessionEdits(cp: CheckpointEntry): boolean {
  if (cp.files > 0 || (cp.paths?.length ?? 0) > 0) return true;
  // 兼容旧持久化条目：此前未归属改动不落 paths，但 diffPaths 记录了工作区全量改动
  if (!cp.shared && (cp.diffPaths?.length ?? 0) > 0) return true;
  return false;
}

/**
 * 消息内挂载：渲染在 assistant-message.tsx 的产物卡之后、操作栏之上——
 * 卡片属于本轮消息本体。命中判定：当前消息是本轮末条 assistant 消息，
 * 且本轮由 user 消息触发（锚点=该 user 消息下标）。挂轮末而不是「首条
 * assistant 回复」：折叠轮（Codex 风格）里轮中过程消息整体不挂载，挂首条
 * 会随过程一起被收起，撤销入口就没了。
 * 本会话工作模式为「工作」时不渲染（Git 管理整体隐藏，见顶栏模式切换器）；
 * 影子仓库快照链路不动，切回编码模式时历史卡片可恢复。
 */
export const MessageCheckpoint: FC = () => {
  // 会话键归一：mainThreadId 对新建线程是草稿 id，检查点条目按 sessionId 记账
  const threadId = useMainSessionId();
  const appMode = useThreadAppMode(threadId);
  const entries = useRunCheckpoints(threadId ?? undefined);
  // 选择器只回 "packed\u0000anchorUserId"（引用稳定）。非轮末/非 assistant 为
  // 空串；running 不在 selector 拦——running 轮是否渲染由下方「本轮是否已有
  // 检查点条目」判定。
  const anchorGate = useAuiState((s) => {
    if (s.message.role !== "assistant") return "";
    const packed = packTurnSlot(s.thread.messages, String(s.message.id));
    const slot = parseTurnSlot(packed);
    if (!slot || !slot.isTurnEnd) return "";
    return `${packed}\u0000${turnAnchorUserId(s.thread.messages, slot)}`;
  });
  const { slot, anchorUserId } = useMemo(() => {
    if (!anchorGate) return { slot: null, anchorUserId: "" };
    const sep = anchorGate.lastIndexOf("\u0000");
    // packed 不含 \u0000（id 是 pi-msg:N / flags），lastIndexOf 切分安全
    return {
      slot: parseTurnSlot(anchorGate.slice(0, sep)),
      anchorUserId: anchorGate.slice(sep + 1),
    };
  }, [anchorGate]);
  const anchorUserIndex = slot?.anchorUserIndex ?? -1;
  if (appMode !== "code") return null;
  if (!threadId || !slot || anchorUserIndex < 0) return null;
  // 锚点匹配：稳定 id（pi-msg:<seq>）优先，跨 compaction/截断等列表变化不漂移；
  // 任一侧没有 id（老条目/未落盘行）回落渲染下标
  const mine = entries.filter(
    (e) =>
      hasSessionEdits(e) &&
      (anchorUserId && e.anchorMessageId
        ? e.anchorMessageId === anchorUserId
        : e.anchorIndex === anchorUserIndex),
  );
  if (mine.length === 0) return null;
  // 轮在跑时只认稳定 id 命中（= 本轮确实结算过至少一段 run）。这样 goal
  // 续跑等下一条 assistant 成为新轮末时卡片直接跟过去，不再收卡/重现（闪现）；
  // Question 挂起、委派收敛这类从未结算的轮没有条目，仍不渲染。legacy 下标
  // 条目在 running 轮上不可信（可能漂移命中），等轮结束再显示。
  if (
    slot.turnRunning &&
    !(anchorUserId && mine.some((e) => e.anchorMessageId === anchorUserId))
  ) {
    return null;
  }
  return (
    <div className="mt-2 flex flex-col gap-2 my-3">
      {mine.map((e) => (
        <CheckpointCardEntry key={checkpointEntryKey(e)} entry={e} threadId={threadId} />
      ))}
    </div>
  );
};

/** 兜底尾：锚点未知的条目（刷新重挂后补结算等）渲染在消息列表末尾；工作模式下不渲染 */
export const CheckpointTail: FC = () => {
  // 会话键归一：mainThreadId 对新建线程是草稿 id，检查点条目按 sessionId 记账
  const threadId = useMainSessionId();
  const appMode = useThreadAppMode(threadId);
  const entries = useRunCheckpoints(threadId ?? undefined);
  // 轮次仍在跑（Question 挂起/委派收敛）时不渲染：与 MessageCheckpoint 同口径，
  // 防止运行中把兜底卡顶到流尾
  const isRunning = useAuiState((s) => s.thread.isRunning);
  if (appMode !== "code") return null;
  if (!threadId || isRunning) return null;
  const orphans = entries.filter(
    (e) => e.anchorIndex === null && hasSessionEdits(e),
  );
  if (orphans.length === 0) return null;
  return (
    <div className="mx-auto mt-2 flex w-full max-w-(--thread-max-width) flex-col gap-2 px-2">
      {orphans.map((e) => (
        <CheckpointCardEntry key={checkpointEntryKey(e)} entry={e} threadId={threadId} />
      ))}
    </div>
  );
};
