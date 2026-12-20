"use client";

/** Aora 相册网格的懒加载壳：主题包/引擎只在打开相册时进 chunk。 */
import dynamic from "next/dynamic";

export const AoraAvatarAlbumGrid = dynamic(
  () =>
    import("@/components/settings/components/aora-avatar-albums").then(
      (mod) => mod.AoraAvatarAlbumGrid,
    ),
  {
    ssr: false,
    loading: () => (
      <div className="grid grid-cols-7 gap-1.5" aria-hidden>
        {Array.from({ length: 28 }, (_, index) => (
          <span
            key={index}
            className="bg-muted/60 aspect-square animate-pulse rounded-xl motion-reduce:animate-none"
          />
        ))}
      </div>
    ),
  },
);
