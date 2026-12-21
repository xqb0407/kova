"use client";

/**
 * 子智能体头像：Aora 主题卡 / 按名称自动的 Aora 核心角色 / 经典 Clay 预设 /
 * 上传的 data URL，四类值统一在这里分流。没设头像时不再是灰圈或通用机器人，
 * 而是按名称派生的一只 Aora 吉祥物（见 aora-avatars.ts）。
 *
 * Aora 分支走 lazy 壳（引擎约 1.1 MB，首次出现才加载）；Clay/data URL 走
 * 现有 <img>。`characterState`/`animated` 只在 Aora 上生效——运行中的子智能体
 * 可以播 working 动画，终态用同状态静态帧。
 *
 * 图片加载失败（文件被清理/预设被删）才按 `fallback` 回落：
 * - "tile"（默认）：名称散列色块 + Bot 图标——设置页列表那种有底色的方块；
 * - "plain"：裸 Bot 图标——聊天侧工具行/快速查看里与其它工具图标并排。
 *
 * 尺寸与圆角都由父容器的 className 下发（与 LetterAvatar 同一约定）：
 * `className` 控制外层盒子，`iconClassName` 控制回落 Bot 图标的大小。
 */
import type { CharacterState } from "@aora-bot/react";
import * as React from "react";
import type { CSSProperties, FC } from "react";
import { BotIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { hueFromName } from "@/lib/ui/name-hue";
import { resolveSubagentAvatar } from "@/lib/subagent/avatar";
import { AoraSubagentAvatar } from "./aora-subagent-avatar-lazy";
import { ClaySubagentAvatar } from "./clay-subagent-avatar-lazy";

/**
 * mention iconMap 用的闭包图标组件工厂：每个子代理条目一个专属键
 * （`agent-avatar:<名字>`），组件闭包捕获名字与头像值——iconMap 的组件只收
 * className，拿不到条目数据，只能这样按条目造组件。本文件是 .tsx，JSX 写在这。
 */
export function subagentAvatarIconComponent(
  name: string,
  avatar: string | undefined,
): FC<{ className?: string }> {
  const Icon: FC<{ className?: string }> = ({ className }) => (
    <SubagentAvatar
      name={name}
      avatar={avatar}
      fallback="plain"
      className={cn("rounded-full", className)}
      iconClassName={className}
    />
  );
  return Icon;
}

export const SubagentAvatar: FC<{
  name: string;
  avatar?: string;
  /** 外层盒子：尺寸/圆角在这里给（如 "size-10 rounded-xl"、"size-4 rounded-md"） */
  className?: string;
  /** 回落 Bot 图标的尺寸/颜色类（tile 默认占盒子一半；plain 必须自己给尺寸） */
  iconClassName?: string;
  fallback?: "tile" | "plain";
  /** Aora 运行状态对应表情；Clay/上传图片忽略 */
  characterState?: CharacterState;
  /** Aora 是否播放动画（默认 false；运行中的行传 true） */
  animated?: boolean;
}> = ({
  name,
  avatar,
  className,
  iconClassName,
  fallback = "tile",
  characterState,
  animated = false,
}) => {
  const resolved = resolveSubagentAvatar(avatar);
  // 记住"坏掉的 src"而不是布尔：avatar 换新值后自然重试，不用手动复位
  const [brokenSrc, setBrokenSrc] = React.useState<string | null>(null);

  if (resolved.kind === "clay") {
    return (
      <span
        aria-hidden
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
        className={cn(
          "relative grid shrink-0 place-items-center overflow-hidden rounded-[inherit] select-none",
          className,
        )}
      >
        <ClaySubagentAvatar
          clayId={resolved.id}
          iconClassName={iconClassName}
        />
      </span>
    );
  }

  if (resolved.kind === "aora-theme" || resolved.kind === "aora-auto") {
    return (
      <span
        aria-hidden
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
        className={cn(
          "relative grid shrink-0 place-items-center overflow-hidden rounded-[inherit] select-none",
          className,
        )}
      >
        <AoraSubagentAvatar
          name={name}
          avatar={resolved.kind === "aora-theme" ? resolved.ref.value : undefined}
          characterState={characterState}
          animated={animated}
          iconClassName={iconClassName}
        />
      </span>
    );
  }

  const src = resolved.src;
  const showImage = brokenSrc !== src;

  if (!showImage && fallback === "plain") {
    return <BotIcon aria-hidden className={cn("shrink-0", iconClassName)} />;
  }

  return (
    <span
      aria-hidden
      draggable={false}
      onDragStart={(event) => event.preventDefault()}
      className={cn(
        "relative grid shrink-0 place-items-center overflow-hidden rounded-[inherit] select-none",
        className,
      )}
    >
      {showImage ? (
        <img
          src={src}
          alt=""
          draggable={false}
          onError={() => setBrokenSrc(src)}
          className="size-full object-cover"
        />
      ) : (
        <span
          style={{ "--av-h": String(hueFromName(name)) } as CSSProperties}
          className={cn(
            "grid size-full place-items-center",
            "bg-[hsl(var(--av-h)_72%_92%)] text-[hsl(var(--av-h)_58%_30%)]",
            "dark:bg-[hsl(var(--av-h)_42%_22%)] dark:text-[hsl(var(--av-h)_62%_84%)]",
          )}
        >
          <BotIcon className={iconClassName ?? "size-1/2"} />
        </span>
      )}
    </span>
  );
};
