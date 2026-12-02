"use client";

import { useState, type FC } from "react";
import {
  ChevronDownIcon,
  FileCodeIcon,
  MessageSquareTextIcon,
} from "lucide-react";
import { useT } from "@/lib/i18n";
import { getWorkspace } from "@/lib/workspace/workspace-store";
import { openOrFocusFileTab } from "@/lib/panels/panel-tabs";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { CodeCommentEntry } from "@/lib/composer/code-comment-store";

function pathLeaf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/**
 * 用户消息的评论入口：紧凑的「N 条代码评论」按钮 + 浮层列表。
 * 不往审查面板顶部堆汇总：点某一条直接打开文件并落在原始行号，评论卡片
 * 就显示在代码行下方；浮层只做多文件/多评论时的选择器。
 */
export const UserCodeComments: FC<{
  comments: readonly CodeCommentEntry[];
}> = ({ comments }) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (comments.length === 0) return null;
  const title =
    comments.length === 1
      ? t("chat.codeComment.titleOne")
      : t("chat.codeComment.titleMany", { count: comments.length });

  const openComment = (entry: CodeCommentEntry) => {
    const workspace = getWorkspace();
    if (!workspace) return;
    openOrFocusFileTab(
      workspace,
      entry.path,
      pathLeaf(entry.path),
      entry.startLine,
    );
    window.dispatchEvent(new Event("agent-panel:open"));
    setOpen(false);
  };

  return (
    <div className="col-span-full col-start-1 row-start-2 flex justify-end">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="border-border/60 bg-background/70 text-muted-foreground hover:bg-muted/40 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs"
            >
              <MessageSquareTextIcon className="size-3.5 shrink-0" />
              <span className="text-foreground/85">{title}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
            </button>
          }
        />
        <PopoverContent align="end" className="w-80 max-w-[calc(100vw-2rem)] p-1">
          <div className="flex flex-col">
            {comments.map((entry) => {
              const lines =
                entry.startLine === entry.endLine
                  ? t("chat.codeComment.line", { line: entry.startLine })
                  : t("chat.codeComment.range", {
                      start: entry.startLine,
                      end: entry.endLine,
                    });
              return (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => openComment(entry)}
                  className="hover:bg-muted/50 flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left"
                >
                  <FileCodeIcon className="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <span className="text-foreground truncate text-xs font-medium">
                        {pathLeaf(entry.path)}
                      </span>
                      <span className="text-muted-foreground shrink-0 text-2xs">
                        {lines}
                      </span>
                    </div>
                    <div className="text-muted-foreground truncate text-2xs">
                      {entry.path}
                    </div>
                    {entry.comment.trim() ? (
                      <div className="text-foreground/80 mt-0.5 line-clamp-2 text-xs whitespace-pre-wrap">
                        {entry.comment}
                      </div>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
};
