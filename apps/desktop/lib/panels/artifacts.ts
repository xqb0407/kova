"use client";

import type { ThreadMessage } from "@assistant-ui/react";
import {
  FAILED_RE,
  fileChangePair,
  resultText,
  type FileChangeEntry,
  type FileChangeGroup,
} from "@/lib/panels/panel-activity";
import type { FsStatEntry } from "@/lib/workspace/fs";

/**
 * 产物（artifact）派生层。
 *
 * 主数据源是 pi-harness 的「条目所有权层」（checkpoint/store.ts）：write/edit
 * 执行前后由 checkpointPrepare/Capture 抓真实快照，`checkpoint_status` 应答给出
 * 每轮逐文件的行级统计（additions/deletions）与第三方改动标记（exact=false =
 * 本轮两次写入之间磁盘被外部改过）——归属精确到工具调用，不靠启发式反推。
 * 渲染端经 pi-edits.ts 的 fetchTurnEditStatus 取清单，
 * {@link turnEditsToArtifactCandidates} 映射成候选（artifact-card.tsx 卡片与
 * use-artifacts.ts 页签同源）。
 *
 * 消息流推导（{@link collectTurnArtifactCandidates}）降级保留：老会话没有 v2
 * 检查点条目、或所有权清单为空时兜底。它只认本会话自己的写入证据
 * （write/edit/Task 子代理路径）。
 *
 * 两条路径都只收**交付物**（{@link isArtifactDeliverable}：文档/网页/图片/
 * 数据/办公/媒体，排除工程配置清单与普通源码文件）——产物卡/页签是「本轮
 * 产出的交付文件」入口；源码改动（.ts/.jsx/.css…）属于「本轮改动」，由检查
 * 点卡展示（含逐文件回滚/审查），两边不重复。
 * 正文引用 + mtime 启发式已随所有权层接入而移除：正文没有工具级归属，
 * 「120s 内被同工作区其它会话写入就误认」是误报的历史根源。
 *
 * 检查点的 git diff（{@link checkpointFilesToCandidates}）仍不作为产物来源——
 * 那是「工作区在窗口内变过」，共享工作区里会把别的会话文件算进来；bash/脚本
 * 产物在检查点卡「未归属」段单独展示（checkpoint-card.tsx）。
 *
 * 这里只保留纯函数；异步 stat 与 React 生命周期在 use-artifacts.ts /
 * artifact-card.tsx 里。
 */

/** 文本类交付物：write 文本工具通常产出的类型（保留给打开方式分流） */
const TEXT_DELIVERABLE_EXT = new Set([
  "html",
  "htm",
  "xhtml",
  "svg",
  "md",
  "markdown",
  "mdx",
  "txt",
  "rtf",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "xml",
  "yaml",
  "yml",
  "log",
  "ics",
  "vtt",
  "srt",
]);

/** 二进制/办公/媒体交付物：write 文本工具通常产不出，但脚本/插件/子代理可以。 */
const BINARY_DELIVERABLE_EXT = new Set([
  "docx",
  "xlsx",
  "pptx",
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "avif",
  "ico",
  "tiff",
  "heic",
  "heif",
  "zip",
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "opus",
  "flac",
  "mp4",
  "mov",
  "webm",
  "m4v",
]);

const DELIVERABLE_EXT = new Set([
  ...TEXT_DELIVERABLE_EXT,
  ...BINARY_DELIVERABLE_EXT,
]);

/** 浏览器可直接渲染：html 类 + PDF + SVG。 */
const BROWSER_PREVIEW_EXT = new Set(["html", "htm", "xhtml", "svg", "pdf"]);

/** 右侧文件面板能显示的类型：文本类 + 图片（图片走 fs_read_file_base64）。 */
const FILE_PANEL_EXT = new Set([
  ...TEXT_DELIVERABLE_EXT,
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "avif",
  "ico",
  "tiff",
  "heic",
  "heif",
]);

export const ARTIFACT_CANDIDATE_LIMIT = 15;
export const ARTIFACT_VISIBLE_LIMIT = 10;

export type ArtifactSource =
  | "write"
  | "edit"
  | "subagent"
  | "turnFiles"
  | "checkpoint";
export type ArtifactOpenMode = "browser" | "file" | "system";

/** 取小写扩展名（不含点）；无扩展名或以点开头的文件（.gitignore）返回空串 */
export function extOf(path: string): string {
  const norm = path.replace(/\\/g, "/");
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

/** 是否交付物（文本 + 办公/PDF/图片/媒体） */
export function isDeliverable(path: string): boolean {
  return DELIVERABLE_EXT.has(extOf(path));
}

/** 工程脚手架/工具配置：json 虽在交付物类型里，但这些是项目配置不是产物，也不是源码改动 */
const PROJECT_CONFIG_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "tsconfig.json",
  "jsconfig.json",
]);

/** Kova 自己在工作区里维护的内部目录（`.kova/plan/runtime.json`、`.kova/plans/`、
 *  `.kova/memory/` 等）：是运行时状态/配置，不是用户交付物，不能进产物卡。 */
function isKovaInternalPath(path: string): boolean {
  return path
    .replace(/\\/g, "/")
    .split("/")
    .some((segment) => segment === ".kova");
}

/** 产物（交付物）判定：交付物类型、非工程配置清单、非 Kova 内部 .kova 目录。
 *  普通源码文件（.ts/.tsx/.jsx/.css…）只算「本轮改动」进检查点卡，不进产物卡
 *  ——否则改一行代码就多出一张产物卡，和检查点卡同一文件重复展示。 */
export function isArtifactDeliverable(path: string): boolean {
  if (!isDeliverable(path)) return false;
  if (isKovaInternalPath(path)) return false;
  const base =
    path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (base.startsWith(".")) return false;
  if (PROJECT_CONFIG_BASENAMES.has(base)) return false;
  // tsconfig.app.json / tsconfig.node.json 这类拆分配置
  return !/^tsconfig\.[^/]+\.json$/.test(base);
}

/**
 * checkpoint diff 是全仓改动，json/yaml/xml/log 这类配置/日志噪音太多；
 * 「工作区改动」段（未来）只收文档、办公、PDF、图片、媒体与压缩包。Office 的
 * `*.deck.canvas.json` 由同轮 edit/write 候选覆盖，不依赖这里。
 */
const CHECKPOINT_EXCLUDED_EXT = new Set([
  "json",
  "jsonl",
  "yaml",
  "yml",
  "xml",
  "log",
]);

export function isCheckpointDeliverable(path: string): boolean {
  return isDeliverable(path) && !CHECKPOINT_EXCLUDED_EXT.has(extOf(path));
}

/** 适合「浏览器预览」的类型：网页类 + PDF。md/csv/json 等用代码/文件查看即可。 */
export function isBrowserPreviewable(path: string): boolean {
  return BROWSER_PREVIEW_EXT.has(extOf(path));
}

export function openModeFor(path: string): ArtifactOpenMode {
  if (isBrowserPreviewable(path)) return "browser";
  if (FILE_PANEL_EXT.has(extOf(path))) return "file";
  return "system";
}

/**
 * 工作区相对/绝对路径 → file:// URL（内置浏览器只吃 URL，本地文件靠它加载）。
 * 逐段 encodeURIComponent 兼容空格/中文；Windows 盘符走三斜杠 file:///C:/…。
 * 产物卡与「产物」标签页共用一份语义。
 */
export function toFileUrl(cwd: string, rel: string): string {
  let abs = rel.replace(/\\/g, "/");
  if (!/^[A-Za-z]:\//.test(abs) && !abs.startsWith("/")) {
    abs = `${cwd.replace(/[\\/]+$/, "").replace(/\\/g, "/")}/${abs.replace(/^\/+/, "")}`;
  }
  // Windows 盘符段（C:）不参与编码，否则编码成 C%3A 后三斜杠判定失效
  const segments = abs.split("/");
  const drive = /^[A-Za-z]:$/.test(segments[0]);
  const encoded = segments
    .map((seg, i) => (drive && i === 0 ? seg : encodeURIComponent(seg)))
    .join("/");
  return drive ? `file:///${encoded}` : `file://${encoded}`;
}

/** 字节数 → 人类可读（B 整数；KB/MB/GB 一位小数，1024 进制） */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

function normalizeAbsolutePath(path: string): string {
  const slashed = path.replace(/\\/g, "/");
  if (slashed.startsWith("//")) {
    return `//${normalizeAbsolutePath(slashed.slice(2)).replace(/^\/+/, "")}`;
  }
  const prefix = slashed.startsWith("/") ? "/" : "";
  const segments: string[] = [];
  for (const segment of slashed.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `${prefix}${segments.join("/")}`;
}

function isAbsoluteLikePath(path: string): boolean {
  return (
    path.startsWith("/") ||
    path.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/.test(path)
  );
}

function toAbsolutePath(cwd: string, path: string): string {
  const normalizedCwd = normalizeAbsolutePath(cwd);
  return isAbsoluteLikePath(path)
    ? normalizeAbsolutePath(path)
    : normalizeAbsolutePath(`${normalizedCwd}/${path}`);
}

function toWorkspaceRelativePath(cwd: string, absPath: string): string | null {
  const root = normalizeAbsolutePath(cwd).replace(/\/$/, "");
  const target = normalizeAbsolutePath(absPath);
  if (target === root) return null;
  return target.startsWith(`${root}/`) ? target.slice(root.length + 1) : null;
}

function baseName(path: string): string {
  const norm = path.replace(/\\/g, "/");
  return norm.slice(norm.lastIndexOf("/") + 1) || norm;
}

/** UTF-8 字节数 */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export type MessageArtifact = {
  /** write part 的 toolCallId：没有磁盘实时内容时，预览据此在「文件」标签定位快照 */
  toolCallId: string;
  /** 模型给的路径（可能相对工作区或绝对） */
  path: string;
  /** 归一化绝对路径（目录实时打开/去重身份） */
  absPath?: string;
  /** 在 cwd 下时的相对路径；绝对路径/工作区外为 null */
  relPath?: string | null;
  /** 文件名（含扩展名） */
  base: string;
  /** 内容字节数（stat 优先；无 stat 时 write 用 args.content 降级） */
  size: number;
  source?: ArtifactSource;
  openMode?: ArtifactOpenMode;
  /** 行级统计（条目所有权层；消息流降级推导没有） */
  added?: number;
  removed?: number;
  /** false = 本轮两次写入之间磁盘被第三方改过，行数含外力 */
  exact?: boolean;
};

export type ArtifactCandidate = {
  path: string;
  absPath: string;
  relPath: string | null;
  base: string;
  source: ArtifactSource;
  order: number;
  toolCallId?: string;
  touched: boolean;
  fallbackSize?: number;
  /** 行级统计（条目所有权层携带） */
  added?: number;
  removed?: number;
  exact?: boolean;
  /** 所属轮次的开始时间（checkpoint 候选携带，未来「工作区改动」段用） */
  turnStartMs?: number;
};

/**
 * `checkpoint_status` 应答的单文件所有权行（与 pi-bridge 的变体同形；独立声明，
 * 让本模块的纯函数不依赖协议类型）。
 */
export type TurnEditFile = {
  /** 所属根（主根 = 会话 cwd；项目附加根为绝对路径） */
  root: string;
  /** 相对该根的正斜杠路径 */
  rel: string;
  /** true = 主根（会话 cwd）；false = 项目附加根 */
  primary: boolean;
  status: "added" | "modified";
  additions: number;
  deletions: number;
  exact: boolean;
  undoable: boolean;
};

/**
 * 本轮消息流里 write/edit 的 toolCallId 指数（absPath → 最后一次成功调用）。
 * 所有权清单没有工具身份；文件面板的 write 快照降级（hasSnapshot）要用它
 * 对照回填，对照不上的路径退回磁盘实时/系统打开。
 */
export function writeEditToolCallIdsByPath(
  parts: ThreadMessage["content"],
  cwd: string,
): Map<string, string> {
  const byAbs = new Map<string, string>();
  for (const part of parts) {
    if (part.type !== "tool-call") continue;
    if (part.toolName !== "write" && part.toolName !== "edit") continue;
    // 结果未回填 = 还在执行；失败 = 未落盘：都不是写入证据
    if (part.result == null || part.isError === true) continue;
    if (FAILED_RE.test(resultText(part.result) ?? "")) continue;
    const pair = fileChangePair(part.toolName, part.args);
    if (!pair) continue;
    byAbs.set(toAbsolutePath(cwd, pair.path), part.toolCallId);
  }
  return byAbs;
}

/**
 * 条目所有权清单 → 产物候选。source 按快照语义映射（新增=write、修改=edit）；
 * 行级统计与 exact 原样携带。清单按首次编辑序排列，order 沿 index 递增、
 * orderBase 抬高轮次间序（页签跨轮汇总时最新轮在前）。
 */
export function turnEditsToArtifactCandidates(input: {
  edits: readonly TurnEditFile[];
  cwd: string;
  orderBase: number;
  toolCallIdByAbsPath?: ReadonlyMap<string, string>;
  limit?: number;
}): ArtifactCandidate[] {
  const candidates: ArtifactCandidate[] = [];
  input.edits.forEach((edit, index) => {
    // 只收交付物：源码文件（.jsx/.ts/.css…）的修改属于「本轮改动」，
    // 由检查点卡展示；进产物卡会和检查点卡同一文件重复两张。
    if (!isArtifactDeliverable(edit.rel)) return;
    const absPath = toAbsolutePath(edit.root, edit.rel);
    const path = edit.primary ? edit.rel : absPath;
    const toolCallId = input.toolCallIdByAbsPath?.get(absPath);
    candidates.push({
      path,
      absPath,
      relPath: toWorkspaceRelativePath(input.cwd, absPath),
      base: baseName(path),
      source: edit.status === "added" ? "write" : "edit",
      order: input.orderBase + index,
      ...(toolCallId ? { toolCallId } : {}),
      touched: true,
      added: edit.additions,
      removed: edit.deletions,
      exact: edit.exact,
    });
  });
  // 同路径只可能因多根路径别名撞车；合并顺带完成排序与截断
  return mergeArtifactCandidates(candidates, input.limit ?? 60);
}

const SOURCE_PRIORITY: Record<ArtifactSource, number> = {
  write: 4,
  edit: 3,
  subagent: 2,
  // turnFiles = 非 git 工作区轮目录增量（脚本/插件写盘）：低于写工具证据，
  // 高于 checkpoint（后者只从 git 未归属段补）
  turnFiles: 1,
  // checkpoint 只兜底：同路径只要有 write/edit/子代理证据，就用更高优先级的。
  checkpoint: 0,
};

/**
 * 同路径合并：来源优先级 write > edit > subagent > checkpoint；order 取最新，
 * touched 取并集；write 的 toolCallId 优先保留（绝对路径的快照降级要用）；
 * 行级统计/取不到时回落到落选方的（同路径所有权候选与消息流候选合并时，
 * 归属一致，统计不因合并丢失）。
 */
export function mergeArtifactCandidates(
  candidates: readonly ArtifactCandidate[],
  limit: number = ARTIFACT_CANDIDATE_LIMIT,
): ArtifactCandidate[] {
  const byPath = new Map<string, ArtifactCandidate>();
  for (const candidate of candidates) {
    const existing = byPath.get(candidate.absPath);
    if (!existing) {
      byPath.set(candidate.absPath, candidate);
      continue;
    }
    // 同来源时保留更晚的一条（同路径多次 write 的 toolCallId 必须指向最后一版）；
    // 跨来源仍按 write > edit > subagent > checkpoint 取内容锚点。
    const winner =
      SOURCE_PRIORITY[candidate.source] > SOURCE_PRIORITY[existing.source]
        ? candidate
        : SOURCE_PRIORITY[candidate.source] < SOURCE_PRIORITY[existing.source]
          ? existing
          : candidate.order >= existing.order
            ? candidate
            : existing;
    const loser = winner === candidate ? existing : candidate;
    const writeCandidate =
      winner.source === "write"
        ? winner
        : existing.source === "write"
          ? existing
          : candidate.source === "write"
            ? candidate
            : undefined;
    byPath.set(candidate.absPath, {
      ...winner,
      order: Math.max(existing.order, candidate.order),
      touched: existing.touched || candidate.touched,
      toolCallId:
        writeCandidate?.toolCallId ??
        winner.toolCallId ??
        existing.toolCallId ??
        candidate.toolCallId,
      fallbackSize:
        winner.fallbackSize ?? existing.fallbackSize ?? candidate.fallbackSize,
      added: winner.added ?? loser.added,
      removed: winner.removed ?? loser.removed,
      exact: winner.exact ?? loser.exact,
      turnStartMs:
        winner.turnStartMs ?? existing.turnStartMs ?? candidate.turnStartMs,
    });
  }
  return [...byPath.values()]
    .sort((left, right) => right.order - left.order)
    .slice(0, limit);
}

/**
 * 本轮产物候选（消息流降级路径）：write / edit / 子代理路径。
 * 不读磁盘；存在性/大小由 finalizeArtifactCandidates 处理。
 */
export function collectTurnArtifactCandidates(
  input: CollectTurnArtifactCandidatesInput,
): ArtifactCandidate[] {
  const candidates: ArtifactCandidate[] = [];
  let partIndex = 0;

  for (const part of input.parts) {
    if (part.type === "tool-call") {
      if (part.toolName === "write" || part.toolName === "edit") {
        // 结果未回填 = 还在执行；失败 = 未落盘：都不算产物。
        if (part.result != null && part.isError !== true) {
          const failedText = resultText(part.result) ?? "";
          if (!FAILED_RE.test(failedText)) {
            const pair = fileChangePair(part.toolName, part.args);
            if (pair && isArtifactDeliverable(pair.path)) {
              candidates.push(
                makeCandidate({
                  path: pair.path,
                  cwd: input.cwd,
                  source: part.toolName,
                  order: partIndex,
                  toolCallId: part.toolCallId,
                  touched: true,
                  ...(part.toolName === "write"
                    ? { fallbackSize: byteLength(pair.newText) }
                    : {}),
                }),
              );
            }
          }
        }
      } else if (part.toolName === "Task" && input.subagentPaths) {
        const paths = input.subagentPaths.get(part.toolCallId) ?? [];
        paths.forEach((path, index) => {
          if (!isArtifactDeliverable(path)) return;
          candidates.push(
            makeCandidate({
              path,
              cwd: input.cwd,
              source: "subagent",
              order: partIndex + Math.min((index + 1) / 1000, 0.999),
              touched: true,
            }),
          );
        });
      }
    }
    partIndex += 1;
  }

  return mergeArtifactCandidates(candidates);
}

/**
 * 检查点条目里「未归属」的工作区改动 → 交付物候选（git 仓库内由 bash 脚本/
 * 插件直接写盘的 PDF/图片/网页等）。影子快照 base→after 只覆盖本轮窗口，
 * 且 shared 轮次 unattributedPaths 恒为空（不混入并发会话文件），所以这里
 * 只收交付物类型、沿用产物判定，不把源码/配置改动带进来。
 */
export function checkpointDeliverableCandidates(input: {
  unattributedPaths: readonly string[];
  cwd: string;
  orderBase: number;
  limit?: number;
}): ArtifactCandidate[] {
  const candidates: ArtifactCandidate[] = [];
  input.unattributedPaths.forEach((path, index) => {
    if (typeof path !== "string" || !path.trim()) return;
    if (!isArtifactDeliverable(path)) return;
    candidates.push(
      makeCandidate({
        path,
        cwd: input.cwd,
        source: "checkpoint",
        order: input.orderBase + Math.min((index + 1) / 1000, 0.999),
        touched: true,
      }),
    );
  });
  return mergeArtifactCandidates(candidates, input.limit ?? 60);
}

/**
 * 非 git 工作区轮目录增量（data-turnFiles）→ 交付物候选：脚本/插件直接写盘的
 * PDF/图片/网页等不经 write/edit 所有权层、也没有影子快照，靠轮边界目录索引
 * 差集兜底。只收交付物，越界/绝对路径丢弃（侧车给的是 cwd 相对路径）。
 */
export function turnFilesToArtifactCandidates(input: {
  paths: readonly string[];
  cwd: string;
  orderBase: number;
  limit?: number;
}): ArtifactCandidate[] {
  const candidates: ArtifactCandidate[] = [];
  input.paths.forEach((rawPath, index) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    if (rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath)) return;
    if (rawPath.split(/[\\/]+/).includes("..")) return;
    if (!isArtifactDeliverable(rawPath)) return;
    candidates.push(
      makeCandidate({
        path: rawPath,
        cwd: input.cwd,
        source: "turnFiles",
        order: input.orderBase + Math.min((index + 1) / 1000, 0.999),
        touched: true,
      }),
    );
  });
  return mergeArtifactCandidates(candidates, input.limit ?? 60);
}

export interface CollectTurnArtifactCandidatesInput {
  parts: ThreadMessage["content"];
  cwd: string;
  /** Task toolCallId → 子代理写出的路径列表 */
  subagentPaths?: ReadonlyMap<string, readonly string[]>;
}

function makeCandidate(input: {
  path: string;
  cwd: string;
  source: ArtifactSource;
  order: number;
  toolCallId?: string;
  touched: boolean;
  fallbackSize?: number;
}): ArtifactCandidate {
  const absPath = toAbsolutePath(input.cwd, input.path);
  return {
    path: input.path,
    absPath,
    relPath: toWorkspaceRelativePath(input.cwd, absPath),
    base: baseName(input.path),
    source: input.source,
    order: input.order,
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    touched: input.touched,
    ...(input.fallbackSize !== undefined
      ? { fallbackSize: input.fallbackSize }
      : {}),
  };
}

export type CheckpointFileLike = {
  path: string;
  status: string;
  oldPath?: string | null;
};

/**
 * 检查点 diff → 候选（保留给未来「工作区改动」段与纯函数测试；产物链路不再
 * 调用）。它能接住 bash/脚本/MCP/插件写出、但正文没提到的文件；删除/冲突项
 * 排除，通用配置类扩展名排除（见 isCheckpointDeliverable）。
 * `touched: true` 的语义是「本轮工作区确实变过」，不是「本会话写的」——所以
 * 不能直接并入会话产物清单。
 */
export function checkpointFilesToCandidates(input: {
  cwd: string;
  files: readonly CheckpointFileLike[];
  turnStartMs: number;
  orderBase: number;
}): ArtifactCandidate[] {
  const candidates: ArtifactCandidate[] = [];
  input.files.forEach((file, index) => {
    if (file.status === "D" || file.status === "U") return;
    if (!isCheckpointDeliverable(file.path)) return;
    const candidate = makeCandidate({
      path: file.path,
      cwd: input.cwd,
      source: "checkpoint",
      // 排在本轮同步候选之后；同轮 checkpoint 文件之间保持 diff 顺序。
      order:
        input.orderBase - 0.5 + Math.min(index / 1_000_000, 0.499),
      touched: true,
    });
    candidate.turnStartMs = input.turnStartMs;
    candidates.push(candidate);
  });
  return mergeArtifactCandidates(candidates, 60);
}

/**
 * 用 Host stat 收口候选：
 * - 不存在的文件（幻觉路径/已删除）直接丢弃；
 * - 大小用磁盘真实字节；没有 stat（web 模式）时 write 用 content 降级，
 *   子代理/checkpoint 候选因无法校验而丢弃。
 */
export function finalizeArtifactCandidates(
  candidates: readonly ArtifactCandidate[],
  stats: ReadonlyMap<string, FsStatEntry> | null,
  options: { visibleLimit?: number } = {},
): MessageArtifact[] {
  const artifacts: MessageArtifact[] = [];
  const visibleLimit = options.visibleLimit ?? ARTIFACT_VISIBLE_LIMIT;
  for (const candidate of candidates) {
    const stat = stats?.get(candidate.absPath);
    if (stats !== null) {
      if (!stat || stat.exists !== true || stat.isFile === false) continue;
    } else {
      // 没有 Host stat（web 模式）就没有存在性证据：
      // 子代理路径与 checkpoint 清单是外部事实，不渲染；write/edit 至少有
      // "工具成功返回"这一条证据，保留（write 降级用 args.content 计大小）。
      if (
        candidate.source === "checkpoint" ||
        candidate.source === "turnFiles" ||
        candidate.source === "subagent"
      ) {
        continue;
      }
    }

    const size =
      stat?.size !== undefined ? stat.size : candidate.fallbackSize;
    artifacts.push({
      toolCallId: candidate.toolCallId ?? `artifact:${candidate.absPath}`,
      path: candidate.path,
      absPath: candidate.absPath,
      relPath: candidate.relPath,
      base: candidate.base,
      size: size ?? 0,
      source: candidate.source,
      openMode: openModeFor(candidate.path),
      ...(candidate.added !== undefined ? { added: candidate.added } : {}),
      ...(candidate.removed !== undefined
        ? { removed: candidate.removed }
        : {}),
      ...(candidate.exact !== undefined ? { exact: candidate.exact } : {}),
    });
    if (artifacts.length >= visibleLimit) break;
  }
  return artifacts;
}
