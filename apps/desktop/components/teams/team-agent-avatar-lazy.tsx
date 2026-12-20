"use client";

/**
 * 吉祥物头像的懒加载壳：Aora Bot 引擎体积不小，而团队 UI 不是每个会话都用。
 * 静态 import 会把它拉进主聊天包；这里用 next/dynamic 在首次渲染团队卡/成员卡时
 * 才加载，未加载时给一个同尺寸的脉冲占位，避免布局跳动。
 */
import dynamic from "next/dynamic";

export const TeamAgentAvatar = dynamic(
  () =>
    import("@/components/teams/team-agent-avatar").then((mod) => mod.TeamAgentAvatar),
  {
    ssr: false,
    loading: () => (
      <span aria-hidden className="bg-muted size-5 shrink-0 animate-pulse rounded-full" />
    ),
  },
);
