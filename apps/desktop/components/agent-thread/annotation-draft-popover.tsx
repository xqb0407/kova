"use client";

/**
 * 划词「添加注释」后的注释弹层（图2）：评论可选，确认后写入草稿注释 store。
 *
 * 宿主挂在 Thread 根内、SelectionToolbar 之外——点进 textarea 会让浏览器
 * 选区塌陷、工具栏随 selectionchange 卸载，弹层不能跟着工具栏陪葬。
 * 用选区矩形做虚拟锚点，向上弹出并带箭头。
 */
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type FC,
  type KeyboardEvent,
} from "react";
import { useAuiState } from "@assistant-ui/react";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { useT } from "@/lib/i18n";
import {
  closeChatAnnotationPopover,
  getChatAnnotationPopover,
  subscribeChatAnnotationPopover,
  addChatAnnotation,
} from "@/lib/composer/chat-annotation-store";
import { chatAnnotationStoreKey } from "@/lib/composer/use-chat-annotations";
import { AnnotationCommentField } from "./annotation-comment-field";
import { focusComposer } from "./cm-composer-input";

export const AnnotationDraftPopover: FC = () => {
  const t = useT();
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const state = useSyncExternalStore(
    subscribeChatAnnotationPopover,
    getChatAnnotationPopover,
    () => null,
  );
  const active = state && state.threadId === threadId ? state : null;
  const [comment, setComment] = useState("");

  // 每次打开重置评论（同一选区重复打开也是新草稿）
  useEffect(() => {
    setComment("");
  }, [state]);

  // 切线程/卸载时收掉本线程遗留的弹层状态
  useEffect(() => {
    return () => {
      const current = getChatAnnotationPopover();
      if (current && current.threadId === threadId) {
        closeChatAnnotationPopover();
      }
    };
  }, [threadId]);

  const submit = () => {
    if (!active) return;
    addChatAnnotation(chatAnnotationStoreKey(active.threadId), {
      messageId: active.messageId,
      text: active.text,
      comment: comment.trim(),
      startOffset: active.startOffset,
      endOffset: active.endOffset,
    });
    closeChatAnnotationPopover();
    focusComposer();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeChatAnnotationPopover();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    const keyCode = (event.nativeEvent as unknown as { keyCode?: number })
      .keyCode;
    if (event.nativeEvent.isComposing || keyCode === 229) return;
    event.preventDefault();
    submit();
  };

  return (
    <Popover
      open={active !== null}
      onOpenChange={(open) => {
        if (!open) closeChatAnnotationPopover();
      }}
    >
      {active ? (
        <PopoverContent
          data-slot="chat-annotation-popover"
          anchor={{
            getBoundingClientRect: () =>
              new DOMRect(
                active.rect.left,
                active.rect.top,
                active.rect.width,
                active.rect.height,
              ),
          }}
          side="top"
          align="center"
          sideOffset={12}
          collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
          className="w-[min(27rem,calc(100vw-2rem))] gap-0 border-0 bg-transparent p-0 shadow-none"
        >
          <AnnotationCommentField
            value={comment}
            onChange={setComment}
            onKeyDown={handleKeyDown}
            placeholder={t("chat.annotation.placeholder")}
            actionLabel={t("chat.annotation.submit")}
            onAction={submit}
          />
        </PopoverContent>
      ) : null}
    </Popover>
  );
};
