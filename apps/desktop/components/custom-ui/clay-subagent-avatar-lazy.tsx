"use client";

/** 旧版 Clay 头像的懒加载壳：DiceBear/core + clay.json 只在遇到历史值时进 chunk。 */
import dynamic from "next/dynamic";

export const ClaySubagentAvatar = dynamic(
  () =>
    import("@/components/custom-ui/clay-subagent-avatar").then(
      (mod) => mod.ClaySubagentAvatar,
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
