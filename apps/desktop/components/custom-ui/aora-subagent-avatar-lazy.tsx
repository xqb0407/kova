"use client";

/**
 * Aora 子智能体头像的懒加载壳：引擎约 1.1 MB，而子智能体头像遍布聊天行、
 * 设置页、提及菜单。用 next/dynamic 在第一次出现 Aora 头像时才加载，
 * 未加载时给同尺寸脉冲占位，避免布局跳动。
 */
import dynamic from "next/dynamic";

export const AoraSubagentAvatar = dynamic(
  () =>
    import("@/components/custom-ui/aora-subagent-avatar").then(
      (mod) => mod.AoraSubagentAvatar,
    ),
  {
    ssr: false,
    loading: () => (
      <span
        aria-hidden
        className="bg-muted/70 size-full animate-pulse rounded-[inherit] motion-reduce:animate-none"
      />
    ),
  },
);
