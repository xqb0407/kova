"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ChevronDownIcon,
  FolderOpenIcon,
  FolderTreeIcon,
  ListFilterIcon,
  PanelRightCloseIcon,
} from "lucide-react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  FileExplorer,
  type AddToChatResult,
  type ExplorerFileRef,
  type ExplorerTreeTarget,
  type FileExplorerActions,
} from "@/components/files/file-explorer";
import { ExplorerCreateMenu } from "@/components/files/explorer-create-menu";
import { PANEL_DIVIDER_LINE_CLASS } from "@/components/ui/resizable";
import {
  getComposerText,
  insertOrAppendDirective,
} from "@/components/agent-thread/cm-composer-input";
import {
  buildWorkspaceDirective,
  buildWorkspaceDirectiveId,
  collectWorkspaceReferenceIds,
} from "@/lib/composer/workspace-reference";
import { joinFsPath } from "@/lib/composer/library-reference";
import { useFilePreviewMenuPrefix } from "@/components/files/file-preview-menu";
import { useTreeDropImport } from "@/components/files/use-tree-drop-import";
import { fsErrorText, fsMove } from "@/lib/workspace/fs";
import { toast } from "@/components/ui/toast";
import {
  clampFileRailWidth,
  RAIL_MAX_WIDTH,
  RAIL_MIN_WIDTH,
  setFileRailChangedOnly,
  setFileRailWidth,
  toggleFileRail,
  toggleFileRailChangedOnly,
  useFileRailChangedOnly,
  useFileRailOpen,
  useFileRailWidth,
} from "@/lib/panels/file-rail";
import { previewFileTab, pinFileTab } from "@/lib/panels/panel-tabs";
import { setSelectedFileTreeRoot } from "@/lib/panels/file-tree-root";
import { fetchProjectDirs } from "@/lib/pi/pi-project-dirs";
import type { PiExternalDir } from "@/lib/pi/pi-bridge";
import { usePanelCwd } from "@/lib/workspace/use-panel-cwd";
import { useIsRemoteWorkspace } from "@/lib/workspace/remote-projects";
import { useGitChangedPaths } from "@/lib/git/changed-paths";
import { cn } from "@/lib/utils";

function pathLabel(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/**
 * 文件预览右缘的文件树栏：看代码时不再切到「文件树」标签。
 * - 展开态（默认 224px，左缘拖拽可调 160–480）：头部「文件树 + 收起」，
 *   下方整块挂 FileExplorer（右键菜单/拖拽/新建/浏览器预览等原样继承）；
 *   多根项目头部显示项目目录切换器，树根跟随当前文件 cwd。
 * - 收起态 32px 竖条：只留一枚展开按钮，右缘永远有入口
 * - 展开态与宽度存在 lib/panels/file-rail（模块级）：切文件标签不重置；
 *   树的展开/选中经 FileExplorer 的 stateKey 缓存跨重挂载保持。
 * - 远程项目暂不支持文件树：整条右栏（含收起态入口）都不渲染，文件预览
 *   本身仍走 remote_fs_* 正常显示。
 */
export const FileRail: FC<{ cwd: string; activePath: string | null }> = ({
  cwd,
  activePath,
}) => {
  const remote = useIsRemoteWorkspace(cwd);
  const sessionRootCwd = usePanelCwd();
  const sessionRemote = useIsRemoteWorkspace(sessionRootCwd);
  // 与「文件树」标签共用同一会话级根记忆
  const sessionThreadId = useAuiState((s) => s.threads.mainThreadId);
  const memoryKey = sessionThreadId ?? sessionRootCwd ?? cwd;
  const [projectRoots, setProjectRoots] = useState<PiExternalDir[] | null>(null);
  // 树的实际根：默认跟随当前文件 cwd；用户可在头部切到项目其它根
  const [treeRoot, setTreeRoot] = useState(cwd);
  /** 上一次（文件 cwd / 会话）上下文：区分「打开别的文件」和「roots 重拉」，
   *  前者跟到新文件，后者保留用户手选的根 */
  const prevRailContextRef = useRef({ cwd, memoryKey });
  const open = useFileRailOpen();
  const width = useFileRailWidth();
  const changedOnly = useFileRailChangedOnly();

  // 项目根清单取自会话主目录（多根项目 = 主目录 + 附加根）；远程不支持
  useEffect(() => {
    if (!sessionRootCwd || sessionRemote) {
      setProjectRoots(null);
      return;
    }
    let alive = true;
    void fetchProjectDirs(sessionRootCwd)
      .then((info) => {
        if (!alive) return;
        const missing = new Set(info.missing);
        setProjectRoots(info.roots.filter((root) => !missing.has(root.path)));
      })
      .catch(() => {
        if (alive) setProjectRoots(null);
      });
    return () => {
      alive = false;
    };
  }, [sessionRootCwd, sessionRemote]);

  // roots 回来后校验 treeRoot：只有当前文件 cwd 本身就是项目根时才启用
  // 项目根切换；资料库/任务目录等非项目根仍按自身 cwd 浏览。
  // 是项目根时优先跟随当前文件 cwd；否则保留用户手选的根；都失效回落会话主目录。
  const activeIsProjectRoot = Boolean(
    projectRoots?.some((root) => root.path === cwd),
  );
  useEffect(() => {
    const prev = prevRailContextRef.current;
    const contextChanged = prev.cwd !== cwd || prev.memoryKey !== memoryKey;
    prevRailContextRef.current = { cwd, memoryKey };
    if (!projectRoots || projectRoots.length === 0 || !activeIsProjectRoot) {
      setTreeRoot(cwd);
      return;
    }
    setTreeRoot((current) => {
      // 打开/切换文件、换会话：树根跟到新文件 cwd。
      // 仅 roots 重拉（context 不变）：保留用户手选的根。
      if (contextChanged || !current || !projectRoots.some((root) => root.path === current)) {
        setSelectedFileTreeRoot(memoryKey, cwd);
        return cwd;
      }
      setSelectedFileTreeRoot(memoryKey, current);
      return current;
    });
  }, [projectRoots, cwd, sessionRootCwd, memoryKey, activeIsProjectRoot]);

  const switcher =
    activeIsProjectRoot && projectRoots && projectRoots.length > 1
      ? projectRoots
      : null;
  const chooseRoot = (path: string) => {
    setTreeRoot(path);
    setSelectedFileTreeRoot(memoryKey, path);
  };

  // 变更过滤：以文件树根为界，聚合 root 下所有仓库（工作区根挂多个子仓库
  // 也能用）；只在过滤开启时请求，git-changed/聚焦自动刷新。
  const changed = useGitChangedPaths(
    remote ? null : treeRoot,
    open && !remote && changedOnly,
  );
  const changedPaths = changedOnly ? changed.paths : null;
  const filterEmptyText = changed.loading
    ? "正在读取变更…"
    : changed.error
      ? "读取变更失败，请重试"
      : changed.missing
        ? "当前目录不可用"
        : changed.repoCount === 0
          ? "当前目录不是 Git 仓库"
          : "当前文件树范围内没有可显示的变更文件";
  const fileMenuPrefix = useFilePreviewMenuPrefix(treeRoot);
  // 单击 = 预览替换（VS Code 语义）：复用当前会话唯一的临时标签，不再每点
  // 一个文件就多一个标签；双击 / 右键「在新标签页中打开」转常驻
  const onOpenFile = useCallback((file: ExplorerFileRef) => {
    previewFileTab(file.cwd, file.rel, file.name);
  }, []);
  const onOpenFilePermanent = useCallback((file: ExplorerFileRef) => {
    pinFileTab(file.cwd, file.rel, file.name);
  }, []);
  // 外部文件（Finder/桌面）拖进树栏：拷入落点目录，完成后重拉（共用实现）
  const onDropPaths = useTreeDropImport(treeRoot);
  // 树内拖动（行拖进文件夹 / 空白区落根）：fs_move 同根内移动，重名自动加
  // 序号；返回 moved/name（FileExplorer 侧统一失效缓存重拉，并用 name 把
  // 多选 rel 跟到改号后的新路径）
  const onMoveRow = useCallback(
    async (
      srcRel: string,
      destDir: string,
    ): Promise<{ moved: boolean; name: string } | false> => {
      const r = await fsMove(treeRoot, srcRel, destDir);
      if (!r.ok) {
        toast.error(fsErrorText(r.error));
        return false;
      }
      // name 用于多选拖拽后把选区 rel 跟到重名自动改号后的新路径
      return { moved: r.moved, name: r.name };
    },
    [treeRoot],
  );
  // 受控选中的写回调：选中跟随 activePath（打开哪个文件就亮哪个），
  // 用户点选本身由 onOpenFile 驱动；给稳定引用，别让行处理器每渲染换身份
  const onSelectedChange = useCallback(() => {}, []);
  // 打开/切换文件即在树里定位（VS Code auto-reveal）：展开祖先 + 滚到该行。
  // nonce 取 open 时机（activePath/treeRoot 变化即重新定位）；与 selected 同一
  // 门控——切到别的项目根浏览时不要拿同名相对路径去定位另一棵树。
  const revealPath = useMemo(
    () =>
      treeRoot === cwd && activePath
        ? { rel: activePath, nonce: Date.now() }
        : null,
    [treeRoot, cwd, activePath],
  );
  /** FileExplorer 内部持有新建对话框；这里只拿动作句柄，放进头部 + 菜单 */
  const explorerActions = useRef<FileExplorerActions | null>(null);
  const handleExplorerActions = useCallback((actions: FileExplorerActions) => {
    explorerActions.current = actions;
  }, []);
  /** 新建成功后清掉「只显示变更」：新条目不在 git 变更里，过滤开着会看不见 */
  const handleCreated = useCallback(() => {
    setFileRailChangedOnly(false);
  }, []);

  /** 右键「添加到对话」：文件/文件夹 → 引用芯片；输入框在场落光标处，
   *  不在场（面板全屏等）退回当前会话草稿。已在草稿里的同一路径跳过。 */
  const aui = useAui();
  const onAddToChat = useCallback(
    (targets: ExplorerTreeTarget[]): AddToChatResult => {
      const refs = targets.map((target) => ({
        rel: target.rel,
        absPath: joinFsPath(treeRoot, target.rel),
        isDir: target.isDir,
      }));
      let current = getComposerText();
      if (current === null) {
        try {
          current = aui.composer.getState().text ?? "";
        } catch {
          // 没有活动会话：交给插入桥判失败
          current = "";
        }
      }
      const existing = collectWorkspaceReferenceIds(current);
      const fresh = refs.filter(
        (ref) => !existing.has(buildWorkspaceDirectiveId(ref)),
      );
      if (fresh.length === 0) {
        return { added: 0, skipped: targets.length };
      }
      const inserted = insertOrAppendDirective(
        aui,
        fresh.map((ref) => buildWorkspaceDirective(ref)).join(" "),
      );
      if (!inserted) return null;
      return { added: fresh.length, skipped: targets.length - fresh.length };
    },
    [aui, treeRoot],
  );

  // 左缘拖拽调宽：右栏贴右缘，向左拖（clientX 变小）= 变宽。
  // 拖拽中直接改 aside 的 style.width（不写 store）：写 store 会让
  // FileExplorer 跟着逐帧重渲染，大树掉帧；松手才提交最终宽度。
  const asideRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<{
    startX: number;
    startWidth: number;
    width: number;
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  const onHandlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      dragRef.current = { startX: event.clientX, startWidth: width, width };
      setDragging(true);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [width],
  );
  const onHandlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const next = clampFileRailWidth(
        drag.startWidth + (drag.startX - event.clientX),
      );
      drag.width = next;
      asideRef.current?.style.setProperty("width", `${next}px`);
    },
    [],
  );
  const endDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const final = dragRef.current?.width;
    dragRef.current = null;
    setDragging(false);
    if (final !== undefined) setFileRailWidth(final);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  }, []);

  // 远程项目：文件树暂不支持，连收起态的入口也不挂（避免点开只有一个空树）
  if (remote) return null;

  if (!open) {
    return (
      <div className="border-border/60 flex w-8 shrink-0 flex-col items-center border-l py-1.5">
        <TooltipIconButton
          tooltip="展开文件树"
          side="left"
          onClick={toggleFileRail}
          className="size-7"
        >
          <FolderTreeIcon className="size-4" />
        </TooltipIconButton>
      </div>
    );
  }

  return (
    <aside
      ref={asideRef}
      aria-label="文件树面板"
      className={`relative flex shrink-0 flex-col ${dragging ? "select-none" : ""}`}
      style={{ width }}
    >
      {/* 左缘拖拽把手：6px 命中区骑在边界上（-translate 让中心线压在分界处），
          视觉与审查面板的 ResizableHandle 同源——常显 1px 细线 + 两端 2rem
          渐隐，hover/拖动才加粗变深，不再整条涂主题色 */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整文件树宽度"
        aria-valuemin={RAIL_MIN_WIDTH}
        aria-valuemax={RAIL_MAX_WIDTH}
        aria-valuenow={width}
        onPointerDown={onHandlePointerDown}
        onPointerMove={onHandlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className={`group/rail absolute inset-y-0 left-0 z-10 w-1.5 -translate-x-1/2 cursor-col-resize touch-none ${
          dragging ? "select-none" : ""
        }`}
      >
        <div
          className={cn(
            PANEL_DIVIDER_LINE_CLASS,
            "opacity-100",
            dragging
              ? "w-0.5 bg-foreground/45"
              : "bg-border/60 group-hover/rail:w-0.5 group-hover/rail:bg-foreground/25",
          )}
        />
      </div>
      <div
        className={`border-border/60 text-muted-foreground flex h-9 shrink-0 items-center gap-1.5 border-b px-2 ${
          dragging ? "select-none" : ""
        }`}
      >
        {switcher ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-6 min-w-0 flex-1 items-center gap-1 rounded px-1 text-xs"
                  title={treeRoot}
                >
                  <FolderOpenIcon className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {pathLabel(treeRoot)}
                    {changedOnly ? " · 变更" : ""}
                  </span>
                  <ChevronDownIcon className="size-3 shrink-0 opacity-60" />
                </button>
              }
            />
            <DropdownMenuContent align="start" className="w-72">
              <DropdownMenuGroup>
                <DropdownMenuLabel>项目目录</DropdownMenuLabel>
                {switcher.map((root, index) => (
                  <DropdownMenuItem
                    key={root.path}
                    onClick={() => chooseRoot(root.path)}
                  >
                    <FolderOpenIcon className="size-3.5 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm">{root.label}</span>
                        {index === 0 ? (
                          <span className="bg-muted text-muted-foreground rounded px-1 text-2xs">
                            主目录
                          </span>
                        ) : null}
                      </div>
                      <div
                        className="text-muted-foreground truncate text-xs"
                        title={root.path}
                      >
                        {root.path}
                      </div>
                    </div>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <>
            <FolderTreeIcon className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-xs">
              {changedOnly
                ? changed.repoCount > 1
                  ? `变更文件 · ${changed.repoCount} 个仓库`
                  : "变更文件"
                : "文件树"}
            </span>
          </>
        )}
        <ExplorerCreateMenu
          actionsRef={explorerActions}
          iconClassName="size-4"
        />
        <TooltipIconButton
          tooltip={changedOnly ? "显示全部文件" : "只显示变更"}
          side="left"
          onClick={toggleFileRailChangedOnly}
          aria-pressed={changedOnly}
          className={cn(
            "size-6 shrink-0",
            changedOnly && "bg-muted text-foreground",
          )}
        >
          <ListFilterIcon className="size-4" />
        </TooltipIconButton>
        <TooltipIconButton
          tooltip="收起文件树"
          side="left"
          onClick={toggleFileRail}
          className="size-6 shrink-0"
        >
          <PanelRightCloseIcon className="size-4" />
        </TooltipIconButton>
      </div>
      <div className="min-h-0 flex-1">
        <FileExplorer
          rootCwd={treeRoot}
          multiSelect
          onOpenFile={onOpenFile}
          onOpenFilePermanent={onOpenFilePermanent}
          fileMenuPrefix={fileMenuPrefix}
          onAddToChat={onAddToChat}
          onDropPaths={onDropPaths}
          onMoveRow={onMoveRow}
          onActionsReady={handleExplorerActions}
          onCreated={handleCreated}
          // 独立记忆槽：与「文件树」标签（"panel"）互不覆盖——两处的
          // 根可能不同（标签里有项目根切换器），展开态各自独立演进
          stateKey="panel-file-rail"
          // 受控选中：高亮当前正在看的文件；切到别的项目根浏览时不要
          // 用同名相对路径去点亮另一棵树的文件
          selected={treeRoot === cwd ? activePath : null}
          onSelectedChange={onSelectedChange}
          revealPath={revealPath}
          ariaLabel={changedOnly ? "变更文件" : "文件树"}
          pendingText="正在准备任务目录…"
          changedPaths={changedPaths}
          filterEmptyText={filterEmptyText}
        />
      </div>
    </aside>
  );
};
