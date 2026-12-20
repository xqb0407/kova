/**
 * 子智能体 Aora 头像 · 纯逻辑（无 React / 引擎运行时，可单测）。
 *
 * 头像值两种形态：
 * - 空串/未设置 —— 按名称派生 Aora 核心角色（`kova-subagent-<name>`），不落库；
 * - `builtin:aora-<themeId>-<castId>` —— Aora 七套主题相册里的具体角色，
 *   如 `builtin:aora-halloween-floaty`。值仍落在 sidecar 的 `builtin:` 白名单内，
 *   所以不需要改协议；主题包与渲染引擎由渲染层按需懒加载。
 *
 * 这里只做字符串解析、默认身份、运行状态 → 表情映射和随机挑选，不 import
 * `@aora-bot/react` 的运行时（目录是纯数据，见 aora-catalog.ts）。
 */
import { nameHash } from "@/lib/ui/name-hue";
import type { CharacterState } from "@aora-bot/react";
import {
  AORA_CORE_ALBUM,
  AORA_THEMES,
  type AoraAlbumId,
  type AoraAlbumSpec,
  type AoraCoreAlbumId,
  type AoraThemeAlbum,
  type AoraThemeAlbumSpec,
  type AoraThemeCard,
  type AoraThemeId,
} from "./aora-catalog";

export { AORA_CORE_ALBUM, AORA_THEMES };
export type {
  AoraAlbumId,
  AoraAlbumSpec,
  AoraCoreAlbumId,
  AoraThemeAlbum,
  AoraThemeAlbumSpec,
  AoraThemeCard,
  AoraThemeId,
};

/** 选择器可浏览的全部相册：七套主题 + 核心 roster */
export const AORA_ALBUMS = [...AORA_THEMES, AORA_CORE_ALBUM] as const;

export const AORA_AVATAR_PREFIX = "builtin:aora-";

/**
 * Aora 可分配体色（core palette）：单字符 code 编进头像值，保证
 * `aora-spring-festival-sf-lulu-crackers-c1` 仍在 sidecar 的 40 字符上限内。
 */
export const AORA_COLOR_SWATCHES = [
  { code: "0", id: "brown", hex: "#C46A32", zh: "棕", en: "Brown" },
  { code: "1", id: "red", hex: "#E0363A", zh: "红", en: "Red" },
  { code: "2", id: "orange", hex: "#F25C0F", zh: "橙", en: "Orange" },
  { code: "3", id: "yellow", hex: "#E9A20C", zh: "黄", en: "Yellow" },
  { code: "4", id: "green", hex: "#1B9A5C", zh: "绿", en: "Green" },
  { code: "5", id: "cyan", hex: "#0899B8", zh: "青", en: "Cyan" },
  { code: "6", id: "blue", hex: "#0D7EFF", zh: "蓝", en: "Blue" },
  { code: "7", id: "violet", hex: "#6F55E0", zh: "紫", en: "Violet" },
  { code: "8", id: "magenta", hex: "#D12D8C", zh: "品红", en: "Magenta" },
  { code: "9", id: "pink", hex: "#E8628F", zh: "粉", en: "Pink" },
  { code: "a", id: "gray", hex: "#6E7382", zh: "灰", en: "Gray" },
] as const;

export type AoraColorSwatch = (typeof AORA_COLOR_SWATCHES)[number];

export function aoraColorLabel(swatch: AoraColorSwatch, locale: string): string {
  return locale.toLowerCase().startsWith("en") ? swatch.en : swatch.zh;
}

export type AoraAvatarRef = {
  album: AoraAlbumSpec;
  /** 用接口类型而不是字面量联合，未来角色可带可选 face/nose */
  card: AoraThemeCard;
  /** 可直接落库的完整头像值 */
  value: string;
  /** 用户自定义体色；缺省用 card.color */
  colorOverride?: AoraColorSwatch;
};

const ALBUM_BY_ID = new Map<string, AoraAlbumSpec>(
  AORA_ALBUMS.map((album) => [album.id, album] as const),
);

const CARD_BY_VALUE = new Map<string, AoraAvatarRef>();
for (const album of AORA_ALBUMS) {
  for (const card of album.cards) {
    const value = `${AORA_AVATAR_PREFIX}${album.id}-${card.id}`;
    CARD_BY_VALUE.set(value, { album, card, value });
  }
}

/** 相册 id（核心或主题）→ 相册；未知返回 undefined */
export function aoraAlbum(themeId: string): AoraAlbumSpec | undefined {
  return ALBUM_BY_ID.get(themeId);
}

/** 角色值 → 主题/角色；不是合法 Aora 值返回 null */
export function aoraAvatarRef(value: string | undefined | null): AoraAvatarRef | null {
  if (!value || !value.startsWith(AORA_AVATAR_PREFIX)) return null;
  const exact = CARD_BY_VALUE.get(value);
  if (exact) return exact;

  // 颜色覆盖：<基础值>-c<单字符色号>
  const match = /^(.*)-c([0-9a-z])$/.exec(value);
  if (!match) return null;
  const base = CARD_BY_VALUE.get(match[1]!);
  const swatch = AORA_COLOR_SWATCHES.find((item) => item.code === match[2]);
  if (!base || !swatch) return null;
  return { ...base, value, colorOverride: swatch };
}

/** 主题/核心 + 角色 [+ 颜色 code] → 头像值；未知组合返回 null */
export function aoraAvatarValue(
  themeId: string,
  cardId: string,
  colorCode?: string,
): string | null {
  const album = ALBUM_BY_ID.get(themeId);
  if (!album || !album.cards.some((card) => card.id === cardId)) return null;
  const base = `${AORA_AVATAR_PREFIX}${themeId}-${cardId}`;
  if (!colorCode) return base;
  const swatch = AORA_COLOR_SWATCHES.find((item) => item.code === colorCode);
  return swatch ? `${base}-c${swatch.code}` : null;
}

/** 主题/角色名按当前语言取；locale 只认 en，其余回落中文 */
export function aoraThemeLabel(album: AoraAlbumSpec, locale: string): string {
  return locale.toLowerCase().startsWith("en") ? album.en : album.zh;
}

export function aoraCardLabel(card: AoraThemeCard, locale: string): string {
  return locale.toLowerCase().startsWith("en") ? card.en : card.zh;
}

/**
 * 默认身份从 Aora 核心 cast 里挑 24 个圆润/动物/食物角色（不是主题卡）。
 *
 * 之前用 autoShapeForKey 随机 shape + 固定配色，会抽到三角/六边形这类
 * 几何形，放大后观感差；这里只用 cast 里已经调好的 shape + color 组合，
 * 按名称哈希后恒定。
 */
export const DEFAULT_AORA_PRESETS = [
  { shape: "mochi", color: "blue" }, // 糯糯
  { shape: "blob", color: "cyan" }, // 团团
  { shape: "bun", color: "yellow" }, // 包包
  { shape: "drop", color: "blue" }, // 滴滴
  { shape: "leaf", color: "green" }, // 叶叶
  { shape: "sprout", color: "green" }, // 芽芽
  { shape: "mushroom", color: "red" }, // 菇菇
  { shape: "icecream", color: "pink" }, // 冰冰
  { shape: "cupcake", color: "pink" }, // 杯杯
  { shape: "boba", color: "brown" }, // 波波
  { shape: "cat", color: "orange" }, // 喵喵
  { shape: "bunny", color: "magenta" }, // 跳跳
  { shape: "bear", color: "brown" }, // 熊熊
  { shape: "chick", color: "yellow" }, // 啾啾
  { shape: "penguin", color: "blue" }, // 摇摇
  { shape: "pig", color: "pink" }, // 哼哼
  { shape: "fox", color: "orange" }, // 狐狐
  { shape: "hamster", color: "orange" }, // 囤囤
  { shape: "octopus", color: "violet" }, // 墨墨
  { shape: "seal", color: "blue" }, // 噜噜
  { shape: "puffer", color: "green" }, // 鼓鼓
  { shape: "koala", color: "gray" }, // 抱抱
  { shape: "topknot", color: "pink" }, // 丸丸
  { shape: "twinbuns", color: "violet" }, // 露露
] as const;

export type DefaultAoraPreset = (typeof DEFAULT_AORA_PRESETS)[number];

/** 稳定 id：trim + 小写，与 sidecar 的名字归一规则一致 */
export function subagentAoraSeed(name: string | undefined | null): string {
  const normalized = name?.trim().toLowerCase() || "subagent";
  return `kova-subagent-${normalized}`;
}

/** 按名称哈希从默认 cast 里取一个固定形象 */
export function subagentAoraPreset(
  name: string | undefined | null,
): DefaultAoraPreset {
  const seed = subagentAoraSeed(name);
  return DEFAULT_AORA_PRESETS[nameHash(seed) % DEFAULT_AORA_PRESETS.length]!;
}

/** 默认 Aora 身份：shape/color 都来自上面的 cast 组合 */
export function subagentAoraAgent(name: string | undefined | null): {
  id: string;
  name: string;
  shape: string;
  color: string;
} {
  const displayName = name?.trim() || "子智能体";
  const preset = subagentAoraPreset(displayName);
  return {
    id: subagentAoraSeed(displayName),
    name: displayName,
    shape: preset.shape,
    color: preset.color,
  };
}

/**
 * 子智能体运行状态 → Aora 动画态。
 *
 * 只区分「在跑 / 等 / 终态」三类；头像很小，更细的状态读不出来。
 * 未知状态返回 undefined = 静态 idle。
 */
const STATUS_STATE: Record<string, CharacterState> = {
  starting: "waiting",
  queued: "waiting",
  dispatched: "waiting",
  running: "working",
  completed: "happy",
  failed: "sad",
  expired: "sad",
  truncated: "alerting",
  aborted: "drowsy",
  stopped: "drowsy",
  interrupted: "drowsy",
};

export function subagentAvatarState(status: string | undefined | null): CharacterState | undefined {
  return status ? STATUS_STATE[status] : undefined;
}

/** 该状态是否需要播放动画（只有运行中的状态值得起引擎） */
export function subagentAvatarAnimated(status: string | undefined | null): boolean {
  return status === "running" || status === "starting" || status === "queued";
}

/** 运行 store 里这个头像判断需要的字段（结构兼容 SubagentRunState） */
export type SubagentRunActivity = {
  status: string;
  expired?: boolean;
  blocks: readonly (
    | { kind: "tool"; toolName: string; done: boolean }
    | { kind: "thinking"; done: boolean }
    | { kind: "text"; done: boolean }
    | { kind: "retry" }
    | { kind: "turn" }
    | { kind: "message" }
  )[];
};

const TOOL_STATE: Record<string, CharacterState> = {
  read: "reading",
  grep: "searching",
  glob: "searching",
  web_search: "searching",
  web_fetch: "reading",
  write: "writing",
  edit: "writing",
  apply_patch: "writing",
  todo_write: "writing",
  todo_read: "reading",
};

/** 工具名 → Aora 表情；给 loop view 等只有工具名的视图复用 */
export function subagentToolAvatarState(toolName: string): CharacterState {
  if (TOOL_STATE[toolName]) return TOOL_STATE[toolName];
  if (toolName.startsWith("browser")) return "searching";
  return "working";
}

/**
 * 子智能体运行中的「当前动作」→ Aora 表情。
 *
 * 状态只到 running 太粗；运行 store 里已有活动块，按最近一个未完成的块细分：
 * 读文件 → reading、搜索 → searching、写文件/成文 → writing、思考 → thinking、
 * 重试等待 → waiting，其余 → working。终态/过期仍走状态映射。
 */
export function subagentAvatarRunState(
  run: SubagentRunActivity | undefined | null,
): CharacterState | undefined {
  if (!run) return undefined;
  if (run.expired) return "sad";
  const base = subagentAvatarState(run.status);
  if (run.status !== "running" || !base) return base;

  for (let i = run.blocks.length - 1; i >= 0; i -= 1) {
    const block = run.blocks[i]!;
    if (block.kind === "tool") {
      if (!block.done) return subagentToolAvatarState(block.toolName);
      continue;
    }
    if (block.kind === "thinking") {
      if (!block.done) return "thinking";
      continue;
    }
    if (block.kind === "text") {
      if (!block.done) return "writing";
      continue;
    }
    if (block.kind === "retry") return "waiting";
  }
  return "working";
}

const pick = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;

/**
 * 随机一张 Aora 主题卡：不传 themeId 时跨七套相册挑；传入相册 id 时只在该
 * 相册里挑。返回 null 只会在目录为空时发生（正常不会）。
 */
export function randomAoraAvatarValue(themeId?: string): string | null {
  const album: AoraThemeAlbum | undefined = themeId
    ? ALBUM_BY_ID.get(themeId)
    : pick(AORA_ALBUMS as readonly AoraThemeAlbum[]);
  if (!album || album.cards.length === 0) return null;
  const card = pick(album.cards);
  return `${AORA_AVATAR_PREFIX}${album.id}-${card.id}`;
}
