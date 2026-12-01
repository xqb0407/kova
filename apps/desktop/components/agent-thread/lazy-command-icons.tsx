"use client";

/**
 * 斜杠菜单用的懒加载图标映射。
 *
 * 这里只放 212 个轻量包装组件（名字来自 manifest），不 import 任何图标；
 * 真正渲染某个命令图标时才通过 next/dynamic 拉取 LazyCommandIcon 及其
 * lucide 动态导入表，并且只加载用到的那枚图标。
 */
import dynamic from "next/dynamic";
import type { FC } from "react";
import type { IconName } from "lucide-react/dynamic";
import { COMMAND_ICON_CHOICES } from "@/lib/commands/command-icons";

const LazyIcon = dynamic(
  () =>
    import("@/components/ui/lazy-command-icon").then(
      (m) => m.LazyCommandIcon,
    ),
  {
    ssr: false,
    loading: () => (
      <span
        aria-hidden
        className="bg-muted/60 block size-3.5 animate-pulse rounded"
      />
    ),
  },
);

const lazyCommandIcon = (name: IconName): FC<{ className?: string }> =>
  function CommandIcon({ className }) {
    return <LazyIcon name={name} className={className} />;
  };

export const LAZY_COMMAND_ICON_MAP: Record<
  string,
  FC<{ className?: string }>
> = Object.fromEntries(
  COMMAND_ICON_CHOICES.map(({ key, name }) => [key, lazyCommandIcon(name)]),
);
