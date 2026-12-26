"use client";

/**
 * 已发送用户消息里的划词注释卡片：序号角标 + 原文（引用样式）+ 评论（若有）。
 * 数据来自消息 content 的 `chatAnnotations` data part（messageProjection 从
 * 隐藏块还原），序号与草稿阶段的 1、2… 角标一致。
 */
import type { FC } from "react";
import type { ChatAnnotation } from "@/lib/composer/chat-annotation";

export const UserChatAnnotations: FC<{
  annotations: readonly ChatAnnotation[];
}> = ({ annotations }) => {
  if (annotations.length === 0) return null;
  return (
    <div data-slot="aui_user-chat-annotations" className="flex flex-col gap-2">
      {annotations.map((annotation, index) => (
        <div
          key={annotation.id}
          data-slot="aui_user-chat-annotation"
          className="flex items-start gap-1.5"
        >
          <span className="bg-primary text-primary-foreground mt-0.5 flex size-4.5 shrink-0 items-center justify-center rounded-tl-full rounded-tr-full rounded-br-full rounded-bl-none text-[10px] leading-none font-semibold">
            {index + 1}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-muted-foreground line-clamp-3 text-sm italic">
              {annotation.text}
            </p>
            {annotation.comment ? (
              <p className="text-foreground/90 mt-1 text-sm whitespace-pre-wrap">
                {annotation.comment}
              </p>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
};
