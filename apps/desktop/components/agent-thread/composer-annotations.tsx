"use client";

/**
 * 输入框上方的划词注释芯片（恢复之前的灰色「N 条注释」胶囊）：
 * 草稿里有划词注释时出现；悬浮或点击展开预览列表（原文 + 评论），
 * 每条可编辑评论或删除；删除会同步摘掉消息里的角标与高亮
 * （AnnotationHighlightSync 监听同一 store）。
 */
import { useEffect, useRef, useState, type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import { MessageSquareTextIcon, PencilIcon, XIcon } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { useT } from "@/lib/i18n";
import type { ChatAnnotation } from "@/lib/composer/chat-annotation";
import {
  openChatAnnotationEditPopover,
  removeChatAnnotation,
} from "@/lib/composer/chat-annotation-store";
import {
  chatAnnotationStoreKey,
  useChatAnnotations,
} from "@/lib/composer/use-chat-annotations";
import { AnnotationEditForm } from "./annotation-edit-form";

const HOVER_CLOSE_DELAY_MS = 140;

export const ComposerAnnotations: FC = () => {
  const t = useT();
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const annotations = useChatAnnotations(threadId);
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const closeTimer = useRef<number | null>(null);

  const key = chatAnnotationStoreKey(threadId ?? "");

  const cancelClose = () => {
    if (closeTimer.current === null) return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  const scheduleClose = () => {
    // 编辑中保持弹层常驻，避免鼠标移出丢草稿
    if (editingId) return;
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };
  useEffect(() => cancelClose, []);
  useEffect(() => {
    if (annotations.length === 0) {
      setOpen(false);
      setEditingId(null);
    }
  }, [annotations.length]);
  useEffect(() => {
    if (editingId && !annotations.some((entry) => entry.id === editingId)) {
      setEditingId(null);
    }
  }, [annotations, editingId]);

  if (annotations.length === 0) return null;

  const editingIndex = editingId
    ? annotations.findIndex((entry) => entry.id === editingId)
    : -1;
  const editing: ChatAnnotation | null =
    editingIndex >= 0 ? (annotations[editingIndex] ?? null) : null;
  const title =
    annotations.length === 1
      ? t("chat.annotation.titleOne")
      : t("chat.annotation.titleMany", { count: annotations.length });

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setEditingId(null);
  };

  const startEditing = (annotation: ChatAnnotation) => {
    cancelClose();
    // 优先定位到消息里对应的数字角标处编辑；角标不在视口内时退回弹层内编辑
    if (threadId) {
      const marker = document.querySelector<HTMLElement>(
        `[data-slot="aui_chat-annotation-marker"][data-annotation-id="${CSS.escape(annotation.id)}"]`,
      );
      const rect = marker?.getBoundingClientRect();
      if (
        rect &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight &&
        rect.right > 0 &&
        rect.left < window.innerWidth
      ) {
        setOpen(false);
        setEditingId(null);
        openChatAnnotationEditPopover({
          threadId,
          annotationId: annotation.id,
          rect: {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          },
        });
        return;
      }
    }
    setEditingId(annotation.id);
  };

  const remove = (id: string) => {
    removeChatAnnotation(key, id);
    if (editingId === id) setEditingId(null);
  };

  return (
    <div
      data-slot="aui_composer-annotations"
      className="flex w-full items-center px-1"
    >
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger
          onPointerEnter={() => {
            cancelClose();
            setOpen(true);
          }}
          onPointerLeave={scheduleClose}
          render={
            <button
              type="button"
              data-slot="aui_composer-annotations-chip"
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full bg-muted/70 px-2.5 text-xs text-foreground transition-colors hover:bg-muted"
            >
              <MessageSquareTextIcon className="size-3.5 shrink-0" />
              {title}
            </button>
          }
        />
        <PopoverContent
          side="top"
          align="start"
          sideOffset={6}
          data-slot="composer-annotations-popover"
          className="w-96 max-w-[calc(100vw-2rem)] gap-2 p-3"
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleClose}
        >
          {editing ? (
            <AnnotationEditForm
              threadKey={key}
              annotation={editing}
              onSaved={() => {
                setEditingId(null);
                setOpen(false);
              }}
              onDeleted={() => setEditingId(null)}
              onCancel={() => setEditingId(null)}
            />
          ) : (
            <div className="flex flex-col gap-0.5">
              {annotations.map((annotation, index) => (
                <div
                  key={annotation.id}
                  data-slot="composer-annotation-row"
                  className="hover:bg-hover flex items-start gap-2 rounded-md px-2 py-1.5"
                >
                  <span className="bg-primary text-primary-foreground mt-0.5 flex size-4.5 shrink-0 items-center justify-center rounded-tl-full rounded-tr-full rounded-br-full rounded-bl-none text-[10px] leading-none font-semibold">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-foreground/85 line-clamp-2 text-xs leading-snug italic">
                      {annotation.text}
                    </p>
                    {annotation.comment ? (
                      <p className="text-muted-foreground mt-1 line-clamp-2 text-xs leading-snug whitespace-pre-wrap">
                        {annotation.comment}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <TooltipIconButton
                      tooltip={t("chat.annotation.edit")}
                      side="top"
                      onClick={() => startEditing(annotation)}
                      className="text-muted-foreground hover:text-foreground size-6 rounded-full"
                    >
                      <PencilIcon className="size-3" />
                    </TooltipIconButton>
                    <TooltipIconButton
                      tooltip={t("chat.annotation.delete")}
                      side="top"
                      onClick={() => remove(annotation.id)}
                      className="text-muted-foreground hover:text-foreground size-6 rounded-full"
                    >
                      <XIcon className="size-3.5" />
                    </TooltipIconButton>
                  </div>
                </div>
              ))}
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
};
