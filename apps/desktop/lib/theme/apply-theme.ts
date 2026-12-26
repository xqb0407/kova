/**
 * 把 kova-theme v1 文件应用到当前外观。
 *
 * 设置页「导入主题」与 Agent 的 theme_apply 共用这一条路径：主题补丁由
 * serialize.ts 的 themeFileToPatch 生成，壁纸动作在这里落 localStorage，
 * 避免两条入口对“带图/不带图/删除壁纸”产生不同行为。
 */
import { patchUiPrefs, flushUiPrefs, syncWallpaperImage } from "../settings/ui-prefs";
import { themeFileWarnings } from "./theme-summary";
import { themeFileToPatch, type ThemeFile } from "./serialize";
import {
  clearWallpaperImages,
  clearWallpaperSource,
  saveWallpaperImage,
} from "./wallpaper";

export type ApplyThemeResult =
  | {
      ok: true;
      wallpaper: "keep" | "configure" | "replace" | "remove";
      warnings: string[];
    }
  | { ok: false; code: "wallpaper-save"; error: string };

export function applyThemeFileToPrefs(file: ThemeFile): ApplyThemeResult {
  const { patch, wallpaper } = themeFileToPatch(file);
  let wallpaperState: "keep" | "configure" | "replace" | "remove" = "keep";

  if (wallpaper.type === "remove") {
    clearWallpaperImages();
    syncWallpaperImage();
    patch.wallpaper = null;
    wallpaperState = "remove";
  } else if (wallpaper.type === "replace") {
    if (wallpaper.image) {
      if (!saveWallpaperImage(wallpaper.image)) {
        return {
          ok: false,
          code: "wallpaper-save",
          error:
            "壁纸图保存失败：localStorage 空间不足。请删除旧主题或去掉主题里的壁纸图后重试。",
        };
      }
      // 导入的只是裁剪后的展示图；清掉旧原图，让「调整构图」回落到这张图，
      // 而不是继续用上一个主题留下的另一张壁纸。
      clearWallpaperSource();
      wallpaperState = "replace";
    } else {
      // 只有配置（透明度/模糊/遮罩/区域），保留用户当前图片。
      wallpaperState = "configure";
    }
    syncWallpaperImage();
    patch.wallpaper = wallpaper.config;
  }

  patchUiPrefs(patch);
  // 主题应用后立即落盘：Agent 的工具回执不能停在 180ms 防抖窗口里，
  // 否则窗口马上关闭时“已应用”与实际 localStorage 可能不一致。
  flushUiPrefs();
  return {
    ok: true,
    wallpaper: wallpaperState,
    warnings: themeFileWarnings(file),
  };
}
