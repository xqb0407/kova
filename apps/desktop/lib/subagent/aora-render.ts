"use client";

/**
 * 子智能体 Aora 渲染支撑（引擎运行时）。
 *
 * ⚠️ 这个模块静态 import 了 @aora-bot/react（引擎约 1.1 MB），**只能动态 import**：
 * - SubagentAvatar 的 Aora 分支走 lazy 组件；
 * - CodeMirror 芯片在需要时异步 import 生成静态帧；
 * - 选择器相册同理。
 *
 * 主题包按相册懒加载（每套约 140–172 KB），installTheme 幂等；静态帧按
 * 「头像值 + 画风/变体 + 状态 + 尺寸」缓存，列表/芯片重复渲染不会反复跑引擎。
 */
import {
  installTheme,
  isThemeInstalled,
  renderStaticSvgDataUrl,
  type CharacterMarkProps,
  type CharacterState,
  type ColorId,
  type ShapeId,
  type ThemePackage,
} from "@aora-bot/react";
import {
  aoraAlbum,
  aoraAvatarRef,
  subagentAoraAgent,
  type AoraThemeCard,
} from "./aora-avatars";

type ThemeLoader = () => Promise<ThemePackage>;

/** 显式列出七套主题的子路径：比引擎 manifest 的 load() 更利于打包器切 chunk */
const THEME_LOADERS: Record<string, ThemeLoader> = {
  halloween: () => import("@aora-bot/react/themes/halloween").then((m) => m.HALLOWEEN),
  christmas: () => import("@aora-bot/react/themes/christmas").then((m) => m.CHRISTMAS),
  "spring-festival": () =>
    import("@aora-bot/react/themes/spring-festival").then((m) => m.SPRING_FESTIVAL),
  "mid-autumn": () => import("@aora-bot/react/themes/mid-autumn").then((m) => m.MID_AUTUMN),
  easter: () => import("@aora-bot/react/themes/easter").then((m) => m.EASTER),
  summer: () => import("@aora-bot/react/themes/summer").then((m) => m.SUMMER),
  valentine: () => import("@aora-bot/react/themes/valentine").then((m) => m.VALENTINE),
};

/** 测试用：确认手写 loader 覆盖了目录里的每一套主题 */
export const AORA_THEME_LOADER_IDS: readonly string[] = Object.freeze(
  Object.keys(THEME_LOADERS),
);

const installed = new Set<string>();

/** 确保主题包已安装（幂等）。未知/不支持的主题抛错，由 UI 回落到 Bot 图标。 */
export async function ensureAoraTheme(themeId: string): Promise<void> {
  if (installed.has(themeId) || isThemeInstalled(themeId)) {
    installed.add(themeId);
    return;
  }
  const load = THEME_LOADERS[themeId];
  if (!load) throw new Error(`未知的 Aora 主题：${themeId}`);
  installTheme(await load());
  installed.add(themeId);
}

export type AoraAvatarRenderInfo = {
  value: string | undefined;
  /** 主题角色（显式选择）或 null（按名称自动） */
  card: AoraThemeCard | null;
  /** Aora 身份（默认 shape/color 由精选 cast 组合确定） */
  agent: ReturnType<typeof subagentAoraAgent>;
  shape: ShapeId;
  color: ColorId;
  /** 画风系列（主题签名画风；默认 vector） */
  styleId: CharacterMarkProps["styleId"];
  /** 画风 variant（doodle/felt/papercut…；默认 solid） */
  variant: string;
  /** 非默认脸型（主题角色可能自带；缺省 cute） */
  face?: CharacterMarkProps["face"];
  /** 线脸鼻子（缺省不画） */
  nose?: CharacterMarkProps["nose"];
};

/**
 * 解析出渲染所需的身份：显式主题角色用目录里的 shape/color；默认用
 * DEFAULT_AORA_PRESETS 里按名称哈希选出的 cast 组合。显式主题会先确保
 * 主题包已安装。
 */
export async function resolveAoraAvatarRender(
  value: string | undefined | null,
  name: string,
): Promise<AoraAvatarRenderInfo> {
  const ref = aoraAvatarRef(value);
  // 核心 roster 是引擎内建，不需要安装主题包
  if (ref && ref.album.id !== "core") await ensureAoraTheme(ref.album.id);
  const agent = subagentAoraAgent(name);
  return {
    value: ref?.value,
    card: ref?.card ?? null,
    agent,
    shape: (ref?.card.shape ?? agent.shape) as ShapeId,
    color: (ref?.colorOverride?.id ?? ref?.card.color ?? agent.color) as ColorId,
    styleId: (ref?.album.style ?? "vector") as CharacterMarkProps["styleId"],
    variant: ref?.album.variant ?? "solid",
    face: ref?.card.face as CharacterMarkProps["face"] | undefined,
    nose: ref?.card.nose as CharacterMarkProps["nose"] | undefined,
  };
}

const STATIC_CACHE_LIMIT = 128;
const STATIC_CACHE = new Map<string, string>();

function cacheStatic(key: string, src: string): void {
  if (STATIC_CACHE.size >= STATIC_CACHE_LIMIT) {
    const oldest = STATIC_CACHE.keys().next().value;
    if (oldest) STATIC_CACHE.delete(oldest);
  }
  STATIC_CACHE.set(key, src);
}

function staticKey(
  info: Pick<
    AoraAvatarRenderInfo,
    "value" | "agent" | "styleId" | "variant" | "face" | "nose"
  >,
  state: CharacterState,
  sizePx: number,
): string {
  return `${info.value ?? `auto:${info.agent.id}`}|${info.styleId}|${info.variant}|${info.face ?? ""}|${info.nose ?? ""}|${state}|${sizePx}`;
}

/**
 * 生成一张静态帧的 data URL（不启动动画引擎）。主题未安装会先安装；
 * 结果按「头像值/默认身份 + 画风/变体 + 状态 + 尺寸」缓存。
 */
export async function renderAoraAvatarDataUrl(
  value: string | undefined | null,
  name: string,
  options: { state?: CharacterState; sizePx?: number } = {},
): Promise<string> {
  const state = options.state ?? "idle";
  const sizePx = options.sizePx ?? 96;
  const info = await resolveAoraAvatarRender(value, name);
  const key = staticKey(info, state, sizePx);
  const cached = STATIC_CACHE.get(key);
  if (cached) {
    // 触碰一下：Map 的插入序当 LRU 用，频繁出现的老头像不被优先淘汰
    STATIC_CACHE.delete(key);
    STATIC_CACHE.set(key, cached);
    return cached;
  }
  const src = renderStaticSvgDataUrl({
    shape: info.shape,
    color: info.color,
    style: info.styleId,
    variant: info.variant,
    face: info.face,
    nose: info.nose,
    state,
    sizePx,
  });
  cacheStatic(key, src);
  return src;
}

const ALBUM_CACHE = new Map<string, ReadonlyArray<{ card: AoraThemeCard; src: string }>>();

/** 网格预览用 solid：doodle/felt 等签名变体单张可到 ~70 KB，42px 格子读不出纹理 */
const PREVIEW_VARIANT = "solid";

type AlbumPreview = { card: AoraThemeCard; src: string };

type AlbumGeneration = {
  controller: AbortController;
  waiters: number;
  settled: boolean;
  promise: Promise<ReadonlyArray<AlbumPreview>>;
};

/** 同一相册/尺寸的生成只跑一份；多个 picker 同时打开时共享进行中的任务 */
const ALBUM_INFLIGHT = new Map<string, AlbumGeneration>();

async function generateAoraAlbumPreviews(
  themeId: string,
  sizePx: number,
  key: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<AlbumPreview>> {
  const album = aoraAlbum(themeId);
  if (!album) return [];
  if (album.id !== "core") await ensureAoraTheme(themeId);
  if (signal.aborted) return [];

  const previews: AlbumPreview[] = [];
  // 目录里的 cards 是 as const 字面量，这里按接口读可选的 face/nose
  for (const card of album.cards as readonly AoraThemeCard[]) {
    if (signal.aborted) return [];
    previews.push({
      card,
      src: renderStaticSvgDataUrl({
        shape: card.shape as ShapeId,
        color: card.color as ColorId,
        style: album.style as CharacterMarkProps["styleId"],
        variant: PREVIEW_VARIANT,
        face: card.face as CharacterMarkProps["face"] | undefined,
        nose: card.nose as CharacterMarkProps["nose"] | undefined,
        state: "idle" as const,
        sizePx,
      }),
    });
    if (previews.length % 6 === 0) {
      await new Promise<void>((resolve) => {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => resolve());
        } else {
          setTimeout(resolve, 0);
        }
      });
      if (signal.aborted) return [];
    }
  }
  ALBUM_CACHE.set(key, previews);
  return previews;
}

/**
 * 相册网格的静态预览：一次安装主题，批量生成该相册所有角色的 idle 帧。
 * 结果按相册 + 尺寸缓存，切页签不重复跑引擎。
 *
 * 缩略图统一用 solid 变体：doodle/felt 等签名画风单张可到 ~70 KB，42px 格子
 * 读不出纹理；选中后的实际头像仍走主题签名画风。每 6 张让出一帧——逐张同步
 * 渲染 23 张会卡住弹层，分帧后骨架屏能持续绘制，切换页签不丢响应。
 *
 * 同一相册的并发生成共享一份任务；`signal` 只取消**调用方的等待**，最后一个
 * 调用方离开时才 abort 内部生成（不会因为一个 picker 关掉就影响另一个）。
 */
export async function renderAoraAlbumPreviews(
  themeId: string,
  sizePx = 64,
  options: { signal?: AbortSignal } = {},
): Promise<ReadonlyArray<AlbumPreview>> {
  const callerSignal = options.signal;
  if (callerSignal?.aborted) return [];
  const key = `${themeId}|${sizePx}|${PREVIEW_VARIANT}`;
  const cached = ALBUM_CACHE.get(key);
  if (cached) return cached;

  let generation = ALBUM_INFLIGHT.get(key);
  if (!generation) {
    const controller = new AbortController();
    const created: AlbumGeneration = {
      controller,
      waiters: 0,
      settled: false,
      promise: Promise.resolve([]),
    };
    created.promise = generateAoraAlbumPreviews(
      themeId,
      sizePx,
      key,
      controller.signal,
    ).finally(() => {
      created.settled = true;
      if (ALBUM_INFLIGHT.get(key) === created) ALBUM_INFLIGHT.delete(key);
    });
    ALBUM_INFLIGHT.set(key, created);
    generation = created;
  }

  generation.waiters += 1;
  try {
    if (!callerSignal) return await generation.promise;

    const result = await Promise.race([
      generation.promise,
      new Promise<"aborted">((resolve) => {
        if (callerSignal.aborted) resolve("aborted");
        else
          callerSignal.addEventListener("abort", () => resolve("aborted"), {
            once: true,
          });
      }),
    ]);
    return result === "aborted" ? [] : result;
  } finally {
    generation.waiters -= 1;
    if (generation.waiters <= 0 && !generation.settled) {
      generation.controller.abort();
      // 立刻摘掉，后来者不会接到一个正在 abort 的旧任务
      if (ALBUM_INFLIGHT.get(key) === generation) ALBUM_INFLIGHT.delete(key);
    }
  }
}
