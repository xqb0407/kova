/**
 * 工作区引用（文件树右键「添加到对话」）：把文件/文件夹变成一条 **agent 按需
 * 读取的紧凑引用**。与代码引用（lib/composer/code-reference）、资料库引用
 * （lib/composer/library-reference）同一套 directive 芯片机制：
 *
 * - **芯片文本**（输入框里显示；发送时展开，消息里显示展开后的一行引用，
 *   与 code/commit 引用一致）：
 *   `:file[src/foo.ts]{name=file:<encRel>:<encAbs>}`（文件）
 *   `:folder[src/components/]{name=folder:<encRel>:<encAbs>}`（文件夹）
 *   —— 复用 directive 芯片机制（cm-directive 的 Decoration.replace 原子芯片）；
 * - **发送展开**（buildPiSendInput 调用本模块）：
 *   `[工作区文件] src/foo.ts → \`/abs/src/foo.ts\``；文件夹同理。内容由
 *   agent 用自己的文件工具读取（文件夹自己 ls/read）——内容永远最新、不占
 *   上下文。绝对路径在插入时固化：树根可能是附加项目根，不能只靠相对路径。
 *   图片/二进制同样只做路径引用（不内联内容）：agent 能否直接查看取决于其
 *   工具与模型能力；需要作为附件发送时走 composer 的附件通道。
 *
 * 本模块保持纯函数（发送链路与测试可直接引用）。
 */
import { sanitizeDirectiveLabel } from "./library-reference";

export type WorkspaceReference = {
  /** 树根相对路径（POSIX 分隔） */
  rel: string;
  /** 绝对路径（插入时固化） */
  absPath: string;
  /** true = 文件夹引用 */
  isDir: boolean;
};

/** 从指令 id 解析出的引用参数（无展示名） */
export type ParsedWorkspaceReference = {
  rel: string;
  absPath: string;
  isDir: boolean;
};

export const WORKSPACE_FILE_DIRECTIVE = "file";
export const WORKSPACE_FOLDER_DIRECTIVE = "folder";

/** 与 cm-directive 的 DIRECTIVE_RE 中 label 长度上限（1..1024）保持一致：
 *  超长路径只截断展示用的 label，完整路径仍固化在 id 里（悬浮 tooltip 可看）。 */
const DIRECTIVE_LABEL_MAX = 1024;

function directiveTypeOf(isDir: boolean): string {
  return isDir ? WORKSPACE_FOLDER_DIRECTIVE : WORKSPACE_FILE_DIRECTIVE;
}

/** 目录路径补尾分隔符：只按盘符/UNC 前缀判断 Windows 风格（不能看是否
 *  含反斜杠——POSIX 文件名本身允许 `\`）。Windows 路径统一成 `\` 再补尾，
 *  避免 `C:\dir/` 或 `C:/dir\` 这类混用。 */
export function ensureDirPath(path: string): string {
  const trimmed = path.replace(/[/\\]+$/u, "");
  // 盘符根（`C:` / `C:\`）：只有一个 `\`，别补成 `C:\\`
  if (/^[A-Za-z]:$/u.test(trimmed)) return `${trimmed}\\`;
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/u.test(trimmed)) {
    return `${trimmed.replace(/\//gu, "\\")}\\`;
  }
  return `${trimmed}/`;
}

/** 引用 → 芯片 label：文件夹带尾斜杠，一眼区分文件与目录 */
function directiveLabelOf(ref: WorkspaceReference): string {
  const path = ref.isDir ? ensureDirPath(ref.rel) : ref.rel;
  const cleaned = sanitizeDirectiveLabel(path);
  // 按码点截断：emoji/代理对不会被切坏，正则也按码点计数
  const chars = Array.from(cleaned);
  if (chars.length <= DIRECTIVE_LABEL_MAX) return cleaned;
  return `${chars.slice(0, DIRECTIVE_LABEL_MAX - 1).join("")}…`;
}

/* ------------------------------ id 构造与解析 ------------------------------ */

/** 指令 id：`file:<encRel>:<encAbs>` / `folder:<encRel>:<encAbs>`。
 *  两个路径各自整段 encodeURIComponent，id 里未编码的 `:` 只有分隔符。 */
export function buildWorkspaceDirectiveId(ref: WorkspaceReference): string {
  return [
    directiveTypeOf(ref.isDir),
    encodeURIComponent(ref.rel),
    encodeURIComponent(ref.absPath),
  ].join(":");
}

/** 指令 id（或退而用 label）→ 引用参数；不合法返回 null */
export function parseWorkspaceDirectiveId(
  idOrLabel: string,
): ParsedWorkspaceReference | null {
  const parts = idOrLabel.split(":");
  // encodeURIComponent 会把路径里的 `:` 编成 %3A，所以合法 id 恰好三段
  if (parts.length !== 3) return null;
  const [type, encRel, encAbs] = parts;
  if (
    type !== WORKSPACE_FILE_DIRECTIVE &&
    type !== WORKSPACE_FOLDER_DIRECTIVE
  ) {
    return null;
  }
  if (!encRel || !encAbs) return null;
  try {
    const rel = decodeURIComponent(encRel);
    const absPath = decodeURIComponent(encAbs);
    if (!rel || !absPath) return null;
    return {
      rel,
      absPath,
      isDir: type === WORKSPACE_FOLDER_DIRECTIVE,
    };
  } catch {
    return null;
  }
}

/* ------------------------------ 芯片文本 ------------------------------ */

/** 引用 → 芯片文本：`:file[src/foo.ts]{name=file:...}` */
export function buildWorkspaceDirective(ref: WorkspaceReference): string {
  const label = directiveLabelOf(ref);
  const id = buildWorkspaceDirectiveId(ref);
  // core 0.3.44 的 serialize：id 超长时回退 {label="..."} 属性形式且**丢掆 id**
  // （回环断裂，展开不出引用）。工作区指令的 id 是载荷本体，固定手动括号
  // 形式拼装：label 已被 sanitize 成括号安全（[] → ()），id 走 name= 属性
  // （DIRECTIVE_SCAN_RE 与 cm-directive 的 DIRECTIVE_RE 都认 id 至 64k）。
  return `:${directiveTypeOf(ref.isDir)}[${label}]{name=${id}}`;
}

/* ------------------------------ 发送展开 ------------------------------ */

/** 展开串里的路径呈现：反引号包裹；路径本身含反引号时退回双引号 */
function formatRefPath(absPath: string): string {
  if (absPath.includes("`")) return `"${absPath.replace(/"/g, "'")}"`;
  return `\`${absPath}\``;
}

/** 路径进入 prompt 前压成一行：文件系统允许文件名含换行，不能让引用串
 *  变成多行文本（可能被模型读成额外指令）。 */
function oneLine(text: string): string {
  return text.replace(/[\r\n]+/gu, " ");
}

/** 引用 → 给模型的一行描述（文件/文件夹分开标注；文件夹补尾斜杠） */
export function formatWorkspaceReference(
  ref: ParsedWorkspaceReference,
): string {
  const kind = ref.isDir ? "工作区文件夹" : "工作区文件";
  const rel = ref.isDir ? ensureDirPath(ref.rel) : ref.rel;
  const abs = ref.isDir ? ensureDirPath(ref.absPath) : ref.absPath;
  return `[${kind}] ${oneLine(rel)} → ${formatRefPath(oneLine(abs))}`;
}

/** 指令扫描：label 与库的 DIRECTIVE_RE 同上限（1024），id 放宽到 64k——
 *  工作区引用的 id 里编码了 rel + abs，非 ASCII 长路径会超过默认 formatter
 *  的 1024 limit。我们自己解析（而不是用 defaultDirectiveFormatter.parse），
 *  否则长 id 芯片在发送时展不开。 */
const DIRECTIVE_SCAN_RE =
  /:([\w-]{1,64})\[([^\]\n]{1,1024})\](?:\{name=([^}\n]{1,65536})\})?/gu;

type DirectiveSegment =
  | { kind: "text"; text: string }
  | {
      kind: "mention";
      type: string;
      label: string;
      id: string;
      /** 原始 token：非工作区指令原样写回，避免二次序列化改变用户输入 */
      raw: string;
    };

function parseDirectiveSegments(text: string): DirectiveSegment[] {
  const segments: DirectiveSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(DIRECTIVE_SCAN_RE)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      segments.push({ kind: "text", text: text.slice(lastIndex, index) });
    }
    segments.push({
      kind: "mention",
      type: match[1]!,
      label: match[2]!,
      id: match[3] ?? match[2]!,
      raw: match[0],
    });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", text: text.slice(lastIndex) });
  }
  return segments;
}

/** 文本里已有工作区引用芯片的 id 集合（右键重复添加时去重用）。
 *  只按 id 判定：同一路径固化了同一绝对路径，label 改变不影响。 */
export function collectWorkspaceReferenceIds(text: string): Set<string> {
  const ids = new Set<string>();
  if (!text.includes(":file[") && !text.includes(":folder[")) return ids;
  for (const segment of parseDirectiveSegments(text)) {
    if (segment.kind === "text") continue;
    if (
      segment.type === WORKSPACE_FILE_DIRECTIVE ||
      segment.type === WORKSPACE_FOLDER_DIRECTIVE
    ) {
      ids.add(segment.id);
    }
  }
  return ids;
}

/** 发送时写入正文末尾的结构化路径块（随机边界）。芯片保留在正文里供气泡
 *  显示/编辑；块只给模型看，展示层由 splitPromptNotices 剥离。 */
export function buildWorkspaceContextBlock(
  text: string,
  boundary = Math.random().toString(36).slice(2, 10),
): string | null {
  if (!text.includes(":file[") && !text.includes(":folder[")) return null;
  const lines: string[] = [];
  for (const segment of parseDirectiveSegments(text)) {
    if (segment.kind === "text") continue;
    if (
      segment.type !== WORKSPACE_FILE_DIRECTIVE &&
      segment.type !== WORKSPACE_FOLDER_DIRECTIVE
    ) {
      continue;
    }
    const ref =
      parseWorkspaceDirectiveId(segment.id) ??
      parseWorkspaceDirectiveId(segment.label);
    if (ref) lines.push(formatWorkspaceReference(ref));
  }
  if (lines.length === 0) return null;
  return [
    `[[workspace-refs:${boundary}]]`,
    lines.join("\n"),
    `[[/workspace-refs:${boundary}]]`,
  ].join("\n");
}

/** 纯函数展开（测试/旧链路用）：芯片 → 一行路径引用。发送链路现在走
 *  `buildWorkspaceContextBlock`，芯片留在正文里展示。 */
export function expandWorkspaceDirectives(text: string): string {
  // 快路径：纯文本打字最常见的分支，不跑正则
  if (!text.includes(":file[") && !text.includes(":folder[")) return text;
  let out = "";
  let changed = false;
  for (const segment of parseDirectiveSegments(text)) {
    if (segment.kind === "text") {
      out += segment.text;
      continue;
    }
    if (
      segment.type === WORKSPACE_FILE_DIRECTIVE ||
      segment.type === WORKSPACE_FOLDER_DIRECTIVE
    ) {
      const ref =
        parseWorkspaceDirectiveId(segment.id) ??
        parseWorkspaceDirectiveId(segment.label);
      if (ref) {
        out += formatWorkspaceReference(ref);
        changed = true;
        continue;
      }
    }
    // 非工作区指令/解析失败的 token 原样写回，不吞任何用户输入
    out += segment.raw;
  }
  return changed ? out : text;
}
