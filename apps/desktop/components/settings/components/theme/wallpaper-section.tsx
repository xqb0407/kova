"use client";

import { useEffect, useRef, useState, type FC } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Segmented } from "@/components/custom-ui/segmented";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import {
  isDarkMode,
  patchUiPrefs,
  syncWallpaperImage,
  useUiPrefs,
  type WallpaperConfig,
  type WallpaperMode,
  type WallpaperTarget,
} from "@/lib/settings/ui-prefs";
import { WALLPAPER_TARGETS } from "@/lib/theme/types";
import {
  clearWallpaperImages,
  dataUrlToBitmap,
  fileToBitmap,
  getWallpaperSource,
  saveWallpaperImage,
  saveWallpaperSource,
  useWallpaperImage,
} from "@/lib/theme/wallpaper";
import { ImageIcon, TriangleAlertIcon } from "lucide-react";
import { windowSurfaceAspect } from "@/lib/theme/window-surface";
import { wallpaperVeil } from "@/lib/theme/palette";
import { THEME_PRESETS } from "@/lib/theme/presets";
import { cn } from "@/lib/utils";
import { SliderField } from "./slider-field";
import {
  WallpaperCropDialog,
  type WallpaperCropResult,
} from "./wallpaper-crop-dialog";
import { useT } from "@/lib/i18n";

const DEFAULT_WALLPAPER: WallpaperConfig = {
  enabled: true,
  opacity: 100,
  blur: 0,
  dim: 20,
  mode: "both",
  targets: [...WALLPAPER_TARGETS],
};

const MODE_OPTIONS: { value: WallpaperMode; labelKey: string }[] = [
  { value: "both", labelKey: "settings.appearance.modeBoth" },
  { value: "light", labelKey: "settings.appearance.modeLightOnly" },
  { value: "dark", labelKey: "settings.appearance.modeDarkOnly" },
];

const TARGET_OPTIONS: { value: WallpaperTarget; labelKey: string }[] = [
  { value: "chat", labelKey: "settings.appearance.wallpaperTargetChat" },
  { value: "sidebar", labelKey: "settings.appearance.wallpaperTargetSidebar" },
  { value: "pages", labelKey: "settings.appearance.wallpaperTargetPages" },
];

/** 预览块宽度；高度按窗口比例算，再夹在一个可用区间里 */
const PREVIEW_WIDTH = 224;
const PREVIEW_MIN_HEIGHT = 112;
const PREVIEW_MAX_HEIGHT = 168;

type WallpaperPreviewProps = {
  image: string | null;
  config: WallpaperConfig;
  isDark: boolean;
  aspect: number;
};

/**
 * 壁纸效果预览：按真实叠层（窗格底色 → 底图 → 遮罩 → 薄纱）缩进一块小窗，
 * 左边示意侧栏、右边示意会话区，方便看文字压在壁纸上的可读性。
 *
 * 模糊按「预览宽度 / 窗口宽度」等比缩放——40px 的真实模糊直接套在 224px 的
 * 预览里会糊成一团，不再代表实际观感。
 */
function WallpaperPreview({
  image,
  config,
  isDark,
  aspect,
}: WallpaperPreviewProps) {
  const t = useT();
  const modeActive =
    config.mode === "both" || config.mode === (isDark ? "dark" : "light");
  const active = !!image && config.enabled && modeActive;
  const height = Math.min(
    PREVIEW_MAX_HEIGHT,
    Math.max(PREVIEW_MIN_HEIGHT, Math.round(PREVIEW_WIDTH / aspect)),
  );
  const viewportWidth =
    typeof window === "undefined" ? 1440 : window.innerWidth;
  const previewBlur =
    config.blur * (PREVIEW_WIDTH / Math.max(1, viewportWidth));
  const veil = wallpaperVeil(config.opacity);
  const targets =
    config.targets?.length > 0 ? config.targets : WALLPAPER_TARGETS;
  const sidebarOn = targets.includes("sidebar");
  // 预览里主区画的是会话页；只选“其他页面”时主区同样会铺壁纸，按开启处理
  const mainOn = targets.includes("chat") || targets.includes("pages");
  const previewClip =
    sidebarOn && mainOn
      ? undefined
      : sidebarOn
        ? "inset(0 76% 0 0)"
        : mainOn
          ? "inset(0 0 0 24%)"
          : "inset(100% 0 0 0)";
  const inactiveLabel = !image
    ? null
    : !config.enabled
      ? t("settings.appearance.previewOff")
      : !modeActive
        ? t("settings.appearance.previewInactive")
        : null;

  return (
    <div
      role="img"
      aria-label={t("settings.appearance.wallpaperPreview")}
      className={cn(
        "bg-background border-border/60 relative shrink-0 overflow-hidden rounded-lg border shadow-sm",
        !image && "border-dashed",
      )}
      style={{ width: PREVIEW_WIDTH, height }}
    >
      {/* 壁纸关闭/低强度时透出的窗格底色：与真实界面一致（侧栏 surface / 主区 background） */}
      <div className="absolute inset-0 flex">
        <div
          className="w-[24%]"
          style={{ backgroundColor: "var(--surface)" }}
        />
        <div
          className="flex-1"
          style={{ backgroundColor: "var(--background)" }}
        />
      </div>
      {active && image ? (
        <div
          className="absolute inset-0"
          style={previewClip ? { clipPath: previewClip } : undefined}
        >
          <img
            src={image}
            alt=""
            aria-hidden
            draggable={false}
            className="absolute inset-0 size-full scale-105 object-cover"
            style={{
              opacity: config.opacity / 100,
              filter: `blur(${previewBlur.toFixed(1)}px)`,
            }}
          />
          {/* 与 globals.css 的 ::after 同序：薄纱在下，压暗层在上 */}
          <div
            className="absolute inset-0"
            style={{
              background: `color-mix(in oklab, var(--background) ${veil}, transparent)`,
            }}
          />
          <div
            className="absolute inset-0"
            style={{ background: `rgb(0 0 0 / ${config.dim / 100})` }}
          />
        </div>
      ) : null}
      {image ? (
        <WallpaperPreviewMock />
      ) : (
        <div className="text-muted-foreground absolute inset-0 flex flex-col items-center justify-center gap-1">
          <ImageIcon className="size-5" />
          <span className="text-2xs">
            {t("settings.appearance.wallpaperNone")}
          </span>
        </div>
      )}
      {inactiveLabel ? (
        <span className="bg-background/80 text-muted-foreground border-border/60 absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border px-2 py-0.5 text-2xs font-medium whitespace-nowrap backdrop-blur-sm">
          {inactiveLabel}
        </span>
      ) : image ? (
        <span className="bg-background/55 text-muted-foreground absolute top-1.5 right-1.5 rounded px-1.5 py-0.5 text-2xs font-medium backdrop-blur-sm">
          {t("settings.appearance.previewBadge")}
        </span>
      ) : null}
    </div>
  );
}

/** 预览里的示意界面：左侧栏 + 会话区，只画线条和气泡，不承载真实内容 */
function WallpaperPreviewMock() {
  return (
    <div aria-hidden className="absolute inset-0 flex">
      <div className="border-foreground/10 flex w-[24%] flex-col gap-1 border-r p-1.5">
        <div className="bg-foreground/40 mb-0.5 size-1.5 rounded-full" />
        <div className="bg-foreground/30 h-1 w-3/4 rounded-full" />
        <div className="bg-foreground/20 h-1 w-2/3 rounded-full" />
        <div className="bg-foreground/20 h-1 w-4/5 rounded-full" />
        <div className="bg-foreground/20 h-1 w-3/5 rounded-full" />
        <div className="bg-foreground/20 h-1 w-2/3 rounded-full" />
        <div className="mt-auto flex flex-col gap-1">
          <div className="bg-foreground/20 h-1 w-1/2 rounded-full" />
          <div className="bg-foreground/20 h-1 w-1/3 rounded-full" />
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {/* 会话顶栏：和真实 Header 一样用一道很淡的 border-b 与正文分开 */}
        <div className="border-foreground/10 flex h-5 shrink-0 items-center border-b px-2">
          <div className="bg-foreground/40 h-1.5 w-2/5 rounded-full" />
        </div>
        <div className="flex flex-1 flex-col gap-1.5 p-2">
          <div className="bg-foreground/15 mt-0.5 ml-auto h-3.5 w-1/2 rounded-md" />
          <div className="bg-foreground/25 h-1 w-4/5 rounded-full" />
          <div className="bg-foreground/25 h-1 w-3/5 rounded-full" />
          <div className="bg-foreground/10 h-5 w-full rounded-md" />
          <div className="bg-foreground/25 h-1 w-3/4 rounded-full" />
          <div className="border-foreground/10 bg-background/50 mt-auto h-4 w-full rounded-md border" />
        </div>
      </div>
    </div>
  );
}

/**
 * 壁纸区：上传 → 按窗口比例裁剪构图 → 存本地；随后可调模糊/遮罩/透明度/
 * 生效模式。图片放 localStorage（见 lib/theme/wallpaper），这里只负责交互
 * 与写 prefs。主题自带壁纸时（用户未传图）预览内置图：上传即覆盖，参数
 * 一旦调整就以用户配置为准（内置观感只是缺省值）。
 */
export const WallpaperSection: FC = () => {
  const t = useT();
  const prefs = useUiPrefs();
  const themeWallpaper = THEME_PRESETS[prefs.themePreset]?.wallpaper ?? null;
  const storedImage = useWallpaperImage();
  const config = prefs.wallpaper ?? themeWallpaper?.config ?? DEFAULT_WALLPAPER;
  const targets =
    config.targets?.length > 0 ? config.targets : [...WALLPAPER_TARGETS];
  // 服务端渲染时没有 localStorage；挂载后再显示图片，保证首帧 DOM 与服务端一致。
  // 否则壁纸缩略图会在水合时造成 img ↔ 占位图不一致，React 会整树重建。
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const image = mounted ? (storedImage ?? themeWallpaper?.image ?? null) : null;
  const usingThemeWallpaper = mounted && !storedImage && !!themeWallpaper;
  const aspect = windowSurfaceAspect();
  const isDark = isDarkMode(prefs);
  const [crop, setCrop] = useState<{ bitmap: ImageBitmap; url: string } | null>(
    null,
  );
  const fileRef = useRef<HTMLInputElement>(null);

  const closeCrop = () => {
    setCrop((current) => {
      if (current?.url.startsWith("blob:")) URL.revokeObjectURL(current.url);
      current?.bitmap.close?.();
      return null;
    });
  };

  const patchWallpaper = (patch: Partial<WallpaperConfig>) => {
    patchUiPrefs({ wallpaper: { ...config, ...patch } });
  };

  /** 多选铺设区域：至少保留一个，避免出现“选了壁纸但哪都不显示” */
  const toggleTarget = (value: WallpaperTarget, checked: boolean) => {
    const next = WALLPAPER_TARGETS.filter((target) =>
      checked
        ? target === value || targets.includes(target)
        : target !== value && targets.includes(target),
    );
    if (next.length === 0) return;
    patchWallpaper({ targets: [...next] });
  };

  const setWallpaperPrefs = (next: WallpaperConfig) => {
    patchUiPrefs({ wallpaper: next });
  };

  const onPickFile = async (file: File) => {
    try {
      const bitmap = await fileToBitmap(file);
      setCrop({ bitmap, url: URL.createObjectURL(file) });
    } catch {
      toast.error(t("settings.appearance.wallpaperReadError"));
    }
  };

  const onEditCrop = async () => {
    const source = getWallpaperSource() ?? image;
    if (!source) return;
    try {
      const bitmap = await dataUrlToBitmap(source);
      setCrop({ bitmap, url: source });
    } catch {
      toast.error(t("settings.appearance.wallpaperSourceError"));
    }
  };

  const onCropApply = ({ display, source }: WallpaperCropResult) => {
    if (!saveWallpaperImage(display)) {
      toast.error(t("settings.appearance.wallpaperSaveError"));
      closeCrop();
      return;
    }
    // 原图只用于再次构图，存不下不算失败
    saveWallpaperSource(source);
    syncWallpaperImage();
    setWallpaperPrefs({ ...config, enabled: true });
    closeCrop();
    toast.success(t("settings.appearance.wallpaperUpdated"));
  };

  const remove = () => {
    clearWallpaperImages();
    syncWallpaperImage();
    // 主题自带壁纸时不能落回 null——那会让内置图立刻回来，要显式记一笔「已关闭」
    patchUiPrefs({
      wallpaper: themeWallpaper
        ? {
            enabled: false,
            opacity: 100,
            blur: 0,
            dim: 0,
            mode: "both",
            targets: [...WALLPAPER_TARGETS],
          }
        : null,
    });
    toast.success(t("settings.appearance.wallpaperRemoved"));
  };

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">{t("settings.appearance.wallpaperTitle")}</h2>
      <div className="bg-muted/50 rounded-2xl p-3">
        <div className="flex items-center gap-4">
          <WallpaperPreview
            image={image}
            config={config}
            isDark={isDark}
            aspect={aspect}
          />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">
              {usingThemeWallpaper
                ? t("settings.appearance.wallpaperThemeSet")
                : image
                  ? t("settings.appearance.wallpaperSet")
                  : t("settings.appearance.wallpaperAdd")}
            </div>
            <div className="text-muted-foreground mt-0.5 text-ui leading-relaxed">
              {usingThemeWallpaper
                ? t("settings.appearance.wallpaperThemeDesc")
                : t("settings.appearance.wallpaperDesc")}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => fileRef.current?.click()}
            >
              {image ? t("settings.appearance.wallpaperChange") : t("settings.appearance.wallpaperAddBtn")}
            </Button>
            {storedImage && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => void onEditCrop()}
              >
                {t("settings.appearance.wallpaperAdjust")}
              </Button>
            )}
            {image && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-muted-foreground"
                onClick={remove}
              >
                {t("settings.appearance.wallpaperRemove")}
              </Button>
            )}
          </div>
        </div>

        {image && (
          <div className="border-border/60 mt-3 flex flex-col gap-0.5 border-t pt-2">
            {/* 参数与显示是两条线：enabled 关 / 明暗模式不匹配时窗口不渲染壁纸，
                但参数保留（重新打开/切模式即恢复）。之前只有预览缩略图上的小徽标
                提示这个状态，用户会当成「没壁纸了却还能配置」的 bug——这里给出
                明确的原因说明。 */}
            {!config.enabled && (
              <div className="border-amber-500/30 bg-amber-500/10 mt-2 flex items-start gap-2 rounded-xl border px-4 py-3 text-sm leading-relaxed text-amber-900 dark:text-amber-200">
                <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
                <span>{t("settings.appearance.wallpaperDisabledNotice")}</span>
              </div>
            )}
            {config.enabled &&
              config.mode !== "both" &&
              config.mode !== (isDark ? "dark" : "light") && (
                <div className="border-amber-500/30 bg-amber-500/10 mt-2 flex items-start gap-2 rounded-xl border px-4 py-3 text-sm leading-relaxed text-amber-900 dark:text-amber-200">
                  <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
                  <span>
                    {t("settings.appearance.wallpaperModeNotice", {
                      mode: config.mode === "dark" ? t("settings.appearance.dark") : t("settings.appearance.light"),
                      current: isDark ? t("settings.appearance.dark") : t("settings.appearance.light"),
                    })}
                  </span>
                </div>
              )}
            <SettingRow label={t("settings.appearance.wallpaperEnable")} desc={t("settings.appearance.wallpaperEnableDesc")}>
              <Switch
                checked={config.enabled}
                onCheckedChange={(checked) =>
                  patchWallpaper({ enabled: checked })
                }
              />
            </SettingRow>
            <SettingRow
              label={t("settings.appearance.wallpaperTargets")}
              desc={t("settings.appearance.wallpaperTargetsDesc")}
            >
              <div
                className="flex items-center gap-3"
                role="group"
                aria-label={t("settings.appearance.wallpaperTargets")}
              >
                {TARGET_OPTIONS.map((option) => {
                  const checked = targets.includes(option.value);
                  return (
                    <label
                      key={option.value}
                      className="flex cursor-pointer items-center gap-1.5 text-ui leading-5 whitespace-nowrap"
                    >
                      <Checkbox
                        checked={checked}
                        disabled={checked && targets.length <= 1}
                        onCheckedChange={(value) =>
                          toggleTarget(option.value, value === true)
                        }
                        aria-label={t(option.labelKey)}
                      />
                      {t(option.labelKey)}
                    </label>
                  );
                })}
              </div>
            </SettingRow>
            <SettingRow label={t("settings.appearance.wallpaperBlur")} desc={t("settings.appearance.wallpaperBlurDesc")}>
              <SliderField
                min={0}
                max={40}
                value={config.blur}
                onChange={(blur) => patchWallpaper({ blur })}
                minLabel={t("settings.appearance.blurClear")}
                maxLabel={t("settings.appearance.blurSoft")}
                formatValue={(value) => `${value}px`}
              />
            </SettingRow>
            <SettingRow label={t("settings.appearance.wallpaperDim")} desc={t("settings.appearance.wallpaperDimDesc")}>
              <SliderField
                min={0}
                max={80}
                value={config.dim}
                onChange={(dim) => patchWallpaper({ dim })}
                minLabel={t("settings.appearance.dimNone")}
                maxLabel={t("settings.appearance.dimStrong")}
                formatValue={(value) => `${value}%`}
              />
            </SettingRow>
            <SettingRow label={t("settings.appearance.wallpaperOpacity")} desc={t("settings.appearance.wallpaperOpacityDesc")}>
              <SliderField
                min={20}
                max={100}
                value={config.opacity}
                onChange={(opacity) => patchWallpaper({ opacity })}
                minLabel={t("settings.appearance.opacityLight")}
                maxLabel={t("settings.appearance.opacitySolid")}
                formatValue={(value) => `${value}%`}
              />
            </SettingRow>
            <SettingRow label={t("settings.appearance.wallpaperMode")} desc={t("settings.appearance.wallpaperModeDesc")}>
              <Segmented
                value={config.mode}
                options={MODE_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) }))}
                onChange={(mode) => patchWallpaper({ mode })}
              />
            </SettingRow>
          </div>
        )}
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void onPickFile(file);
        }}
      />

      <WallpaperCropDialog
        open={!!crop}
        url={crop?.url ?? null}
        bitmap={crop?.bitmap ?? null}
        onOpenChange={(open) => {
          if (!open) closeCrop();
        }}
        onApply={onCropApply}
      />
    </section>
  );
};
