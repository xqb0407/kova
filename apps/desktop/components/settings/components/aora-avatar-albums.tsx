"use client";

/**
 * Aora 主题相册的角色网格（lazy）：一次安装该主题包，批量生成 64px 静态
 * 预览帧。只有切到某个相册时才会加载对应主题（每套约 140–172 KB）。
 *
 * 单独拆文件是为了让引擎/主题包不进头像选择器的主 chunk——SubagentAvatarPicker
 * 通过 next/dynamic 在打开相册时才拉起它。
 */
import * as React from "react";
import type { FC } from "react";
import { CheckIcon } from "lucide-react";
import {
  CharacterMark,
  renderStaticSvgDataUrl,
  type CharacterMarkProps,
} from "@aora-bot/react";
import { cn } from "@/lib/utils";
import { useLocale, useT } from "@/lib/i18n";
import {
  aoraAlbum,
  aoraAvatarRef,
  aoraAvatarValue,
  aoraCardLabel,
  type AoraThemeCard,
} from "@/lib/subagent/aora-avatars";
import { renderAoraAlbumPreviews } from "@/lib/subagent/aora-render";

export const AoraAvatarAlbumGrid: FC<{
  themeId: string;
  /** 当前头像值，用于高亮 */
  selectedValue?: string;
  onSelect: (value: string) => void;
}> = ({ themeId, selectedValue, onSelect }) => {
  const t = useT();
  const locale = useLocale();
  const [previews, setPreviews] = React.useState<
    ReadonlyArray<{ card: AoraThemeCard; src: string }> | null
  >(null);
  const [error, setError] = React.useState<string | null>(null);
  /** 只给鼠标悬浮/键盘聚焦的那一格起动画引擎，其余保持静态图 */
  const [hoveredId, setHoveredId] = React.useState<string | null>(null);
  const album = aoraAlbum(themeId);
  const selectedAora = aoraAvatarRef(selectedValue);

  React.useEffect(() => {
    let live = true;
    const controller = new AbortController();
    setPreviews(null);
    setError(null);
    setHoveredId(null);
    void renderAoraAlbumPreviews(themeId, 48, {
      signal: controller.signal,
    }).then(
      (next) => {
        if (live) setPreviews(next);
      },
      (err) => {
        if (live) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      live = false;
      // 切走相册就取消旧生成：只靠 live 拦 setState 的话，旧循环还会继续
      // 占主线程，快速点七个相册会叠出七份预览任务
      controller.abort();
    };
  }, [themeId]);

  if (error) {
    return (
      <p className="text-destructive text-ui leading-5">
        {t("settings.subagents.avatar.albumLoadFailed")}
      </p>
    );
  }

  if (!previews) {
    return (
      <div className="grid grid-cols-7 gap-1.5" aria-hidden>
        {Array.from({ length: 28 }, (_, index) => (
          <span
            key={index}
            className="bg-muted/60 aspect-square animate-pulse rounded-xl motion-reduce:animate-none"
          />
        ))}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-7 gap-1.5">
      {previews.map(({ card, src }) => {
        const value = aoraAvatarValue(themeId, card.id);
        if (!value) return null;
        // 比较卡身份而不是完整值：颜色覆盖会改变 value 的后缀
        const isSelectedCard =
          !!selectedAora &&
          selectedAora.album.id === themeId &&
          selectedAora.card.id === card.id;
        const selected = isSelectedCard;
        const label = aoraCardLabel(card, locale);
        const hovered = hoveredId === card.id;
        // 当前选中的正是这张卡时，悬浮动画/静态缩略图都用用户改过的颜色
        const colorOverride = isSelectedCard
          ? selectedAora?.colorOverride
          : undefined;
        const previewSrc =
          isSelectedCard && colorOverride && album
            ? renderStaticSvgDataUrl({
                shape: card.shape as CharacterMarkProps["shape"],
                color: colorOverride.id as CharacterMarkProps["color"],
                style: album.style as CharacterMarkProps["styleId"],
                variant: "solid",
                face: card.face as CharacterMarkProps["face"] | undefined,
                nose: card.nose as CharacterMarkProps["nose"] | undefined,
                state: "idle",
                sizePx: 48,
              })
            : src;
        return (
          <button
            key={card.id}
            type="button"
            title={label}
            aria-label={label}
            aria-pressed={selected}
            onMouseEnter={() => setHoveredId(card.id)}
            onMouseLeave={() =>
              setHoveredId((current) => (current === card.id ? null : current))
            }
            onFocus={() => setHoveredId(card.id)}
            onBlur={() =>
              setHoveredId((current) => (current === card.id ? null : current))
            }
            onClick={() => onSelect(value)}
            className={cn(
              // 圆角方块 + contain：主题角色（带帽子/道具）比圆形裁切宽，
              // 圆形容器会把两侧切掉；方块留白能完整看到整只吉祥物
              "relative aspect-square overflow-hidden rounded-xl bg-background outline-none transition-[box-shadow,transform]",
              "hover:scale-[1.06] focus-visible:ring-2 focus-visible:ring-primary/60",
              selected ? "ring-primary ring-2" : "ring-border/60 ring-1",
            )}
          >
            {hovered && album ? (
              // 悬浮/聚焦时用真动画替代静态图：一次只起一个引擎
              <span className="block size-full p-0.5">
                <CharacterMark
                  shape={card.shape as CharacterMarkProps["shape"]}
                  color={
                    (colorOverride?.id ?? card.color) as CharacterMarkProps["color"]
                  }
                  styleId={album.style as CharacterMarkProps["styleId"]}
                  variant={album.variant}
                  face={card.face as CharacterMarkProps["face"] | undefined}
                  nose={card.nose as CharacterMarkProps["nose"] | undefined}
                  state="idle"
                  seed={`grid-${themeId}-${card.id}`}
                  sizeCss="100%"
                  autoPause
                  entryEffects={false}
                  className="size-full"
                />
              </span>
            ) : (
              <img
                src={previewSrc}
                alt=""
                draggable={false}
                loading="lazy"
                className="size-full object-contain p-0.5"
              />
            )}
            {selected && (
              <span className="bg-primary text-primary-foreground absolute right-0.5 bottom-0.5 grid size-4 place-items-center rounded-full shadow-sm">
                <CheckIcon className="size-2.5" />
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};
