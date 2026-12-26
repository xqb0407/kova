"use client";

/**
 * 消息里数字角标点击后的编辑弹层：复用 AnnotationEditForm，锚定在角标上。
 * 宿主挂在 Thread 根内（角标覆盖层在 body portal，不能把弹层塞进角标按钮里）。
 */
import { useEffect, useSyncExternalStore, type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import { Popover, PopoverContent } from "@/components/ui/popover";
import {
  closeChatAnnotationEditPopover,
  getChatAnnotationEditPopover,
  subscribeChatAnnotationEditPopover,
} from "@/lib/composer/chat-annotation-store";
import {
  chatAnnotationStoreKey,
  useChatAnnotations,
} from "@/lib/composer/use-chat-annotations";
import { AnnotationEditForm } from "./annotation-edit-form";

export const AnnotationEditPopover: FC = () => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const state = useSyncExternalStore(
    subscribeChatAnnotationEditPopover,
    getChatAnnotationEditPopover,
    () => null,
  );
  const annotations = useChatAnnotations(threadId);
  const active = state && state.threadId === threadId ? state : null;
  const index = active
    ? annotations.findIndex((entry) => entry.id === active.annotationId)
    : -1;
  const annotation = index >= 0 ? (annotations[index] ?? null) : null;
  const open = active !== null && annotation !== null;

  // 注释被删掉/发送清空后自动收起
  useEffect(() => {
    if (state && state.threadId === threadId && !annotation) {
      closeChatAnnotationEditPopover();
    }
  }, [state, threadId, annotation]);

  // 切线程/卸载时收掉本线程遗留的弹层状态
  useEffect(() => {
    return () => {
      const current = getChatAnnotationEditPopover();
      if (current && current.threadId === threadId) {
        closeChatAnnotationEditPopover();
      }
    };
  }, [threadId]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) closeChatAnnotationEditPopover();
      }}
    >
      {active && annotation ? (
        <PopoverContent
          data-slot="chat-annotation-edit-popover"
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
          sideOffset={10}
          collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
          className="w-[min(27rem,calc(100vw-2rem))] gap-2.5 p-3.5"
        >
          <AnnotationEditForm
            threadKey={chatAnnotationStoreKey(active.threadId)}
            annotation={annotation}
            onSaved={closeChatAnnotationEditPopover}
            onDeleted={closeChatAnnotationEditPopover}
            onCancel={closeChatAnnotationEditPopover}
          />
        </PopoverContent>
      ) : null}
    </Popover>
  );
};
