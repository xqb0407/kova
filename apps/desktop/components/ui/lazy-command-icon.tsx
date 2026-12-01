"use client";

/**
 * 按需加载的 lucide 图标。
 *
 * 单独成模块：`lucide-react/dynamic` 自带全量图标导入表（体积不小），
 * 调用方必须通过 next/dynamic 引入本组件，确保它和导入表只在真正要
 * 显示命令图标时才下载。
 */
import { DynamicIcon, type IconName } from "lucide-react/dynamic";
import type { FC } from "react";
import { cn } from "@/lib/utils";

export const LazyCommandIcon: FC<{
  name: IconName;
  className?: string;
}> = ({ name, className }) => (
  <DynamicIcon
    name={name}
    className={className}
    fallback={() => (
      <span
        aria-hidden
        className={cn(
          "bg-muted/60 block animate-pulse rounded",
          className ?? "size-4",
        )}
      />
    )}
  />
);
