"use client";

import { useMemo, useState, type ReactNode } from "react";
import {
  FileTree,
  FileTreeFile,
  FileTreeFolder,
} from "@/components/custom-ui/file-tree";
import type { GitFileEntry } from "@/lib/git/git";
import { cn } from "@/lib/utils";
import { FileTypeIcon } from "./file-type-icon";
import { splitPath, StatusLetter } from "./git-file-status";

/**
 * git 文件树：基于通用 FileTree（与侧边文件面板同一套行、图标、缩进导引线、
 * 虚拟滚动与键盘导航），额外挂上 git 装饰——右缘状态字母（同 git-view 列表
 * 约定）+ 文件行数。
 *
 * 只认「平铺的 git 文件列表」，自己建目录层级：审查面板传 diff 的文件，
 * git 状态列表传 status 的文件即可，两边观感一致。
 */

/** 目录行 id 前缀：文件行直接用相对路径，目录加前缀避免与同名文件撞车。 */
const DIR_ID_PREFIX = "d:";

/** 树里需要的最小文件形状：GitFileEntry + 可选的 diff 行数/二进制标记。 */
export type GitTreeFile = GitFileEntry & {
  added?: number;
  removed?: number;
  binary?: boolean;
};

type TreeDir<T extends GitTreeFile> = {
  name: string;
  path: string;
  dirs: Map<string, TreeDir<T>>;
  files: T[];
};

/** 平铺路径 → 目录树（正反斜杠都归一，保留文件原始顺序）。 */
function buildTree<T extends GitTreeFile>(files: readonly T[]): TreeDir<T> {
  const root: TreeDir<T> = {
    name: "",
    path: "",
    dirs: new Map(),
    files: [],
  };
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

/**
 * 单子目录链压缩（VS Code 同款）：某目录只有唯一子目录、自己又不直接挂文件时，
 * 并成一行显示 `a/b/c`。深路径（src/main/java/com/…）不压缩的话，
 * 每层 14~18px 缩进会把文件名挤成几个像素。
 *
 * 合并后 path 仍用最深节点的原始路径，所以展开/收起态（按 path 做 id）不会因压缩而丢。
 */
function compactTree<T extends GitTreeFile>(node: TreeDir<T>): TreeDir<T> {
  const dirs = new Map<string, TreeDir<T>>();
  for (const [key, child] of node.dirs) {
    let merged = compactTree(child);
    while (merged.files.length === 0 && merged.dirs.size === 1) {
      const only = merged.dirs.values().next().value as TreeDir<T>;
      merged = {
        name: `${merged.name}/${only.name}`,
        path: only.path,
        dirs: only.dirs,
        files: only.files,
      };
    }
    dirs.set(key, merged);
  }
  return { name: node.name, path: node.path, dirs, files: node.files };
}

/** 收集全部目录行 id（展开态默认全展开的基准）。 */
function collectDirIds<T extends GitTreeFile>(tree: TreeDir<T>): string[] {
  const ids: string[] = [];
  const walk = (dir: TreeDir<T>) => {
    for (const child of dir.dirs.values()) {
      ids.push(`${DIR_ID_PREFIX}${child.path}`);
      walk(child);
    }
  };
  walk(tree);
  return ids;
}

export interface GitFileTreeProps<T extends GitTreeFile = GitTreeFile> {
  /** 平铺的 git 文件列表（相对路径，正/反斜杠都行） */
  files: readonly T[];
  /** 高亮选中的文件（相对路径） */
  selectedPath?: string | null;
  /** 单击文件 */
  onSelectFile?: (file: T) => void;
  /** 双击文件（如在标签页打开）；不给则不响应双击 */
  onOpenFile?: (file: T) => void;
  /** 搜索词：非空时强制展开全部目录 */
  query?: string;
  /** 头部标题；`header={false}` 不渲染头部 */
  title?: string;
  /** 头部右侧附加内容（如「仅显示 X 个」开关） */
  headerExtra?: ReactNode;
  /** 隐藏头部（纯树，自己控制标题栏时用） */
  header?: boolean;
  /** 无文件时的提示；有搜索词时固定提示「没有匹配的文件」 */
  emptyLabel?: string;
  /** 行尾是否显示二进制标记与 +N/−N（默认显示；缺行数时自动省略统计） */
  showStats?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function GitFileTree<T extends GitTreeFile>({
  files,
  selectedPath = null,
  onSelectFile,
  onOpenFile,
  query = "",
  title = "文件",
  headerExtra,
  header = true,
  emptyLabel = "没有文件",
  showStats = true,
  ariaLabel,
  className,
}: GitFileTreeProps<T>) {
  const tree = useMemo(() => compactTree(buildTree(files)), [files]);
  // 只记「被收起」的目录：新出现的目录默认展开（若记展开集合，每次 git 刷新
  // 带出的新目录都会莫名其妙是折起来的）。搜索时强制全展开。
  const [collapsedDirs, setCollapsedDirs] = useState<string[]>([]);
  const allDirIds = useMemo(() => collectDirIds(tree), [tree]);
  const allDirIdSet = useMemo(() => new Set(allDirIds), [allDirIds]);
  const collapsedSet = useMemo(() => new Set(collapsedDirs), [collapsedDirs]);
  const expandedIds = useMemo(
    () => (query ? allDirIds : allDirIds.filter((id) => !collapsedSet.has(id))),
    [query, allDirIds, collapsedSet],
  );
  const fileByPath = useMemo(() => {
    const map = new Map<string, T>();
    for (const file of files) map.set(file.path, file);
    return map;
  }, [files]);

  const rows = useMemo(() => {
    const fileRow = (file: T) => (
      <FileTreeFile
        key={file.path}
        value={file.path}
        name={splitPath(file.path).base}
        title={file.path}
        icon={<FileTypeIcon path={file.path} />}
        trailing={
          <>
            <StatusLetter status={file.status} />
            {showStats && file.binary ? (
              <span className="text-muted-foreground text-2xs">二进制</span>
            ) : null}
            {showStats && !file.binary && file.added !== undefined ? (
              // 窄列下先把行数收起来（容器查询）：名字比 +N/−N 重要
              <span className="hidden text-2xs tabular-nums @[15rem]:flex">
                <span className="text-emerald-600 dark:text-emerald-400">
                  +{file.added}
                </span>
                <span className="ml-1 text-rose-500 dark:text-rose-400">
                  -{file.removed ?? 0}
                </span>
              </span>
            ) : null}
          </>
        }
      />
    );
    const dirRow = (dir: TreeDir<T>) => (
      <FileTreeFolder
        key={dir.path}
        value={`${DIR_ID_PREFIX}${dir.path}`}
        name={dir.name}
        title={dir.path}
      >
        {[...dir.dirs.values()].map(dirRow)}
        {dir.files.map(fileRow)}
      </FileTreeFolder>
    );
    return [
      ...[...tree.dirs.values()].map(dirRow),
      ...tree.files.map(fileRow),
    ];
  }, [tree, showStats]);

  return (
    <aside
      data-slot="git-file-tree"
      className={cn(
        "flex h-full min-h-0 w-full flex-col overflow-hidden bg-background",
        className,
      )}
    >
      {header ? (
        <div className="text-muted-foreground flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 text-xs">
          <span className="truncate">{title}</span>
          <span className="flex shrink-0 items-center gap-2">
            {headerExtra}
            <span className="tabular-nums">{files.length}</span>
          </span>
        </div>
      ) : null}
      {files.length === 0 ? (
        <p className="text-muted-foreground px-3 py-2 text-xs">
          {query ? "没有匹配的文件" : emptyLabel}
        </p>
      ) : (
        <div className="min-h-0 flex-1">
          <FileTree
            ariaLabel={ariaLabel ?? title}
            value={selectedPath}
            // git 树常见深路径，缩进比普通文件树收一档（保存文件名可见宽）
            indent={14}
            // 行自身是容器：窄列时行尾统计按宽度自己退场
            classNames={{ item: "@container" }}
            onValueChange={(value) => {
              // 目录行点击只做展开/收起，不改选中
              if (value.startsWith(DIR_ID_PREFIX)) return;
              const file = fileByPath.get(value);
              if (file) onSelectFile?.(file);
            }}
            onItemDoubleClick={(value) => {
              const file = fileByPath.get(value);
              if (file) onOpenFile?.(file);
            }}
            expandedIds={expandedIds}
            onExpandedChange={(next) => {
              // 搜索时树被强制全展开，这一击看不见效果：不要把它记成用户偏好
              if (query) return;
              const nextSet = new Set(next);
              setCollapsedDirs((prev) => [
                // 被搜索过滤掉的目录不在 allDirIds 里，它们的收起记忆要留着
                ...prev.filter((id) => !allDirIdSet.has(id)),
                ...allDirIds.filter((id) => !nextSet.has(id)),
              ]);
            }}
          >
            {rows}
          </FileTree>
        </div>
      )}
    </aside>
  );
}
