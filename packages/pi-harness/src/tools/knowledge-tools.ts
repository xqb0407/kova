/**
 * 知识检索/读取/写入工具（kb_search / kb_read / kb_write）。
 *
 * 三个来源，各自保持真值在原地：
 * - library：用户资料库（Markdown 笔记/文件），走现有 artifact_blocks 索引；
 * - project：当前项目 cwd 的文档/代码，走 git grep（远程会话走 SSH）；
 * - memory：模型记忆文件，复用 memory_search 的关键词行检索。
 *
 * 检索与读取只读；kb_write 是唯一的写入口（create/append/overwrite，
 * 只写 Markdown，`.knote` 的 blocks/envelope 由桌面 app 独占管理）。写后
 * fire-and-forget 刷新 library 索引。kb_read 返回的 `cite:` 行是可点击的
 * kova:// 链接，模型原样抄进回答，前端渲染成来源芯片。资料库在 workspace
 * 之外，必须走 kb_read，不能用 read。
 */
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExternalDir } from "pi-protocol";
import { arr, map, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  KB_MANIFEST_REL,
  USER_KB_ROOT,
  WORKSPACE_KB_ROOT,
  kbDisplayName,
  pickKbTarget,
  sanitizeKbFolderName,
  uniqueKbFolderName,
  workspaceFolderName,
  type KbRef,
} from "knowledge-core";
import { getMemoryConfig, readMemoryFile, searchMemoryText, type MemoryScope } from "../agent/memory";
import { primaryFolder, projectById, projectLabel } from "../agent/projects";
import {
  searchProjectDirFull,
  searchProjectDirRemote,
  type ProjectContentHit,
  type ProjectFileHit,
} from "../search/project-search";
import {
  ARTIFACT_OWNER_LIBRARY,
  artifactSearch,
  knowledgeRefsRecord,
  libraryRootGet,
  sessionSearch,
} from "../storage/hostdb";
import { refreshArtifactsIndex } from "../knowledge/artifact-index";
import type { RemoteTarget } from "../types";

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const MAX_READ_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 多根项目一次检索的总时间预算：单个 git grep 自己还有 10s 上限 */
const PROJECT_SEARCH_BUDGET_MS = 8_000;

type KnowledgeSource = "library" | "project" | "memory" | "sessions";
type ProjectRoot = { path: string; label: string };

function textResult(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

function clampLimit(value: unknown, fallback = DEFAULT_SEARCH_LIMIT): number {
  const n = typeof value === "number" ? Math.trunc(value) : fallback;
  return Math.min(Math.max(Number.isFinite(n) ? n : fallback, 1), MAX_SEARCH_LIMIT);
}

function oneLine(text: string, max = 240): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

/** 引用标签里的 `]`/换行会截断 Markdown 链接，替换而不是丢字；超长标题会
 *  把一行工具输出撑爆，按 200 字符收口。 */
function citeLabel(text: string): string {
  return text
    .replace(/[[\]]/g, " ")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export function libraryCite(rel: string, title: string, line?: number): string {
  const suffix = line && line > 0 ? `&line=${line}` : "";
  return `[资料库：${citeLabel(title)}](kova://library?rel=${encodeURIComponent(rel)}${suffix})`;
}

export function projectCite(path: string, line?: number, cwd?: string): string {
  const lineSuffix = line && line > 0 ? `&line=${line}` : "";
  const cwdSuffix = cwd ? `&cwd=${encodeURIComponent(cwd)}` : "";
  return `[项目：${citeLabel(path)}](kova://project?path=${encodeURIComponent(path)}${lineSuffix}${cwdSuffix})`;
}

/** 资料库相对路径：非绝对、无 `..`、无控制字符 */
export function isSafeRel(rel: string): boolean {
  if (!rel || rel.length > 1024 || /[\u0000-\u001f]/.test(rel)) return false;
  // 盘符前缀一律拒绝：`C:foo.md` 是 Windows 的盘符相对路径，resolve 会按
  // 驱动器当前目录解析，不能当库内相对路径（也不接受 UNC 的 `//server`）。
  if (rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) return false;
  return rel.split(/[\\/]/).every((seg) => seg && seg !== "." && seg !== "..");
}

export function within(root: string, abs: string): boolean {
  const base = resolve(root);
  const target = resolve(abs);
  return target === base || target.startsWith(base + sep);
}

/** 解软链后再判界：库内一个指向外部的 symlink 不能把 kb_read 变成任意读 */
function realWithin(root: string, abs: string): boolean {
  try {
    return within(realpathSync(root), realpathSync(abs));
  } catch {
    return false;
  }
}

/* ------------------------------ 写笔记辅助 ------------------------------ */

/** 单篇笔记正文上限（与资料库 save_note 的 2MB 同口径） */
const MAX_NOTE_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_NOTE_TITLE_CHARS = 120;
const MAX_NOTE_TAGS = 20;

/** 标题 → 文件名基名（与桌面 nativeNoteBaseName 同规则） */
function noteBaseName(title: string): string {
  const safe = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .trim()
    .slice(0, MAX_NOTE_TITLE_CHARS);
  return safe || "未命名笔记";
}

/** kb 写入只接受 Markdown 笔记；.knote 的 blocks/envelope 由 app 独占管理 */
function isWritableNoteRel(rel: string): boolean {
  return /\.(md|markdown)$/iu.test(rel);
}

/** 标题/标签写 YAML frontmatter；正文已自带 frontmatter 时不重复加。
 *  单行标量（JSON 转义即合法 YAML 双引号串）：kb_read 的 frontmatterValue
 *  只认同一行上的值，多行 block 数组会让 tags 在读取侧丢成空串。 */
function withNoteFrontmatter(
  content: string,
  title: string | undefined,
  tags: readonly string[] | undefined,
): string {
  if (/^---\r?\n/u.test(content)) return content;
  const cleanTitle = (title ?? "").trim().slice(0, MAX_NOTE_TITLE_CHARS);
  const cleanTags = (tags ?? [])
    .map((tag) => String(tag).trim().replace(/^#+\s*/u, "").slice(0, 48))
    .filter(Boolean)
    .slice(0, MAX_NOTE_TAGS);
  if (!cleanTitle && cleanTags.length === 0) return content;
  const lines: string[] = [];
  if (cleanTitle) lines.push(`title: ${JSON.stringify(cleanTitle)}`);
  if (cleanTags.length > 0) {
    lines.push(`tags: [${cleanTags.map((tag) => JSON.stringify(tag)).join(", ")}]`);
  }
  return `---\n${lines.join("\n")}\n---\n\n${content}`;
}

/** 目录内不重名的 .md 路径（显式 path 不套用：create 撞名直接报错） */
function uniqueNotePath(dirAbs: string, base: string): string {
  const first = resolve(dirAbs, `${base}.md`);
  if (!existsSync(first)) return first;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = resolve(dirAbs, `${base} (${i}).md`);
    if (!existsSync(candidate)) return candidate;
  }
  return resolve(dirAbs, `${base} (${Date.now()}).md`);
}

/** 库根相对路径 → 绝对路径（调用方已做 isSafeRel） */
function libraryAbs(root: string, rel: string): string {
  return resolve(root, ...rel.split("/"));
}

type WorkspaceKbContext = {
  /** KB 落盘目录名（`项目/<dir>/` 的 <dir>） */
  dir: string;
  /** 绑定的项目 id（有实体时；存量 KB 无归属时用于回退匹配） */
  id?: string;
  /** 懒创建默认 KB 的展示名（项目展示名，取不到回退目录名） */
  name: string;
};

type LibraryKbInfo = {
  /** 清单里全部 KB 内容文件夹（库根相对） */
  folders: string[];
  /** 新笔记落点：命中的已有 KB（没有则为空，见 missing） */
  targetFolder: string;
  /** 没有可落 KB 时需要懒创建的默认 KB 类型 */
  missing: "workspace-default" | "user-inbox" | null;
  /** 项目会话的落盘上下文（任务会话为空） */
  workspace?: WorkspaceKbContext;
};

/** 读 `.knowledge-bases.json`：库页只展示 KB 文件夹里的内容，写库默认落点要跟着它走。
 *  非法/隐藏路径逐条丢弃；条目缺 id 视为旧数据不参与落点（与桌面清单解析同口径）。 */
function readLibraryKbs(root: string): KbRef[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolve(root, KB_MANIFEST_REL), "utf8"));
  } catch {
    return [];
  }
  const rawKbs = (parsed as { kbs?: unknown } | null)?.kbs;
  if (!Array.isArray(rawKbs)) return [];
  const kbs: KbRef[] = [];
  for (const raw of rawKbs) {
    if (!raw || typeof raw !== "object") continue;
    const kb = raw as {
      id?: unknown;
      folder?: unknown;
      scope?: unknown;
      default?: unknown;
      workspaceDir?: unknown;
      workspaceIds?: unknown;
    };
    if (typeof kb.id !== "string" || kb.id.length === 0) continue;
    // folder 统一收敛成 POSIX 分隔：Windows 遗留清单可能写的是 `项目\demo`，
    // 不归一的话 isInsideKb / libraryAbs 会按两套分隔符各算一遍。
    const folder =
      typeof kb.folder === "string" ? kb.folder.trim().replace(/\\/g, "/") : "";
    if (!folder || !isSafeRel(folder)) continue;
    if (folder.split("/").some((seg) => seg.startsWith("."))) continue;
    if (kb.scope !== "user" && kb.scope !== "workspace") continue;
    kbs.push({
      id: kb.id,
      folder,
      scope: kb.scope,
      ...(kb.default === true ? { default: true } : {}),
      ...(typeof kb.workspaceDir === "string" && kb.workspaceDir
        ? { workspaceDir: kb.workspaceDir }
        : {}),
      ...(Array.isArray(kb.workspaceIds)
        ? {
            workspaceIds: kb.workspaceIds.filter(
              (id): id is string => typeof id === "string",
            ),
          }
        : {}),
    });
  }
  return kbs;
}

/** 项目会话的 KB 归属：项目 id 优先（项目改名、附加根 cwd 都能认回同一个
 *  项目库），没有项目实体时用用户选定 cwd 的目录名；任务会话 / 远程无项目
 *  返回 null（落用户级全局资料库）。 */
function workspaceKbContext(opts: {
  cwd: string;
  projectId?: string | null;
  persistedCwd?: string | null;
  remote?: RemoteTarget | null;
}): WorkspaceKbContext | null {
  if (opts.projectId) {
    const project = projectById(opts.projectId);
    if (project) {
      const dir = workspaceFolderName(primaryFolder(project));
      if (dir) {
        return { dir, id: project.id, name: projectLabel(project) || dir };
      }
    }
  }
  // 远程会话的 cwd 是远端路径：不能拿它的目录名去匹配本地工作区 KB
  if (opts.remote) return null;
  const dir = workspaceFolderName(opts.persistedCwd ?? opts.cwd);
  return dir ? { dir, name: dir } : null;
}

function readLibraryKbInfo(
  root: string,
  workspace: WorkspaceKbContext | null,
): LibraryKbInfo {
  const kbs = readLibraryKbs(root);
  const target = pickKbTarget(kbs, workspace?.dir, workspace?.id);
  return {
    folders: kbs.map((kb) => kb.folder),
    targetFolder: target.folder ?? "",
    missing: target.missing,
    ...(workspace ? { workspace } : {}),
  };
}

/** 懒创建默认 KB（工作区默认库 / 用户级全局资料库），返回新文件夹。
 *  规则与桌面端 knowledge-bases.ts 对齐：父目录 + 名称净化 + 同级去重；
 *  清单写入前再读一次，桌面端刚建过就直接复用，避免重复创建。 */
function ensureLibraryKbFolderLocked(root: string, info: LibraryKbInfo): string {
  if (info.targetFolder) return info.targetFolder;
  if (!info.missing) return "";
  const workspace = info.workspace;
  if (info.missing === "workspace-default" && !workspace) return "";

  const freshTarget = pickKbTarget(
    readLibraryKbs(root),
    workspace?.dir ?? null,
    workspace?.id,
  );
  if (freshTarget.folder) return freshTarget.folder;

  const scope =
    info.missing === "workspace-default" ? ("workspace" as const) : ("user" as const);
  const parent =
    scope === "workspace" && workspace
      ? `${WORKSPACE_KB_ROOT}/${workspace.dir}`
      : USER_KB_ROOT;
  const name =
    scope === "workspace" && workspace
      ? workspace.name || workspace.dir
      : "全局资料库";
  const parentAbs = libraryAbs(root, parent);
  let siblings: string[] = [];
  try {
    siblings = readdirSync(parentAbs, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    /* 父目录还没建：同级视为空 */
  }
  const base = sanitizeKbFolderName(name);
  const folderName = uniqueKbFolderName(siblings, base);
  const folder = `${parent}/${folderName}`;
  const folderAbs = libraryAbs(root, folder);
  // 父目录可能是软链：建之前先按 realpath 判界，别把 KB 目录建到库外
  if (existsSync(parentAbs) && !realWithin(root, parentAbs)) {
    throw new Error("path escapes the library root");
  }
  const created = !existsSync(folderAbs);
  mkdirSync(folderAbs, { recursive: true });

  const entry = {
    id: `kb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: kbDisplayName(name, base, folderName),
    folder,
    scope,
    workspaceIds: scope === "workspace" && workspace?.id ? [workspace.id] : [],
    ...(scope === "workspace" && workspace
      ? { workspaceDir: workspace.dir }
      : {}),
    default: true,
    createdAt: new Date().toISOString(),
  };
  try {
    const manifestPath = resolve(root, KB_MANIFEST_REL);
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      /* 缺失/损坏：从空清单开始 */
    }
    const list = Array.isArray(payload.kbs) ? payload.kbs : [];
    writeFileSync(
      manifestPath,
      `${JSON.stringify({ ...payload, version: 1, kbs: [...list, entry] }, null, 2)}\n`,
      "utf8",
    );
  } catch (err) {
    // 清单没落盘就别留**本次新建**的孤儿空目录（已存在的同名目录可能是
    // 别的进程刚建好的，不能删）
    if (created) {
      try {
        rmSync(folderAbs, { recursive: true, force: true });
      } catch {
        /* 清理失败不掩盖原始错误 */
      }
    }
    throw err;
  }
  return folder;
}

/** KB 懒创建串行化：同一轮里并行发起的多个 kb_write 不能各自读到「没有
 *  KB」再各建一个同名库（清单会出现两条指向同一文件夹的条目）。 */
let kbCreateQueue: Promise<unknown> = Promise.resolve();
function ensureLibraryKbFolder(
  root: string,
  info: LibraryKbInfo,
): Promise<string> {
  const run = kbCreateQueue.then(() => ensureLibraryKbFolderLocked(root, info));
  kbCreateQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 目标是否落在某个 KB 文件夹内（库页可见） */
function isInsideKb(folders: readonly string[], rel: string): boolean {
  return folders.some(
    (folder) => rel === folder || rel.startsWith(`${folder}/`),
  );
}

/** 两个根是否指同一目录（优先 canonical，目录不存在时退回 lexical） */
function sameRoot(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/** 生效的项目根：cwd 在前，附加根按配置顺序去重；远程会话只用 cwd */
function projectRoots(
  cwd: string,
  externalDirs: readonly ExternalDir[],
  remote: RemoteTarget | null,
): ProjectRoot[] {
  const roots: ProjectRoot[] = cwd ? [{ path: cwd, label: "main" }] : [];
  if (remote) return roots;
  for (const dir of externalDirs) {
    if (!dir.path || roots.some((root) => sameRoot(root.path, dir.path))) {
      continue;
    }
    roots.push({
      path: dir.path,
      label: dir.label?.trim() || basename(dir.path) || "root",
    });
  }
  return roots;
}

/** 剥掉 YAML frontmatter（笔记正文给模型看时不带元数据块） */
export function splitFrontmatter(body: string): { front: string; text: string } {
  if (!body.startsWith("---\n") && !body.startsWith("---\r\n")) {
    return { front: "", text: body };
  }
  const match = /\r?\n---\r?\n/.exec(body.slice(3));
  if (!match) return { front: "", text: body };
  const end = 3 + match.index + match[0].length;
  return { front: body.slice(3, 3 + match.index), text: body.slice(end) };
}

export function frontmatterValue(front: string, key: string): string {
  const match = new RegExp(`^${key}:\\s*(.+)$`, "mu").exec(front);
  if (!match?.[1]) return "";
  const raw = match[1].trim();
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return String(JSON.parse(raw));
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

export function sliceLines(text: string, startLine?: number, endLine?: number): string {
  if (!startLine || startLine < 1) return text;
  const lines = text.split("\n");
  const start = Math.max(0, Math.trunc(startLine) - 1);
  const end = Math.min(
    lines.length,
    endLine && endLine >= startLine ? Math.trunc(endLine) : Math.trunc(startLine),
  );
  return lines.slice(start, end).join("\n");
}

/** 输出上限：先按行号切片再截断。若先截断全文，64KB 之后的行号永远读不到
 *  （长笔记/大文件里 kb_search 命中后面的行，kb_read 却返回空）。 */
function clipRead(text: string): string {
  return text.length > MAX_READ_BYTES
    ? `${text.slice(0, MAX_READ_BYTES)}\n…[truncated]`
    : text;
}

function notLibrary(): string {
  return "资料库位置不可用（可能在设置 → 通用 → 资料库中未配置或目录被移除）。";
}

async function librarySearch(query: string, limit: number) {
  let root = "";
  try {
    root = (await libraryRootGet()).root ?? "";
  } catch {
    /* host query 不可用：按不可用处理 */
  }
  let ready = false;
  try {
    ready = Boolean(root) && statSync(root).isDirectory();
  } catch {
    ready = false;
  }
  if (!ready) {
    return { ok: false as const, text: notLibrary(), hits: [] as string[] };
  }
  try {
    // 动态加载：knowledge/service → artifact-index → sessions/resolve → tools
    // 是一条环；工具模块顶层静态引它会形成新的循环依赖（虽然能加载，但顺序脆弱）。
    const { knowledgeService } = await import("../knowledge/service");
    await knowledgeService.reindex();
    const result = await artifactSearch(
      ARTIFACT_OWNER_LIBRARY,
      query.toLowerCase(),
      limit,
    );
    const lines = result.hits.map(
      // path 已含文件名，不再重复 name=（否则展开输出里一条笔记出现两遍）
      (hit) => `- path=${hit.rel}\n  ${oneLine(hit.preview)}`,
    );
    return {
      ok: true as const,
      text: lines.join("\n"),
      hits: result.hits.map((hit) => hit.rel),
      truncated: result.truncated,
      root,
    };
  } catch (err) {
    return {
      ok: false as const,
      text: `资料库检索失败：${err instanceof Error ? err.message : String(err)}`,
      hits: [] as string[],
    };
  }
}

async function projectSearch(
  roots: readonly ProjectRoot[],
  query: string,
  remote: RemoteTarget | null,
  limit: number,
) {
  if (roots.length === 0) {
    return {
      ok: false as const,
      text: "当前会话没有工作目录，无法检索项目文档。",
      hits: [] as string[],
    };
  }
  const perRoot: {
    root: ProjectRoot;
    files: ProjectFileHit[];
    contents: ProjectContentHit[];
    truncated: boolean;
  }[] = [];
  let truncated = false;
  const startedAt = Date.now();
  for (const root of roots) {
    if (Date.now() - startedAt > PROJECT_SEARCH_BUDGET_MS) {
      truncated = true;
      break;
    }
    try {
      const result = remote
        ? await searchProjectDirRemote(remote, root.path, query)
        : await searchProjectDirFull(root.path, query);
      perRoot.push({ root, ...result });
      truncated ||= result.truncated;
    } catch (err) {
      // 单个根不可读不拖垮其余根；错误在结果里点名
      perRoot.push({
        root,
        files: [],
        contents: [],
        truncated: false,
      });
      truncated = true;
      void err;
    }
  }
  // 轮转合并：主根命中再多也不能把附加根的结果整段挤掉
  const files: { root: ProjectRoot; hit: ProjectFileHit }[] = [];
  const contents: { root: ProjectRoot; hit: ProjectContentHit }[] = [];
  const depth = Math.max(
    0,
    ...perRoot.map((entry) =>
      Math.max(entry.files.length, entry.contents.length),
    ),
  );
  outer: for (let index = 0; index < depth; index += 1) {
    for (const entry of perRoot) {
      const file = entry.files[index];
      if (file && files.length < limit) files.push({ root: entry.root, hit: file });
      const content = entry.contents[index];
      if (content && contents.length < limit) {
        contents.push({ root: entry.root, hit: content });
      }
      if (files.length >= limit && contents.length >= limit) break outer;
    }
  }
  const lines = [
    ...files.map(
      (row) => `- root=${row.root.path} path=${row.hit.rel}`,
    ),
    ...contents.map(
      (row) =>
        `- root=${row.root.path} path=${row.hit.rel}:${row.hit.line}\n  ${oneLine(row.hit.preview)}`,
    ),
  ];
  return {
    ok: true as const,
    text: lines.length > 0 ? lines.join("\n") : "No matches.",
    hits: files.map((row) => `${row.root.path}\0${row.hit.rel}`),
    truncated,
  };
}

function memorySearch(cwd: string, query: string, limit: number) {
  let cfg: ReturnType<typeof getMemoryConfig>;
  try {
    cfg = getMemoryConfig();
  } catch (err) {
    return {
      ok: false as const,
      text: `记忆不可用：${err instanceof Error ? err.message : String(err)}`,
      hits: [] as string[],
    };
  }
  if (!cfg.enabled) {
    return {
      ok: false as const,
      text: "记忆已关闭（设置 → 记忆）。",
      hits: [] as string[],
    };
  }
  if (!cfg.fileSearch) {
    return {
      ok: false as const,
      text: "记忆检索已关闭（设置 → 记忆）。可用 kb_read source=memory 直接读已知文件。",
      hits: [] as string[],
    };
  }
  const hits = searchMemoryText(cwd, query, limit);
  const lines = hits.map(
    (hit) => `- path=${hit.scope}/${hit.rel}:${hit.line}\n  ${oneLine(hit.text)}`,
  );
  return {
    ok: true as const,
    text: lines.length > 0 ? lines.join("\n") : "No matches.",
    hits: hits.map((hit) => `${hit.scope}/${hit.rel}`),
  };
}

async function sessionsSearch(query: string, limit: number) {
  let result: Awaited<ReturnType<typeof sessionSearch>>;
  try {
    result = await sessionSearch(query.toLowerCase(), limit);
  } catch (err) {
    return {
      ok: false as const,
      text: `会话检索失败：${err instanceof Error ? err.message : String(err)}`,
      hits: [] as string[],
    };
  }
  const lines = [
    ...result.sessions.slice(0, 10).map(
      (hit) =>
        `- session=${hit.sessionId} title=${oneLine(hit.title, 80)}\n  ${oneLine(hit.firstMessage)}`,
    ),
    ...result.messages.slice(0, 10).map(
      (hit) =>
        `- session=${hit.sessionId} seq=${hit.seq} role=${hit.role}\n  ${oneLine(hit.preview)}`,
    ),
  ];
  return {
    ok: true as const,
    text: lines.length > 0 ? lines.join("\n") : "No matches.",
    hits: result.messages.slice(0, 10).map((hit) => `${hit.sessionId}:${hit.seq}`),
    truncated: result.truncated,
  };
}

export type KnowledgeToolDeps = {
  cwd: string;
  getRemoteTarget?: () => RemoteTarget | null;
  /** 项目附加根（多仓项目）：kb_search/kb_read 的 project scope 会覆盖 */
  getExternalDirs?: () => readonly ExternalDir[];
  /** 会话 id：kb_read 成功读到内容后记 knowledge_refs */
  getSessionId?: () => string | undefined;
  /** 会话归属项目：kb_write 默认落点按项目 id 认项目知识库 */
  getProjectId?: () => string | null | undefined;
  /** 用户选定的持久化 cwd：空串 = 任务会话（run.cwd 是会话任务目录，
   *  不能当工作区去建项目知识库）；缺省按 cwd 处理（测试/旧调用）。 */
  getPersistedCwd?: () => string | null | undefined;
};

export function buildKnowledgeTools(deps: KnowledgeToolDeps): AgentTool[] {
  const {
    cwd,
    getExternalDirs,
    getRemoteTarget,
    getSessionId,
    getProjectId,
    getPersistedCwd,
  } = deps;

  /** 使用记录：失败只吞掉，不能因为统计写失败而让 kb_read 报错 */
  const recordUse = async (
    source: "library" | "project" | "memory",
    scopeId: string,
    path: string,
  ): Promise<void> => {
    const sessionId = getSessionId?.();
    if (!sessionId) return;
    try {
      await knowledgeRefsRecord({ sessionId, source, scopeId, path });
    } catch {
      /* 统计失败不冒泡 */
    }
  };

  const searchTool: AgentTool = {
    name: "kb_search",
    replay: "safe",
    label: "Knowledge Search",
    description:
      "Search the user's durable knowledge: their library notes and files (scope=library), " +
      "the current project's docs/code including folders attached to this project (scope=project), " +
      "durable memory (scope=memory), and optionally past sessions (scope=sessions). Use scope=all " +
      "(default) for notes + project docs + memory. Project hits include a root path; pass that " +
      "root and path to kb_read. Prefer this over guessing when the user refers to something they " +
      "saved earlier or to project design docs.",
    parameters: obj({
      query: str({ description: "Keywords to search for" }),
      scope: opt(
        str({
          description: "'all' (default), 'library', 'project', 'memory' or 'sessions'",
        }),
      ),
      limit: opt(
        num({ description: `Max hits per source (default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT})` }),
      ),
    }),
    execute: async (_id, params) => {
      const p = params as { query?: string; scope?: string; limit?: number };
      const query = String(p.query ?? "").trim().slice(0, 200);
      if (!query) return textResult("query is required");
      const limit = clampLimit(p.limit);
      const scope: KnowledgeSource | "all" = (() => {
        const raw = String(p.scope ?? "").toLowerCase();
        return raw === "library" ||
          raw === "project" ||
          raw === "memory" ||
          raw === "sessions"
          ? raw
          : "all";
      })();
      const remote = getRemoteTarget?.() ?? null;
      const roots = projectRoots(cwd, getExternalDirs?.() ?? [], remote);
      // 三个来源并行：资料库索引刷新最慢，串行会把项目/记忆的命中一起拖后
      const jobs: Promise<{ heading: string; text: string }>[] = [];
      if (scope === "library" || scope === "all") {
        jobs.push(
          librarySearch(query, limit).then((r) => ({
            heading: "library",
            text: r.text,
          })),
        );
      }
      if (scope === "project" || scope === "all") {
        jobs.push(
          projectSearch(roots, query, remote, limit).then((r) => ({
            heading: "project",
            text: r.text,
          })),
        );
      }
      if (scope === "memory" || scope === "all") {
        jobs.push(
          Promise.resolve(memorySearch(cwd, query, limit)).then((r) => ({
            heading: "memory",
            text: r.text,
          })),
        );
      }
      if (scope === "sessions") {
        jobs.push(
          sessionsSearch(query, limit).then((r) => ({
            heading: "sessions",
            text: r.text,
          })),
        );
      }
      const results = await Promise.all(jobs);
      const sections = results.map((r) => `## ${r.heading}\n${r.text}`);

      return textResult(
        `${sections.join("\n\n")}\n\nOpen a hit with kb_read (same source + path; for project hits pass its root).`,
        { query, scope },
      );
    },
  };

  const readTool: AgentTool = {
    name: "kb_read",
    replay: "safe",
    label: "Knowledge Read",
    description:
      "Read a kb_search hit (or a known note/project doc) and get a citation link to include " +
      "in your answer. source=library reads a library file (relative to the library root, " +
      "outside the workspace — do not use the read tool for it); source=project reads a file " +
      "relative to a project root (pass the root from kb_search; defaults to the workspace); " +
      "source=memory reads a memory file as 'scope/file'. Always include the returned cite " +
      "line when your answer relies on the content.",
    parameters: obj({
      source: str({ description: "'library', 'project' or 'memory'" }),
      path: str({ description: "Library rel, project path, or memory 'scope/file'" }),
      root: opt(
        str({
          description:
            "Project root from kb_search (absolute path), or the [label] shown in the project docs index; defaults to the workspace",
        }),
      ),
      startLine: opt(num({ description: "1-based first line" })),
      endLine: opt(num({ description: "1-based last line" })),
    }),
    execute: async (_id, params) => {
      const p = params as {
        source?: string;
        path?: string;
        root?: string;
        startLine?: number;
        endLine?: number;
      };
      const source = String(p.source ?? "").toLowerCase();
      const path = String(p.path ?? "").trim();
      if (!path) return textResult("path is required");

      if (source === "library") {
        if (!isSafeRel(path)) return textResult("path must be a relative path inside the library");
        let root = "";
        try {
          root = (await libraryRootGet()).root ?? "";
        } catch {
          /* 按不可用处理 */
        }
        let rootReady = false;
        try {
          rootReady = Boolean(root) && statSync(root).isDirectory();
        } catch {
          rootReady = false;
        }
        if (!rootReady) return textResult(notLibrary());
        let readPath = path;
        let abs = resolve(root, readPath);
        // 迁移后的历史引用：旧 .md 不存在时尝试同名 .knote（路径仍以实际文件为准）
        if (!existsSync(abs) && /\.md$/iu.test(readPath)) {
          const alt = readPath.replace(/\.md$/iu, ".knote");
          const altAbs = resolve(root, alt);
          if (existsSync(altAbs)) {
            readPath = alt;
            abs = altAbs;
          }
        }
        if (!existsSync(abs)) {
          return textResult(`No such library file: ${path}`);
        }
        if (!within(root, abs) || !realWithin(root, abs)) {
          return textResult("path escapes the library root");
        }
        const nativeNote = readPath.toLowerCase().endsWith(".knote");
        let body: string;
        try {
          const st = statSync(abs);
          if (!st.isFile()) return textResult("not a file");
          const maxBytes = nativeNote ? 8 * 1024 * 1024 : MAX_FILE_BYTES;
          if (st.size > maxBytes) return textResult("file is too large to read inline");
          body = readFileSync(abs, "utf8");
        } catch {
          return textResult(`No such library file: ${path}`);
        }
        if (body.includes("\u0000")) return textResult("not a text file");
        let title: string;
        let tags: string;
        let text: string;
        if (nativeNote) {
          // 原生笔记：给模型看 Markdown 缓存，而不是 JSON 结构
          let note: {
            format?: unknown;
            title?: unknown;
            tags?: unknown;
            markdown?: unknown;
          };
          try {
            note = JSON.parse(body);
          } catch {
            return textResult("This native note is corrupted (invalid JSON).");
          }
          if (note.format !== "kova-note") {
            return textResult("This file is not a valid native note.");
          }
          title = (
            (typeof note.title === "string" && note.title) ||
            readPath.split("/").pop()?.replace(/\.knote$/iu, "") ||
            path
          ).slice(0, 200);
          tags = Array.isArray(note.tags)
            ? note.tags
                .filter((tag): tag is string => typeof tag === "string")
                .join(", ")
                .slice(0, 500)
            : "";
          text =
            typeof note.markdown === "string" ? note.markdown : "";
        } else {
          const { front, text: markdown } = splitFrontmatter(body);
          text = markdown;
          title = (
            frontmatterValue(front, "title") ||
            path.split("/").pop() ||
            path
          ).slice(0, 200);
          tags = frontmatterValue(front, "tags").slice(0, 500);
        }
        const slice = clipRead(sliceLines(text, p.startLine, p.endLine));
        const header = [
          `source: library`,
          `path: ${readPath}`,
          `title: ${title}`,
          ...(tags ? [`tags: ${tags}`] : []),
          `cite: ${libraryCite(readPath, title, p.startLine)}`,
        ].join("\n");
        // 统计写入不阻塞工具返回：host 查询异常/慢不应拖慢 kb_read
        void recordUse("library", root, readPath);
        return textResult(`${header}\n\n${slice.trim()}`, {
          source,
          path: readPath,
          title,
        });
      }

      if (source === "project") {
        if (!isSafeRel(path)) return textResult("path must be a relative path inside the workspace");
        const remote = getRemoteTarget?.() ?? null;
        const roots = projectRoots(cwd, getExternalDirs?.() ?? [], remote);
        const requestedRoot = String(p.root ?? "").trim();
        const target = requestedRoot
          ? roots.find(
              (root) =>
                sameRoot(root.path, requestedRoot) ||
                root.label === requestedRoot,
            )
          : roots[0];
        if (!target) {
          return textResult(
            requestedRoot
              ? `root is not part of this project: ${requestedRoot}`
              : "当前会话没有工作目录。",
          );
        }
        const rootPath = target.path;
        // 远程会话没有本地文件面板：不给 kova:// 链接（点了会拿远端路径到本地
        // 工作区找文件），退回纯文本来源行。
        const cite = remote
          ? `${path}${p.startLine ? `:${p.startLine}` : ""} (remote project)`
          : projectCite(path, p.startLine, rootPath);
        if (remote) {
          return textResult(
            `source: project\nroot: ${rootPath}\npath: ${path}\ncite: ${cite}\n\n` +
              "Remote session: read the file with the read tool, then cite the path above.",
            { source, path, root: rootPath, remote: true },
          );
        }
        const abs = resolve(rootPath, path);
        if (!existsSync(abs)) return textResult(`No such project file: ${path}`);
        if (!within(rootPath, abs) || !realWithin(rootPath, abs)) {
          return textResult("path escapes the project root");
        }
        let body: string;
        try {
          const st = statSync(abs);
          if (!st.isFile()) return textResult("not a file");
          if (st.size > MAX_FILE_BYTES) return textResult("file is too large to read inline");
          body = readFileSync(abs, "utf8");
        } catch {
          return textResult(`No such project file: ${path}`);
        }
        if (body.includes("\u0000")) return textResult("not a text file");
        const slice = clipRead(sliceLines(body, p.startLine, p.endLine));
        void recordUse("project", rootPath, path);
        return textResult(
          `source: project\nroot: ${rootPath}\npath: ${path}\ncite: ${cite}\n\n${slice.trim()}`,
          { source, path, root: rootPath },
        );
      }

      if (source === "memory") {
        let cfg: ReturnType<typeof getMemoryConfig>;
        try {
          cfg = getMemoryConfig();
        } catch (err) {
          return textResult(`记忆不可用：${err instanceof Error ? err.message : String(err)}`);
        }
        if (!cfg.enabled) return textResult("记忆已关闭（设置 → 记忆）。");
        const slash = path.indexOf("/");
        const scope: MemoryScope = slash > 0 && path.slice(0, slash) === "global" ? "global" : "workspace";
        const rel = slash > 0 ? path.slice(slash + 1) : path;
        const res = await readMemoryFile(cfg, scope, cwd, rel);
        if (res.kind === "missing") return textResult(`No such memory file: ${scope}/${rel}`);
        if (res.kind === "list") return textResult("Pass a memory file name, e.g. workspace/MEMORY.md");
        const slice = clipRead(sliceLines(res.content, p.startLine, p.endLine));
        // workspace 记忆按 cwd 区分：不同项目的 MEMORY.md 不合并统计
        const memoryScopeId =
          scope === "workspace" ? `workspace:${cwd}` : scope;
        void recordUse("memory", memoryScopeId, res.rel);
        return textResult(
          `source: memory\npath: ${scope}/${res.rel}\ncite: memory ${scope}/${res.rel}\n\n${slice.trim()}`,
          { source, path: `${scope}/${res.rel}` },
        );
      }

      return textResult("source must be 'library', 'project' or 'memory'");
    },
  };

  /**
   * 写资料库笔记（create / append / overwrite）。
   *
   * 只写 Markdown（.md/.markdown）：原生笔记 .knote 的 blocks/envelope 由桌面
   * app 独占管理，sidecar 没有 Markdown→blocks 转换器，直接写会产出打不开的
   * 笔记。审批在 modes.ts 的 APPROVAL_REQUIRED_TOOLS 里（与 write/edit 同级），
   * Plan/Ask 模式工具表里根本没有它。
   */
  const writeTool: AgentTool = {
    name: "kb_write",
    label: "Knowledge Write",
    description:
      "Create, append to, or overwrite a Markdown note in the user's library. " +
      "Use mode=create with title to start a new note in the current project's knowledge base " +
      "(or the global library in a task session); the tool chooses the knowledge base, and a path/dir " +
      "outside it is relocated into it. Use mode=append/overwrite only on an existing path the user asked to update. " +
      "Only Markdown notes (.md/.markdown) are writable — .knote files are managed by the app. " +
      "Save durable knowledge the user will revisit (PRDs, specs, decision records, research summaries) " +
      "or content the user asked to keep; do not save routine chat, code changes, or transient analysis.",
    parameters: obj({
      mode: opt(str({ description: "'create' (default), 'append' or 'overwrite'" })),
      content: str({ description: "Markdown body (frontmatter optional and preserved)" }),
      path: opt(
        str({
          description:
            "Library-relative .md path; required for append/overwrite. For create, only honored when it is inside a knowledge base; otherwise the note is placed in the target knowledge base.",
        }),
      ),
      title: opt(
        str({
          description:
            "Note title: filename when path is omitted; also written to frontmatter when content has no frontmatter yet",
        }),
      ),
      dir: opt(
        str({
          description:
            "Library-relative folder for a new note when path is omitted; a folder outside a knowledge base is relocated to the target knowledge base",
        }),
      ),
      tags: opt(arr(str({ description: "Tag (without the # prefix)" }))),
    }),
    execute: async (_id, params) => {
      const p = params as {
        mode?: string;
        content?: string;
        path?: string;
        title?: string;
        dir?: string;
        tags?: unknown;
      };
      const mode = String(p.mode ?? "create").trim().toLowerCase();
      if (mode !== "create" && mode !== "append" && mode !== "overwrite") {
        return textResult("mode must be 'create', 'append' or 'overwrite'");
      }
      const content = typeof p.content === "string" ? p.content : "";
      if (!content.trim()) return textResult("content is required");
      if (content.includes("\u0000")) {
        return textResult("content must be text (NUL byte found)");
      }
      if (Buffer.byteLength(content, "utf8") > MAX_NOTE_WRITE_BYTES) {
        return textResult("content is too large (max 2MB)");
      }
      const cleanRel = (value: unknown): string =>
        String(value ?? "").trim().replace(/\\/g, "/").replace(/\/+$/g, "");
      const rawPath = cleanRel(p.path);
      const rawDir = cleanRel(p.dir);
      const title = typeof p.title === "string" ? p.title : "";
      const tags = Array.isArray(p.tags)
        ? p.tags.filter((tag): tag is string => typeof tag === "string")
        : [];
      if (rawPath && !isSafeRel(rawPath)) {
        return textResult("path must be a relative path inside the library");
      }
      if (rawDir && !isSafeRel(rawDir)) {
        return textResult("dir must be a relative path inside the library");
      }
      // 资料库扫描跳过隐藏项：写进点目录/点文件等于"看不见"
      const hasHiddenSegment = (rel: string): boolean =>
        rel.split("/").some((seg) => seg.startsWith("."));
      if (
        (rawPath && hasHiddenSegment(rawPath)) ||
        (rawDir && hasHiddenSegment(rawDir))
      ) {
        return textResult("path must not contain hidden (dot) segments");
      }
      if ((mode === "append" || mode === "overwrite") && !rawPath) {
        return textResult(`path is required for mode=${mode}`);
      }
      if (rawPath && !isWritableNoteRel(rawPath)) {
        return textResult(
          "kb_write only writes Markdown notes (.md/.markdown). Native .knote notes are managed by the app.",
        );
      }

      let root = "";
      try {
        root = (await libraryRootGet()).root ?? "";
      } catch {
        /* 按不可用处理 */
      }
      let rootReady = false;
      try {
        rootReady = Boolean(root) && statSync(root).isDirectory();
      } catch {
        rootReady = false;
      }
      if (!rootReady) return textResult(notLibrary());

      // ---- append / overwrite：目标必须已存在且是普通 Markdown 文件 ----
      if (mode !== "create") {
        const abs = libraryAbs(root, rawPath);
        if (!within(root, abs)) {
          return textResult("path escapes the library root");
        }
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          return textResult(`No such library note: ${rawPath}`);
        }
        if (st.isSymbolicLink() || !st.isFile()) {
          return textResult("not a regular file");
        }
        // 存在之后再做 realpath 判界：软链不能把写操作带到库外
        if (!realWithin(root, abs)) {
          return textResult("path escapes the library root");
        }
        if (st.size > MAX_NOTE_WRITE_BYTES) {
          return textResult("note is too large to update");
        }
        try {
          if (mode === "append") {
            // 与已有正文之间留一个空行；正文已带前导换行/文件已以空行结尾时不重复
            const existing = readFileSync(abs, "utf8");
            if (existing.includes("\u0000")) {
              return textResult("not a text file");
            }
            let prefix = content.startsWith("\n") ? "" : "\n\n";
            if (prefix) {
              if (!existing.trim()) prefix = "";
              else if (/\r?\n\r?\n$/u.test(existing)) prefix = "";
              else if (/\r?\n$/u.test(existing)) {
                prefix = existing.endsWith("\r\n") ? "\r\n" : "\n";
              }
            }
            // 追加后也不能超过单篇上限（否则多轮追加能把文件无限撑大）
            if (
              Buffer.byteLength(existing, "utf8") +
                Buffer.byteLength(`${prefix}${content}`, "utf8") >
              MAX_NOTE_WRITE_BYTES
            ) {
              return textResult("note is too large to update");
            }
            appendFileSync(abs, `${prefix}${content}`, "utf8");
          } else {
            const existing = readFileSync(abs, "utf8");
            if (existing.includes("\u0000")) {
              return textResult("not a text file");
            }
            writeFileSync(
              abs,
              withNoteFrontmatter(content, title || undefined, tags),
              "utf8",
            );
          }
        } catch {
          return textResult("write failed");
        }
        // 索引是派生投影：刷新失败不把"已写入"报成失败（下次发送也会补刷）
        void refreshArtifactsIndex().catch(() => {});
        const noteTitle =
          title.trim() || basename(rawPath).replace(/\.(md|markdown)$/iu, "");
        return textResult(
          `saved: ${rawPath}\nmode: ${mode}\ncite: ${libraryCite(rawPath, noteTitle)}`,
          { source: "library", path: rawPath, mode },
        );
      }

      // ---- create ----
      const remote = getRemoteTarget?.() ?? null;
      // 项目会话按项目 id / 工作区目录认项目知识库；任务会话（无持久 cwd）
      // 落用户级全局资料库——与桌面端「存为笔记」同一套落点规则。
      const workspace = workspaceKbContext({
        cwd,
        projectId: getProjectId?.() ?? null,
        persistedCwd:
          typeof getPersistedCwd === "function" ? getPersistedCwd() : cwd,
        remote,
      });
      const kbInfo = readLibraryKbInfo(root, workspace);

      /** create 的唯一合法锚点：当前项目/全局 KB；没有就按既有规则懒创建。 */
      const ensureCreateTarget = async (): Promise<string> => {
        try {
          return await ensureLibraryKbFolder(root, kbInfo);
        } catch {
          return "";
        }
      };
      /** 建目录 + 界内/软链二次判定；通过返回 null，失败返回可直接给模型的文案 */
      const prepareDir = (dirAbs: string): string | null => {
        if (!within(root, dirAbs)) return "path escapes the library root";
        try {
          mkdirSync(dirAbs, { recursive: true });
        } catch {
          return "could not create the note folder";
        }
        // 目录本身可能是软链：建完再按 realpath 判一次，别把文件写到库外
        if (!realWithin(root, dirAbs)) return "path escapes the library root";
        return null;
      };

      // 落点规则（create 不接受"AI 猜路径"写库外）：
      // - path 落在已知 KB 内：保留精确落点（撞名报错，不自动改名）；
      // - path/dir 落在 KB 外（含库根）：归位到目标 KB 再落盘。库页只展示
      //   KB 文件夹里的内容，写库外等于"看不见"，且事后警告纠正不了模型。
      let abs: string;
      let noteBase: string;
      let relocatedFrom = "";
      if (rawPath) {
        if (isInsideKb(kbInfo.folders, rawPath)) {
          abs = libraryAbs(root, rawPath);
          const err = prepareDir(dirname(abs));
          if (err) return textResult(err);
          if (existsSync(abs)) {
            return textResult(
              `already exists: ${rawPath}. Use mode=append or mode=overwrite to update it.`,
            );
          }
          noteBase = basename(rawPath).replace(/\.(md|markdown)$/iu, "");
        } else {
          const target = await ensureCreateTarget();
          if (!target) return textResult("could not create the note folder");
          const targetAbs = libraryAbs(root, target);
          const err = prepareDir(targetAbs);
          if (err) return textResult(err);
          noteBase = noteBaseName(
            basename(rawPath).replace(/\.(md|markdown)$/iu, ""),
          );
          abs = uniqueNotePath(targetAbs, noteBase);
          relocatedFrom = rawPath;
        }
      } else {
        const insideKb = rawDir ? isInsideKb(kbInfo.folders, rawDir) : false;
        const target = insideKb ? rawDir : await ensureCreateTarget();
        if (!target) return textResult("could not create the note folder");
        const targetAbs = libraryAbs(root, target);
        const err = prepareDir(targetAbs);
        if (err) return textResult(err);
        noteBase = noteBaseName(title);
        abs = uniqueNotePath(targetAbs, noteBase);
        if (rawDir && !insideKb) relocatedFrom = rawDir;
      }
      const finalRel = relative(root, abs).split(sep).join("/");
      try {
        writeFileSync(abs, withNoteFrontmatter(content, title || undefined, tags), {
          encoding: "utf8",
          flag: "wx",
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          return textResult(`already exists: ${finalRel}`);
        }
        return textResult("write failed");
      }
      void refreshArtifactsIndex().catch(() => {});
      const noteTitle =
        title.trim() || noteBase || basename(finalRel).replace(/\.(md|markdown)$/iu, "");
      const notice = relocatedFrom
        ? `\nnote: "${relocatedFrom}" is outside the library's knowledge bases; saved to ${finalRel}.`
        : "";
      return textResult(
        `saved: ${finalRel}\nmode: create\ncite: ${libraryCite(finalRel, noteTitle)}${notice}`,
        { source: "library", path: finalRel, mode },
      );
    },
  };

  return [searchTool, readTool, writeTool];
}
