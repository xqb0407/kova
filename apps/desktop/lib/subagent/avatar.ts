/**
 * 子智能体头像 · 纯逻辑（无 React / DOM / 引擎，可单测）。
 *
 * 头像值存 sidecar kv（`set_subagent_avatar` / 随 `save_subagent`），四种形态：
 * - 空串/未设置 —— 按名称派生 Aora 核心角色（纯渲染默认，不落库，见
 *   aora-avatars.ts 的 subagentAoraAgent）；
 * - `builtin:aora-<themeId>-<castId>` —— Aora 七套主题相册里的角色（目录见
 *   aora-catalog.ts）；渲染引擎/主题包由渲染层懒加载，这里只做字符串解析；
 * - `builtin:clay-XX` —— 旧版 DiceBear Clay 预设：只保留历史值解析，渲染走
 *   lazy 的 clay-avatar.ts，选择器不再提供入口；
 * - `data:image/...;base64,...` —— 用户上传（≤128px 缩图）。
 *
 * 这里刻意不 import @dicebear 或 @aora-bot 的运行时：主聊天包只需要字符串
 * 解析；Clay 与 Aora 的渲染器各自在需要时懒加载。
 *
 * 校验规则与 sidecar 的 normalizeSubagentAvatar 对齐：头像会原样进 <img src>
 * 或 Aora 渲染器，两侧都只认白名单形态，http 地址/本地路径一律不放行。
 */
import { t } from "@/lib/i18n";
import { aoraAvatarRef, type AoraAvatarRef } from "./aora-avatars";

/** 上传图统一缩放到的边长（列表里 16–40px 展示，128 覆盖 2x–4x 屏清晰度） */
export const SUBAGENT_AVATAR_SIZE = 128;

/** data URL 总长度上限（与 sidecar SUBAGENT_AVATAR_MAX_LENGTH 一致） */
export const SUBAGENT_AVATAR_MAX_LENGTH = 256 * 1024;

/** 上传源文件体积上限：超大的先拒绝，别等 canvas 缩完才发现没意义 */
export const SUBAGENT_AVATAR_SOURCE_MAX_BYTES = 8 * 1024 * 1024;

export const BUILTIN_AVATAR_PREFIX = "builtin:";
const LEGACY_CLAY_PREFIX = `${BUILTIN_AVATAR_PREFIX}clay-`;
/** `clay-` + 至少一个字符，总长不超过 builtin 白名单的 40 字符 */
const LEGACY_CLAY_ID_RE = /^clay-[a-z0-9][a-z0-9-]{0,34}$/;

/** 旧版 Clay 值 → 裸 id（`clay-XX`）；不是 Clay 值返回 null */
export function legacyClayId(value: string | undefined | null): string | null {
  if (!value?.startsWith(LEGACY_CLAY_PREFIX)) return null;
  const id = value.slice(BUILTIN_AVATAR_PREFIX.length);
  return LEGACY_CLAY_ID_RE.test(id) ? id : null;
}

/** 头像值 → 可直接喂给 <img src> 的地址；只有 data URL 走这里的 <img> 分支 */
export function subagentAvatarSrc(value: string | undefined | null): string | null {
  if (!value) return null;
  return value.startsWith("data:image/") ? value : null;
}

/** 生效头像的解析结果：图片、旧版 Clay、Aora 主题卡、或按名称自动的 Aora */
export type ResolvedSubagentAvatar =
  | { kind: "image"; src: string }
  | { kind: "clay"; id: string }
  | { kind: "aora-theme"; ref: AoraAvatarRef }
  | { kind: "aora-auto" };

/**
 * 头像值 → 渲染分支。显式 Aora 优先，其次旧版 Clay，再是 data URL；其它
 * （空/未知/非法）一律回落到按名称自动的 Aora 核心角色。
 */
export function resolveSubagentAvatar(avatar: string | undefined | null): ResolvedSubagentAvatar {
  const aora = aoraAvatarRef(avatar);
  if (aora) return { kind: "aora-theme", ref: aora };
  const clay = legacyClayId(avatar);
  if (clay) return { kind: "clay", id: clay };
  const src = subagentAvatarSrc(avatar);
  if (src) return { kind: "image", src };
  return { kind: "aora-auto" };
}

/**
 * 同步场景（CodeMirror 芯片）的图片地址：只认 data URL；Aora/Clay/空值返回
 * null，由宿主决定异步升级或 Bot 兜底。
 */
export function resolveSubagentAvatarSrc(avatar: string | undefined | null): string | null {
  if (aoraAvatarRef(avatar) || legacyClayId(avatar)) return null;
  return subagentAvatarSrc(avatar);
}

const BUILTIN_AVATAR_RE = /^builtin:[a-z0-9][a-z0-9-]{0,39}$/;
const DATA_AVATAR_RE = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/]+=*$/;

/**
 * 保存前的客户端预检（sidecar 侧还有同规则的真校验）：
 * 不合法返回错误文案，合法返回 undefined。空串/空白 = 清除，合法。
 */
export function subagentAvatarValidationError(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (BUILTIN_AVATAR_RE.test(trimmed)) return undefined;
  if (trimmed.length > SUBAGENT_AVATAR_MAX_LENGTH) {
    return t("settings.subagents.avatar.errorValidationTooLarge", {
      kb: Math.round(SUBAGENT_AVATAR_MAX_LENGTH / 1024),
    });
  }
  if (DATA_AVATAR_RE.test(trimmed)) return undefined;
  return t("settings.subagents.avatar.errorValidationFormat");
}
