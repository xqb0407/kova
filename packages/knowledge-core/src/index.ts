/**
 * 资料库/知识检索的纯函数与共享类型。
 *
 * 不依赖 React、sidecar、文件系统；桌面渲染层与 sidecar 共用同一套排序口径
 * 与知识库（KB）落点规则。
 */

/* ------------------------------ 知识库（KB） ------------------------------ */

/** 知识库清单（库根下，点文件不进 library_scan） */
export const KB_MANIFEST_REL = ".knowledge-bases.json";

/** 用户级 KB 的父目录（库根相对） */
export const USER_KB_ROOT = "知识库";

/** 工作区级 KB 的父目录前缀（库根相对；与划词笔记落点同一层） */
export const WORKSPACE_KB_ROOT = "项目";

export type KbScope = "user" | "workspace";

/** 清单条目的最小形状：桌面 KnowledgeBase 与 sidecar 解析结果都可结构兼容。 */
export interface KbRef {
  id: string;
  /** 库根相对的 KB 内容文件夹（POSIX 分隔） */
  folder: string;
  scope: KbScope;
  /** 工作区默认知识库（划词落点，懒创建）/ 用户级全局资料库 */
  default?: boolean;
  /** scope=workspace：落盘用的工作区目录名（primary basename） */
  workspaceDir?: string;
  /** scope=workspace：绑定的工作区项目 id（展示/筛选用） */
  workspaceIds?: readonly string[];
}

export interface KbTarget {
  /** 笔记落点的 KB 文件夹（库根相对）；missing 非空时为 null */
  folder: string | null;
  /** 命中的 KB id（命中时） */
  kbId: string | null;
  /** 需要懒创建的默认 KB 类型（未命中时） */
  missing: "workspace-default" | "user-inbox" | null;
}

/** 工作区 KB 归属匹配：有项目 id 且能命中时只认 id（不同项目目录同名也
 *  不会串库）；id 没命中时只回退到**未记归属**的存量 KB（已明确绑别的
 *  项目的不抢），按落盘目录名匹配。 */
function workspaceKbsFor(
  kbs: readonly KbRef[],
  workspaceDir: string,
  workspaceId?: string,
): KbRef[] {
  const scoped = kbs.filter((kb) => kb.scope === "workspace");
  if (workspaceId) {
    const byId = scoped.filter((kb) =>
      (kb.workspaceIds ?? []).includes(workspaceId),
    );
    if (byId.length > 0) return byId;
    return scoped.filter(
      (kb) =>
        (kb.workspaceIds ?? []).length === 0 && kb.workspaceDir === workspaceDir,
    );
  }
  return scoped.filter((kb) => kb.workspaceDir === workspaceDir);
}

/** 划词/存为笔记/agent 写库的落点：
 *  - 工作区会话 → 该项目下**已有的**知识库（用户手建的优先于懒创建的默认
 *    库；多个手建取清单尾部 = 最近创建）。项目里一个 KB 都没有时才落
 *    missing=workspace-default，由调用方懒创建。
 *  - 无工作区（任务会话）→ 用户级默认 KB（全局资料库）。
 *  纯函数，懒创建由调用方执行。 */
export function pickKbTarget(
  kbs: readonly KbRef[],
  workspaceDir: string | null | undefined,
  workspaceId?: string,
): KbTarget {
  if (workspaceDir) {
    const matching = workspaceKbsFor(kbs, workspaceDir, workspaceId);
    if (matching.length > 0) {
      // 默认库只是兜底：手建过项目 KB 就进手建的，不再往默认库里塞
      const custom = matching.filter((kb) => !kb.default);
      const hit = (custom.length > 0 ? custom : matching).at(-1)!;
      return { folder: hit.folder, kbId: hit.id, missing: null };
    }
    return { folder: null, kbId: null, missing: "workspace-default" };
  }
  const inbox = kbs.find((kb) => kb.scope === "user" && kb.default);
  if (inbox) return { folder: inbox.folder, kbId: inbox.id, missing: null };
  return { folder: null, kbId: null, missing: "user-inbox" };
}

/** 路径 → 工作区落盘目录名（`项目/<目录名>` 的 <目录名> 段，与 KB 的
 *  workspaceDir 同一规则）；无目录名时返回空串。 */
export function workspaceFolderName(
  path: string | null | undefined,
): string {
  const base = path
    ? (path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "")
    : "";
  return base
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/** 名称 → 文件夹段：非法字符替换、空白折叠、去掉开头的点（点目录会被
 *  library_scan 当隐藏项跳过，KB 内容就"看不见"了） */
export function sanitizeKbFolderName(
  name: string,
  fallback = "未命名知识库",
): string {
  const safe = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .trim();
  return safe || fallback;
}

/** 同级去重命名：name、name 2、name 3…（existing 含兄弟文件夹的磁盘名）。
 *  Windows 文件系统大小写不敏感：比较按小写折叠，否则仅大小写不同的名字
 *  会在 mkdir/rename 时撞 already-exists。 */
export function uniqueKbFolderName(
  existing: Iterable<string>,
  name: string,
): string {
  const taken = new Set([...existing].map((n) => n.toLowerCase()));
  const probe = name.toLowerCase();
  if (!taken.has(probe)) return name;
  // 输入已带序号（「docs 2」撞「DOCS 2」）：从下一个数续号，别产出「docs 2 2」
  const numbered = /^(.*?)\s+(\d+)$/u.exec(name);
  const base = numbered?.[1] ?? name;
  const start = numbered ? Number(numbered[2]) + 1 : 2;
  for (let i = start; ; i += 1) {
    const candidate = `${base} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** 文件夹去重后展示名同步加序号（否则列表里出现两个同名 KB，分不清谁是谁）。 */
export function kbDisplayName(
  name: string,
  base: string,
  folderName: string,
): string {
  return folderName === base ? name : `${name}${folderName.slice(base.length)}`;
}

/** 资料库条目最小形状（渲染层 LibraryIndexEntry 可结构兼容）。 */
export interface KnowledgeEntry {
  rel: string;
  name: string;
  modified?: string | null;
  title: string;
  tags: string[];
  lastUsed?: number;
}

/** 最近排序：最近使用 ∪ 最近修改。 */
function byRecency<T extends KnowledgeEntry>(a: T, b: T): number {
  return (
    (b.lastUsed ?? 0) - (a.lastUsed ?? 0) ||
    (b.modified ?? "").localeCompare(a.modified ?? "")
  );
}

function isNoteEntry(rel: string): boolean {
  return /\.(md|markdown|knote)$/iu.test(rel);
}

function scoreEntry(entry: KnowledgeEntry, needle: string): number {
  if (entry.title.toLowerCase().includes(needle)) return 400;
  const tagNeedle = needle.replace(/^#/, "");
  if (entry.tags.some((tag) => tag.includes(tagNeedle))) return 300;
  if (entry.name.toLowerCase().includes(needle)) return 200;
  if (entry.rel.toLowerCase().includes(needle)) return 100;
  return 0;
}

function preferPrefixFirst<T extends KnowledgeEntry>(
  entries: T[],
  prefix: string | undefined,
): T[] {
  if (!prefix) return entries;
  const inScope: T[] = [];
  const rest: T[] = [];
  for (const entry of entries) {
    (entry.rel.startsWith(prefix) ? inScope : rest).push(entry);
  }
  return [...inScope, ...rest];
}

/** 过滤 + 排序：空 query 笔记优先 + 修改时间；非空按标题 > 标签 > 文件名 > rel。 */
export function rankLibraryEntries<T extends KnowledgeEntry>(
  entries: readonly T[],
  query: string,
  opts?: { preferPrefix?: string },
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    const notes = entries.filter((entry) => isNoteEntry(entry.rel)).sort(byRecency);
    const others = entries.filter((entry) => !isNoteEntry(entry.rel)).sort(byRecency);
    return preferPrefixFirst([...notes, ...others], opts?.preferPrefix);
  }
  const scored = entries
    .map((entry) => ({ entry, score: scoreEntry(entry, needle) }))
    .filter((row) => row.score > 0);
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (b.entry.lastUsed ?? 0) - (a.entry.lastUsed ?? 0) ||
      (b.entry.modified ?? "").localeCompare(a.entry.modified ?? ""),
  );
  return preferPrefixFirst(
    scored.map((row) => row.entry),
    opts?.preferPrefix,
  );
}

const MAX_TERMS = 16;
const MIN_RANK_SCORE = 4;

/** 高频功能词/意图词：匹配到它们只会把所有笔记都翻出来。 */
const STOP_TERMS = new Set([
  "这个", "那个", "这些", "那些", "怎么", "什么", "为何", "如何", "可以",
  "帮我", "一下", "一个", "我们", "你们", "他们", "是不", "不是", "有没",
  "没有", "需要", "现在", "然后", "如果", "因为", "所以", "但是", "就是",
  "还是", "已经", "可能", "应该", "记得", "之前", "上次", "刚才", "笔记",
  "资料", "文档", "东西", "问题", "内容", "保存", "存为", "提到", "说过",
  "what", "about", "note", "notes", "saved", "earlier", "remember",
  "please", "could", "would", "should", "there", "their", "this", "that",
  "with", "from", "have", "does", "your", "you", "the", "and", "for",
  "继续", "好的", "收到", "谢谢", "明白", "不用", "稍等", "先这样",
]);

/** 关键词切分：中文滑窗 bigram（2-4 字词保留自身），英文按空白分词。 */
export function hintTerms(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const out = new Set<string>();
  for (const word of words) {
    if (/[\u3400-\u9fff]/u.test(word)) {
      for (let i = 0; i < word.length - 1; i += 1) {
        const term = word.slice(i, i + 2);
        if (!STOP_TERMS.has(term)) out.add(term);
      }
      if (word.length <= 4 && !STOP_TERMS.has(word)) out.add(word);
    } else if (word.length >= 3 && !STOP_TERMS.has(word)) {
      out.add(word);
    }
    if (out.size >= MAX_TERMS) break;
  }
  return [...out].slice(0, MAX_TERMS);
}

/** 对条目做本地打分：标题 > 标签 > 文件名 > rel；低于阈值不返回。 */
export function rankHintEntries<T extends KnowledgeEntry>(
  entries: readonly T[],
  text: string,
  excludeRels: ReadonlySet<string> = new Set(),
  limit = 3,
  preferPrefix?: string,
): T[] {
  const terms = hintTerms(text);
  if (terms.length === 0) return [];
  const scored: { entry: T; score: number }[] = [];
  for (const entry of entries) {
    if (excludeRels.has(entry.rel)) continue;
    const title = entry.title.toLowerCase();
    const name = entry.name.toLowerCase();
    const rel = entry.rel.toLowerCase();
    const tags = entry.tags.map((tag) => tag.toLowerCase());
    let score = 0;
    for (const term of terms) {
      if (title.includes(term)) score += 8 + term.length;
      else if (tags.some((tag) => tag.includes(term))) score += 5 + term.length;
      else if (name.includes(term)) score += 4 + term.length;
      else if (rel.includes(term)) score += 2;
    }
    if (score >= MIN_RANK_SCORE) scored.push({ entry, score });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (b.entry.lastUsed ?? 0) - (a.entry.lastUsed ?? 0) ||
      (b.entry.modified ?? "").localeCompare(a.entry.modified ?? ""),
  );
  if (preferPrefix) {
    const inScope: { entry: T; score: number }[] = [];
    const rest: { entry: T; score: number }[] = [];
    for (const row of scored) {
      (row.entry.rel.startsWith(preferPrefix) ? inScope : rest).push(row);
    }
    return [...inScope, ...rest].slice(0, limit).map((row) => row.entry);
  }
  return scored.slice(0, limit).map((row) => row.entry);
}
