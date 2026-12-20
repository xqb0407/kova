"use client";

/**
 * 子智能体头像选择器：点头像弹出——按名称自动的 Aora 核心角色 + 七套 Aora
 * 主题相册，外加上传本地图片（按钮选文件或直接拖进来）。
 *
 * 相册页签只切换预览，点角色才写值（与同行的启用开关/模型选择器同款"改即存"）；
 * 浮层不自动关，背后那个头像实时换，用户可以连着试几个再点外面收起。
 *
 * 头像值：
 * - 空串 → 按名称自动的 Aora 角色（默认，不落库）；
 * - `builtin:aora-<themeId>-<castId>` → Aora 主题卡；
 * - `builtin:clay-XX` → 旧版 Clay 预设：只保留渲染兼容，选择器不再提供入口；
 * - `data:image/...` → 上传图片。
 *
 * 两种触发器外观：
 * - tile（默认）：列表行里的小方块，悬浮右下角冒一个小图标提示"能点"；
 * - profile：编辑器里的圆形头像位——与名称同行同高，悬浮压黑色遮罩 + 居中相机。
 *
 * 头像是 kv 覆盖项（见 lib/subagent/subagents.ts setSubagentAvatar），所以内置/
 * 插件这类只读定义同样能换头像；列表行直接落库，编辑器则暂存随保存一起提交。
 */
import * as React from "react";
import type { FC } from "react";
import {
  CameraIcon,
  CheckIcon,
  ImagePlusIcon,
  RotateCcwIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useLocale, useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SubagentAvatar } from "@/components/custom-ui/subagent-avatar";
import { ClaySubagentAvatar } from "@/components/custom-ui/clay-subagent-avatar-lazy";
import { legacyClayId } from "@/lib/subagent/avatar";
import {
  AORA_COLOR_SWATCHES,
  AORA_CORE_ALBUM,
  AORA_THEMES,
  aoraAvatarRef,
  aoraAvatarValue,
  aoraColorLabel,
  aoraThemeLabel,
  type AoraAlbumId,
} from "@/lib/subagent/aora-avatars";
import { AoraAvatarAlbumGrid } from "./aora-avatar-albums-lazy";

type AlbumId = "auto" | AoraAlbumId;

/** 当前头像值 → 打开时默认停留的相册页签；旧 Clay/上传图没有可编辑页签，停在自动 */
function initialAlbum(avatar: string | undefined): AlbumId {
  const aora = aoraAvatarRef(avatar);
  return aora ? aora.album.id : "auto";
}

export const SubagentAvatarPicker: FC<{
  name: string;
  /** 当前头像值；空 = 按名称自动的 Aora 角色 */
  avatar?: string;
  /** 新值；空串 = 恢复默认 */
  onChange: (avatar: string) => void;
  /** 触发按钮的尺寸/圆角覆盖（tile 默认由调用方给 size；profile 默认 size-9） */
  className?: string;
  variant?: "tile" | "profile";
}> = ({ name, avatar, onChange, className, variant = "tile" }) => {
  const t = useT();
  const locale = useLocale();
  // tile 触发器默认静态（列表行多，避免每行起引擎）；悬浮才让吉祥物动起来。
  // profile 是编辑器里唯一的大头像，直接常驻 idle 动画。
  const [previewing, setPreviewing] = React.useState(false);
  const [album, setAlbum] = React.useState<AlbumId>(() => initialAlbum(avatar));
  const albumTabRefs = React.useRef<Partial<Record<AlbumId, HTMLButtonElement | null>>>({});
  // 列表里每行都有一个 picker；用实例 id 避免同时挂载时 tab/tabpanel id 冲突
  const albumPanelId = React.useId();

  // 外部值变化（落库回来/切换条目）时把页签跟过去；只在值变化时触发，
  // 不会打断用户正在浏览但尚未选择的其他相册
  React.useEffect(() => {
    setAlbum(initialAlbum(avatar));
  }, [avatar]);

  const aora = aoraAvatarRef(avatar);
  // 旧版 Clay 值只保留渲染与状态文案，选择器不再提供入口
  const legacyClay = aora ? null : legacyClayId(avatar);
  const isCustom = !!avatar && !aora && legacyClay === null;
  const isAuto = !avatar;

  const statusText = isCustom
    ? t("settings.subagents.avatar.customImage")
    : aora
      ? t("settings.subagents.avatar.aoraTheme", {
          theme: aoraThemeLabel(aora.album, locale),
        })
      : legacyClay
        ? t("settings.subagents.avatar.legacyPreset")
        : t("settings.subagents.avatar.defaultAuto");

  const trigger =
    variant === "profile" ? (
      <PopoverTrigger
        render={
          <button
            type="button"
            title={t("settings.subagents.avatar.change")}
            aria-label={t("settings.subagents.avatar.changeAria", { name })}
            onMouseEnter={() => setPreviewing(true)}
            onMouseLeave={() => setPreviewing(false)}
            className={cn(
              // 与输入框同高（h-9）、与名称同一行；整圆裁切——悬浮遮罩盖在圆内
              "group/avatar relative size-9 shrink-0 overflow-hidden rounded-full outline-none",
              "focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:ring-offset-2",
              className,
            )}
          />
        }
      >
        <SubagentAvatar
          name={name}
          avatar={avatar}
          fallback="plain"
          className="size-full rounded-[inherit]"
          iconClassName="text-muted-foreground size-5"
          animated
        />
        {/* 悬浮遮罩 + 居中相机：个人资料头像的通行做法（GitHub/Twitter 同款） */}
        <span className="absolute inset-0 grid place-items-center bg-black/40 opacity-0 transition-opacity group-hover/avatar:opacity-100">
          <CameraIcon className="size-4 text-white" />
        </span>
      </PopoverTrigger>
    ) : (
      <PopoverTrigger
        render={
          <button
            type="button"
            title={t("settings.subagents.avatar.change")}
            aria-label={t("settings.subagents.avatar.changeAria", { name })}
            onMouseEnter={() => setPreviewing(true)}
            onMouseLeave={() => setPreviewing(false)}
            className={cn(
              "group/avatar relative shrink-0 overflow-hidden rounded-xl outline-none transition-shadow",
              "hover:ring-2 hover:ring-primary/40 focus-visible:ring-2 focus-visible:ring-primary/60",
              className,
            )}
          />
        }
      >
        <SubagentAvatar
          name={name}
          avatar={avatar}
          className="size-full rounded-[inherit]"
          animated={previewing}
        />
        {/* 悬浮角标：提示"这里能点"——头像本身没有可点击的视觉线索 */}
        <span className="bg-background/90 text-foreground pointer-events-none absolute right-0.5 bottom-0.5 grid size-4 place-items-center rounded-full opacity-0 shadow-sm transition-opacity group-hover/avatar:opacity-100">
          <ImagePlusIcon className="size-2.5" />
        </span>
      </PopoverTrigger>
    );

  const albumTabs: ReadonlyArray<{ id: AlbumId; label: string }> = [
    { id: "auto", label: t("settings.subagents.avatar.albumAuto") },
    { id: "core", label: aoraThemeLabel(AORA_CORE_ALBUM, locale) },
    ...AORA_THEMES.map((theme) => ({
      id: theme.id,
      label: aoraThemeLabel(theme, locale),
    })),
  ];

  /** tablist 的方向键/Home/End 导航：选中并移动 roving tabIndex 焦点 */
  const moveAlbumTab = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (
      event.key !== "ArrowRight" &&
      event.key !== "ArrowLeft" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const last = albumTabs.length - 1;
    const nextIndex =
      event.key === "ArrowRight"
        ? (index + 1) % albumTabs.length
        : event.key === "ArrowLeft"
          ? (index - 1 + albumTabs.length) % albumTabs.length
          : event.key === "Home"
            ? 0
            : last;
    const next = albumTabs[nextIndex];
    if (!next) return;
    setAlbum(next.id);
    albumTabRefs.current[next.id]?.focus();
  };

  return (
    <Popover>
      {trigger}
      <PopoverContent
        align="start"
        sideOffset={6}
        className="max-h-[min(70vh,560px)] w-[360px] overflow-y-auto p-3"
      >
        <div className="flex items-baseline justify-between gap-2">
          <span className="shrink-0 text-sm font-medium">
            {t("settings.subagents.avatar.label")}
          </span>
          <span className="text-muted-foreground text-ui min-w-0 truncate leading-5">
            {statusText}
          </span>
        </div>

        {/* 旧版 Clay 当前值：选择器不再提供经典页签，但要让用户看到当前头像
            是哪一张，并给一个显式的「恢复自动」出口 */}
        {legacyClay && (
          <div className="border-border/60 bg-muted/20 mt-2 flex items-center gap-2 rounded-lg border py-1 pr-1 pl-2">
            <span className="bg-background ring-border/60 grid size-6 shrink-0 place-items-center overflow-hidden rounded-md ring-1">
              <ClaySubagentAvatar
                clayId={legacyClay}
                iconClassName="text-muted-foreground size-4"
              />
            </span>
            <span className="text-muted-foreground text-ui min-w-0 flex-1 truncate">
              {t("settings.subagents.avatar.legacyCurrent")}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground h-6 shrink-0 px-2 text-ui leading-5"
              onClick={() => onChange("")}
            >
              {t("settings.subagents.avatar.useAuto")}
            </Button>
          </div>
        )}

        {/* 相册页签：只切预览，点角色才写值 */}
        <div
          className="mt-2.5 flex flex-wrap gap-1"
          role="tablist"
          aria-label={t("settings.subagents.avatar.albumLabel")}
        >
          {albumTabs.map((tab, index) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`${albumPanelId}-tab-${tab.id}`}
              aria-selected={album === tab.id}
              aria-controls={albumPanelId}
              tabIndex={album === tab.id ? 0 : -1}
              ref={(el) => {
                albumTabRefs.current[tab.id] = el;
              }}
              onKeyDown={(event) => moveAlbumTab(event, index)}
              onClick={() => setAlbum(tab.id)}
              className={cn(
                "text-muted-foreground hover:bg-hover inline-flex h-6 shrink-0 items-center rounded-md px-1.5 text-ui leading-5 transition-colors",
                "focus-visible:ring-ring/40 rounded-md outline-none focus-visible:ring-2",
                album === tab.id && "bg-selected text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* 固定高度：主题相册 14–23 张、核心 roster 71 张。主题相册 7×4 行
            正好放下；核心相册超出部分在托盘内滚动，弹层整体高度不跳。 */}
        <div
          id={albumPanelId}
          role="tabpanel"
          aria-labelledby={`${albumPanelId}-tab-${album}`}
          className="mt-2.5 h-[200px] overflow-y-auto p-1"
        >
          {album === "auto" ? (
            <button
              type="button"
              onClick={() => onChange("")}
              aria-pressed={isAuto}
              className={cn(
                // 自动页只有一张卡：用大预览把固定高度的托盘填满，
                // 不再是一行小图标悬在空白中间
                // 用 border 不用 ring：卡片铺满固定高度，ring 画在盒外会被
                // overflow-y-auto 的上下边缘裁掉；border 在盒内，四边完整
                "relative flex h-full w-full flex-col items-center justify-center gap-3 rounded-xl border px-4 text-center transition-colors",
                isAuto
                  ? "border-primary/60 bg-primary/[0.04]"
                  : "border-border/60 hover:bg-muted/40",
              )}
            >
                <SubagentAvatar
                  name={name}
                  className="size-20 shrink-0 rounded-2xl"
                  iconClassName="text-muted-foreground size-8"
                  animated
                />
              <span className="min-w-0">
                <span className="block text-sm leading-5 font-medium">
                  {t("settings.subagents.avatar.autoTitle")}
                </span>
                <span className="text-muted-foreground text-ui mt-0.5 block leading-5">
                  {t("settings.subagents.avatar.autoHint")}
                </span>
              </span>
              {isAuto && (
                <span className="bg-primary text-primary-foreground absolute top-2 right-2 grid size-4 place-items-center rounded-full">
                  <CheckIcon className="size-2.5" />
                </span>
              )}
            </button>
          ) : (
            <AoraAvatarAlbumGrid
              themeId={album}
              selectedValue={avatar}
              onSelect={onChange}
            />
          )}
        </div>

        {/* Aora 角色可改体色；自动/自定义图片/旧 Clay 没有可改的具体角色 */}
        {aora && (
          <div className="mt-3">
            <div className="text-muted-foreground text-ui leading-5">
              {t("settings.subagents.avatar.colorLabel")}
            </div>
            <div
              className="mt-1.5 flex flex-wrap gap-1.5"
              role="group"
              aria-label={t("settings.subagents.avatar.colorLabel")}
            >
              {AORA_COLOR_SWATCHES.map((swatch) => {
                const selected = aora.colorOverride
                  ? aora.colorOverride.code === swatch.code
                  : swatch.id === aora.card.color;
                return (
                  <button
                    key={swatch.code}
                    type="button"
                    title={aoraColorLabel(swatch, locale)}
                    aria-label={aoraColorLabel(swatch, locale)}
                    aria-pressed={selected}
                    onClick={() => {
                      const next =
                        swatch.id === aora.card.color
                          ? aoraAvatarValue(aora.album.id, aora.card.id)
                          : aoraAvatarValue(
                              aora.album.id,
                              aora.card.id,
                              swatch.code,
                            );
                      if (next) onChange(next);
                    }}
                    className={cn(
                      "border-border/60 size-5 rounded-full border outline-none transition-transform",
                      "hover:scale-110 focus-visible:ring-2 focus-visible:ring-primary/60",
                      selected && "ring-2 ring-primary",
                    )}
                    style={{ backgroundColor: swatch.hex }}
                  />
                );
              })}
            </div>
          </div>
        )}
        {isAuto && (
          <p className="text-muted-foreground mt-2 text-ui leading-5">
            {t("settings.subagents.avatar.colorAutoHint")}
          </p>
        )}
        {avatar && !aora && (
          <p className="text-muted-foreground mt-2 text-ui leading-5">
            {t("settings.subagents.avatar.colorUnavailable")}
          </p>
        )}
        {avatar && (
          <div className="mt-3 flex items-center">
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground h-7 gap-1 text-ui leading-5"
              onClick={() => onChange("")}
            >
              <RotateCcwIcon className="size-3.5" />
              {t("settings.subagents.avatar.restoreDefault")}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
};
