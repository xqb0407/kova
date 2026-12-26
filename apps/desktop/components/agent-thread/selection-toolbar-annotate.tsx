"use client";

/**
 * 划词工具栏的「添加注释」入口：点开图2 注释弹层（评论可选），确认后把
 * 「原文 + 评论」存进当前线程的草稿注释 store（输入框出现「N 条注释」胶囊，
 * 消息里对应文字高亮）。
 *
 * 取词口径与辅助会话/复制一致：Root 的 onMouseDown 已 preventDefault 保住
 * 选区，但平台差异下 click 时选区可能塌陷，因此在 mousedown 先抓一份快照
 * （含相对消息文本的字符偏移，供重渲后重新定位高亮）。
 */
import { useAuiState } from "@assistant-ui/react";
import { QuoteIcon } from "lucide-react";
import { useRef, type FC } from "react";
import { openChatAnnotationPopover } from "@/lib/composer/chat-annotation-store";
import { cn } from "@/lib/utils";

type CapturedSelection = {
  messageId: string;
  text: string;
  startOffset: number;
  endOffset: number;
  rect: { left: number; top: number; width: number; height: number };
};

/** 某边界点在消息元素纯文本流里的字符偏移（与 TreeWalker 拼接结果同口径） */
function textOffsetWithin(
  root: HTMLElement,
  node: Node,
  offset: number,
): number {
  const probe = document.createRange();
  probe.selectNodeContents(root);
  probe.setEnd(node, offset);
  return probe.toString().length;
}

function messageElementOf(node: Node): HTMLElement | null {
  const el =
    node instanceof HTMLElement ? node : (node.parentElement ?? null);
  return el?.closest<HTMLElement>("[data-message-id]") ?? null;
}

function captureSelection(): CapturedSelection | null {
  try {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      return null;
    }
    const range = selection.getRangeAt(0);
    const raw = range.toString();
    const text = raw.trim();
    if (!text) return null;
    const startMessage = messageElementOf(range.startContainer);
    const endMessage = messageElementOf(range.endContainer);
    if (!startMessage || startMessage !== endMessage) return null;
    const messageId = startMessage.getAttribute("data-message-id");
    if (!messageId) return null;

    const rawStart = textOffsetWithin(
      startMessage,
      range.startContainer,
      range.startOffset,
    );
    const rawEnd = textOffsetWithin(
      startMessage,
      range.endContainer,
      range.endOffset,
    );
    const leading = raw.length - raw.trimStart().length;
    const trailing = raw.length - raw.trimEnd().length;
    const startOffset = rawStart + leading;
    const endOffset = Math.max(startOffset, rawEnd - trailing);

    const rect = range.getBoundingClientRect();
    if (!Number.isFinite(rect.width) || rect.width <= 0) return null;
    return {
      messageId,
      text,
      startOffset,
      endOffset,
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
    };
  } catch {
    return null;
  }
}

export const SelectionToolbarAnnotate: FC<{ className?: string }> = ({
  className,
}) => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const capturedRef = useRef<CapturedSelection | null>(null);

  const handleClick = () => {
    const captured = capturedRef.current ?? captureSelection();
    capturedRef.current = null;
    if (!captured || !threadId) return;
    // 先清选区：工具栏随 selectionchange 收起，注释弹层由独立宿主承载
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      /* 选区 API 不可用时忽略 */
    }
    openChatAnnotationPopover({ threadId, ...captured });
  };

  return (
    <button
      type="button"
      data-slot="selection-toolbar-annotate"
      onMouseDown={() => {
        capturedRef.current = captureSelection();
      }}
      onClick={handleClick}
      className={cn(
        "text-popover-foreground hover:bg-accent flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm transition-colors",
        className,
      )}
    >
      <QuoteIcon className="size-3.5" />
      添加注释
    </button>
  );
};
