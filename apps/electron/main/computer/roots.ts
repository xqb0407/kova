/**
 * 电脑控制 M1：可投屏窗口枚举（只读）。
 *
 * 这一版用 Electron `desktopCapturer` 拿顶层窗口清单，不依赖原生 helper；
 * 拿不到的信息按 null 回填，等 M2 helper 上线后再补齐 pid / 几何 / 提权标记。
 * 自身窗口（主窗、桌宠、资源管理器…）按 `webContents.getMediaSourceId()`
 * 精确排除——只靠标题匹配会在多语言/同名应用上误伤。
 */
import { BrowserWindow, desktopCapturer } from "electron";

export type CuRoot = {
  /** `window:<id>:0` 形态，desktopCapturer 的稳定窗口 id */
  rootId: string;
  title: string;
  /** M1 无法拿到应用名（desktopCapturer 只给图标），留空串 */
  app: string;
  pid: number | null;
  kind: "window";
  /** 窗口真实几何：M1 未知，M2 由 helper 提供 */
  width: number | null;
  height: number | null;
  /** DPI 缩放：M1 未知，按 1 处理 */
  scale: number;
  /** 应用图标（data URL）；面板窗口切换列表用 */
  icon: string | null;
  capturable: boolean;
};

/** 本应用自己的窗口的媒体源 id（`window:<id>:0`），用于从清单里剔除 */
export function ownMediaSourceIds(): Set<string> {
  const ids = new Set<string>();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      // BrowserWindow 级的零参版本（WebContents 上的同名方法要传一个
      // requestWebContents，语义不同，别混用）
      const id = win.getMediaSourceId();
      if (id) ids.add(id);
    } catch {
      // 窗口正在销毁：忽略
    }
  }
  return ids;
}

/** 清单缓存：面板挂载/切会话/重连都会来问一次，1s 内复用，避免反复抓全部窗口图标 */
let cached: { at: number; result: { roots: CuRoot[]; error?: string } } | null = null;
const LIST_TTL_MS = 1000;

export async function listRoots(force = false): Promise<{ roots: CuRoot[]; error?: string }> {
  if (!force && cached && Date.now() - cached.at < LIST_TTL_MS) return cached.result;
  try {
    const sources = await desktopCapturer.getSources({
      types: ["window"],
      // 列表只用来选窗口，缩略图给个小组寸即可（帧流有独立尺寸）
      thumbnailSize: { width: 96, height: 96 },
      fetchWindowIcons: true,
    });
    const own = ownMediaSourceIds();
    const roots: CuRoot[] = [];
    for (const source of sources) {
      if (own.has(source.id)) continue;
      const title = source.name?.trim();
      if (!title) continue;
      const icon = source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.toDataURL() : null;
      roots.push({
        rootId: source.id,
        title,
        app: "",
        pid: null,
        kind: "window",
        width: null,
        height: null,
        scale: 1,
        icon,
        capturable: true,
      });
    }
    roots.sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
    cached = { at: Date.now(), result: { roots } };
    return cached.result;
  } catch (err) {
    // macOS 未授权屏幕录制时这里通常抛错或给全空剪影：把原因带回面板
    const result = { roots: [], error: err instanceof Error ? err.message : String(err) };
    cached = { at: Date.now(), result };
    return result;
  }
}
