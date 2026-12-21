"use client";

/**
 * 子智能体的 Aora 吉祥物头像（引擎运行时组件，只能经 lazy 壳加载）。
 *
 * 两种形态：
 * - 显式主题卡（`builtin:aora-<themeId>-<castId>`）：先按需安装主题包，再用
 *   目录里的 shape/color 渲染，避免主题未装时 cast 查询抛错；
 * - 默认（头像为空）：按名称派生 Aora 核心角色，不依赖任何主题包。
 *
 * 运行中（`animated`）用 CharacterMark 真动画；终态/静态列表用
 * renderStaticSvgDataUrl 生成静态帧，避免每个列表行都起一个引擎。主题加载失败
 * 回落到 Bot 图标。
 */
import * as React from "react";
import type { FC } from "react";
import { BotIcon } from "lucide-react";
import { CharacterMark, type CharacterState } from "@aora-bot/react";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import {
  renderAoraAvatarDataUrl,
  resolveAoraAvatarRender,
  type AoraAvatarRenderInfo,
} from "@/lib/subagent/aora-render";

export const AoraSubagentAvatar: FC<{
  name: string;
  /** 显式头像值；空 = 按名称自动 */
  avatar?: string;
  /** 运行状态对应的表情；不传 = idle */
  characterState?: CharacterState;
  /** 是否播放动画（默认 false：静态帧） */
  animated?: boolean;
  /** 主题/引擎加载失败时的 Bot 图标尺寸/颜色类 */
  iconClassName?: string;
}> = ({ name, avatar, characterState, animated = false, iconClassName }) => {
  const t = useT();
  const [info, setInfo] = React.useState<AoraAvatarRenderInfo | null>(null);
  const [src, setSrc] = React.useState<string | null>(null);
  const [failed, setFailed] = React.useState(false);

  // 身份/主题准备：主题包加载是异步的，失败就回落 Bot 图标
  React.useEffect(() => {
    let live = true;
    // 不急着清空 info/src：改名/换主题时保留上一帧，等新帧 ready 再换，
    // 否则编辑器里每敲一个字都会闪一次脉冲占位。
    setFailed(false);
    void resolveAoraAvatarRender(avatar, name).then(
      (next) => {
        if (live) setInfo(next);
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [avatar, name]);

  // 静态帧：状态/身份变化才重新生成；动画分支不需要
  React.useEffect(() => {
    if (!info || animated) return;
    let live = true;
    setFailed(false);
    void renderAoraAvatarDataUrl(avatar, name, {
      state: characterState ?? "idle",
      sizePx: 96,
    }).then(
      (next) => {
        if (live) setSrc(next);
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [info, avatar, name, characterState, animated]);

  // 加载中保留上一帧（stale-while-revalidate）；真失败则回落 Bot，
  // 不能继续显示旧头像让用户以为新主题已经生效
  if (failed) {
    return (
      <span
        aria-hidden
        title={t("settings.subagents.avatar.loadFailed")}
        className="grid size-full place-items-center"
      >
        <BotIcon
          className={cn("shrink-0", iconClassName ?? "size-1/2")}
        />
      </span>
    );
  }

  if (!info) {
    return (
      <span
        aria-hidden
        className="bg-muted/70 size-full animate-pulse rounded-[inherit] motion-reduce:animate-none"
      />
    );
  }

  if (animated) {
    // 留 6% 内边距：带帽子/道具的主题角色比圆形/圆角容器宽，贴边会被裁掉
    return (
      <span
        className="block size-full p-[6%] select-none"
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
      >
        <CharacterMark
          shape={info.shape}
          color={info.color}
          styleId={info.styleId}
          variant={info.variant}
          face={info.face}
          nose={info.nose}
          state={characterState ?? "idle"}
          seed={info.agent.id}
          sizeCss="100%"
          autoPause
          entryEffects={false}
          className="size-full"
        />
      </span>
    );
  }

  if (!src) {
    return (
      <span
        aria-hidden
        className="bg-muted/70 size-full animate-pulse rounded-[inherit] motion-reduce:animate-none"
      />
    );
  }

  return (
    <img
      src={src}
      alt=""
      draggable={false}
      className="size-full object-contain p-[6%]"
    />
  );
};
