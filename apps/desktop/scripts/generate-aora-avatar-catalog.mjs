/**
 * 生成 `lib/subagent/aora-catalog.ts`：把 @aora-bot/react 七套主题里
 * “属于该主题自己的角色”固化成纯数据（id / 中英文名 / shape / color）。
 *
 * 目录只做两件事：
 * - 选择器不需要先加载引擎就能列出相册与角色；
 * - 头像值 `builtin:aora-<themeId>-<castId>` 的解析与校验不依赖运行时。
 *
 * 主题包跨主题借用的核心角色（ThemeMember kind = "borrowed"）不列入——
 * 它们在核心 roster 里已经存在，列出来会让相册出现重复脸。
 *
 * 用法：`cd apps/desktop && bun scripts/generate-aora-avatar-catalog.mjs`
 * 升级 @aora-bot/react 后重跑并把生成物一起提交。
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CAST, castMember, installTheme } from "@aora-bot/react";

const THEMES = [
  ["halloween", () => import("@aora-bot/react/themes/halloween").then((m) => m.HALLOWEEN)],
  ["christmas", () => import("@aora-bot/react/themes/christmas").then((m) => m.CHRISTMAS)],
  [
    "spring-festival",
    () => import("@aora-bot/react/themes/spring-festival").then((m) => m.SPRING_FESTIVAL),
  ],
  ["mid-autumn", () => import("@aora-bot/react/themes/mid-autumn").then((m) => m.MID_AUTUMN)],
  ["easter", () => import("@aora-bot/react/themes/easter").then((m) => m.EASTER)],
  ["summer", () => import("@aora-bot/react/themes/summer").then((m) => m.SUMMER)],
  ["valentine", () => import("@aora-bot/react/themes/valentine").then((m) => m.VALENTINE)],
];

const AVATAR_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const albums = [];

for (const [id, load] of THEMES) {
  const pkg = await load();
  installTheme(pkg);
  const cards = pkg.definition.members
    .filter((member) => member.kind !== "borrowed")
    .map((member) => {
      const preset = castMember(member.id);
      if (!preset) throw new Error(`主题 ${id} 的角色 ${member.id} 在 cast 里找不到`);
      return {
        id: member.id,
        zh: preset.name.zh,
        en: preset.name.en,
        shape: preset.shape,
        color: preset.color,
        // 未来主题若给角色指定非 cute 脸型/鼻子，一并收录；当前 0.3.0 没有
        ...(preset.face && preset.face !== "cute" ? { face: preset.face } : {}),
        ...(preset.nose ? { nose: preset.nose } : {}),
      };
    });
  for (const card of cards) {
    const value = `aora-${id}-${card.id}`;
    if (!AVATAR_ID_RE.test(value)) {
      throw new Error(`头像值 "${value}" 超过 sidecar 的 builtin id 白名单`);
    }
  }
  // 主题的「签名画风」：open 取第一项（主题页默认展示的那套），fixed 直接用它。
  // 渲染层把 style/variant 一起传给 CharacterMark/静态渲染器，相册预览才和
  // 主题页的质感一致（doodle/felt/papercut…），而不是所有主题都退回 solid。
  const choice =
    "open" in pkg.definition.style
      ? pkg.definition.style.open[0]
      : pkg.definition.style.fixed;
  if (!choice) throw new Error(`主题 ${id} 没有可用的画风`);
  albums.push({
    id,
    zh: pkg.definition.name.zh,
    en: pkg.definition.name.en,
    style: choice.style,
    variant: choice.variant,
    cards,
  });
}

// 核心 roster：不依赖主题包，放在单独的「核心」相册里供手动挑选
const coreCards = CAST.map((preset) => ({
  id: preset.id,
  zh: preset.name.zh,
  en: preset.name.en,
  shape: preset.shape,
  color: preset.color,
  ...(preset.face && preset.face !== "cute" ? { face: preset.face } : {}),
  ...(preset.nose ? { nose: preset.nose } : {}),
}));
for (const card of coreCards) {
  const value = `aora-core-${card.id}`;
  if (!AVATAR_ID_RE.test(value)) {
    throw new Error(`头像值 "${value}" 超过 sidecar 的 builtin id 白名单`);
  }
}
const coreAlbum = {
  id: "core",
  zh: "核心",
  en: "Core",
  style: "vector",
  variant: "solid",
  cards: coreCards,
};

const cardCount = albums.reduce((sum, album) => sum + album.cards.length, 0);
const body = `/**
 * Aora 角色目录（纯数据，无运行时依赖）。
 *
 * 由 \`@aora-bot/react\` 的主题清单 + 核心 cast 生成：每套主题只收它自己的角色
 * （ThemeMember kind 不为 "borrowed"），共 ${albums.length} 套 / ${cardCount} 个角色；
 * 另有核心 roster ${coreCards.length} 个角色，放在「核心」相册。
 * 升级 @aora-bot/react 后重跑：
 *
 *   cd apps/desktop && bun scripts/generate-aora-avatar-catalog.mjs
 *
 * 生成物与引擎版本绑定：shape/color 是主题包里的稳定标识，不要手改。
 */

export interface AoraThemeCard {
  /** 角色 id（主题内或核心 roster 内唯一） */
  id: string;
  zh: string;
  en: string;
  /** 引擎 shape id（渲染时显式传入，避免主题未安装时走 cast 查询） */
  shape: string;
  /** 引擎调色板 color id */
  color: string;
  /** 非默认脸型（缺省 = cute） */
  face?: string;
  /** 线脸鼻子（缺省不画） */
  nose?: string;
}

export interface AoraThemeAlbum {
  /** 相册 id；主题相册同时是 @aora-bot/react/themes/<id> 的子路径 */
  id: string;
  zh: string;
  en: string;
  /** 相册的画风系列（通常是 vector） */
  style: string;
  /** 相册的 variant（主题签名画风，核心 roster 为 solid） */
  variant: string;
  cards: readonly AoraThemeCard[];
}

export const AORA_THEMES = ${JSON.stringify(albums, null, 2)} as const satisfies readonly AoraThemeAlbum[];

/** 核心 roster（不含主题皮肤），手动挑选用 */
export const AORA_CORE_ALBUM = ${JSON.stringify(coreAlbum, null, 2)} as const satisfies AoraThemeAlbum;

/** 七套主题 id 的字面量联合，用于选择器页签等需要穷举的地方 */
export type AoraThemeId = (typeof AORA_THEMES)[number]["id"];
export type AoraCoreAlbumId = typeof AORA_CORE_ALBUM.id;
/** 所有可选相册：七套主题 + 核心 roster */
export type AoraAlbumId = AoraThemeId | AoraCoreAlbumId;
export type AoraThemeAlbumSpec = (typeof AORA_THEMES)[number];
export type AoraAlbumSpec = AoraThemeAlbumSpec | typeof AORA_CORE_ALBUM;
`;

const target = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../lib/subagent/aora-catalog.ts",
);
await writeFile(target, body, "utf8");
console.log(
  `已生成 ${path.relative(process.cwd(), target)}：${albums.length} 套 / ${cardCount} 个主题角色 + 核心 ${coreCards.length} 个`,
);
