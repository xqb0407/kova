"use client";

/**
 * 旧版 Clay 子智能体头像（DiceBear 运行时，只能经 lazy 壳加载）。
 *
 * 只给历史 `builtin:clay-XX` 值做兼容渲染；选择器已不再提供 Clay 入口。
 * 未知 id / 生成失败回落 Bot 图标。
 */
import * as React from "react";
import type { FC } from "react";
import { BotIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { builtinAvatarSrc } from "@/lib/subagent/clay-avatar";

export const ClaySubagentAvatar: FC<{
  /** 裸 Clay id（`clay-XX`，不含 `builtin:` 前缀） */
  clayId: string;
  /** 回落 Bot 图标尺寸/颜色类 */
  iconClassName?: string;
}> = ({ clayId, iconClassName }) => {
  const src = React.useMemo(() => builtinAvatarSrc(clayId), [clayId]);

  if (!src) {
    return (
      <BotIcon
        aria-hidden
        className={cn("shrink-0", iconClassName ?? "size-1/2")}
      />
    );
  }

  return (
    <img src={src} alt="" draggable={false} className="size-full object-contain" />
  );
};
