"use client";
// beui.dev/components/motion/file-tree
// 本地改造（对齐 VSCode explorer 的做法）：树拍平成固定行高的虚拟列表，
// 只挂载视口 ±overscan 行；行/分支线入场动画与 hover pill 全部移除
// （虚拟滚动下行随滚动回收复用，动画会闪烁且成本极高）。

import { useVirtualizer } from "@tanstack/react-virtual";
import { motion, useReducedMotion } from "framer-motion";
import { ChevronRight, File, Folder, FolderOpen } from "lucide-react";
import {
  Children,
  Fragment,
  useCallback,
  useEffect,
  isValidElement,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { SPRING_SWAP } from "@/lib/motion/ease";
import { HoverScrollText } from "@/components/ui/hover-scroll-text";
import {
  applyRowSelection,
  pruneSelectionOnCollapse,
} from "@/lib/workspace/file-tree-selection";
import { cn } from "@/lib/utils";

type FileTreeItem = {
  value: string;
  name: string;
  type: "file" | "folder";
  children?: FileTreeItem[];
  icon?: ReactNode;
  /** 行尾装饰（如 git 状态字母、+N/−N 统计）：钉在名字右侧，不参与截断 */
  trailing?: ReactNode;
  /** 行说明（如完整路径）：名字被裁掉时作为悬浮补全，不落原生 title */
  title?: string;
  disabled?: boolean;
  className?: string;
  onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  /** 行级拖放透传（资料库把外部文件拖到文件夹上导入：目标目录即该行） */
  onDragOver?: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDragLeave?: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDrop?: (event: React.DragEvent<HTMLButtonElement>) => void;
  /** 行作为拖拽源（树内移动：把行拖进某个文件夹） */
  onDragStart?: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDragEnd?: (event: React.DragEvent<HTMLButtonElement>) => void;
};

/** 行级拖放回调（三种一起给；不给则该行不参与拖放） */
export interface FileTreeRowDragHandlers {
  onDragOver: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDragLeave: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDrop: (event: React.DragEvent<HTMLButtonElement>) => void;
}

/** 行作为拖拽**源**（树内移动：把行拖到某个文件夹） */
export interface FileTreeRowDragSource {
  onDragStart: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDragEnd?: (event: React.DragEvent<HTMLButtonElement>) => void;
}

export interface FileTreeFolderProps {
  value: string;
  name: string;
  icon?: ReactNode;
  /** 行说明（如完整路径）：名字被裁掉时作为悬浮补全，不落原生 title */
  title?: string;
  disabled?: boolean;
  children?: ReactNode;
  className?: string;
  /** 右键回调（行按钮上触发，不冒泡到树的空白区） */
  onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  /** 拖放回调（folder 行可作投放目标） */
  dragHandlers?: FileTreeRowDragHandlers;
  /** 拖拽源回调（提供后可被拖动） */
  dragSource?: FileTreeRowDragSource;
}

export interface FileTreeFileProps {
  value: string;
  name: string;
  icon?: ReactNode;
  /** 行尾装饰（如 git 状态字母、+N/−N 统计）：钉在名字右侧，不参与截断 */
  trailing?: ReactNode;
  /** 行说明（如完整路径）：名字被裁掉时作为悬浮补全，不落原生 title */
  title?: string;
  disabled?: boolean;
  className?: string;
  /** 右键回调（行按钮上触发，不冒泡到树的空白区） */
  onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  /** 拖放回调（一般只文件夹需要） */
  dragHandlers?: FileTreeRowDragHandlers;
  /** 拖拽源回调（提供后可被拖动） */
  dragSource?: FileTreeRowDragSource;
}

export type FileTreeClassNames = {
  tree?: string;
  item?: string;
  icon?: string;
  label?: string;
};

export type FileTreeSelectionMeta = {
  active: string;
  anchor: string | null;
  additive: boolean;
  range: boolean;
};

export type FileTreeValueChangeMeta = {
  modifiers: "plain" | "toggle" | "range";
  /** 触发来源：鼠标点击或键盘 Enter；多选场景下单击只选中、Enter 仍可打开 */
  via?: "pointer" | "keyboard";
};

export interface FileTreeProps {
  children: ReactNode;
  value?: string | null;
  defaultValue?: string | null;
  onValueChange?: (value: string, meta?: FileTreeValueChangeMeta) => void;
  /**
   * 多选模式：`selectedValues` 传入即受控。多选下 `value` 不参与高亮，
   * 普通点击仍通过 onValueChange 通知（选中/打开语义由使用方决定）。
   */
  selectionMode?: "single" | "multiple";
  selectedValues?: readonly string[];
  onSelectedValuesChange?: (values: string[], meta: FileTreeSelectionMeta) => void;
  /** 文件行双击（打开/转常驻由使用方决定）；文件夹不触发 */
  onItemDoubleClick?: (value: string) => void;
  expandedIds?: string[];
  defaultExpandedIds?: string[];
  onExpandedChange?: (expandedIds: string[]) => void;
  /**
   * 定位请求：nonce 变化即把 value 行滚进视口。目标行可能尚未存在（祖先
   * 懒加载补水在途），随 rows 变化重试，滚到即止；永不出现（文件被删）则
   * 留待下一次 reveal 覆盖。
   */
  reveal?: { value: string; nonce: number } | null;
  ariaLabel?: string;
  indent?: number;
  className?: string;
  classNames?: FileTreeClassNames;
}

type FlatFileTreeItem = {
  item: FileTreeItem;
  depth: number;
  parentId: string | null;
  position: number;
  setSize: number;
};

// These declarative parts are read by FileTree and turned into one flattened,
// keyboard-navigable collection. They intentionally render nothing alone.
export function FileTreeFolder(_props: FileTreeFolderProps) {
  return null;
}

export function FileTreeFile(_props: FileTreeFileProps) {
  return null;
}

/** 行高（px），与行按钮固定高度一致；虚拟滚动的前提是等高行 */
const ROW_HEIGHT = 36;

/** 拖拽贴边自动滚动：进入上下边缘这个距离内开始滚，每帧滚多少像素 */
const DRAG_SCROLL_EDGE_PX = 28;
const DRAG_SCROLL_STEP_PX = 14;

function flattenItems(
  items: FileTreeItem[],
  expanded: ReadonlySet<string>,
  depth = 0,
  parentId: string | null = null,
): FlatFileTreeItem[] {
  return items.flatMap((item, index) => {
    const row = {
      item,
      depth,
      parentId,
      position: index + 1,
      setSize: items.length,
    };

    if (
      item.type !== "folder" ||
      !expanded.has(item.value) ||
      !item.children?.length
    ) {
      return [row];
    }

    return [
      row,
      ...flattenItems(item.children, expanded, depth + 1, item.value),
    ];
  });
}

function itemsFromChildren(children: ReactNode): FileTreeItem[] {
  const items: FileTreeItem[] = [];

  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;

    if (child.type === Fragment) {
      const props = child.props as { children?: ReactNode };
      items.push(...itemsFromChildren(props.children));
      return;
    }

    if (child.type === FileTreeFolder) {
      const props = child.props as FileTreeFolderProps;
      items.push({
        value: props.value,
        name: props.name,
        type: "folder",
        icon: props.icon,
        title: props.title,
        disabled: props.disabled,
        className: props.className,
        onContextMenu: props.onContextMenu,
        ...props.dragHandlers,
        ...props.dragSource,
        children: itemsFromChildren(props.children),
      });
      return;
    }

    if (child.type === FileTreeFile) {
      const props = child.props as FileTreeFileProps;
      items.push({
        value: props.value,
        name: props.name,
        type: "file",
        icon: props.icon,
        trailing: props.trailing,
        title: props.title,
        disabled: props.disabled,
        className: props.className,
        onContextMenu: props.onContextMenu,
        ...props.dragHandlers,
        ...props.dragSource,
      });
    }
  });

  return items;
}

// 文件夹开合图标直接切换（此前是每行一个 AnimatePresence popLayout，
// 大列表下测量成本显著，且与树的高频重渲染叠加成卡顿）
function DefaultIcon({ item, open }: { item: FileTreeItem; open: boolean }) {
  if (item.type === "file") return <File className="size-4" />;
  return open ? (
    <FolderOpen className="size-4" />
  ) : (
    <Folder className="size-4" />
  );
}

export function FileTree({
  children,
  value,
  defaultValue = null,
  onValueChange,
  selectionMode,
  selectedValues,
  onSelectedValuesChange,
  onItemDoubleClick,
  expandedIds,
  defaultExpandedIds = [],
  onExpandedChange,
  reveal,
  ariaLabel = "Files",
  indent = 18,
  className,
  classNames,
}: FileTreeProps) {
  const reduce = useReducedMotion() ?? false;
  const multiple = selectionMode === "multiple" || selectedValues !== undefined;
  const controlledSelection = selectedValues !== undefined;
  const [internalValue, setInternalValue] = useState(defaultValue);
  const [internalSelectedValues, setInternalSelectedValues] = useState<string[]>(
    () => (defaultValue ? [defaultValue] : []),
  );
  const [anchorId, setAnchorId] = useState<string | null>(
    value ?? defaultValue ?? selectedValues?.[0] ?? null,
  );
  const [internalExpandedIds, setInternalExpandedIds] = useState(
    defaultExpandedIds,
  );
  const [focusedId, setFocusedId] = useState<string | null>(
    value ?? defaultValue ?? selectedValues?.[0] ?? null,
  );
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const selectedId = value === undefined ? internalValue : value;
  const selectedValuesResolved: readonly string[] =
    selectedValues ?? internalSelectedValues;
  const selectedSet = useMemo(
    () =>
      new Set(
        multiple
          ? selectedValuesResolved
          : selectedId === null
            ? []
            : [selectedId],
      ),
    [multiple, selectedId, selectedValuesResolved],
  );
  const currentExpandedIds = expandedIds ?? internalExpandedIds;
  const expanded = useMemo(
    () => new Set(currentExpandedIds),
    [currentExpandedIds],
  );
  const items = useMemo(() => itemsFromChildren(children), [children]);
  const rows = useMemo(() => flattenItems(items, expanded), [expanded, items]);
  // 选区计算的热路径数据：每次点击/按键复用，避免为整棵树重新分配对象
  const selectionTargets = useMemo(
    () =>
      rows.map(({ item }) => ({
        value: item.value,
        disabled: item.disabled,
      })),
    [rows],
  );
  const enabledRows = useMemo(
    () => rows.filter(({ item }) => !item.disabled),
    [rows],
  );

  // 虚拟滚动：count = 展开后的总行数，只渲染视口 ±overscan；固定行高免动态测量
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });

  // reveal 定位：nonce 变化即登记目标；目标行可能因祖先懒加载补水在途而
  // 暂不存在，随 rows 收敛逐帧重试，滚到即止（不抢焦点，高亮由父级
  // selected/selectedValues 负责）。永不出现（文件被删）留待下次 reveal。
  const [pendingReveal, setPendingReveal] = useState<string | null>(null);
  const lastRevealNonceRef = useRef(0);
  useEffect(() => {
    if (!reveal || reveal.nonce === lastRevealNonceRef.current) return;
    lastRevealNonceRef.current = reveal.nonce;
    setPendingReveal(reveal.value);
  }, [reveal]);
  useEffect(() => {
    if (!pendingReveal) return;
    const index = rows.findIndex(({ item }) => item.value === pendingReveal);
    if (index < 0) return;
    virtualizer.scrollToIndex(index, { align: "center" });
    setPendingReveal(null);
  }, [pendingReveal, rows, virtualizer]);

  // Keep a real row tabbable in the first commit and immediately after a
  // collapse removes the previously focused descendant. 选区/高亮变化会频繁
  // 触发本组件重渲染，这里按 rows/focusedId 缓存，别每次扫全表。
  const focusedRow = useMemo(
    () =>
      focusedId !== null && rows.some(({ item }) => item.value === focusedId)
        ? focusedId
        : (rows[0]?.item.value ?? null),
    [focusedId, rows],
  );
  if (focusedId !== focusedRow) setFocusedId(focusedRow);

  const focusRow = useCallback(
    (id: string) => {
      setFocusedId(id);
      // 虚拟化下目标行可能未挂载：先滚进视口，下一帧行挂上后再聚焦
      const index = rows.findIndex((row) => row.item.value === id);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
      const row = rowRefs.current.get(id);
      if (row) row.focus();
      else requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
    },
    [rows, virtualizer],
  );

  const selectItem = useCallback(
    (item: FileTreeItem, via: "pointer" | "keyboard") => {
      if (item.disabled) return;
      if (value === undefined) setInternalValue(item.value);
      onValueChange?.(item.value, { modifiers: "plain", via });
    },
    [onValueChange, value],
  );

  const setExpanded = useCallback(
    (next: string[]) => {
      if (expandedIds === undefined) setInternalExpandedIds(next);
      onExpandedChange?.(next);
    },
    [expandedIds, onExpandedChange],
  );

  const toggleFolder = useCallback(
    (id: string) => {
      const next = new Set(currentExpandedIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setExpanded(Array.from(next));
    },
    [currentExpandedIds, setExpanded],
  );

  const commitSelection = useCallback(
    (next: string[], meta: FileTreeSelectionMeta) => {
      if (!controlledSelection) setInternalSelectedValues(next);
      onSelectedValuesChange?.(next, meta);
    },
    [controlledSelection, onSelectedValuesChange],
  );

  const currentSelection = selectedValuesResolved;
  const selectionKey = currentSelection.join("\u0000");

  // 受控选区由父级改变（如 FileRail 跟随当前标签、批量移动后路径重映射）时，
  // 把锚点收敛到有效项：单项直接跟随；多选里旧锚点失效则退到最后一项。
  const controlledKey = controlledSelection ? selectionKey : "";
  const lastControlledKey = useRef(controlledKey);
  useEffect(() => {
    if (!controlledSelection) return;
    if (lastControlledKey.current === controlledKey) return;
    lastControlledKey.current = controlledKey;
    if (currentSelection.length === 0) {
      setAnchorId(null);
    } else if (currentSelection.length === 1) {
      setAnchorId(currentSelection[0]!);
    } else if (!anchorId || !currentSelection.includes(anchorId)) {
      setAnchorId(currentSelection.at(-1) ?? null);
    }
  }, [controlledSelection, controlledKey, currentSelection, anchorId]);

  // 折叠目录时，把该目录下的后代清出选区（目录自身保留），避免“隐藏项被
  // 批量删除”。只在 expanded 真的收缩、且这些项在收缩前就在选区里时处理：
  // - 加载中的展开目录后代暂时“不可见”，不能因此清掉恢复出来的选中项；
  // - 换根时 expanded 也会整体收缩，新根恢复的选区不能当成“刚被折叠隐藏”。
  const prevExpandedRef = useRef<Set<string>>(new Set(currentExpandedIds));
  const prevSelectionRef = useRef<readonly string[]>(currentSelection);
  useEffect(() => {
    const previousExpanded = prevExpandedRef.current;
    const nextExpanded = new Set(currentExpandedIds);
    prevExpandedRef.current = nextExpanded;
    const previousSelection = prevSelectionRef.current;
    prevSelectionRef.current = currentSelection;
    if (!multiple) return;
    const collapsed = [...previousExpanded].filter(
      (id) => !nextExpanded.has(id),
    );
    if (collapsed.length === 0) return;
    const pruned = pruneSelectionOnCollapse(
      previousSelection,
      currentSelection,
      collapsed,
    );
    if (pruned.length === currentSelection.length) return;
    const nextAnchor =
      anchorId && pruned.includes(anchorId) ? anchorId : (pruned.at(-1) ?? null);
    setAnchorId(nextAnchor);
    commitSelection(pruned, {
      active: nextAnchor ?? "",
      anchor: nextAnchor,
      additive: false,
      range: false,
    });
  }, [
    currentExpandedIds,
    multiple,
    currentSelection,
    selectionKey,
    anchorId,
    commitSelection,
  ]);

  /**
   * 拖拽经过时贴边自动滚动（长列表要拖到视口外的目录）。
   * capture 阶段挂：行的 onDragOver 里有 stopPropagation（落点高亮用），
   * 冒泡阶段会被它拦掉；拖拽是全局状态，指针离开容器/落下/结束都要停。
   */
  const dragScrollDirRef = useRef(-1); // -1 = 停
  const dragScrollRafRef = useRef(0);
  const stopDragScroll = useCallback(() => {
    dragScrollDirRef.current = -1;
    if (dragScrollRafRef.current) {
      cancelAnimationFrame(dragScrollRafRef.current);
      dragScrollRafRef.current = 0;
    }
  }, []);
  const stepDragScroll = useCallback(() => {
    const el = scrollRef.current;
    const dir = dragScrollDirRef.current;
    if (!el || dir < 0) {
      dragScrollRafRef.current = 0;
      return;
    }
    el.scrollTop += dir === 0 ? 0 : (dir === 1 ? DRAG_SCROLL_STEP_PX : -DRAG_SCROLL_STEP_PX);
    dragScrollRafRef.current = requestAnimationFrame(stepDragScroll);
  }, []);
  const onDragScrollOver = useCallback(
    (event: React.DragEvent) => {
      const el = scrollRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const dir =
        event.clientY < rect.top + DRAG_SCROLL_EDGE_PX
          ? 0
          : event.clientY > rect.bottom - DRAG_SCROLL_EDGE_PX
            ? 1
            : -1;
      dragScrollDirRef.current = Math.max(0, dir);
      if (dir === -1) {
        stopDragScroll();
        return;
      }
      if (!dragScrollRafRef.current) {
        dragScrollRafRef.current = requestAnimationFrame(stepDragScroll);
      }
    },
    [stepDragScroll, stopDragScroll],
  );
  // 拖拽结束（源被放下或取消）也要停：外部拖入时 dragend 发生在别的应用，
  // 所以同时挂容器上的 dragleave/drop（capture）与 window 的 dragend
  useEffect(() => {
    const onEnd = () => stopDragScroll();
    window.addEventListener("dragend", onEnd);
    return () => {
      window.removeEventListener("dragend", onEnd);
      stopDragScroll();
    };
  }, [stopDragScroll]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, row: FlatFileTreeItem) => {
      const index = rows.findIndex(({ item }) => item.value === row.item.value);
      const previous = rows[index - 1];
      const next = rows[index + 1];
      const isFolder = row.item.type === "folder";
      const isOpen = expanded.has(row.item.value);

      if (multiple) {
        const toggleKey = event.metaKey || event.ctrlKey;
        const visible = selectionTargets;
        const firstEnabled = enabledRows[0];
        const lastEnabled = enabledRows.at(-1);
        const enabledFrom = (from: number, direction: 1 | -1) => {
          for (let i = from + direction; i >= 0 && i < rows.length; i += direction) {
            if (!rows[i]!.item.disabled) return rows[i];
          }
          return undefined;
        };

        if ((event.key === "a" || event.key === "A") && toggleKey) {
          event.preventDefault();
          const values = enabledRows.map(({ item }) => item.value);
          const anchor = values[0] ?? null;
          setAnchorId(anchor);
          commitSelection(values, {
            active: values.at(-1) ?? "",
            anchor,
            additive: false,
            range: false,
          });
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          setAnchorId(null);
          commitSelection([], {
            active: "",
            anchor: null,
            additive: false,
            range: false,
          });
          return;
        }
        if (event.key === " ") {
          event.preventDefault();
          if (row.item.disabled) return;
          const result = applyRowSelection({
            current: currentSelection,
            anchor: anchorId,
            visible,
            clicked: row.item.value,
            modifiers: { toggle: true, range: false },
          });
          setAnchorId(result.anchor);
          commitSelection(result.selected, {
            active: result.active,
            anchor: result.anchor,
            additive: result.additive,
            range: result.range,
          });
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          if (row.item.disabled) return;
          setAnchorId(row.item.value);
          commitSelection([row.item.value], {
            active: row.item.value,
            anchor: row.item.value,
            additive: false,
            range: false,
          });
          onValueChange?.(row.item.value, {
            modifiers: "plain",
            via: "keyboard",
          });
          if (isFolder) toggleFolder(row.item.value);
          return;
        }
        if (
          event.key === "ArrowDown" ||
          event.key === "ArrowUp" ||
          event.key === "Home" ||
          event.key === "End"
        ) {
          event.preventDefault();
          const target =
            event.key === "ArrowDown"
              ? enabledFrom(index, 1)
              : event.key === "ArrowUp"
                ? enabledFrom(index, -1)
                : event.key === "Home"
                  ? firstEnabled
                  : lastEnabled;
          if (!target) return;
          focusRow(target.item.value);
          const extend = event.shiftKey;
          // 没有锚点（Esc 清空后）或锚点已不可见时从当前焦点行起算区间
          const extendAnchor = extend
            ? (anchorId && visible.some((v) => v.value === anchorId)
                ? anchorId
                : row.item.value)
            : null;
          const result = applyRowSelection({
            current: currentSelection,
            anchor: extendAnchor,
            visible,
            clicked: target.item.value,
            modifiers: { toggle: toggleKey && extend, range: extend },
          });
          setAnchorId(result.anchor);
          commitSelection(result.selected, {
            active: result.active,
            anchor: result.anchor,
            additive: result.additive,
            range: result.range,
          });
          return;
        }
      }

      if (event.key === "ArrowDown" && next) {
        event.preventDefault();
        focusRow(next.item.value);
      } else if (event.key === "ArrowUp" && previous) {
        event.preventDefault();
        focusRow(previous.item.value);
      } else if (event.key === "Home" && rows[0]) {
        event.preventDefault();
        focusRow(rows[0].item.value);
      } else if (event.key === "End" && rows.at(-1)) {
        event.preventDefault();
        focusRow(rows.at(-1)?.item.value ?? row.item.value);
      } else if (event.key === "ArrowRight" && isFolder) {
        event.preventDefault();
        if (!isOpen && !row.item.disabled) toggleFolder(row.item.value);
        else if (next?.parentId === row.item.value) focusRow(next.item.value);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (isFolder && isOpen && !row.item.disabled)
          toggleFolder(row.item.value);
        else if (row.parentId) focusRow(row.parentId);
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (row.item.disabled) return;
        selectItem(row.item, "keyboard");
        if (isFolder) toggleFolder(row.item.value);
      }
    },
    [
      expanded,
      focusRow,
      rows,
      selectItem,
      toggleFolder,
      multiple,
      currentSelection,
      anchorId,
      commitSelection,
      onValueChange,
      selectionTargets,
      enabledRows,
    ],
  );

  // 容器自身是滚动视口（virtualizer 锚定它）。行绝对定位在等高网格上，
  // 只挂载视口 ±overscan 行；hover/选中反馈走行自身的 CSS 底色
  return (
    <div
      ref={scrollRef}
      role="tree"
      aria-label={ariaLabel}
      aria-multiselectable={multiple}
      onDragOverCapture={onDragScrollOver}
      onDragLeaveCapture={stopDragScroll}
      onDropCapture={stopDragScroll}
      className={cn(
        "h-full min-w-0 overflow-y-auto p-1.5",
        className,
        classNames?.tree,
      )}
    >
      <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((vi) => {
          const row = rows[vi.index];
          if (!row) return null; // rows 与 virtualizer 计数短暂不一致的兜底
          const isFolder = row.item.type === "folder";
          const isOpen = isFolder && expanded.has(row.item.value);
          const isSelected = selectedSet.has(row.item.value);

          const rowButton = (
            <button
              key={row.item.value}
              ref={(node) => {
                if (node) rowRefs.current.set(row.item.value, node);
                else rowRefs.current.delete(row.item.value);
              }}
              type="button"
              role="treeitem"
              aria-level={row.depth + 1}
              aria-posinset={row.position}
              aria-setsize={row.setSize}
              aria-selected={isSelected}
              aria-expanded={isFolder ? isOpen : undefined}
              aria-disabled={row.item.disabled || undefined}
              tabIndex={focusedRow === row.item.value ? 0 : -1}
              onFocus={() => setFocusedId(row.item.value)}
              onKeyDown={(event) => handleKeyDown(event, row)}
              onContextMenu={(event) => {
                if (row.item.disabled) return;
                row.item.onContextMenu?.(event);
              }}
              onDragOver={row.item.onDragOver}
              onDragLeave={row.item.onDragLeave}
              onDrop={row.item.onDrop}
              draggable={!!row.item.onDragStart && !row.item.disabled}
              onDragStart={row.item.onDragStart}
              onDragEnd={row.item.onDragEnd}
              onClick={(event) => {
                if (row.item.disabled) return;
                if (!multiple) {
                  selectItem(row.item, "pointer");
                  if (isFolder) toggleFolder(row.item.value);
                  return;
                }
                const toggle = event.metaKey || event.ctrlKey;
                const range = event.shiftKey;
                if (!toggle && !range) {
                  // 普通单击是最热路径，不走区间/全量目标扫描
                  setAnchorId(row.item.value);
                  commitSelection([row.item.value], {
                    active: row.item.value,
                    anchor: row.item.value,
                    additive: false,
                    range: false,
                  });
                  onValueChange?.(row.item.value, {
                    modifiers: "plain",
                    via: "pointer",
                  });
                  if (isFolder) toggleFolder(row.item.value);
                  return;
                }
                const result = applyRowSelection({
                  current: currentSelection,
                  anchor: anchorId,
                  visible: selectionTargets,
                  clicked: row.item.value,
                  modifiers: { toggle, range },
                });
                setAnchorId(result.anchor);
                commitSelection(result.selected, {
                  active: result.active,
                  anchor: result.anchor,
                  additive: result.additive,
                  range: result.range,
                });
              }}
              onDoubleClick={() => {
                if (row.item.disabled || isFolder) return;
                onItemDoubleClick?.(row.item.value);
              }}
              className={cn(
                // border-transparent 预留 1px：拖放目标态换成实色整圈描边时，
                // 盒模型不变 → 行内容不会跳（border-box 下行高由内联 height 固定）
                "group/file-tree absolute left-0 flex w-full items-center gap-2 overflow-hidden rounded-lg border border-transparent pr-2 text-left text-sm text-muted-foreground outline-none",
                "transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                "aria-disabled:cursor-not-allowed",
                row.item.disabled && "opacity-[0.42]",
                isSelected && "bg-muted font-medium text-foreground",
                classNames?.item,
                row.item.className,
              )}
              style={{
                top: vi.start,
                height: ROW_HEIGHT,
                paddingLeft: 8 + row.depth * indent,
              }}
            >
              {row.depth > 0 ? (
                <span
                  aria-hidden="true"
                  className="absolute top-0 bottom-0 w-px bg-border/70"
                  style={{ left: 16 + (row.depth - 1) * indent }}
                />
              ) : null}

              <motion.span
                aria-hidden="true"
                animate={{ rotate: isOpen ? 90 : 0 }}
                transition={reduce ? { duration: 0 } : SPRING_SWAP}
                className={cn(
                  "relative z-10 grid size-4 shrink-0 place-items-center",
                  !isFolder && "opacity-0",
                )}
              >
                <ChevronRight className="size-3.5" />
              </motion.span>

              <span
                aria-hidden="true"
                className={cn(
                  "relative z-10 grid size-4 shrink-0 place-items-center text-muted-foreground transition-colors group-hover/file-tree:text-foreground",
                  isFolder && isOpen && "text-foreground",
                  classNames?.icon,
                )}
              >
                {row.item.icon ?? <DefaultIcon item={row.item} open={isOpen} />}
              </span>

              {/* 名字过长时 hover 横向滚动展示全文（与侧边栏会话标题同款），
                  替代省略号；短名字无变化 */}
              <HoverScrollText
                className={cn("relative z-10", classNames?.label)}
                tooltip={row.item.title}
              >
                {row.item.name}
              </HoverScrollText>

              {row.item.trailing ? (
                <span className="relative z-10 flex shrink-0 items-center gap-1">
                  {row.item.trailing}
                </span>
              ) : null}
            </button>
          );

          return rowButton;
        })}
      </div>
    </div>
  );
}
