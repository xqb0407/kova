/** 在菜单接管焦点之前保存编辑目标。普通输入框和 contenteditable 使用不同的选区 API。 */
export function captureEditTarget(target: HTMLElement) {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const { selectionStart, selectionEnd, selectionDirection } = target;
    return () => {
      if (!target.isConnected) return false;
      target.focus({ preventScroll: true });
      if (selectionStart !== null && selectionEnd !== null && target.selectionStart !== null) {
        target.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined);
      }
      return document.activeElement === target;
    };
  }

  const selection = target.ownerDocument.getSelection();
  const anchor = selection?.anchorNode;
  const focus = selection?.focusNode;
  const anchorOffset = selection?.anchorOffset ?? 0;
  const focusOffset = selection?.focusOffset ?? 0;
  return () => {
    if (!target.isConnected) return false;
    target.focus({ preventScroll: true });
    if (selection && anchor && focus) {
      if (!anchor.isConnected || !focus.isConnected) return false;
      try {
        selection.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
      } catch {
        // 编辑器在菜单打开期间重绘，旧选区已失效。
        return false;
      }
    }
    return document.activeElement === target;
  };
}
