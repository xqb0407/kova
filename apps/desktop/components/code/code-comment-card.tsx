"use client";

/**
 * 已提交、待发送的代码评论卡片：挂在评论范围末行下方（CodeMirror block
 * widget / diff annotation）。与输入框芯片共用 code-comment-store，删除
 * 卡片时会同步移除芯片。
 */
import type { FC } from "react";
import { BotIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import type { CodeCommentEntry } from "@/lib/composer/code-comment-store";
import { useCodeCommentMaxWidth } from "./use-code-comment-width";

function severityClass(severity: number): string {
  if (severity === 0) {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  if (severity === 1) {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  }
  if (severity === 2) {
    return "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300";
  }
  if (severity === 3) {
    return "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300";
  }
  return "border-border bg-muted text-foreground/80";
}

/** 标题旁小色点：只留一个极小的来源/严重级提示，卡片本体保持中性。 */
function accentDotClass(entry: CodeCommentEntry): string {
  if (entry.severity === 0) return "bg-destructive";
  if (entry.severity === 1) return "bg-amber-500";
  if (entry.severity === 2) return "bg-sky-500";
  if (entry.severity === 3) return "bg-violet-500";
  if (entry.source === "agent") return "bg-sky-500";
  if (entry.readOnly) return "bg-emerald-500";
  return "bg-blue-500";
}

export const CodeCommentCard: FC<{
  entry: CodeCommentEntry;
  onDelete?: (id: string) => void;
}> = ({ entry, onDelete }) => {
  const t = useT();
  // 长行不换行时注解容器会被撑到整条横向滚动宽度，卡片按可见宽度收住
  const { ref, maxWidth } = useCodeCommentMaxWidth<HTMLDivElement>();
  const rangeLabel =
    entry.startLine === entry.endLine
      ? t("chat.codeComment.cardLine", { line: entry.startLine })
      : t("chat.codeComment.cardRange", {
          start: entry.startLine,
          end: entry.endLine,
        });
  const isAgent = entry.source === "agent";

  return (
    <div
      ref={ref}
      data-slot="code-comment-card"
      data-comment-id={entry.id}
      data-comment-source={entry.source ?? "user"}
      className="bg-muted/30 my-1.5 rounded-lg border border-border/60 px-3 py-2.5 text-ui"
      style={maxWidth ? { maxWidth } : undefined}
    >
      <div className="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
        <span
          aria-hidden="true"
          className={`size-1.5 shrink-0 rounded-full ${accentDotClass(entry)}`}
        />
        {entry.severity !== undefined ? (
          <span
            className={`shrink-0 rounded border px-1 text-2xs font-medium ${severityClass(entry.severity)}`}
          >
            P{entry.severity}
          </span>
        ) : null}
        {isAgent ? (
          <>
            <BotIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="shrink-0 font-medium text-foreground/70">
              {t("chat.codeComment.sourceAgent")}
            </span>
          </>
        ) : entry.readOnly ? (
          <span className="shrink-0 font-medium text-foreground/60">
            {t("chat.codeComment.sent")}
          </span>
        ) : null}
        <span className="shrink-0">{rangeLabel}</span>
        {entry.deleted ? (
          <span className="shrink-0 text-amber-600 dark:text-amber-400">
            · {t("chat.codeComment.deleted")}
          </span>
        ) : null}
      </div>
      {entry.title ? (
        <div className="mb-1 text-ui font-medium text-foreground">
          {entry.title}
        </div>
      ) : null}
      {entry.comment ? (
        <div className="text-ui leading-relaxed whitespace-pre-wrap text-foreground/85">
          {entry.comment}
        </div>
      ) : null}
      {!entry.readOnly && onDelete ? (
        <div className="mt-1 flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-muted-foreground h-6 gap-1 px-1.5 text-xs"
            onClick={() => onDelete(entry.id)}
          >
            <Trash2Icon className="size-3.5" />
            {t("chat.codeComment.delete")}
          </Button>
        </div>
      ) : null}
    </div>
  );
};
