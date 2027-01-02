"use client";

import {
  extensionOfPath,
  isAbsolutePath,
  leafOfPath,
  normalizePath,
  relativeToPath,
  resolvePath,
} from "./local-path";

/**
 * 交付物预览卡的纯函数层（提取 / 候选 / 门禁 / 收口）。
 *
 * 数据来源只有正文文本：模型在最终回复里用 Markdown 链接、裸路径或
 * `::file-citation{path="..."}` 指令点名交付文件，以及本机启动网页服务时给出的
 * localhost 地址。文件类型表只决定「用哪种预览器打开」与副标题文案，
 * 不按扩展名决定「是不是这轮的产出」——那由本轮归属清单（changedPaths）背书。
 *
 * 防误报规则（与变更摘要卡的职责分工对齐）：
 * - Markdown / HTML 是讨论里高频出现的格式，必须匹配本轮归属且未撤销的路径才出卡；
 * - 办公文档 / PDF / 音视频 / 图片按引用 + 磁盘存在性校验；源码与配置（.ts/.py/.yaml/.json）
 *   永远不出预览卡——它们由文件变更摘要卡承载，避免同一文件两边重复展示。
 *
 * 图片：脚本/子代理产出的 png/jpg 等文件按本条出卡（点击走文件标签的图片查看器）；
 * generate_image 的成图也会出卡——数据以内联 data-image 上屏，但文件同时落在
 * `.kova/imagegen/` 下并带绝对路径，按工具产出补候选（见
 * {@link collectGeneratedImageCandidates}）。只收文件查看器支持的类型
 * （workspace/fs 的 IMAGE_MIME 白名单）。 */

export type PreviewCardKind =
  | "website"
  | "html"
  | "markdown"
  | "docx"
  | "xlsx"
  | "pptx"
  | "pdf"
  | "video"
  | "audio"
  | "image";

/** 类型 → 副标题（界面文案单一事实源） */
export const PREVIEW_KIND_LABEL: Record<PreviewCardKind, string> = {
  website: "网站",
  html: "网站 · HTML",
  markdown: "文档 · MD",
  docx: "文档 · DOCX",
  xlsx: "表格 · XLSX",
  pptx: "演示文稿 · PPTX",
  pdf: "文档 · PDF",
  video: "视频",
  audio: "音频",
  image: "图片",
};

/** 扩展名 → 卡片类型（顺序无关，取最长匹配由后缀判定天然保证） */
const EXTENSION_KIND: ReadonlyArray<[string, PreviewCardKind]> = [
  [".md", "markdown"],
  [".html", "html"],
  [".htm", "html"],
  [".docx", "docx"],
  [".xlsx", "xlsx"],
  [".pptx", "pptx"],
  [".pdf", "pdf"],
  [".mp4", "video"],
  [".mov", "video"],
  [".webm", "video"],
  [".m4v", "video"],
  [".mp3", "audio"],
  [".wav", "audio"],
  [".m4a", "audio"],
  [".ogg", "audio"],
  [".opus", "audio"],
  [".flac", "audio"],
  // 图片：与 workspace/fs 的 IMAGE_MIME 白名单对齐（文件标签能直接看图）
  [".png", "image"],
  [".jpg", "image"],
  [".jpeg", "image"],
  [".gif", "image"],
  [".webp", "image"],
  [".bmp", "image"],
  [".avif", "image"],
  [".ico", "image"],
  [".tiff", "image"],
  // SVG 走文件面板的矢量预览（文本 → data URL，脚本不执行）
  [".svg", "image"],
];

/** 引用指令里的 artifact_kind → 卡片类型 */
const ARTIFACT_KIND: Readonly<Record<string, PreviewCardKind>> = {
  document: "docx",
  presentation: "pptx",
  workbook: "xlsx",
  video: "video",
  audio: "audio",
  image: "image",
};

export function previewKindOfPath(path: string): PreviewCardKind | null {
  const ext = extensionOfPath(path);
  for (const [candidate, kind] of EXTENSION_KIND) {
    if (ext === candidate) return kind;
  }
  return null;
}

/** 候选上限（先取前 15 个做存在性校验）与最终渲染上限（最多 10 张卡） */
export const PREVIEW_CANDIDATE_LIMIT = 15;
export const PREVIEW_VISIBLE_LIMIT = 10;

export type FileCitationDirective = {
  /** 指令在原文中的起止（含冒号与前缀名） */
  start: number;
  end: number;
  path: string;
  purpose?: string;
  artifactKind?: string;
  raw: string;
};

const CITATION_RE = /:{1,3}file-citation\{([^{}]*)\}/g;
const PARAM_RE =
  /([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|“([^”]*)”|‘([^’]*)’)/g;

function parseParams(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of body.matchAll(PARAM_RE)) {
    const key = match[1];
    const value = match[2] ?? match[3] ?? match[4] ?? match[5];
    if (key && value !== undefined) out[key] = value;
  }
  return out;
}

/** 代码围栏与行内代码的区间（指令/路径出现在代码示例里不算引用） */
function codeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  // 围栏代码块（``` 或 ~~~，允许缩进）
  const fenceRe = /^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm;
  for (const match of text.matchAll(fenceRe)) {
    ranges.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
  }
  // 未闭合的围栏（流式）：一直吞到文本末尾
  const openFence = /^[ \t]*(```|~~~)/gm;
  for (const match of text.matchAll(openFence)) {
    const at = match.index ?? 0;
    if (ranges.some(([start, end]) => at >= start && at < end)) continue;
    ranges.push([at, text.length]);
  }
  // 行内代码 `...`（不跨行）
  const inlineRe = /`[^`\n]*`/g;
  for (const match of text.matchAll(inlineRe)) {
    const at = match.index ?? 0;
    if (ranges.some(([start, end]) => at >= start && at < end)) continue;
    ranges.push([at, at + match[0].length]);
  }
  return ranges;
}

const inRanges = (
  at: number,
  ranges: Array<[number, number]>,
): boolean => ranges.some(([start, end]) => at >= start && at < end);

/** 提取完整的引用指令（跳过代码块里的示例） */
export function extractFileCitationDirectives(
  text: string,
): FileCitationDirective[] {
  const ranges = codeRanges(text);
  const out: FileCitationDirective[] = [];
  for (const match of text.matchAll(CITATION_RE)) {
    const at = match.index ?? 0;
    if (inRanges(at, ranges)) continue;
    const params = parseParams(match[1] ?? "");
    const path = (params.path ?? "").trim();
    if (!path) continue;
    out.push({
      start: at,
      end: at + match[0].length,
      path,
      ...(params.purpose !== undefined ? { purpose: params.purpose } : {}),
      ...(params.artifact_kind !== undefined
        ? { artifactKind: params.artifact_kind }
        : {}),
      raw: match[0],
    });
  }
  return out;
}

/**
 * 正文投影：完整指令替换成标准 Markdown 链接 `[文件名](path)`，原始指令不再露出。
 * 流式期间末尾未闭合的指令前缀（`:fi` 起）暂隐，避免半截标记闪到正文里；
 * 判断前缀长度时要求至少 `:fi`（2 个字符）才隐藏，普通文本里的 `10:c` 不受影响。
 */
export function projectMarkdownForCitations(
  text: string,
  streaming: boolean,
): string {
  const ranges = codeRanges(text);
  let out = text.replace(CITATION_RE, (match, body: string, offset: number) => {
    if (inRanges(offset, ranges)) return match;
    const params = parseParams(body);
    const path = (params.path ?? "").trim();
    if (!path) return match;
    const leaf = path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path;
    return `[${leaf}](${path})`;
  });
  if (!streaming) return out;
  // 末尾未闭合指令：找到最后一个 `:file-citation{`（1~3 冒号）且其后没有 `}`
  const tailRe = /:{1,3}file-citation\{[^{}]*$/;
  const match = tailRe.exec(out);
  if (match) {
    const at = match.index ?? 0;
    const colons = /^:{1,3}/.exec(match[0])?.[0].length ?? 0;
    // `:` + `fi` 之外更短的前缀（`:f`）先留在正文里，避免闪动
    const hideFrom = at + Math.min(colons + 2, match[0].length);
    out = out.slice(0, hideFrom);
  }
  return out;
}

export type PreviewCandidate = {
  kind: PreviewCardKind;
  /** 绝对路径（文件卡）；website 卡为空 */
  absPath?: string;
  /** 工作区相对路径（文件卡在 cwd 内时有值） */
  relPath?: string | null;
  /** 卡片标题：文件名或网站标题 */
  title: string;
  /** website 卡的目标地址 */
  url?: string;
  /** 正文出现位置（越大越靠后；排序用倒序） */
  position: number;
};

export type ResolvePreviewOptions = {
  cwd: string;
  /** 宿主 home 目录：`~/` 路径按它展开；缺省时不展开（该路径直接丢弃） */
  homeDir?: string | null;
  /** 本轮归属且未撤销的主根相对路径集合 */
  changedPaths: ReadonlySet<string>;
};

const LOCAL_URL_RE =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?![A-Za-z0-9_-]|\.[A-Za-z0-9])(?:[/?#][^\s<>()\]`"'*，。！？；：、\u2000-\u206f\u3000-\u303f\uff00-\uffef]*)?/gi;

const MARKDOWN_LINK_RE = /\[([^\]\n]*)\]\(([^)\n]+)\)/g;

/** 裸路径提及：以支持扩展名结尾的非空白片段 */
const BARE_PATH_RE = new RegExp(
  String.raw`(?:^|[\s("'（“])([^\s()"'<>` + "`" + String.raw`]+\.(?:md|html?|docx|xlsx|pptx|pdf|mp4|mov|webm|m4v|mp3|wav|m4a|ogg|opus|flac|png|jpe?g|gif|webp|bmp|avif|ico|tiff|svg))(?=[\s)"'”）」』]|$|[,，。、；;：:！!？?])`,
  "gi",
);

const stripQuery = (path: string): string => path.replace(/[?#].*$/, "");

const decodeFileUrl = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") return null;
    return decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
};

/** 本地路径归一：返回绝对路径与（在 cwd 内时的）相对路径；越界/无法解析返回 null */
function resolveLocalPath(
  raw: string,
  options: ResolvePreviewOptions,
): { absPath: string; relPath: string | null } | null {
  let path = stripQuery(raw.trim());
  if (!path) return null;
  if (/^file:\/\//i.test(path)) {
    const decoded = decodeFileUrl(path);
    if (!decoded) return null;
    path = decoded;
  }
  if (/^[a-z]+:\/\//i.test(path)) return null; // 其它协议（http(s) 已单独处理）
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    const home = options.homeDir?.trim();
    if (!home) return null;
    path = `${home.replace(/\/+$/, "")}/${path.slice(2)}`;
  }
  const absoluteInput = isAbsolutePath(path);
  const abs = absoluteInput ? normalizePath(path) : resolvePath(options.cwd, path);
  const relPath = relativeToPath(options.cwd, abs) || null;
  // 相对路径越出工作区直接丢弃；绝对路径放行（存在性由 stat 收口）
  if (!absoluteInput && relPath === null) return null;
  return { absPath: abs, relPath };
}

/** 提取正文里的全部引用候选（未做存在性校验与前 10 张截断） */
export function collectPreviewCandidates(
  turnText: string,
  options: ResolvePreviewOptions,
): PreviewCandidate[] {
  if (!turnText.trim()) return [];
  const ranges = codeRanges(turnText);
  const directives = extractFileCitationDirectives(turnText);
  // 指令区间整体受保护：指令里的 path 不能再被后面的裸路径/链接扫描重复认领
  const inDirective = (at: number): boolean =>
    directives.some((d) => at >= d.start && at < d.end);
  const candidates: PreviewCandidate[] = [];

  const push = (candidate: PreviewCandidate): void => {
    candidates.push(candidate);
  };

  const pushFile = (
    raw: string,
    position: number,
    artifactKind?: string,
  ): void => {
    const located = resolveLocalPath(raw, options);
    if (!located) return;
    let kind = previewKindOfPath(located.absPath);
    if (artifactKind) {
      const mapped = ARTIFACT_KIND[artifactKind];
      // artifact_kind 与扩展名不兼容时只抑制卡片，不影响正文链接
      if (mapped && kind !== null && mapped !== kind) return;
      if (mapped) kind = mapped;
    }
    if (!kind || kind === "website") return;
    // Markdown / HTML 是讨论高频格式：必须由本轮归属清单背书
    if (kind === "markdown" || kind === "html") {
      if (located.relPath === null || !options.changedPaths.has(located.relPath)) return;
    }
    const leaf = located.relPath ? leafOfPath(located.relPath) : leafOfPath(located.absPath);
    push({
      kind,
      absPath: located.absPath,
      relPath: located.relPath,
      title: leaf,
      position,
    });
  };

  // 1) 引用指令（显式交付声明）
  for (const directive of directives) {
    const artifactKind = directive.artifactKind?.trim().toLowerCase();
    pushFile(directive.path, directive.start, artifactKind);
  }

  // 2) Markdown 链接（标签保留为网站标题）
  for (const match of turnText.matchAll(MARKDOWN_LINK_RE)) {
    const at = match.index ?? 0;
    if (inRanges(at, ranges) || inDirective(at)) continue;
    const label = (match[1] ?? "").trim();
    const dest = (match[2] ?? "").trim();
    if (!dest) continue;
    if (/^https?:\/\//i.test(dest)) {
      if (!/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?:[/?#]|$)/i.test(dest)) continue;
      push({
        kind: "website",
        url: dest,
        title: label || dest.replace(/^https?:\/\//i, ""),
        position: at,
      });
      continue;
    }
    if (/^(?:data:|#|mailto:)/i.test(dest)) continue;
    pushFile(dest, at);
  }

  // 3) 裸路径提及
  for (const match of turnText.matchAll(BARE_PATH_RE)) {
    const raw = match[1] ?? "";
    const at = (match.index ?? 0) + Math.max(0, match[0].indexOf(raw));
    if (inRanges(at, ranges) || inDirective(at)) continue;
    pushFile(raw, at);
  }

  // 4) localhost 网站地址（不需要文件归属）
  for (const match of turnText.matchAll(LOCAL_URL_RE)) {
    const at = match.index ?? 0;
    if (inRanges(at, ranges)) continue;
    const url = match[0].replace(/[.,;:!?]+$/, "");
    if (!url) continue;
    push({
      kind: "website",
      url,
      title: url.replace(/^https?:\/\//i, ""),
      position: at,
    });
  }

  // 倒序（模型最后交付的排最前）→ 去重 → 取前 15 个候选
  const sorted = candidates.sort((left, right) => right.position - left.position);
  const seen = new Set<string>();
  const out: PreviewCandidate[] = [];
  const localhostPresent = sorted.some((c) => c.kind === "website");
  for (const candidate of sorted) {
    const key = candidate.kind === "website"
      ? `url:${candidate.url ?? ""}`
      : `file:${candidate.absPath ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // 已有同轮 localhost 网站卡时，抑制冗余的本地 HTML 文件卡（页面已在浏览器里能看）
    if (localhostPresent && candidate.kind === "html") continue;
    out.push(candidate);
    if (out.length >= PREVIEW_CANDIDATE_LIMIT) break;
  }
  return out;
}

/** 一轮消息里能见到的最小 data-image 形状（只读投影字段，不依赖组件类型） */
export type GeneratedImagePart = {
  type?: string;
  name?: string;
  data?: unknown;
};

type GeneratedImageData = { toolName?: string; path?: string };

/**
 * 本轮生图工具落盘的成图 → 交付物候选。
 *
 * generate_image 的图虽然以 data URL 投影成 data-image part，但结果文本同时带
 * 「→ 已保存 <abs path>」，文件真实落在 `.kova/imagegen/` 下。它不经过
 * write/edit 所有权层，正文里通常也不会点名路径，所以这里按工具产出直接补候选：
 * 产物页签与交付物预览卡据此把成图算进本轮交付物（此前只认正文引用，成图永远
 * 进不了产物卡片）。
 *
 * 只认本工具（toolName === "generate_image"）且带落盘路径的 part：read 读到的
 * 图、模型直出的内联图没有「本轮产出文件」语义，不在这里出卡。
 */
export function collectGeneratedImageCandidates(
  parts: readonly GeneratedImagePart[],
  cwd: string,
): PreviewCandidate[] {
  const out: PreviewCandidate[] = [];
  const seen = new Set<string>();
  parts.forEach((part, index) => {
    if (part?.type !== "data" || part.name !== "image") return;
    const data = part.data as GeneratedImageData | null | undefined;
    if (!data || data.toolName !== "generate_image") return;
    const raw = typeof data.path === "string" ? data.path.trim() : "";
    if (!raw) return;
    const absPath = isAbsolutePath(raw) ? normalizePath(raw) : resolvePath(cwd, raw);
    if (!absPath || seen.has(absPath)) return;
    if (previewKindOfPath(absPath) !== "image") return;
    seen.add(absPath);
    const relPath = relativeToPath(cwd, absPath) || null;
    out.push({
      kind: "image",
      absPath,
      relPath,
      title: leafOfPath(relPath ?? absPath),
      // 合并后按下标序展示：工具产出先于正文引用，这里只需要稳定值
      position: index,
    });
  });
  return out;
}

/** 合并多来源候选（工具产出 + 正文引用）：按文件地址/网址去重，先来后到 */
export function mergePreviewCandidates(
  ...groups: ReadonlyArray<readonly PreviewCandidate[]>
): PreviewCandidate[] {
  const out: PreviewCandidate[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const candidate of group) {
      const key =
        candidate.kind === "website"
          ? `url:${candidate.url ?? ""}`
          : `file:${candidate.absPath ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(candidate);
      if (out.length >= PREVIEW_CANDIDATE_LIMIT) return out;
    }
  }
  return out;
}

/**
 * 存在性收口：文件卡必须真实存在才出卡（website 卡不需要磁盘校验）。
 * `exists === null` 表示当前环境没有 Host stat（网页端/查询不可用）——
 * 与产物统计同口径，宁可不显示也不给点开必报错的卡。
 */
export function finalizePreviewCards(
  candidates: readonly PreviewCandidate[],
  exists: ReadonlySet<string> | null,
): PreviewCandidate[] {
  if (exists === null) return [];
  const out: PreviewCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.kind !== "website") {
      if (!candidate.absPath || !exists.has(candidate.absPath)) continue;
    }
    out.push(candidate);
    if (out.length >= PREVIEW_VISIBLE_LIMIT) break;
  }
  return out;
}


/** 正文链接点开本地文件的分类：文本/图片进右侧文件面板，办公二进制交系统应用 */
export type LocalFileHref = { path: string; open: "panel" | "system" };

const SYSTEM_OPEN_EXTENSIONS = new Set([
  ".docx",
  ".xlsx",
  ".pptx",
  ".pdf",
  ".zip",
  ".mp4",
  ".mov",
  ".webm",
  ".m4v",
  ".mp3",
  ".wav",
  ".m4a",
  ".ogg",
  ".opus",
  ".flac",
]);

/**
 * 判断正文链接是否是本地文件路径（相对/绝对/`file://`/`~/`）。
 * 解析结果 `path`：在工作区内时是相对路径（右侧文件面板按 cwd 相对打开），
 * 工作区外是绝对路径（交系统应用）。非本地链接返回 null。
 */
export function parseLocalFileHref(
  href: string,
  cwd: string | null,
): LocalFileHref | null {
  const raw = href.trim();
  if (!raw) return null;
  if (/^(?:https?|data|mailto|javascript|tel):/i.test(raw) || raw.startsWith("#")) {
    return null;
  }
  let path = stripQuery(raw);
  let explicitFileUrl = false;
  if (/^file:\/\//i.test(path)) {
    const decoded = decodeFileUrl(path);
    if (!decoded) return null;
    path = decoded;
    explicitFileUrl = true;
  }
  // 只把「file:// 或已知交付物扩展名」当成本地文件：站点相对链接（`/pricing`、
  // `docs/guide` 这类无扩展名路由）必须保持普通外链行为，不能被劫持成打不开的
  // 本地路径。源码文件链接同理不进这里（由工具行/文件树打开）。
  if (!explicitFileUrl && previewKindOfPath(path) === null) return null;
  const absoluteInput = isAbsolutePath(path);
  if (!cwd && !absoluteInput) return null;
  const abs = absoluteInput
    ? normalizePath(path)
    : resolvePath(cwd ?? ".", path.startsWith("~/") ? path.slice(2) : path);
  const rel = cwd ? relativeToPath(cwd, abs) : null;
  if (rel === null) {
    // 工作区外：只能交系统打开
    return { path: abs, open: "system" };
  }
  const ext = extensionOfPath(rel);
  return {
    path: rel || leafOfPath(abs),
    open: SYSTEM_OPEN_EXTENSIONS.has(ext) ? "system" : "panel",
  };
}
