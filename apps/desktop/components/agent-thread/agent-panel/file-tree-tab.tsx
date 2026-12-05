"use client";

import { useCallback, useEffect, useRef, useState, type FC } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { previewFileTab, pinFileTab } from "@/lib/panels/panel-tabs";
import { usePanelCwd } from "@/lib/workspace/use-panel-cwd";
import { useIsRemoteWorkspace } from "@/lib/workspace/remote-projects";
import { fetchProjectDirs } from "@/lib/pi/pi-project-dirs";
import {
  getSelectedFileTreeRoot,
  setSelectedFileTreeRoot,
} from "@/lib/panels/file-tree-root";
import type { PiExternalDir } from "@/lib/pi/pi-bridge";
import { fsErrorText, fsMove } from "@/lib/workspace/fs";
import { useTreeDropImport } from "@/components/files/use-tree-drop-import";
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
import { toast } from "@/components/ui/toast";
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
import { useFilePreviewMenuPrefix } from "@/components/files/file-preview-menu";
import { ExplorerCreateMenu } from "@/components/files/explorer-create-menu";
import { TabEmpty } from "./tab-empty";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderOpenIcon,
  FolderTreeIcon,
} from "lucide-react";

/**
 * 「文件树」标签（explorer）：当前工作目录的文件树浏览。
 * 根 = usePanelCwd 三级解析：选了工作区就是工作区；没选（全局会话）落到
 * 该会话按隔离的任务目录 <task-workspace>/<sessionId>，与 agent 实际读写
 * 同源（Rust resolve_root 已放行任务工作区子树，fs_* 读写命令直接可用）。
 *
 * 项目虚拟目录：项目配置了附加根时，标签顶部出现根切换器（主目录 + 附加根），
 * 默认当前会话 cwd。主进程 fs-cmds 的 resolveRoot 同步放行这些根，否则切过去
 * 只会得到空目录。树本体与右键菜单/对话框在 components/files/FileExplorer。
 * 仅 桌面端出现（tab-registry 可见性过滤），web 端不渲染。
 * 远程项目暂不支持：树根是远端路径，目录口径（.git/node_modules 过滤、目录
 * 优先排序）与本地不一致，入口在 tab-registry 与本组件双层收掉；已恢复的
 * 旧标签显示空态，不渲染空树。
 */

function pathLabel(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export const FileTreeTab: FC = () => {
  const rootCwd = usePanelCwd();
  // 远程项目：暂不支持文件树（远端目录口径未对齐）。门控放在树本体外层，
  // 既挡住已恢复的旧标签，也避免为一个必然不渲染的标签去拉项目根清单。
  const remote = useIsRemoteWorkspace(rootCwd);
  if (remote) {
    return <TabEmpty icon={FolderTreeIcon} text="远程项目暂不支持文件树浏览" />;
  }
  return <FileTreeTabContent rootCwd={rootCwd} />;
};

/** 本地工作区的树本体（远程门控见 FileTreeTab） */
const FileTreeTabContent: FC<{ rootCwd: string | null }> = ({ rootCwd }) => {
  /** 项目根清单（主目录在首位）；null = 未取到/普通任务，不显示切换器 */
  const [projectRoots, setProjectRoots] = useState<PiExternalDir[] | null>(null);
  const [selectedRoot, setSelectedRoot] = useState<string | null>(null);
  // 根记忆按会话隔离（同项目多个会话互不串），草稿/无线程回退 cwd
  const sessionThreadId = useAuiState((s) => s.threads.mainThreadId);
  const memoryKey = sessionThreadId ?? rootCwd;

  useEffect(() => {
    if (!rootCwd) {
      setProjectRoots(null);
      setSelectedRoot(null);
      return;
    }
    let alive = true;
    // 先清旧根列表：新 cwd 的 roots 回来前不能拿旧项目的清单做校验
    setProjectRoots(null);
    // 优先恢复本会话上次显式选择的根（多项目切到 B 后点文件、再回标签页）；
    // 没有记忆/根已失效时回落会话主目录（下面的 projectRoots 校验会兜底）
    setSelectedRoot(getSelectedFileTreeRoot(memoryKey) ?? rootCwd);
    void fetchProjectDirs(rootCwd)
      .then((info) => {
        if (!alive) return;
        // 缺失的根主进程不授权（fs-cmds 只认存在的目录），切换器里也不展示，
        // 避免点过去只能是空树
        const missing = new Set(info.missing);
        setProjectRoots(info.roots.filter((root) => !missing.has(root.path)));
      })
      .catch(() => {
        if (alive) setProjectRoots(null);
      });
    return () => {
      alive = false;
    };
  }, [rootCwd, memoryKey]);

  // roots 回来/变化后校验记忆：根被删、项目换了，回落到主目录并更新记忆
  useEffect(() => {
    if (!rootCwd || !projectRoots) return;
    setSelectedRoot((current) => {
      if (current && projectRoots.some((root) => root.path === current)) {
        return current;
      }
      const fallback =
        projectRoots.find((root) => root.path === rootCwd)?.path ??
        projectRoots[0]?.path ??
        rootCwd;
      setSelectedFileTreeRoot(memoryKey, fallback);
      return fallback;
    });
  }, [projectRoots, rootCwd, memoryKey]);

  const treeRoot = selectedRoot ?? rootCwd;
  const switcher = projectRoots && projectRoots.length > 1 ? projectRoots : null;

  /** FileExplorer 内部持有新建对话框；这里只拿动作句柄，放进头部 + 菜单 */
  const explorerActions = useRef<FileExplorerActions | null>(null);
  const handleExplorerActions = useCallback((actions: FileExplorerActions) => {
    explorerActions.current = actions;
  }, []);

  /** 文件树单击：预览式打开（VS Code 语义，复用当前 preview 标签；见
   *  previewFileTab）；双击/右键「在新标签页中打开」转常驻 */
  const openFile = useCallback((file: ExplorerFileRef) => {
    previewFileTab(file.cwd, file.rel, file.name);
  }, []);

  const openFilePermanent = useCallback((file: ExplorerFileRef) => {
    pinFileTab(file.cwd, file.rel, file.name);
  }, []);

  /** 右键「添加到对话」：文件/文件夹 → 引用芯片；输入框在场落光标处，
   *  不在场退回当前会话草稿。树根可能是附加项目根，绝对路径按 treeRoot 拼；
   *  已在草稿里的同一路径跳过。 */
  const aui = useAui();
  const onAddToChat = useCallback(
    (targets: ExplorerTreeTarget[]): AddToChatResult => {
      if (!treeRoot) return null;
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

  /** 外部文件（Finder/桌面）拖进树：拷入落点目录，完成后重拉（共用实现） */
  const dropPaths = useTreeDropImport(treeRoot);

  /**
   * 树内拖动（把行拖进某个文件夹 / 空白区落根）：fs_move 同根内移动，重名
   * 自动加序号。返回 moved/name（FileExplorer 侧统一失效缓存重拉，并用
   * name 把多选 rel 跟到改号后的新路径；拖到原目录返回 moved=false 不刷）。
   */
  const moveRow = useCallback(
    async (
      srcRel: string,
      destDir: string,
    ): Promise<{ moved: boolean; name: string } | false> => {
      if (!treeRoot) return false;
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

  /** 浏览器标签预览项与文件预览右栏共用一份实现（见 useFilePreviewMenuPrefix） */
  const fileMenuPrefix = useFilePreviewMenuPrefix(treeRoot);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-border/60 flex h-8 shrink-0 items-center gap-1 border-b px-1.5">
        {switcher ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-6 min-w-0 max-w-full cursor-pointer items-center gap-1 rounded px-1.5 text-xs"
                  title={treeRoot ?? undefined}
                >
                  <FolderOpenIcon className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {treeRoot ? pathLabel(treeRoot) : "选择目录"}
                  </span>
                  <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
                </button>
              }
            />
            <DropdownMenuContent align="start" className="w-72">
              {/* Base UI：MenuGroupLabel 必须有 Menu.Group 上下文，否则渲染即抛
                  error #31（多项目根时切换器才出现，单根不会触发） */}
              <DropdownMenuGroup>
                <DropdownMenuLabel>项目目录</DropdownMenuLabel>
                {switcher.map((root, index) => (
                  <DropdownMenuItem
                    key={root.path}
                    onClick={() => {
                      setSelectedRoot(root.path);
                      setSelectedFileTreeRoot(memoryKey, root.path);
                    }}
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
                    {treeRoot === root.path ? (
                      <CheckIcon className="size-3.5 shrink-0" />
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <div
            className="text-muted-foreground inline-flex h-6 min-w-0 max-w-full items-center gap-1 rounded px-1.5 text-xs"
            title={treeRoot ?? undefined}
          >
            <FolderOpenIcon className="size-3.5 shrink-0" />
            <span className="truncate">
              {treeRoot ? pathLabel(treeRoot) : "选择目录"}
            </span>
          </div>
        )}
        <ExplorerCreateMenu
          actionsRef={explorerActions}
          disabled={!treeRoot}
          className="ml-auto"
        />
      </div>
      <div className="min-h-0 flex-1">
        <FileExplorer
          rootCwd={treeRoot}
          multiSelect
          onOpenFile={openFile}
          onOpenFilePermanent={openFilePermanent}
          // 单击只选中：单击即预览会抢走右侧标签，Shift/Cmd 多选被打断
          openOnSingleClick={false}
          fileMenuPrefix={fileMenuPrefix}
          onAddToChat={onAddToChat}
          onDropPaths={dropPaths}
          onMoveRow={moveRow}
          onActionsReady={handleExplorerActions}
          stateKey="panel"
          ariaLabel="工作区文件"
          pendingText="正在准备任务目录…"
        />
      </div>
    </div>
  );
};
