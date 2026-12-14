"use client";

/**
 * 终端窗格视图：把 TerminalPaneNode 递归渲染成 xterm 视口 + 可拖分隔条。
 * 底部终端坞与右侧面板 terminal 标签共用；会话/标签生命周期在 lib/shell.ts，
 * 这里只负责布局、聚焦态和分隔条拖动。
 */
import {
  useEffect,
  useRef,
  useState,
  type FC,
  type PointerEvent,
} from "react";
import { cn } from "@/lib/utils";
import { beginResizeSession, endResizeSession } from "@/lib/ui/resize-session";
import {
  countTerminalPanes,
  type TerminalPaneNode,
  type TerminalPaneSplit,
} from "@/lib/terminal/layout";
import { ShellViewport } from "./shell-viewport";

export type TerminalPaneViewProps = {
  panes: TerminalPaneNode;
  activePaneId: string | null;
  onActivatePane: (paneId: string) => void;
  onRestartPane: (paneId: string) => void;
  onResizeSplit: (splitId: string, ratio: number) => void;
  className?: string;
  /** 视口内边距（坞内更紧；面板用默认） */
  viewportClassName?: string;
  /** 坞收起时视口不抢焦点 */
  visible?: boolean;
};

const CLAMP = (value: number) => Math.min(0.8, Math.max(0.2, value));

const SplitView: FC<{
  node: TerminalPaneSplit;
  activePaneId: string | null;
  multi: boolean;
  onActivatePane: (paneId: string) => void;
  onRestartPane: (paneId: string) => void;
  onResizeSplit: (splitId: string, ratio: number) => void;
  viewportClassName?: string;
  visible?: boolean;
}> = ({
  node,
  activePaneId,
  multi,
  onActivatePane,
  onRestartPane,
  onResizeSplit,
  viewportClassName,
  visible,
}) => {
  const boxRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ start: number; ratio: number; size: number } | null>(
    null,
  );
  const dragRatioRef = useRef<number | null>(null);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  // 组件卸载时如果正拖拽，补一次全局 resize 会话收尾；没拖拽就不碰全局状态
  useEffect(
    () => () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      endResizeSession();
    },
    [],
  );
  const row = node.direction === "row";
  const ratio = dragRatio ?? node.ratio;

  const begin = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const box = boxRef.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    dragRef.current = {
      start: row ? e.clientX : e.clientY,
      ratio: node.ratio,
      size: row ? rect.width : rect.height,
    };
    dragRatioRef.current = node.ratio;
    setDragRatio(node.ratio);
    beginResizeSession(row ? "x" : "y");
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
    e.stopPropagation();
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.size <= 0) return;
    const delta = (row ? e.clientX : e.clientY) - drag.start;
    const next = CLAMP(drag.ratio + delta / drag.size);
    dragRatioRef.current = next;
    setDragRatio(next);
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const next = dragRatioRef.current ?? dragRatio ?? node.ratio;
    dragRef.current = null;
    dragRatioRef.current = null;
    setDragRatio(null);
    onResizeSplit(node.id, next);
    endResizeSession();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };
  // 窗口失焦/指针取消的兜底：否则 is-resizing 会永久残留
  useEffect(() => {
    const stop = () => {
      if (!dragRef.current) return;
      const next = dragRatioRef.current ?? node.ratio;
      dragRef.current = null;
      dragRatioRef.current = null;
      setDragRatio(null);
      onResizeSplit(node.id, next);
      endResizeSession();
    };
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
    };
  }, []);

  return (
    <div
      ref={boxRef}
      className={cn(
        "flex h-full min-h-0 min-w-0",
        row ? "flex-row" : "flex-col",
      )}
    >
      <div
        className="min-h-0 min-w-0 shrink-0 grow-0 overflow-hidden"
        style={{ flexBasis: `${ratio * 100}%` }}
      >
        <PaneNodeView
          node={node.first}
          activePaneId={activePaneId}
          multi={multi}
          onActivatePane={onActivatePane}
          onRestartPane={onRestartPane}
          onResizeSplit={onResizeSplit}
          viewportClassName={viewportClassName}
          visible={visible}
        />
      </div>
      <div
        role="separator"
        aria-orientation={row ? "vertical" : "horizontal"}
        aria-label={row ? "拖动调整左右分屏比例" : "拖动调整上下分屏比例"}
        onPointerDown={begin}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onDoubleClick={() => onResizeSplit(node.id, 0.5)}
        className={cn(
          "group relative shrink-0 touch-none bg-border/60 transition-colors hover:bg-primary/40",
          row ? "w-1.5 cursor-col-resize" : "h-1.5 cursor-row-resize",
        )}
      />
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
        <PaneNodeView
          node={node.second}
          activePaneId={activePaneId}
          multi={multi}
          onActivatePane={onActivatePane}
          onRestartPane={onRestartPane}
          onResizeSplit={onResizeSplit}
          viewportClassName={viewportClassName}
          visible={visible}
        />
      </div>
    </div>
  );
};

const PaneNodeView: FC<{
  node: TerminalPaneNode;
  activePaneId: string | null;
  multi: boolean;
  onActivatePane: (paneId: string) => void;
  onRestartPane: (paneId: string) => void;
  onResizeSplit: (splitId: string, ratio: number) => void;
  viewportClassName?: string;
  visible?: boolean;
}> = ({
  node,
  activePaneId,
  multi,
  onActivatePane,
  onRestartPane,
  onResizeSplit,
  viewportClassName,
  visible,
}) => {
  if (node.kind === "split") {
    return (
      <SplitView
        node={node}
        activePaneId={activePaneId}
        multi={multi}
        onActivatePane={onActivatePane}
        onRestartPane={onRestartPane}
        onResizeSplit={onResizeSplit}
        viewportClassName={viewportClassName}
        visible={visible}
      />
    );
  }
  const active = node.id === activePaneId;
  return (
    <div
      onPointerDownCapture={(event) => {
        // 右键/中键等不抢聚焦；只有主键点视口才切 active pane
        if (event.button === 0) onActivatePane(node.id);
      }}
      onFocusCapture={() => onActivatePane(node.id)}
      className={cn(
        "relative h-full min-h-0 min-w-0 overflow-hidden",
        multi && active && "ring-1 ring-inset ring-primary/40",
      )}
    >
      <ShellViewport
        sessionId={node.sessionId}
        onRestart={() => onRestartPane(node.id)}
        className={viewportClassName}
        visible={visible}
      />
    </div>
  );
};

export const TerminalPaneView: FC<TerminalPaneViewProps> = ({
  panes,
  activePaneId,
  onActivatePane,
  onRestartPane,
  onResizeSplit,
  className,
  viewportClassName,
  visible = true,
}) => (
  <div className={cn("h-full min-h-0 min-w-0", className)}>
    <PaneNodeView
      node={panes}
      activePaneId={activePaneId}
      multi={countTerminalPanes(panes) > 1}
      onActivatePane={onActivatePane}
      onRestartPane={onRestartPane}
      onResizeSplit={onResizeSplit}
      viewportClassName={viewportClassName}
      visible={visible}
    />
  </div>
);
