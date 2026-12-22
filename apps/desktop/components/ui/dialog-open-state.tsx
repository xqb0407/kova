"use client";

import * as React from "react";

/**
 * Dialog / AlertDialog 关闭动画期间的内容快照。
 *
 * Base UI 在 open=false 后仍会挂着 Popup 播放退出动画（fade/zoom-out），但调用方
 * 常把 open 派生自数据（open={target !== null}）并在 onOpenChange 里立刻
 * setTarget(null)：数据先被清空，内容重渲染成空标题/空正文，过几十毫秒才淡出，
 * 用户会看到一闪的空白弹窗。这里在 open 期间缓存 children，关闭阶段继续渲染
 * 上一次打开时的内容，等 Popup 真正卸载后自然丢弃。
 */
const DialogOpenContext = React.createContext(true);

function DialogOpenStateProvider({
  open,
  children,
}: {
  open: boolean;
  children: React.ReactNode;
}) {
  return (
    <DialogOpenContext.Provider value={open}>
      {children}
    </DialogOpenContext.Provider>
  );
}

/** Content 内调用：open=false（退出动画中）返回上一次 open 时的 children */
function useDialogContentSnapshot<T>(children: T): T {
  const open = React.useContext(DialogOpenContext);
  const lastChildrenRef = React.useRef(children);
  if (open) lastChildrenRef.current = children;
  return open ? children : lastChildrenRef.current;
}

/**
 * Root 用：镜像受控/非受控 open 状态（含 DialogTrigger/Close 的非受控路径），
 * 供 Provider 判断当前是否处于关闭动画；不改变调用方 onOpenChange 语义。
 */
function useMirroredOpen<D>(
  open: boolean | undefined,
  defaultOpen: boolean | undefined,
  onOpenChange: ((open: boolean, details: D) => void) | undefined,
): { open: boolean; handleOpenChange: (open: boolean, details: D) => void } {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(
    defaultOpen ?? false,
  );
  const actualOpen = open ?? uncontrolledOpen;
  const handleOpenChange = React.useCallback(
    (next: boolean, details: D) => {
      if (open === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next, details);
    },
    [open, onOpenChange],
  );
  return { open: actualOpen, handleOpenChange };
}

export { DialogOpenStateProvider, useDialogContentSnapshot, useMirroredOpen };
