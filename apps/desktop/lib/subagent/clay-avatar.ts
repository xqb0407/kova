/**
 * 旧版 Clay 子智能体头像（DiceBear，CC0 1.0）——只给历史 `builtin:clay-XX`
 * 值做渲染兼容，选择器里已经没有入口。
 *
 * ⚠️ 这个模块静态 import @dicebear/core + clay.json，**不要从主路径静态 import**：
 * - SubagentAvatar 遇到 legacy Clay 值时走 lazy 组件；
 * - CodeMirror 芯片异步 import 生成静态帧。
 * 新头像一律走 Aora（aora-avatars.ts / aora-render.ts）。
 */
import { Avatar, Style, type StyleDefinition } from "@dicebear/core";
import clayDefinition from "@dicebear/styles/clay.json";

/**
 * Clay 部件枚举（@dicebear/styles/clay.json components）。
 * 眼睛/嘴只收预设里出现过的"友善系"子集——刻意避开 frown/zigzag 一类丧脸。
 * 这些只在类型层使用，运行时不需要数组，直接收成字面量联合。
 */
type ClayTop =
  | "horns" | "nub" | "curl" | "spikes" | "antenna" | "loop" | "peak"
  | "ears" | "crest" | "swirl" | "pellet" | "hornsSmall" | "tuft";
type ClayBody =
  | "pear" | "boulder" | "loaf" | "column" | "stack" | "gumdrop" | "dollop"
  | "slug" | "egg" | "blob" | "bell" | "cube" | "squat" | "lean";
type ClayEyes =
  | "happy" | "even" | "big" | "wink" | "dots" | "up" | "side" | "googly"
  | "trio" | "mono";
type ClayMouth =
  | "smile" | "smileBig" | "grin" | "smileTongue" | "o" | "laugh" | "cat"
  | "open" | "teeth" | "uu" | "toothy" | "openSmall";
type ClayPattern =
  | "checker" | "freckles" | "prints" | "buttons" | "stitches" | "coil";

/** 体色/背景底盘（与项目头像一致用带 # 的 hex——core 不做色值归一化） */
const BODY_COLORS = [
  "#c4795c", "#d99277", "#e0bd6a", "#cf9f52", "#a8b37e", "#8ba06b",
  "#83b0a4", "#86a5c3", "#9793bd", "#ab8bbd", "#cd8ea6", "#b3a696",
] as const;
const BACKGROUNDS = [
  "#f4e8d4", "#f8f1e5", "#f7e3d9", "#f9ecc9", "#eff0da", "#e3efe9",
  "#e2ecf4", "#e9e7f4", "#f4e4ef", "#ece8e2", "#f9e8cf", "#e8edf0",
] as const;

type AvatarSpec = {
  id: string;
  body: ClayBody;
  eyes: ClayEyes;
  mouth: ClayMouth;
  top: ClayTop;
  /** BODY_COLORS / BACKGROUNDS 的下标 */
  color: number;
  bg: number;
  /** 六个预设带花纹，其余关闭，避免整版太闹 */
  pattern?: ClayPattern;
  seed: string;
};

/**
 * 24 个预设：14 种体型 × 12 种体色打底，眼睛/嘴配友善系表情，头顶装饰轮着来。
 * id 集合与旧版静态文件一致——已存的 kv 值 `builtin:clay-XX` 靠它继续解析。
 * 参数全部显式，不依赖随机数实现。选择器已无 Clay 入口，这里只服务历史值。
 */
const AVATAR_SPECS: readonly AvatarSpec[] = [
  { id: "clay-01", body: "blob", eyes: "happy", mouth: "smile", top: "antenna", color: 6, bg: 6, seed: "kova-01" },
  { id: "clay-02", body: "cube", eyes: "even", mouth: "smileBig", top: "ears", color: 1, bg: 1, seed: "kova-02" },
  { id: "clay-03", body: "squat", eyes: "big", mouth: "grin", top: "crest", color: 3, bg: 3, pattern: "checker", seed: "kova-03" },
  { id: "clay-04", body: "bell", eyes: "wink", mouth: "smileTongue", top: "curl", color: 8, bg: 7, seed: "kova-04" },
  { id: "clay-05", body: "egg", eyes: "dots", mouth: "o", top: "nub", color: 10, bg: 0, seed: "kova-05" },
  { id: "clay-06", body: "loaf", eyes: "happy", mouth: "laugh", top: "tuft", color: 0, bg: 2, pattern: "freckles", seed: "kova-06" },
  { id: "clay-07", body: "gumdrop", eyes: "up", mouth: "smile", top: "swirl", color: 7, bg: 5, seed: "kova-07" },
  { id: "clay-08", body: "dollop", eyes: "side", mouth: "cat", top: "loop", color: 4, bg: 4, seed: "kova-08" },
  { id: "clay-09", body: "slug", eyes: "googly", mouth: "open", top: "spikes", color: 10, bg: 8, pattern: "prints", seed: "kova-09" },
  { id: "clay-10", body: "pear", eyes: "happy", mouth: "teeth", top: "peak", color: 2, bg: 10, seed: "kova-10" },
  { id: "clay-11", body: "boulder", eyes: "even", mouth: "smileBig", top: "hornsSmall", color: 5, bg: 5, seed: "kova-11" },
  { id: "clay-12", body: "column", eyes: "big", mouth: "smile", top: "horns", color: 8, bg: 11, seed: "kova-12" },
  { id: "clay-13", body: "stack", eyes: "wink", mouth: "smile", top: "pellet", color: 9, bg: 8, pattern: "buttons", seed: "kova-13" },
  { id: "clay-14", body: "lean", eyes: "trio", mouth: "grin", top: "antenna", color: 6, bg: 9, seed: "kova-14" },
  { id: "clay-15", body: "blob", eyes: "happy", mouth: "smileBig", top: "tuft", color: 1, bg: 8, seed: "kova-15" },
  { id: "clay-16", body: "cube", eyes: "dots", mouth: "cat", top: "swirl", color: 4, bg: 2, seed: "kova-16" },
  { id: "clay-17", body: "egg", eyes: "even", mouth: "uu", top: "crest", color: 2, bg: 3, pattern: "stitches", seed: "kova-17" },
  { id: "clay-18", body: "bell", eyes: "big", mouth: "toothy", top: "ears", color: 0, bg: 1, seed: "kova-18" },
  { id: "clay-19", body: "squat", eyes: "happy", mouth: "smileTongue", top: "nub", color: 5, bg: 0, seed: "kova-19" },
  { id: "clay-20", body: "loaf", eyes: "up", mouth: "smile", top: "peak", color: 4, bg: 6, seed: "kova-20" },
  { id: "clay-21", body: "gumdrop", eyes: "side", mouth: "grin", top: "loop", color: 8, bg: 4, seed: "kova-21" },
  { id: "clay-22", body: "dollop", eyes: "happy", mouth: "openSmall", top: "curl", color: 7, bg: 11, pattern: "coil", seed: "kova-22" },
  { id: "clay-23", body: "pear", eyes: "mono", mouth: "smile", top: "hornsSmall", color: 9, bg: 7, seed: "kova-23" },
  { id: "clay-24", body: "boulder", eyes: "even", mouth: "laugh", top: "spikes", color: 11, bg: 9, seed: "kova-24" },
];

export const CLAY_AVATAR_PRESETS: readonly AvatarSpec[] = AVATAR_SPECS;

const SPEC_BY_ID = new Map(AVATAR_SPECS.map((a) => [a.id, a]));

/** Clay 定义只包一次：Style 构造会做 schema 校验与深拷贝，别每张头像重跑 */
const CLAY_STYLE = new Style(clayDefinition as unknown as StyleDefinition);

/** 生成过的 data URL 按 id 缓存：列表重复渲染不反复跑引擎 */
const DATA_URI_CACHE = new Map<string, string>();

/** SVG → base64 data URL：sidecar 的白名单只认 base64 形态（toDataUri 的
 * percent-encoded 形态过不了校验），所以落 kv 的都从这里出。 */
function svgToBase64DataUrl(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

/** 一组显式 Clay 参数 → 原始 SVG。参数给全，不依赖随机数实现。 */
function renderClaySvg(spec: {
  seed: string;
  body: string;
  eyes: string;
  mouth: string;
  top: string;
  pattern?: string;
  bodyColor: string;
  backgroundColor: string;
}): string {
  return new Avatar(CLAY_STYLE, {
    seed: spec.seed,
    bodyVariant: spec.body,
    eyesVariant: spec.eyes,
    mouthVariant: spec.mouth,
    topVariant: spec.top,
    topProbability: 100,
    patternProbability: spec.pattern ? 100 : 0,
    ...(spec.pattern ? { patternVariant: spec.pattern } : {}),
    bodyColor: [spec.bodyColor],
    backgroundColor: [spec.backgroundColor],
    animationVariant: "none",
  }).toString();
}

/**
 * 旧版 Clay 预设 id（`clay-XX`，不含 `builtin:` 前缀）→ 可直接喂给 <img src>
 * 的 base64 data URL；未知 id 返回 null（渲染层回落 Bot 图标，不出破图）。
 */
export function builtinAvatarSrc(id: string): string | null {
  const cached = DATA_URI_CACHE.get(id);
  if (cached) return cached;
  const spec = SPEC_BY_ID.get(id);
  if (!spec) return null;

  const uri = svgToBase64DataUrl(
    renderClaySvg({
      seed: spec.seed,
      body: spec.body,
      eyes: spec.eyes,
      mouth: spec.mouth,
      top: spec.top,
      pattern: spec.pattern,
      bodyColor: BODY_COLORS[spec.color]!,
      backgroundColor: BACKGROUNDS[spec.bg]!,
    }),
  );
  DATA_URI_CACHE.set(id, uri);
  return uri;
}
