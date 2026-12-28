"use client";

/**
 * 评论芯片详情 Dialog（挂在 composer 树里）：监听芯片派发的
 * kova:code-comment-open，从 code-comment-store 取完整评论展示。
 * 芯片本身只显示路径/行号 + 预览，完整正文只在这里出现。
 */
import { useEffect, useState, type FC } from "react";
import { CopyIcon, MessageSquareTextIcon } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "@/components/ui/toast";
import { t, useT } from "@/lib/i18n";
import {
  OPEN_CODE_COMMENT_EVENT,
  getCodeComment,
  type CodeCommentEntry,
} from "@/lib/composer/code-comment-store";

function copyText(text: string): void {
  const done = () =>
    toast.add({ title: t("chat.codeComment.copied"), type: "success" });
  const fallback = () => {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if (ok) done();
    } catch {
      /* 静默失败 */
    }
  };
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).then(done).catch(fallback);
  } else {
    fallback();
  }
}

export const CodeCommentDialogHost: FC = () => {
  const t = useT();
  const [entry, setEntry] = useState<CodeCommentEntry | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onOpen = (event: Event) => {
      const id = String((event as CustomEvent<unknown>).detail ?? "");
      if (!id) return;
      const found = getCodeComment(id);
      if (!found) return;
      setEntry(found);
      setOpen(true);
    };
    window.addEventListener(OPEN_CODE_COMMENT_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_CODE_COMMENT_EVENT, onOpen);
  }, []);

  const rangeLabel = entry
    ? entry.startLine === entry.endLine
      ? t("chat.codeComment.line", { line: entry.startLine })
      : t("chat.codeComment.range", {
          start: entry.startLine,
          end: entry.endLine,
        })
    : "";

  const codeLines = entry?.selectedText
    ? entry.selectedText.split(/\r?\n/)
    : [];
  const firstLineNumber = entry?.startLine ?? 1;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className="max-h-[86vh] gap-3 sm:max-w-4xl"
        data-slot="code-comment-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2 font-mono text-sm">
            <MessageSquareTextIcon className="text-muted-foreground size-4 shrink-0" />
            {entry?.path ? (
              <Tooltip>
                <TooltipTrigger render={<span className="truncate" />}>
                  {entry.path}
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  <p>{entry.path}</p>
                </TooltipContent>
              </Tooltip>
            ) : null}
          </DialogTitle>
          <DialogDescription>
            {rangeLabel}
            {entry?.deleted ? ` · ${t("chat.codeComment.deleted")}` : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 gap-3 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
          {/* 源码快照：行号从评论起始行开始，长行横向滚动 */}
          <section className="flex min-h-0 min-w-0 flex-col gap-1.5">
            <div className="text-muted-foreground text-xs">
              {t("chat.codeComment.source")}
            </div>
            <div className="bg-muted/25 min-h-40 flex-1 overflow-auto overscroll-contain rounded-lg border">
              {codeLines.length > 0 ? (
                <pre className="min-w-max p-3 font-mono text-xs leading-5">
                  {codeLines.map((line, index) => (
                    <div key={index} className="flex">
                      <span className="text-muted-foreground w-10 shrink-0 pr-3 text-right select-none">
                        {firstLineNumber + index}
                      </span>
                      <code className="whitespace-pre">{line || " "}</code>
                    </div>
                  ))}
                </pre>
              ) : (
                <div className="text-muted-foreground p-3 text-xs">
                  {t("chat.codeComment.sourceUnavailable")}
                </div>
              )}
            </div>
          </section>

          {/* 评论正文：与源码同高、各自滚动 */}
          <section className="flex min-h-0 min-w-0 flex-col gap-1.5">
            <div className="text-muted-foreground text-xs">
              {t("chat.codeComment.comment")}
            </div>
            <div className="bg-background min-h-40 flex-1 overflow-auto overscroll-contain rounded-lg border px-3 py-2 text-sm leading-relaxed whitespace-pre-wrap">
              {entry?.comment}
            </div>
          </section>
        </div>

        <div className="flex items-center justify-end gap-2">
          {entry?.comment ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-xs"
              onClick={() => copyText(entry.comment)}
            >
              <CopyIcon className="size-3.5" />
              {t("chat.codeComment.copy")}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            className="h-7 px-3 text-xs"
            onClick={() => setOpen(false)}
          >
            {t("chat.codeComment.close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
