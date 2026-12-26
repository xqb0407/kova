"use client";

/**
 * 注释编辑表单（「编辑注释」弹层内容）：评论输入框 + 底部
 * 左删除 / 右取消、保存。Enter 保存、Shift+Enter 换行、Esc 取消。
 */
import { useEffect, useState, type FC, type KeyboardEvent } from "react";
import { Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/lib/i18n";
import type { ChatAnnotation } from "@/lib/composer/chat-annotation";
import {
  removeChatAnnotation,
  updateChatAnnotation,
} from "@/lib/composer/chat-annotation-store";

export const AnnotationEditForm: FC<{
  threadKey: string;
  annotation: ChatAnnotation;
  onSaved: () => void;
  onDeleted: () => void;
  onCancel: () => void;
}> = ({ threadKey, annotation, onSaved, onDeleted, onCancel }) => {
  const t = useT();
  const [draft, setDraft] = useState(annotation.comment);

  useEffect(() => {
    setDraft(annotation.comment);
  }, [annotation.id, annotation.comment]);

  const save = () => {
    updateChatAnnotation(threadKey, annotation.id, {
      comment: draft.trim(),
    });
    onSaved();
  };

  const remove = () => {
    removeChatAnnotation(threadKey, annotation.id);
    onDeleted();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    const keyCode = (event.nativeEvent as unknown as { keyCode?: number })
      .keyCode;
    if (event.nativeEvent.isComposing || keyCode === 229) return;
    event.preventDefault();
    save();
  };

  return (
    <>
      <Textarea
        autoFocus
        rows={1}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t("chat.annotation.editPlaceholder")}
        style={{ maxHeight: 160 }}
        className="min-h-0 max-h-40 resize-none overflow-y-auto overscroll-contain rounded-none border-0 bg-transparent p-0 text-sm shadow-none focus-visible:border-0 focus-visible:bg-transparent focus-visible:ring-0 dark:bg-transparent"
      />
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("chat.annotation.delete")}
          className="text-muted-foreground hover:text-foreground size-8 rounded-full"
          onClick={remove}
        >
          <Trash2Icon className="size-4.5" />
        </Button>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-8 rounded-full px-4 text-sm"
            onClick={onCancel}
          >
            {t("common.action.cancel")}
          </Button>
          <Button
            type="button"
            className="h-8 rounded-full px-4 text-sm"
            onClick={save}
          >
            {t("chat.annotation.save")}
          </Button>
        </div>
      </div>
    </>
  );
};
