"use client";

/**
 * 空状态：全应用共用一套。
 *
 * 两种尺寸：
 *   panel   —— 大阅读区（收件箱详情栏）用，点阵云 + 14 方格图标底；
 *   compact —— 内容区内的空态（资料库、市场目录）用，只有图标底。
 *
 * 约定：标题说清「没有什么」，描述给下一步，动作最多一个主按钮。
 * 同一屏里不要两个元素同时宣告同一件空事（列表栏说了，详情栏就只说明自己会显示什么）。
 */
import type { FC, ReactNode } from "react";
import { cn } from "@/lib/utils";

export type EmptyStateProps = {
  icon?: ReactNode;
  /** 与 icon 二选一：整幅线稿插画（大空态用），尺寸由调用方给 */
  illustration?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  size?: "panel" | "compact";
  /** dashed = 设置页的「还没有」框：虚线容器 + 无图标底 + 13px 说明 */
  frame?: "none" | "dashed";
  className?: string;
};

export const EmptyState: FC<EmptyStateProps> = ({
  icon,
  illustration,
  title,
  description,
  action,
  size = "compact",
  frame = "none",
  className,
}) => {
  const panel = size === "panel";
  const dashed = frame === "dashed";
  return (
    <div
      className={cn(
        "text-muted-foreground flex flex-col items-center justify-center px-6 text-center",
        dashed
          ? "rounded-2xl border border-dashed border-border/70 bg-muted/40 py-10"
          : panel
            ? "h-full"
            : "py-16",
        className,
      )}
    >
      {illustration ? (
        <div className="mb-3 grid place-items-center">
          <div className="relative">{illustration}</div>
        </div>
      ) : dashed ? (
        icon ? (
          <div className="mb-2 grid place-items-center [&_svg]:size-5">{icon}</div>
        ) : null
      ) : (
        <div className="mb-4 grid place-items-center">
          <span
            className={cn(
              "bg-primary/5 text-primary ring-border/70 grid place-items-center rounded-2xl ring-1 ring-inset",
              panel ? "size-14" : "size-12",
            )}
          >
            {icon}
          </span>
        </div>
      )}
      <p className="text-foreground/90 text-sm font-medium leading-6">{title}</p>
      {description ? (
        <p
          className={cn(
            "mt-1 max-w-sm leading-5",
            dashed ? "text-ui" : "text-xs",
          )}
        >
          {description}
        </p>
      ) : null}
      {action ? (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {action}
        </div>
      ) : null}
    </div>
  );
};