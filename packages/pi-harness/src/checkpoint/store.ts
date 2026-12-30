/**
 * 编辑检查点（条目所有权层）：把 write/edit 这类**结构化编辑**的每次边界录下来，
 * 回答桌面检查点卡回答不了的问题——"这个文件这一轮的改动是不是全属 agent？敢不敢
 * 只回滚它一个？"（所有权判据语义：prepared/after/diverged/exact/
 * undoable 五元组；本层只做条目层，回合整仓快照仍由影子仓库负责）。
 *
 * 与影子仓库检查点的分工（互不替代）：
 * - 影子仓库（Electron 侧）：轮开始前整仓快照、轮末 diff、整轮撤销走 patch --check。
 *   它不知道改动出自谁手（bash、用户手改、agent 编辑混在同一份 diff 里）。
 * - 本层（sidecar）：只包 write/edit 工具的 execute 前后，每轮每文件记"该轮首次编辑
 *   前"的基线与"该轮最近编辑后"的结果；undoable 的判据是**当前磁盘内容 === 该轮
 *   记录的 after**——第三方（用户/bash/其它会话）动过就拒绝，绝不部分覆盖。
 *   回滚目标 = 该轮首次编辑前的内容（含此前轮的 agent 结果），逐文件、保留其余改动。
 *   bash 等外部工具对本层天然不可见（诚实降级：卡片照常从整仓 diff 展示它们，
 *   只是没有逐文件回滚按钮）。
 *
 * 目录：PI_CHECKPOINT_DIR || ~/.kova/checkpoints/<sessionId>/
 *   manifest.json（原子写：旁写 tmp + rename）
 *   blobs/<turnKey>/<rel>         主根（会话 cwd）的 before 基线（v1 布局兼容）
 *   blobs/<turnKey>/a/<rel>       主根 after 结果
 *   blobs/<turnKey>/<rootHash>/<rel>      附加根 before（项目虚拟目录）
 *   blobs/<turnKey>/a/<rootHash>/<rel>    附加根 after
 *
 * 多根（项目虚拟目录）：
 * - 主根仍是会话 cwd；附加根由调用方传入（run.externalDirs）。
 * - 每条记录带 root + rel；主根沿用旧 blob 布局，v1 清单可无损升级。
 * - 跨根同名文件不会串：清单键 = root + NUL + rel。
 * - 附加根只做**逐文件**检查点；整轮影子仓库 diff/撤销仍只覆盖会话 cwd。
 *
 * 纪律：
 * - 辅助设施不挡主路：门面函数吃掉一切异常（logErr），工具执行结果不受影响。
 * - 单会话串行：per-session promise 队列（同 subagent/memory.ts 的做法），
 *   prepare/capture/status/undo 严格互斥，manifest 读-改-写不跨 await 撕裂。
 * - cwd 变了整套作废重建（same_cwd 语义：相对路径归属随工作区失效）。
 * - 快照上限 2MiB/文件（超限 skipped = 永不可回滚，卡片仍展示整仓 diff 的行数）；
 *   每会话最多保留 24 轮记录（超出裁最老；卡片上限 20 与此对齐有余量）。
 * - 回滚拒绝含符号链接的路径（逐分量 lstat），不写穿链接。
 * - manifest 键统一正斜杠 rel（与 git diff 出参同形，桌面拿来做行匹配）。
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, statSync } from "node:fs";
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { logErr } from "../log";

/* --------------------------------- 类型与常量 --------------------------------- */

/** 快照三态：内容 / 当时不存在 / 超限不录 */
export type SnapshotKind = "contents" | "missing" | "skipped";

export type TurnFileStatus = "added" | "modified";

/** 单文件该轮所有权记录；after=null = 本轮 prepare 了还没成功 capture */
type FileRecord = {
  /** 文件所属根（会话 cwd 或项目附加根，绝对路径） */
  root: string;
  /** 相对该根的正斜杠路径 */
  rel: string;
  /** 该轮首次 prepare 的基线；null = 没抓到边界（只有 capture 的遗留）→ 永不可回滚 */
  before: SnapshotKind | null;
  after: SnapshotKind | null;
  /** 本轮内两次编辑之间磁盘被第三方改过（行数归属含外力，exact=false 的来源） */
  ext: boolean;
  /** 写入来源（仅 bash 窄版认领的记录会带；write/edit 不写） */
  source?: "bash";
};

type TurnRecord = {
  /** key = fileKey(root, rel)：跨根同名文件不串 */
  files: Record<string, FileRecord>;
  /** key 同上 */
  stats: Record<string, { additions: number; deletions: number }>;
  createdAt: number;
};

type Manifest = {
  version: 2;
  /** 建立时的规范化工作区根（会话 cwd）；不一致即整套作废 */
  cwd: string;
  turns: Record<string, TurnRecord>;
  turnOrder: string[];
};

/** 对外单文件行（checkpoint_status 应答） */
export type TurnEditFile = {
  /** 所属根（绝对路径；主根 = 会话 cwd） */
  root: string;
  rel: string;
  /** true = 主根（会话 cwd）；false = 项目附加根 */
  primary: boolean;
  status: TurnFileStatus;
  additions: number;
  deletions: number;
  /** true = 本轮行数归属全来自登记的编辑（无第三方掺混） */
  exact: boolean;
  /** true = 可安全回滚到该轮基线（有边界、非 skipped、磁盘未被第三方移动、无符号链接） */
  undoable: boolean;
  /** 写入来源：只标记「命令参数明确」的 bash 写命令（不属于结构化编辑证据，
   *  撤销预检里按忽略项处理，与 write/edit 记录区分）。缺省 = 结构化编辑。 */
  source?: "bash";
};

export type TurnFileDiff = {
  root: string;
  rel: string;
  original: string;
  current: string;
  binary: boolean;
  tooLarge: boolean;
  exact: boolean;
};

const SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
const DIFF_TEXT_MAX_BYTES = 512 * 1024;
const MAX_TURNS = 24;
const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/* --------------------------------- 目录与校验 --------------------------------- */

export function checkpointRoot(): string {
  if (process.env.PI_CHECKPOINT_DIR) return resolve(process.env.PI_CHECKPOINT_DIR);
  return join(homedir(), ".kova", "checkpoints");
}

/** 会话 id / 轮 id 都按安全名单收；不合规的轮 id 落到摘要名（只影响目录名不影响语义） */
function validId(value: string): boolean {
  return ID_RE.test(value) && !value.includes("..");
}
const turnKey = (turnId: string): string =>
  validId(turnId) ? turnId : `h-${createHash("sha1").update(turnId).digest("hex").slice(0, 16)}`;

/** 与宿主 tool-exec.ts resolvePath 同规则的绝对化（盘符/斜杠开头视为绝对） */
function resolveAsHost(cwd: string, p: string): string {
  return /^([a-zA-Z]:[\\/]|\/)/.test(p) ? p : join(cwd, p);
}

/** 归一化路径 → 清单键（正斜杠 rel，与 git diff 出参同形）；越界/非法返回 null */
function toRelKey(root: string, absPath: string): string | null {
  let abs: string;
  try {
    abs = resolve(absPath);
  } catch {
    return null;
  }
  const relp = relative(resolve(root), abs);
  if (!relp || relp.startsWith("..") || isAbsolute(relp)) return null;
  const key = relp.split(sep).join("/");
  if (!key || key.split("/").some((c) => !c || c === "." || c === "..")) return null;
  return key;
}

/** 归一化根：主根恒在首位，去重 */
function normalizeRoots(cwd: string, roots?: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const root of [cwd, ...(roots ?? [])]) {
    const raw = root?.trim();
    if (!raw) continue;
    const normalized = normalizeCwd(raw);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/** 清单键：根 + NUL + rel（跨根同名文件不串） */
function fileKey(root: string, rel: string): string {
  return `${normalizeCwd(root)}\u0000${rel}`;
}

/** 附加根的 blob 目录名（主根沿用 v1 布局，保证旧检查点可撤销） */
function rootHash(root: string): string {
  return createHash("sha1").update(normalizeCwd(root)).digest("hex").slice(0, 16);
}

/** blob 落盘路径（主根 = 旧布局；附加根 = rootHash 子目录） */
function blobPath(
  dir: string,
  turnId: string,
  root: string,
  rel: string,
  after: boolean,
  primaryCwd: string,
): string {
  const segs = rel.split("/");
  const base = [
    dir,
    "blobs",
    turnKey(turnId),
    ...(after ? ["a"] : []),
  ];
  return normalizeCwd(root) === normalizeCwd(primaryCwd)
    ? join(...base, ...segs)
    : join(...base, rootHash(root), ...segs);
}

/** 在允许的根里定位一个路径；多根重叠时取最深根（历史脏配置的兜底） */
function locateInRoots(
  cwd: string,
  roots: readonly string[],
  p: string,
): { root: string; rel: string } | null {
  const abs = resolveAsHost(cwd, p);
  let best: { root: string; rel: string } | null = null;
  for (const root of normalizeRoots(cwd, roots)) {
    const rel = toRelKey(root, abs);
    if (!rel) continue;
    if (!best || root.length > best.root.length) best = { root, rel };
  }
  return best;
}

/** 路径分量里是否出现符号链接（回滚写安全门）；分量不存在 = 无链接可言 */
function containsSymlink(root: string, rel: string): boolean {
  let cur = resolve(root);
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

const normalizeCwd = (cwd: string): string => resolve(cwd);
const sessionDir = (sessionId: string): string => join(checkpointRoot(), sessionId);
const emptyManifest = (cwd: string): Manifest => ({
  version: 2,
  cwd: normalizeCwd(cwd),
  turns: {},
  turnOrder: [],
});

/* --------------------------------- 快照读写 --------------------------------- */

type FileState =
  | { kind: "contents"; bytes: Buffer; mode: number }
  | { kind: "missing" }
  | { kind: "skipped" };

/** 读磁盘状态；不存在=missing；>2MiB 或非普通文件=skipped（内容都不录，永不可回滚） */
async function readState(abs: string): Promise<FileState> {
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > SNAPSHOT_MAX_BYTES) return { kind: "skipped" };
    const bytes = await readFile(abs);
    return { kind: "contents", bytes, mode: st.mode & 0o777 };
  } catch {
    return { kind: "missing" };
  }
}

/** 把状态存成 blob 并返回其清单 kind */
async function storeSnapshot(
  dir: string,
  turnId: string,
  root: string,
  rel: string,
  after: boolean,
  state: FileState,
  primaryCwd: string,
): Promise<SnapshotKind> {
  if (state.kind !== "contents") return state.kind;
  const target = blobPath(dir, turnId, root, rel, after, primaryCwd);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, state.bytes);
  return "contents";
}

/** 读回 kind 对应的 blob；missing/skipped 无内容；blob 丢失按 skipped 保守处理 */
async function loadBlob(
  dir: string,
  turnId: string,
  root: string,
  rel: string,
  after: boolean,
  kind: SnapshotKind,
  primaryCwd: string,
): Promise<Buffer | null> {
  if (kind !== "contents") return null;
  try {
    return await readFile(blobPath(dir, turnId, root, rel, after, primaryCwd));
  } catch {
    return null;
  }
}

async function dropBlob(
  dir: string,
  turnId: string,
  root: string,
  rel: string,
  after: boolean,
  kind: SnapshotKind | null,
  primaryCwd: string,
): Promise<void> {
  if (kind !== "contents") return;
  await unlink(blobPath(dir, turnId, root, rel, after, primaryCwd)).catch(() => {});
}

/** 磁盘现内容是否与记录的 after 一致（undoable 的核心判据） */
async function afterMatchesWorktree(
  dir: string,
  root: string,
  turnId: string,
  rel: string,
  after: SnapshotKind,
  primaryCwd: string,
): Promise<boolean> {
  const current = await readState(resolveAsHost(root, rel));
  if (after === "skipped" || current.kind === "skipped") return current.kind === after;
  if (after !== current.kind) return false;
  if (after === "missing") return true;
  const blob = await loadBlob(dir, turnId, root, rel, true, "contents", primaryCwd);
  const now = current.kind === "contents" ? current.bytes : null;
  return blob !== null && now !== null && blob.equals(now);
}

/* --------------------------------- 行数统计 --------------------------------- */

/** 二进制判定：前 8KiB 含 NUL（git 同法） */
function looksBinary(buf: Buffer): boolean {
  const head = Math.min(buf.length, 8192);
  for (let i = 0; i < head; i++) if (buf[i] === 0) return true;
  return false;
}

/**
 * 行数增量：公共前后缀裁剪 + 中段 LCS（两行滚动 DP，单侧 ≤4000 行，超限退化为
 * 全量集合差计数）。口径 = 相对该轮 before 基线（会话级统计，非 HEAD 对比）。
 * -1 = 无法判定（二进制/坏编码），前端不显示数字。
 */
function lineStats(a: Buffer, b: Buffer): { additions: number; deletions: number } {
  if (looksBinary(a) || looksBinary(b)) return { additions: -1, deletions: -1 };
  const al = textLines(a);
  const bl = textLines(b);
  if (al === null || bl === null) return { additions: -1, deletions: -1 };
  let p = 0;
  while (p < al.length && p < bl.length && al[p] === bl[p]) p++;
  let sa = al.length - 1;
  let sb = bl.length - 1;
  while (sa >= p && sb >= p && al[sa] === bl[sb]) {
    sa--;
    sb--;
  }
  const midA = al.slice(p, sa + 1);
  const midB = bl.slice(p, sb + 1);
  if (midA.length > 4000 || midB.length > 4000) {
    return { additions: midB.length, deletions: midA.length };
  }
  const same = lcsLength(midA, midB);
  return { additions: midB.length - same, deletions: midA.length - same };
}

function textLines(buf: Buffer): string[] | null {
  if (buf.length === 0) return [];
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf).split("\n");
  } catch {
    return null;
  }
}

function lcsLength(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      cur[j] =
        a[i - 1] === b[j - 1]
          ? prev[j - 1] + 1
          : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return prev[b.length];
}

/* --------------------------------- manifest IO --------------------------------- */

const MANIFEST = "manifest.json";

/** 相对路径键的合法性（拒绝绝对路径与 `..` 段；与 toRelKey 同口径） */
function isRelKey(value: string): boolean {
  if (!value || value.startsWith("/")) return false;
  return value.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function normalizeRecord(
  raw: unknown,
  fallback?: { root: string; rel: string },
): FileRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<FileRecord>;
  const ok = (k: unknown): k is SnapshotKind | null =>
    k === null || k === "contents" || k === "missing" || k === "skipped";
  if (!ok(r.before) || !ok(r.after)) return null;
  const root =
    typeof r.root === "string" && r.root.trim()
      ? normalizeCwd(r.root)
      : fallback?.root;
  const rel = typeof r.rel === "string" && r.rel ? r.rel : fallback?.rel;
  if (!root || !rel || !isRelKey(rel)) return null;
  return {
    root,
    rel,
    before: r.before,
    after: r.after,
    ext: r.ext === true,
    // 来源标记必须随清单回读保留：丢了它，撤销预检会把 bash 窄版认领的记录
    // 当成结构化编辑（或反之），回滚范围与提示都会错。
    ...(r.source === "bash" ? { source: "bash" as const } : {}),
  };
}

function normalizeStats(raw: unknown): { additions: number; deletions: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as { additions?: unknown; deletions?: unknown };
  if (typeof s.additions !== "number" || typeof s.deletions !== "number") return null;
  return { additions: s.additions, deletions: s.deletions };
}

/**
 * 读取清单。v1（单根、files 键 = rel）在内存里无损升级为 v2：
 * root = cwd，键改为 root+NUL+rel；blob 布局不变，旧检查点仍可查询/撤销。
 */
async function readManifest(dir: string): Promise<Manifest | null> {
  try {
    const parsed = JSON.parse(
      await readFile(join(dir, MANIFEST), "utf8"),
    ) as Record<string, unknown>;
    const version = parsed?.version;
    if (version !== 1 && version !== 2) return null;
    if (typeof parsed.cwd !== "string" || !parsed.cwd) return null;
    const cwd = normalizeCwd(parsed.cwd);
    const turnsRaw =
      parsed.turns && typeof parsed.turns === "object"
        ? (parsed.turns as Record<string, unknown>)
        : {};
    const turns: Record<string, TurnRecord> = {};
    for (const [key, value] of Object.entries(turnsRaw)) {
      if (!value || typeof value !== "object") continue;
      const turn = value as { files?: unknown; stats?: unknown; createdAt?: unknown };
      const files: Record<string, FileRecord> = {};
      const stats: Record<string, { additions: number; deletions: number }> = {};
      const rawFiles =
        turn.files && typeof turn.files === "object"
          ? (turn.files as Record<string, unknown>)
          : {};
      const rawStats =
        turn.stats && typeof turn.stats === "object"
          ? (turn.stats as Record<string, unknown>)
          : {};
      if (version === 1) {
        for (const [rel, raw] of Object.entries(rawFiles)) {
          const rec = normalizeRecord(raw, { root: cwd, rel });
          if (rec) files[fileKey(rec.root, rec.rel)] = rec;
        }
        for (const [rel, raw] of Object.entries(rawStats)) {
          const stat = normalizeStats(raw);
          const rec = normalizeRecord(rawFiles[rel], { root: cwd, rel });
          if (stat && rec) stats[fileKey(rec.root, rec.rel)] = stat;
        }
      } else {
        for (const [key, raw] of Object.entries(rawFiles)) {
          const rec = normalizeRecord(raw);
          if (!rec || fileKey(rec.root, rec.rel) !== key) continue;
          files[key] = rec;
        }
        for (const [key, raw] of Object.entries(rawStats)) {
          const stat = normalizeStats(raw);
          if (stat && files[key]) stats[key] = stat;
        }
      }
      turns[key] = {
        files,
        stats,
        createdAt:
          typeof turn.createdAt === "number" ? turn.createdAt : Date.now(),
      };
    }
    const order = Array.isArray(parsed.turnOrder)
      ? parsed.turnOrder.filter(
          (k): k is string => typeof k === "string" && Boolean(turns[k]),
        )
      : Object.keys(turns);
    return { version: 2, cwd, turns, turnOrder: order };
  } catch {
    return null;
  }
}

/** 原子写：旁写 tmp 再 rename（automation/json-file.ts 同款纪律） */
async function writeManifest(dir: string, manifest: Manifest): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `${MANIFEST}.tmp-${Date.now()}`);
  await writeFile(tmp, JSON.stringify(manifest), "utf8");
  await rename(tmp, join(dir, MANIFEST));
}

/** 取或建本轮记录；cwd 不一致整套作废重建；超过 MAX_TURNS 裁最老 */
async function ensureTurn(
  dir: string,
  manifest: Manifest | null,
  cwd: string,
  turnId: string,
): Promise<Manifest> {
  const root = normalizeCwd(cwd);
  let current = manifest;
  if (current && normalizeCwd(current.cwd) !== root) {
    // 换工作区：旧轮次相对路径的归属已无意义，整套清零（same_cwd 语义）
    await rm(dir, { recursive: true, force: true });
    current = null;
  }
  if (!current) current = emptyManifest(root);
  const key = turnKey(turnId);
  if (!current.turns[key]) {
    current.turns[key] = { files: {}, stats: {}, createdAt: Date.now() };
    current.turnOrder.push(key);
    while (current.turnOrder.length > MAX_TURNS) {
      const oldest = current.turnOrder.shift();
      if (oldest) {
        delete current.turns[oldest];
        await rm(join(dir, "blobs", oldest), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  return current;
}

/** 载入并匹配 cwd 的 manifest（status/diff/undo 只读查询用；cwd 不符视作无数据） */
async function loadMatching(
  dir: string,
  cwd: string,
): Promise<{ manifest: Manifest; turn: TurnRecord | null; root: string } | null> {
  const manifest = await readManifest(dir);
  if (!manifest) return null;
  const root = normalizeCwd(cwd);
  if (normalizeCwd(manifest.cwd) !== root) return null;
  return { manifest, turn: null, root };
}

/* --------------------------------- 每会话串行队列 --------------------------------- */

const queues = new Map<string, Promise<void>>();

function enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(sessionId) ?? Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(sessionId, tail);
  void tail.then(() => {
    if (queues.get(sessionId) === tail) queues.delete(sessionId);
  });
  return run;
}

/* --------------------------------- 核心操作 --------------------------------- */

/**
 * 编辑开始前：为本轮尚无基线的路径抓 before。
 * 首次 prepare 的所有权边界不随后续编辑移动——本轮首个编辑事件拥有
 * 安全回滚边界。
 */
async function opPrepare(
  sessionId: string,
  cwd: string,
  turnId: string,
  paths: readonly string[],
  roots: readonly string[],
  source?: "bash",
): Promise<void> {
  const dir = sessionDir(sessionId);
  const manifest = await ensureTurn(dir, await readManifest(dir), cwd, turnId);
  const turn = manifest.turns[turnKey(turnId)];
  let dirty = true;
  for (const p of paths) {
    const located = locateInRoots(cwd, roots, p);
    if (!located) continue;
    const { root, rel } = located;
    const key = fileKey(root, rel);
    const rec = turn.files[key];
    if (rec && rec.before !== null) {
      // 本轮再次编辑同一文件：动手前磁盘必须还停在我们上次录的 after 上，
      // 否则两次 agent 编辑之间第三方写过——行数归属掺外力（diverged→ext）。
      // 检测放 prepare 侧（agent 写入前）：capture 侧比对会把 agent 自己的
      // 第二次写入误判为第三方改动。
      if (
        rec.after !== null &&
        !(await afterMatchesWorktree(dir, root, turnId, rel, rec.after, manifest.cwd))
      ) {
        rec.ext = true;
      }
      // 先用 bash 写命令改了、随后 write/edit 又写了同一文件：来源要升级回
      // 结构化编辑（删掉 bash 标记），否则撤销预检会把它当忽略项、整轮撤销
      // 完成后该文件仍留在改动状态。
      if (!source && rec.source) delete rec.source;
      continue;
    }
    const state = await readState(resolveAsHost(root, rel));
    const kind = await storeSnapshot(
      dir,
      turnId,
      root,
      rel,
      false,
      state,
      manifest.cwd,
    );
    turn.files[key] = {
      root,
      rel,
      before: kind,
      after: rec?.after ?? null,
      ext: rec?.ext ?? false,
      // 已有记录（write/edit 先写过）保留原来源：bash 后续改同一文件不能把
      // 结构化编辑记录降级成不可撤销的忽略项。
      ...(source && !rec ? { source } : {}),
    };
  }
  if (dirty) await writeManifest(dir, manifest);
}

/**
 * 编辑成功后：刷 after + 相对 before 的行数统计。
 * 本轮内检测到磁盘现内容 ≠ 上一版 after 且 ≠ 即将写入的新 after 的窗口无法在此
 * 判定（写与快照之间第三方插入）——保守做法：capture 时若当前值与记录的旧 after
 * 不同（说明本轮两次 capture 之间被动过），置 ext（exact=false）。
 */
async function opCapture(
  sessionId: string,
  cwd: string,
  turnId: string,
  paths: readonly string[],
  roots: readonly string[],
): Promise<void> {
  const dir = sessionDir(sessionId);
  const manifest = await ensureTurn(dir, await readManifest(dir), cwd, turnId);
  const turn = manifest.turns[turnKey(turnId)];
  for (const p of paths) {
    const located = locateInRoots(cwd, roots, p);
    if (!located) continue;
    const { root, rel } = located;
    const key = fileKey(root, rel);
    let rec = turn.files[key];
    if (!rec) {
      // capture 没有配对的 prepare（旧数据/异常路径）：为 review 保留记录，
      // before 记当前态但标 null 边界？——保守不录 before，
      // 该文件永不可 undoable。after 正常记。
      rec = { root, rel, before: null, after: null, ext: false };
      turn.files[key] = rec;
    }
    const state = await readState(resolveAsHost(root, rel));
    rec.after = await storeSnapshot(
      dir,
      turnId,
      root,
      rel,
      true,
      state,
      manifest.cwd,
    );
    const beforeBlob =
      rec.before === "contents"
        ? await loadBlob(dir, turnId, root, rel, false, "contents", manifest.cwd)
        : null;
    const afterBlob =
      rec.after === "contents"
        ? await loadBlob(dir, turnId, root, rel, true, "contents", manifest.cwd)
        : null;
    if (beforeBlob && afterBlob) {
      turn.stats[key] = lineStats(beforeBlob, afterBlob);
    } else if (rec.before === "missing" && afterBlob) {
      turn.stats[key] = {
        additions: textLines(afterBlob)?.length ?? -1,
        deletions: 0,
      };
    } else {
      delete turn.stats[key];
    }
  }
  await writeManifest(dir, manifest);
}

/** 一轮的所有权清单（卡片数据源；含逐行 undoable/exact 现算） */
async function opStatus(
  sessionId: string,
  cwd: string,
  turnId: string,
): Promise<TurnEditFile[]> {
  const dir = sessionDir(sessionId);
  const loaded = await loadMatching(dir, cwd);
  if (!loaded) return [];
  const turn = loaded.manifest.turns[turnKey(turnId)];
  if (!turn) return [];
  const out: TurnEditFile[] = [];
  const records = Object.values(turn.files)
    .filter(
      (rec): rec is FileRecord & { after: SnapshotKind } =>
        Boolean(rec) && rec.after !== null,
    )
    .sort((a, b) => {
      const primary = (r: FileRecord) => (normalizeCwd(r.root) === loaded.root ? 0 : 1);
      return (
        primary(a) - primary(b) ||
        a.root.localeCompare(b.root) ||
        a.rel.localeCompare(b.rel)
      );
    });
  for (const rec of records) {
    const key = fileKey(rec.root, rec.rel);
    // 净零改动不列入本轮变更（write 写了相同内容、失败后文件仍未创建）：
    // 没有差异就没有可展示/可回滚的内容，放进清单只会让卡片显示 0 行空壳。
    // 真实回滚（opUndo）已直接删除记录，不依赖这里。
    if (rec.before === "missing" && rec.after === "missing") continue;
    if (rec.before === "contents" && rec.after === "contents") {
      const beforeBlob = await loadBlob(
        dir, turnId, rec.root, rec.rel, false, "contents", loaded.manifest.cwd,
      );
      const afterBlob = await loadBlob(
        dir, turnId, rec.root, rec.rel, true, "contents", loaded.manifest.cwd,
      );
      if (beforeBlob !== null && afterBlob !== null && beforeBlob.equals(afterBlob)) continue;
    }
    const undoable =
      rec.before !== null &&
      rec.before !== "skipped" &&
      rec.after !== "skipped" &&
      !containsSymlink(rec.root, rec.rel) &&
      (await afterMatchesWorktree(
        dir,
        rec.root,
        turnId,
        rec.rel,
        rec.after,
        loaded.manifest.cwd,
      ));
    const stats = turn.stats[key];
    out.push({
      root: rec.root,
      rel: rec.rel,
      primary: normalizeCwd(rec.root) === loaded.root,
      status: rec.before === "missing" ? "added" : "modified",
      additions: stats?.additions ?? -1,
      deletions: stats?.deletions ?? -1,
      exact: !rec.ext && undoable && (rec.before === "missing" || rec.before === "contents"),
      undoable,
      ...(rec.source ? { source: rec.source } : {}),
    });
  }
  return out;
}

/** 单文件审阅：original = 该轮基线，current = 磁盘现值（各 512KiB 封顶） */
async function opDiff(
  sessionId: string,
  cwd: string,
  turnId: string,
  path: string,
  root?: string,
): Promise<TurnFileDiff | null> {
  const dir = sessionDir(sessionId);
  const loaded = await loadMatching(dir, cwd);
  if (!loaded) return null;
  const targetRoot = normalizeCwd(root?.trim() || loaded.root);
  const rel = toRelKey(targetRoot, resolveAsHost(targetRoot, path));
  if (!rel) return null;
  const turn = loaded.manifest.turns[turnKey(turnId)];
  const rec = turn?.files[fileKey(targetRoot, rel)];
  if (!rec || rec.before === null || rec.before === "skipped") return null;
  const beforeBlob =
    rec.before === "contents"
      ? await loadBlob(
          dir,
          turnId,
          rec.root,
          rec.rel,
          false,
          "contents",
          loaded.manifest.cwd,
        )
      : null;
  if (rec.before === "contents" && beforeBlob === null) return null;
  // 右端必须用**该轮结算刻记录的 after 快照**，绝不能读活工作区：
  // 轮后的用户手改 / 其它会话 / bash 脚本改动都会变，读盘等于把外部改动算进
  // 这一轮的审查里（同一文件在别的会话也会被动）。没有 after 记录就不给 diff。
  if (rec.after === null) return null;
  if (rec.after === "skipped") {
    return {
      root: rec.root,
      rel: rec.rel,
      original: "(过大或不可读)",
      current: "",
      binary: false,
      tooLarge: true,
      exact: !rec.ext,
    };
  }
  const afterBlob =
    rec.after === "contents"
      ? await loadBlob(dir, turnId, rec.root, rec.rel, true, "contents", loaded.manifest.cwd)
      : null;
  if (rec.after === "contents" && afterBlob === null) return null;
  const currentBlob: Buffer =
    rec.after === "missing" ? Buffer.alloc(0) : (afterBlob ?? Buffer.alloc(0));
  const original = beforeBlob ?? Buffer.alloc(0);
  const binary = looksBinary(original) || looksBinary(currentBlob);
  const tooLarge =
    original.length > DIFF_TEXT_MAX_BYTES || currentBlob.length > DIFF_TEXT_MAX_BYTES;
  return {
    root: rec.root,
    rel: rec.rel,
    original: decodeCapped(original),
    current: decodeCapped(currentBlob),
    binary,
    tooLarge,
    exact: !rec.ext,
  };
}

function decodeCapped(buf: Buffer): string {
  if (buf.length <= DIFF_TEXT_MAX_BYTES) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      return "";
    }
  }
  return new TextDecoder("utf-8").decode(buf.subarray(0, DIFF_TEXT_MAX_BYTES));
}

/**
 * 回滚单文件到该轮基线。资格与 status 同一判据并现场复核：
 * before 有边界 ∧ after == 磁盘现值 ∧ 无符号链接。恢复后清掉该文件的记录与 blob——
 * 磁盘状态回到"本轮 agent 动手之前"，归属重置，下次编辑会立新基线。
 */
async function opUndo(
  sessionId: string,
  cwd: string,
  turnId: string,
  path: string,
  root?: string,
): Promise<{ root: string; rel: string } | { error: string }> {
  const dir = sessionDir(sessionId);
  const loaded = await loadMatching(dir, cwd);
  if (!loaded) return { error: "no-checkpoint" };
  const targetRoot = normalizeCwd(root?.trim() || loaded.root);
  const rel = toRelKey(targetRoot, resolveAsHost(targetRoot, path));
  if (!rel) return { error: "bad-path" };
  const turnKeyNow = turnKey(turnId);
  const turn = loaded.manifest.turns[turnKeyNow];
  const key = fileKey(targetRoot, rel);
  const rec = turn?.files[key];
  if (!rec || rec.before === null) return { error: "no-boundary" };
  if (rec.before === "skipped" || rec.after === "skipped" || rec.after === null) {
    return { error: "skipped" };
  }
  if (containsSymlink(rec.root, rec.rel)) return { error: "symlink" };
  const abs = resolveAsHost(rec.root, rec.rel);
  if (
    !(await afterMatchesWorktree(
      dir,
      rec.root,
      turnId,
      rec.rel,
      rec.after,
      loaded.manifest.cwd,
    ))
  ) {
    return { error: "changed-after" }; // 第三方动过：宁可不给回滚
  }
  if (rec.before === "missing") {
    try {
      const st = await stat(abs);
      if (st.isFile()) await unlink(abs);
    } catch {
      /* 已不存在：目标态已达成 */
    }
  } else {
    const blob = await loadBlob(
      dir,
      turnId,
      rec.root,
      rec.rel,
      false,
      "contents",
      loaded.manifest.cwd,
    );
    if (blob === null) return { error: "snapshot-lost" };
    let mode: number | undefined;
    try {
      mode = (await stat(abs)).mode & 0o777;
    } catch {
      /* 目标不存在（被外力删了）：以默认权限重建 */
    }
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, blob);
    if (mode !== undefined) await chmodQuiet(abs, mode);
  }
  delete turn.files[key];
  delete turn.stats[key];
  await dropBlob(dir, turnId, rec.root, rec.rel, false, rec.before, loaded.manifest.cwd);
  await dropBlob(dir, turnId, rec.root, rec.rel, true, rec.after, loaded.manifest.cwd);
  await writeManifest(dir, loaded.manifest);
  return { root: rec.root, rel: rec.rel };
}

async function chmodQuiet(path: string, mode: number): Promise<void> {
  try {
    const { chmod } = await import("node:fs/promises");
    await chmod(path, mode);
  } catch {
    /* 权限尽力恢复，失败不阻断 */
  }
}

/** 会话删除随葬（delete_session 挂账点） */
async function opForget(sessionId: string): Promise<void> {
  if (!validId(sessionId)) return;
  await rm(sessionDir(sessionId), { recursive: true, force: true });
}

async function opReleasePending(
  sessionId: string,
  cwd: string,
  turnId: string,
  paths: readonly string[],
  roots: readonly string[],
): Promise<void> {
  const dir = sessionDir(sessionId);
  const manifest = await readManifest(dir);
  if (!manifest || normalizeCwd(manifest.cwd) !== normalizeCwd(cwd)) return;
  const turn = manifest.turns[turnKey(turnId)];
  if (!turn) return;
  let dirty = false;
  for (const p of paths) {
    const located = locateInRoots(cwd, roots, p);
    if (!located) continue;
    const key = fileKey(located.root, located.rel);
    const rec = turn.files[key];
    // 只清理「本次 prepare 刚新建、还没 capture 过 after」的临时基线记录；
    // 若该文件在本轮此前已有完整 before+after，绝不动它。
    if (rec && rec.after === null) {
      delete turn.files[key];
      delete turn.stats[key];
      await dropBlob(dir, turnId, rec.root, rec.rel, false, rec.before, manifest.cwd);
      dirty = true;
    }
  }
  if (dirty) await writeManifest(dir, manifest);
}

/* --------------------------------- 公共门面 --------------------------------- */

/** 工具路径入口：吃掉一切异常，绝不影响工具结果（旁路降级纪律） */
export function checkpointPrepare(
  sessionId: string,
  cwd: string,
  turnId: string,
  paths: readonly string[],
  roots: readonly string[] = [],
  opts: { source?: "bash" } = {},
): Promise<void> {
  if (!sessionId || !validId(sessionId) || !turnId || paths.length === 0) {
    return Promise.resolve();
  }
  return enqueue(sessionId, () => opPrepare(sessionId, cwd, turnId, paths, roots, opts.source)).catch(
    (err) => {
      logErr("checkpoint: prepare failed:", err);
    },
  );
}

export function checkpointReleasePending(
  sessionId: string,
  cwd: string,
  turnId: string,
  paths: readonly string[],
  roots: readonly string[] = [],
): Promise<void> {
  if (!sessionId || !validId(sessionId) || !turnId || paths.length === 0) {
    return Promise.resolve();
  }
  return enqueue(sessionId, () => opReleasePending(sessionId, cwd, turnId, paths, roots)).catch((err) => {
    logErr("checkpoint: release pending failed:", err);
  });
}

export function checkpointCapture(
  sessionId: string,
  cwd: string,
  turnId: string,
  paths: readonly string[],
  roots: readonly string[] = [],
): Promise<void> {
  if (!sessionId || !validId(sessionId) || !turnId || paths.length === 0) {
    return Promise.resolve();
  }
  return enqueue(sessionId, () => opCapture(sessionId, cwd, turnId, paths, roots)).catch((err) => {
    logErr("checkpoint: capture failed:", err);
  });
}

export function checkpointStatus(
  sessionId: string,
  cwd: string,
  turnId: string,
): Promise<TurnEditFile[]> {
  if (!sessionId || !validId(sessionId)) return Promise.resolve([]);
  return enqueue(sessionId, () => opStatus(sessionId, cwd, turnId)).catch((err) => {
    logErr("checkpoint: status failed:", err);
    return [];
  });
}

export function checkpointDiff(
  sessionId: string,
  cwd: string,
  turnId: string,
  path: string,
  root?: string,
): Promise<TurnFileDiff | null> {
  if (!sessionId || !validId(sessionId)) return Promise.resolve(null);
  return enqueue(sessionId, () => opDiff(sessionId, cwd, turnId, path, root)).catch((err) => {
    logErr("checkpoint: diff failed:", err);
    return null;
  });
}

export function checkpointUndo(
  sessionId: string,
  cwd: string,
  turnId: string,
  path: string,
  root?: string,
): Promise<{ root: string; rel: string } | { error: string }> {
  if (!sessionId || !validId(sessionId)) return Promise.resolve({ error: "no-checkpoint" });
  return enqueue(sessionId, () => opUndo(sessionId, cwd, turnId, path, root)).catch((err) => {
    logErr("checkpoint: undo failed:", err);
    return { error: String(err) };
  });
}

export function checkpointForget(sessionId: string): void {
  if (!sessionId) return;
  void enqueue(sessionId, () => opForget(sessionId)).catch((err) => {
    logErr("checkpoint: forget failed:", err);
  });
}

/** 测试辅助：确认某会话目录是否存在（不属运行时 API） */
export function checkpointSessionExists(sessionId: string): boolean {
  return existsSync(join(sessionDir(sessionId), MANIFEST));
}
