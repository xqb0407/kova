/**
 * Git 集成（对齐 git.rs 全契约）：CLI 包装（系统 git），porcelain v2 / name-status
 * 机器格式解析；影子 git-dir 检查点（不碰用户仓库 refs/index/stash）。
 * 安全约束同款：-C <cwd> --no-optional-locks 固定前缀、参数数组传递不拼 shell、
 * cwd 必须与 kv "workspace" canonicalize 一致、写命令按 cwd 串行化。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, isAbsolute, normalize } from "node:path";
import { gitRun, type GitOut } from "./git-exec";
import {
  changedPathsForRepos,
  discoverRepos,
  repoDiffLines,
  repoStats,
} from "./git-repos";
import { parseStatusV2, type StatusFile } from "./git-status-parse";
import { excludePatchSections, filterPatchSections } from "./git-patch";
import { isManagedWorktreePath } from "./worktrees";
import { isTrustedRepoPath, trustedGitRepoRoots } from "./trusted-repos";
import { appDataDir } from "./paths";
import { kvGet } from "./store";
import { emitToWindows } from "./ipc";

// 旧导出保持可用（parseStatusV2 曾被单测/其它模块从 git.ts 直接引入）
export { parseStatusV2 };
export type { StatusFile };

const MAX_DIFF_FILE_BYTES = 256 * 1024;
const MAX_DIFF_TOTAL_BYTES = 1024 * 1024;
const MAX_DIFF_FILES = 200;
const MAX_SHOW_BYTES = 1024 * 1024;
const CHECKPOINT_REF_PREFIX = "refs/kova";
/** v2 每轮 base + after 两个 ref；40 = 20 轮，与 localStore 的 MAX_ENTRIES 对齐 */
const CHECKPOINT_KEEP = 40;
const SHADOW_EXCLUDE_MARKER = "# kova-checkpoint-excludes";
/** 影子仓全局排除：依赖/构建产物 + .kova/（宿主 plan/goal/memory 运行期状态，
 *  不是项目改动，不进检查点快照，避免 runtime.json 刷屏出空壳检查点卡）。 */
const SHADOW_EXCLUDE_LINES = [
  "node_modules/",
  ".next/",
  "nuxt/",
  "dist/",
  "build/",
  "out/",
  "target/",
  "__pycache__/",
  "vendor/",
  ".kova/",
];
const SHADOW_EXCLUDES = `${SHADOW_EXCLUDE_LINES.join("\n")}\n`;
const MAX_PATCH_FILE_BYTES = 32 * 1024 * 1024;

/* ------------------------------ 进程执行 ------------------------------ */
// gitRun / GitOut 已抽到 ./git-exec（worktrees.ts 共用）；本文件不再自带 spawn。

function userGit(cwd: string, rest: string[]): string[] {
  return ["-C", cwd, "--no-optional-locks", ...rest];
}
function shadowGit(dir: string, work: string, rest: string[]): string[] {
  // 必须 -C work：git 会把 `-- <相对 pathspec>` 按「子进程 cwd 相对 --work-tree 的
  // 前缀」解析。Electron 主进程 cwd 常停在 apps/electron（bun run dev 从子目录拉起），
  // 而 --work-tree 是仓库根：不加 -C 时 `:(literal)apps/desktop/...` 会被当成
  // `apps/electron/apps/desktop/...` 匹配，diff / 产物清单 / 回滚兜底静默查空。
  return ["-C", work, "--git-dir", dir, "--work-tree", work, "--no-optional-locks", ...rest];
}

/* ------------------------------ 探测与校验 ------------------------------ */

let gitVersionCache: string | null | undefined;
async function gitVersion(): Promise<string | null> {
  if (gitVersionCache !== undefined) return gitVersionCache;
  try {
    const o = await gitRun(["--version"]);
    gitVersionCache = o.ok ? o.stdout.toString("utf8").trim() : null;
  } catch {
    gitVersionCache = null;
  }
  return gitVersionCache;
}

async function ensureGit(): Promise<void> {
  if ((await gitVersion()) === null) throw new Error("no-git");
}

async function ensureRepo(cwd: string): Promise<void> {
  const o = await gitRun(userGit(cwd, ["rev-parse", "--is-inside-work-tree"]));
  if (!(o.ok && o.stdout.toString("utf8").trim() === "true")) throw new Error("not-repo");
}

interface Resolved {
  run: string;
  key: string;
}

function tryRealpath(p: string): string | null {
  try {
    return require("node:fs").realpathSync(p);
  } catch {
    return null;
  }
}

/** 当前 cwd 所在 git 仓库的 canonical toplevel（rev-parse）；非仓库/失败返回 null */
async function gitRepoRootOf(cwd: string): Promise<string | null> {
  const o = await gitRun(userGit(cwd, ["rev-parse", "--show-toplevel"]));
  if (!o.ok) return null;
  const raw = o.stdout.toString("utf8").trim();
  if (!raw) return null;
  return tryRealpath(raw) ?? raw;
}

async function resolveWorkspace(cwd: string): Promise<Resolved> {
  await ensureGit();

  // 目录不存在（会话绑定的目录被删/移走）与"无权访问"分开报：读命令可以按
  // 无仓库静默处理，写命令仍拿到明确原因；渲染层也据此显示"工作目录不存在"。
  const exists = existsSync(cwd);
  const a = exists ? tryRealpath(cwd) : null;
  if (!a) {
    throw new Error(`cwd-missing: ${cwd}${exists ? "（不可解析）" : ""}`);
  }

  // 受管 worktree（worktrees.ts 注册表）：精确路径放行，不要求 kv workspace——
  // worktree 会话的 cwd 独立于全局工作区，且每个 worktree 有自己的影子仓。
  if (isManagedWorktreePath(a)) {
    return { run: cwd, key: a };
  }

  const stored = kvGet("workspace");
  const want = stored && stored.length > 0 ? stored : null;
  const b = want ? tryRealpath(want) : null;
  // 受信集合 = workspace 精确匹配 + 受信根及其一/两层内的子仓库（多仓库工作区）
  const roots = [...(b ? [b] : []), ...trustedGitRepoRoots()];
  if (!isTrustedRepoPath(a, roots)) {
    if (!want) throw new Error(`cwd-not-allowed: ${cwd}（kv workspace 为空）`);
    if (!b) throw new Error(`workspace-missing: ${want}（不可解析）`);
    throw new Error(`cwd-not-allowed: ${cwd} != ${want}`);
  }
  return { run: cwd, key: a };
}

/* ------------------------------ 写命令串行化 ------------------------------ */

const cwdLocks = new Map<string, Promise<unknown>>();
function withCwdLock<T>(key: string, f: () => Promise<T>): Promise<T> {
  const prev = cwdLocks.get(key) ?? Promise.resolve();
  const next = prev.then(f, f); // 前一个任务失败不阻塞下一个
  cwdLocks.set(key, next.catch(() => undefined));
  return next as Promise<T>;
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

function emitChanged(cwd: string): void {
  emitToWindows("git-changed", { cwd });
}

/* ------------------------------ porcelain v2 解析 ------------------------------ */
// 解析器已抽到 ./git-status-parse（纯函数，仓库发现共用；bun test 可直引）。

function statusFileJson(f: StatusFile): any {
  return { path: f.path, oldPath: f.oldPath, status: f.kind, staged: f.staged };
}

const UNIT_SEP = "\u001f";
const RECORD_SEP = "\u001e";

async function lastCommitJson(cwd: string): Promise<any> {
  const o = await gitRun(userGit(cwd, ["log", "-1", "--pretty=format:%H%x1f%h%x1f%ct%x1f%s"]));
  if (!o.ok) return null;
  const parts = o.stdout.toString("utf8").split(UNIT_SEP);
  if (parts.length < 4) return null;
  return {
    hash: parts[0],
    short: parts[1],
    time: (parseInt(parts[2], 10) || 0) * 1000,
    subject: parts[3],
  };
}

async function statusImpl(cwd: string): Promise<any> {
  const o = await gitRun(userGit(cwd, ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"]));
  if (!o.ok) {
    if (o.stderr.includes("not a git repository")) throw new Error("not-repo");
    throw new Error(`git-status-failed: ${o.stderr}`);
  }
  const p = parseStatusV2(o.stdout);
  const detached = p.head.startsWith("(detached");
  // porcelain v2 的未出生仓库：branch.oid 是 "(initial)"，branch.head 仍是
  // 分支名（如 main）。以 oid 判定，避免新仓库被当成已有提交。
  const unborn = p.oid.startsWith("(initial") || p.head.startsWith("(unborn");
  const branch = detached ? p.oid.slice(0, 7) : unborn ? "" : p.head;
  return {
    branch,
    detached,
    unborn,
    upstream: p.upstream,
    ahead: p.ahead,
    behind: p.behind,
    files: p.files.map(statusFileJson),
    dirty: p.files.length,
    lastCommit: await lastCommitJson(cwd),
  };
}

/** 目录缺失时的空状态：形状与正常 status 一致，额外带 missing 供 UI 区分
 *  "不是仓库" 与 "目录不存在"。 */
function missingStatus(missing: "cwd" | "workspace") {
  return {
    branch: "",
    detached: false,
    unborn: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
    dirty: 0,
    lastCommit: null,
    missing,
  };
}

/* ------------------------------ diff ------------------------------ */

export function patchStats(patch: string): [number, number, boolean] {
  let added = 0;
  let removed = 0;
  let binary = false;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      binary = true;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("new file") ||
      line.startsWith("deleted file") ||
      line.startsWith("similarity ") ||
      line.startsWith("rename ") ||
      line.startsWith("copy ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      inHunk = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return [added, removed, binary];
}

function capPatchChars(s: string): [string, boolean] {
  if (Buffer.byteLength(s, "utf8") <= MAX_DIFF_FILE_BYTES) return [s, false];
  const buf = Buffer.from(s, "utf8").subarray(0, MAX_DIFF_FILE_BYTES);
  return [buf.toString("utf8"), true];
}

function untrackedDiffEntry(cwd: string, path: string, staged: boolean): any {
  const abs = join(cwd, path);
  let raw: Buffer = Buffer.alloc(0);
  try {
    raw = readFileSync(abs);
  } catch {
    raw = Buffer.alloc(0);
  }
  if (raw.includes(0)) {
    return { path, status: "?", staged, added: 0, removed: 0, binary: true, patch: "" };
  }
  const [text, capped] = capPatchChars(raw.toString("utf8"));
  const all = text.split("\n");
  const lines = all.length > 0 && all[all.length - 1] === "" ? all.slice(0, -1) : all;
  const patch =
    `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => "+" + l).join("\n") + "\n";
  return { path, status: "?", staged, added: lines.length, removed: 0, binary: false, patch, truncated: capped };
}

function diffFileJson(f: StatusFile, patch: string, added: number, removed: number, binary: boolean): any {
  return {
    path: f.path,
    oldPath: f.oldPath,
    status: f.kind,
    staged: f.staged,
    added,
    removed,
    binary,
    patch,
  };
}

async function diffHeadImpl(cwd: string): Promise<any> {
  await ensureRepo(cwd);
  const o = await gitRun(userGit(cwd, ["status", "--porcelain=v2", "--untracked-files=all", "-z"]));
  if (!o.ok) throw new Error(`git-status-failed: ${o.stderr}`);
  const p = parseStatusV2(o.stdout);
  const files: any[] = [];
  let total = 0;
  let truncated = false;
  for (const f of p.files) {
    if (files.length >= MAX_DIFF_FILES || total > MAX_DIFF_TOTAL_BYTES) {
      truncated = true;
      files.push(diffFileJson(f, "", 0, 0, false));
      continue;
    }
    if (f.kind === "?") {
      const e = untrackedDiffEntry(cwd, f.path, f.staged);
      total += Buffer.byteLength(e.patch ?? "", "utf8");
      files.push(e);
      continue;
    }
    const rest = ["diff", "HEAD", "--no-color", "--unified=3", "--no-ext-diff", "--", `:(literal)${f.path}`];
    if (f.oldPath) rest.push(`:(literal)${f.oldPath}`);
    const d = await gitRun(userGit(cwd, rest));
    if (!d.ok) {
      files.push(diffFileJson(f, "", 0, 0, false));
      continue;
    }
    const [patch, capped] = capPatchChars(d.stdout.toString("utf8"));
    const [added, removed, binary] = patchStats(patch);
    total += Buffer.byteLength(patch, "utf8");
    truncated ||= capped;
    files.push(diffFileJson(f, patch, added, removed, binary));
  }
  return { files, truncated };
}

/* ------------------------------ show / worktree / log ------------------------------ */

function checkReference(r: string): void {
  const ok =
    r.length > 0 &&
    r.length <= 100 &&
    !r.startsWith("-") &&
    /^[A-Za-z0-9..^~_/@-]+$/.test(r);
  if (!ok) throw new Error("bad-reference");
}

function checkHash(h: string): void {
  if (!(h.length >= 7 && h.length <= 64 && /^[0-9a-fA-F]+$/.test(h))) throw new Error("bad-hash");
}

function capShow(s: string): [string, boolean] {
  if (Buffer.byteLength(s, "utf8") <= MAX_SHOW_BYTES) return [s, false];
  const buf = Buffer.from(s, "utf8").subarray(0, MAX_SHOW_BYTES);
  return [buf.toString("utf8"), true];
}

async function showImpl(cwd: string, reference: string, path: string): Promise<any> {
  await ensureRepo(cwd);
  checkReference(reference);
  const o = await gitRun(userGit(cwd, ["show", `${reference}:${path}`]));
  if (!o.ok) throw new Error(`git-show-failed: ${o.stderr}`);
  const binary = o.stdout.includes(0);
  const [content, truncated] = binary ? ["", false] : capShow(o.stdout.toString("utf8"));
  return { content, truncated, binary };
}

/**
 * 影子仓库快照里的文件内容（检查点审查整文件水合用）。
 * 用户的真实仓库没有这些 commit，不能走 showImpl 的 userGit。
 */
async function checkpointShowImpl(
  dir: string,
  hash: string,
  path: string,
): Promise<any> {
  checkHash(hash);
  const scope = checkpointScope([path]);
  if (!scope || scope.length !== 1) throw new Error("bad-path");
  const o = await gitRun(["--git-dir", dir, "show", `${hash}:${scope[0]}`]);
  if (!o.ok) throw new Error(`git-show-failed: ${o.stderr}`);
  const binary = o.stdout.includes(0);
  const [content, truncated] = binary ? ["", false] : capShow(o.stdout.toString("utf8"));
  return { content, truncated, binary };
}

async function worktreeReadImpl(cwd: string, path: string): Promise<any> {
  await ensureRepo(cwd);
  const rel = normalize(path);
  if (isAbsolute(path) || rel.startsWith("..") || rel.includes("/../") || rel.includes("\\..\\") || rel.split(/[\\/]/).includes("..")) {
    throw new Error("bad-path");
  }
  const t = await gitRun(userGit(cwd, ["rev-parse", "--show-toplevel"]));
  if (!t.ok) throw new Error("not-repo");
  const root = t.stdout.toString("utf8").trimEnd();
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(root, rel));
  } catch {
    throw new Error("read-failed");
  }
  const binary = bytes.includes(0);
  const [content, truncated] = binary ? ["", false] : capShow(bytes.toString("utf8"));
  return { content, truncated, binary };
}

async function logImpl(cwd: string, limit: number): Promise<any> {
  await ensureRepo(cwd);
  const n = String(Math.max(1, Math.min(200, limit)));
  const o = await gitRun(userGit(cwd, ["log", "-n", n, "--no-color", "--pretty=format:%H%x1f%h%x1f%ct%x1f%an%x1f%s%x1e"]));
  if (!o.ok) return []; // unborn HEAD：空历史而非报错
  return o.stdout
    .toString("utf8")
    .split(RECORD_SEP)
    .filter((r) => r.trim().length > 0)
    .map((rec) => {
      const clean = rec.replace(/^[\r\n]+/, "");
      const parts = clean.split(UNIT_SEP);
      if (parts.length < 5) return null;
      return {
        hash: parts[0],
        short: parts[1],
        time: (parseInt(parts[2], 10) || 0) * 1000,
        author: parts[3],
        subject: parts[4],
      };
    })
    .filter(Boolean);
}

function parseRefs(decor: string): any[] {
  let raw = decor.trim();
  if (raw.startsWith("(") && raw.endsWith(")")) raw = raw.slice(1, -1);
  if (!raw) return [];
  const out: any[] = [];
  for (const partRaw of raw.split(", ")) {
    const part = partRaw.trim();
    let name: string;
    let kind: string;
    if (part.startsWith("tag: ")) {
      const t = part.slice(5);
      name = t.startsWith("refs/tags/") ? t.slice("refs/tags/".length) : t;
      kind = "tag";
    } else if (part.startsWith("HEAD -> ")) {
      out.push({ name: "HEAD", kind: "head" });
      const t = part.slice(8);
      name = t.startsWith("refs/heads/") ? t.slice("refs/heads/".length) : t;
      kind = "branch";
    } else if (part === "HEAD" || part.startsWith("HEAD ")) {
      name = "HEAD";
      kind = "head";
    } else if (part.startsWith("refs/heads/")) {
      name = part.slice("refs/heads/".length);
      kind = "branch";
    } else if (part.startsWith("refs/remotes/")) {
      name = part.slice("refs/remotes/".length);
      kind = "remote";
    } else if (part.startsWith("refs/tags/")) {
      name = part.slice("refs/tags/".length);
      kind = "tag";
    } else {
      continue;
    }
    out.push({ name, kind });
  }
  return out;
}

async function logGraphImpl(cwd: string, limit: number): Promise<any> {
  await ensureRepo(cwd);
  const n = String(Math.max(1, Math.min(300, limit)));
  const o = await gitRun(
    userGit(cwd, [
      "log",
      "--topo-order",
      "-n",
      n,
      "--branches",
      "--remotes",
      "--no-color",
      "--decorate=full",
      "--pretty=format:%H%x1f%P%x1f%D%x1f%an%x1f%ct%x1f%s%x1e",
    ]),
  );
  if (!o.ok) return [];
  return o.stdout
    .toString("utf8")
    .split(RECORD_SEP)
    .filter((r) => r.trim().length > 0)
    .map((rec) => {
      const clean = rec.replace(/^[\r\n]+/, "");
      const parts = clean.split(UNIT_SEP);
      if (parts.length < 6) return null;
      return {
        hash: parts[0],
        parents: parts[1].split(/\s+/).filter(Boolean),
        refs: parseRefs(parts[2]),
        author: parts[3],
        time: (parseInt(parts[4], 10) || 0) * 1000,
        subject: parts[5],
      };
    })
    .filter(Boolean);
}

/* ------------------------------ 影子仓库检查点 ------------------------------ */

/** FNV-1a 64 位十六进制（影子仓库目录名，与 Rust 版同算法同结果） */
export function fnv1aHex(s: string): string {
  let h = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(s, "utf8")) {
    h ^= BigInt(byte);
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  return h.toString(16).padStart(16, "0");
}

function shadowDirFor(canonCwd: string): string {
  return join(appDataDir(), "checkpoints", fnv1aHex(canonCwd));
}

async function ensureShadow(gitDir: string): Promise<void> {
  if (!existsSync(join(gitDir, "HEAD"))) {
    mkdirSync(gitDir, { recursive: true });
    const o = await gitRun(["init", "-q", "--bare", gitDir]);
    if (!o.ok) throw new Error(`shadow-init-failed: ${o.stderr}`);
    for (const args of [
      ["--git-dir", gitDir, "config", "core.bare", "false"],
      ["--git-dir", gitDir, "symbolic-ref", "HEAD", "refs/heads/main"],
    ]) {
      const r = await gitRun(args);
      if (!r.ok) throw new Error(`shadow-init-failed: ${r.stderr}`);
    }
  }
  // init --bare 自带模板 info/exclude：老影子仓已有 marker 时也要逐行补齐后来
  // 新增的排除项（如 .kova/），并把已经被旧快照跟踪进索引的 .kova 文件移出索引
  //（git 对已跟踪文件不受 exclude 约束，只加 exclude 挡不住后续 add -A 继续收录；
  // --cached 只清影子仓索引，绝不碰用户磁盘文件）。
  const info = join(gitDir, "info");
  mkdirSync(info, { recursive: true });
  const exclude = join(info, "exclude");
  let existing = "";
  try {
    existing = readFileSync(exclude, "utf8");
  } catch {
    existing = "";
  }
  const present = new Set(existing.split("\n").map((line) => line.trim()));
  const missing = SHADOW_EXCLUDE_LINES.filter((line) => !present.has(line));
  if (!existing.includes(SHADOW_EXCLUDE_MARKER) || missing.length > 0) {
    let body = existing;
    if (body.length > 0 && !body.endsWith("\n")) body += "\n";
    if (!existing.includes(SHADOW_EXCLUDE_MARKER)) {
      body += SHADOW_EXCLUDE_MARKER + "\n" + missing.join("\n") + "\n";
    } else {
      body += missing.join("\n") + "\n";
    }
    writeFileSync(exclude, body);
  }
  if (missing.length > 0 || !existing.includes(SHADOW_EXCLUDE_MARKER)) {
    await gitRun(
      shadowGit(gitDir, gitDir, [
        "rm",
        "-r",
        "--cached",
        "--quiet",
        "--ignore-unmatch",
        "--",
        ".kova",
      ]),
    );
  }
}

function sanitizeTag(tag: string): string {
  let s = tag.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+/, "").replace(/-+$/, "");
  if (s.length > 40) s = s.slice(0, 40).replace(/^-+/, "").replace(/-+$/, "");
  return s.length > 0 ? s : "run";
}

async function listCheckpointRefs(dir: string, work: string): Promise<[string, string][]> {
  const o = await gitRun(shadowGit(dir, work, ["for-each-ref", "--format=%(refname)\t%(objectname)", CHECKPOINT_REF_PREFIX]));
  if (!o.ok) return [];
  return o.stdout
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const idx = line.lastIndexOf("\t");
      if (idx < 0) return null;
      return [line.slice(0, idx), line.slice(idx + 1).trim()] as [string, string];
    })
    .filter((x): x is [string, string] => x !== null);
}

async function shadowAdd(dir: string, work: string): Promise<void> {
  const add = await gitRun(shadowGit(dir, work, ["add", "-A"]));
  if (add.ok) return;
  const retry = await gitRun(shadowGit(dir, work, ["add", "-A", "--ignore-errors"]));
  if (retry.ok) return;
  const staged = await gitRun(shadowGit(dir, work, ["diff", "--cached", "--name-only"]));
  if (staged.stdout.length === 0) throw new Error(add.stderr);
}

async function commitCheckpointTree(dir: string, work: string, tree: string, tag: string, parent: string | null): Promise<string> {
  const args = ["commit-tree", tree, "-m", tag];
  if (parent) args.push("-p", parent);
  const commit = await gitRun(shadowGit(dir, work, args), {
    env: {
      GIT_AUTHOR_NAME: "Kova Checkpoints",
      GIT_AUTHOR_EMAIL: "checkpoints@kova.local",
      GIT_COMMITTER_NAME: "Kova Checkpoints",
      GIT_COMMITTER_EMAIL: "checkpoints@kova.local",
    },
  });
  if (!commit.ok) throw new Error(`snapshot-commit-failed: ${commit.stderr}`);
  return commit.stdout.toString("utf8").trim();
}

/**
 * 结算刻存档的撤销 patch：v2 的 patch 是 `base → after` 的两端静态 diff，
 * 同一个 base hash 可能被多轮复用（净零改动时 after 复用父 commit），
 * 所以键必须带 afterHash；v1 老条目仍用 base hash 单键。
 */
function patchFilePath(dir: string, hash: string, afterHash?: string | null): string {
  const suffix = afterHash ? `-${afterHash}` : "";
  return join(dir, "kova-patches", `${hash}${suffix}.patch`);
}

/** 删掉某个 base hash 名下所有 patch（含 v1 单键与 v2 多 after 键） */
function removePatchesForBase(dir: string, hash: string): void {
  const patches = join(dir, "kova-patches");
  try {
    for (const name of readdirSync(patches)) {
      if (name === `${hash}.patch` || name.startsWith(`${hash}-`)) {
        rmSync(join(patches, name), { force: true });
      }
    }
  } catch {
    /* ignore：目录不存在/不可读 */
  }
}

async function pruneCheckpoints(dir: string, keepRef: string, entries: [string, string][]): Promise<void> {
  if (entries.length + 1 <= CHECKPOINT_KEEP) return;
  let doomed = entries.length + 1 - CHECKPOINT_KEEP;
  for (const [r, h] of entries) {
    if (doomed === 0) break;
    if (r === keepRef) continue;
    doomed -= 1;
    await gitRun(shadowGit(dir, dir, ["update-ref", "-d", r]));
    try {
      removePatchesForBase(dir, h);
    } catch {
      /* ignore */
    }
  }
  await gitRun(shadowGit(dir, dir, ["gc", "--auto", "--quiet"]));
}

async function snapshotImpl(dir: string, work: string, tag: string): Promise<string> {
  try {
    await shadowAdd(dir, work);
  } catch (e: any) {
    throw new Error(`snapshot-add-failed: ${e?.message ?? e}`);
  }
  const treeOut = await gitRun(shadowGit(dir, work, ["write-tree"]));
  if (!treeOut.ok) throw new Error(`snapshot-tree-failed: ${treeOut.stderr}`);
  const tree = treeOut.stdout.toString("utf8").trim();
  const refsBefore = await listCheckpointRefs(dir, work);
  let parent: string | null = null;
  for (let i = refsBefore.length - 1; i >= 0; i--) {
    try {
      checkHash(refsBefore[i][1]);
      parent = refsBefore[i][1];
      break;
    } catch {
      /* 非法 hash 跳过 */
    }
  }
  let hash: string;
  if (parent) {
    const pt = await gitRun(shadowGit(dir, work, ["rev-parse", `${parent}^{tree}`]));
    const parentTree = pt.ok ? pt.stdout.toString("utf8").trim() : "";
    hash = tree.length > 0 && parentTree === tree ? parent : await commitCheckpointTree(dir, work, tree, tag, parent);
  } else {
    hash = await commitCheckpointTree(dir, work, tree, tag, null);
  }
  if (parent !== hash) checkHash(hash);
  const refname = `${CHECKPOINT_REF_PREFIX}/${String(nowSecs()).padStart(11, "0")}-${sanitizeTag(tag)}`;
  const ur = await gitRun(shadowGit(dir, work, ["update-ref", refname, hash]));
  if (!ur.ok) throw new Error(`snapshot-ref-failed: ${ur.stderr}`);
  await pruneCheckpoints(dir, refname, refsBefore);
  return hash;
}

function parseNameStatusZ(raw: Buffer): [string, string | null, string][] {
  const recs = raw.toString("utf8").split("\0");
  const out: [string, string | null, string][] = [];
  let i = 0;
  while (i < recs.length) {
    const status = recs[i++];
    if (!status) continue;
    const c = status[0] ?? "M";
    if (c === "R" || c === "C") {
      if (i + 1 >= recs.length) break;
      const oldP = recs[i];
      const newP = recs[i + 1];
      i += 2;
      out.push([c, oldP, newP]);
    } else if (i < recs.length) {
      out.push([c, null, recs[i++]]);
    }
  }
  return out;
}

/**
 * IPC paths 收口：null = 不限定（legacy 全仓 diff）；[] = 无文件可展示。
 * 只接受正斜杠仓库相对路径；绝对路径/`..`/空段一律丢弃，避免作用域穿透。
 */
function checkpointScope(raw: unknown): string[] | null {
  // 未传 = legacy 全仓；传了但不是数组 = 非法作用域，按"无文件"处理（fail closed）
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string") continue;
    // 不做 trim：文件名可以有前后空格；只剔除空串/绝对路径/非法段/NUL
    const rel = value.replace(/\\/g, "/");
    if (!rel || rel.includes("\u0000")) continue;
    if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) continue;
    if (rel.split("/").some((seg) => !seg || seg === "." || seg === "..")) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

/** 作用域 pathspec 后缀（literal，防 magic pathspec 注入） */
function scopeArgs(scope: readonly string[] | null): string[] {
  if (!scope || scope.length === 0) return [];
  return ["--", ...literalPathspecs([...scope])];
}

async function checkpointFilesImpl(
  dir: string,
  work: string,
  hash: string,
  scope: string[] | null = null,
  savePatch = true,
  toHash: string | null = null,
): Promise<any> {
  // 空作用域 = 本轮没有任何归属文件：不跑 git，也不落 patch
  if (scope && scope.length === 0) return { files: [], truncated: false };
  if (toHash) checkHash(toHash);
  // v2：base → after 两端静态快照。**不能** shadowAdd：读路径一旦把当前
  // 工作区灌进影子索引，旧条目就会把后来别的会话改动算进本轮 diff。
  if (!toHash) {
    try {
      await shadowAdd(dir, work);
    } catch (e: any) {
      throw new Error(`snapshot-stage-failed: ${e?.message ?? e}`);
    }
  }
  // 顺带持久化结算刻归属路径的 binary diff（restore 的回放依据，必须留存才能挡住
  // 运行后手改的 apply --check；不落存档会让撤销退化成现算 diff、覆盖用户手改）。
  // savePatch=false 供卡片展开/审查等只读路径：它们不能覆盖结算刻存档。
  // scope 有值时只存档归属范围内的段（restore 同样按 paths 裁剪，不会回放范围外文件）。
  if (savePatch) {
    try {
      const d = await gitRun(
        shadowGit(dir, work, [
          // 路径原样落盘（不转义非 ASCII）：逐文件回滚按路径裁段时，
          // `"a/\344..."` 这种引号形式在老存档里还要额外兼容，能不打引号最好
          "-c",
          "core.quotePath=false",
          "diff",
          hash,
          ...(toHash ? [toHash] : []),
          "--binary",
          "--no-color",
          "--no-ext-diff",
          ...scopeArgs(scope),
        ]),
      );
      if (d.ok && d.stdout.length <= MAX_PATCH_FILE_BYTES) {
        const pf = patchFilePath(dir, hash, toHash);
        mkdirSync(join(dir, "kova-patches"), { recursive: true });
        writeFileSync(pf, d.stdout);
      }
    } catch {
      /* 存档失败降级为实时 diff */
    }
  }
  const ns = await gitRun(
    shadowGit(dir, work, [
      "diff",
      hash,
      ...(toHash ? [toHash] : []),
      "--name-status",
      "-z",
      ...scopeArgs(scope),
    ]),
  );
  if (!ns.ok) throw new Error(`snapshot-diff-failed: ${ns.stderr}`);
  const list = parseNameStatusZ(ns.stdout);
  const files: any[] = [];
  let total = 0;
  let truncated = false;
  for (const [status, old, path] of list) {
    if (files.length >= MAX_DIFF_FILES) {
      truncated = true;
      break;
    }
    const entry = (patch: string, added: number, removed: number, binary: boolean) => ({
      path,
      oldPath: old,
      status,
      staged: false,
      added,
      removed,
      binary,
      patch,
    });
    if (total > MAX_DIFF_TOTAL_BYTES) {
      truncated = true;
      files.push(entry("", 0, 0, false));
      continue;
    }
    const rest = [
      "diff",
      hash,
      ...(toHash ? [toHash] : []),
      "--no-color",
      "--unified=3",
      "--no-ext-diff",
      "--",
      `:(literal)${path}`,
    ];
    if (old) rest.push(`:(literal)${old}`);
    const d = await gitRun(shadowGit(dir, work, rest));
    if (!d.ok) {
      files.push(entry("", 0, 0, false));
      continue;
    }
    const [patch, capped] = capPatchChars(d.stdout.toString("utf8"));
    const [added, removed, binary] = patchStats(patch);
    total += Buffer.byteLength(patch, "utf8");
    truncated ||= capped;
    files.push(entry(patch, added, removed, binary));
  }
  return { files, truncated };
}

/**
 * 产物发现专用：只回本轮改动文件名/状态，不算 patch。
 * 产物页签会一次看多个检查点，走完整 checkpointFilesImpl 会把每个 diff 的
 * 补丁都读一遍（还被 3 行上下文放大），这里只做 name-status。
 */
async function checkpointNameStatusImpl(
  dir: string,
  work: string,
  hash: string,
  scope: string[] | null = null,
  toHash: string | null = null,
): Promise<{
  files: { path: string; oldPath: string | null; status: string }[];
}> {
  if (scope && scope.length === 0) return { files: [] };
  if (toHash) checkHash(toHash);
  if (!toHash) {
    try {
      await shadowAdd(dir, work);
    } catch (e: any) {
      throw new Error(`snapshot-stage-failed: ${e?.message ?? e}`);
    }
  }
  const ns = await gitRun(
    shadowGit(dir, work, [
      "diff",
      hash,
      ...(toHash ? [toHash] : []),
      "--name-status",
      "-z",
      ...scopeArgs(scope),
    ]),
  );
  if (!ns.ok) throw new Error(`snapshot-diff-failed: ${ns.stderr}`);
  return {
    files: parseNameStatusZ(ns.stdout).map(([status, oldPath, path]) => ({
      path,
      oldPath,
      status,
    })),
  };
}

/**
 * 逐文件回滚：用结算刻存档的整轮 patch 里该文件的段（保留「运行后手改」的
 * apply-conflict 保护；现算 diff 永远能干净应用，会把用户运行后的手改也悄悄
 * 退回去）。存档缺失（老条目/共享轮次没有整轮 patch）才退化为现算该路径的
 * diff——语义是「回到快照」，运行后的手改也会一并退回。
 */
async function restoreImpl(
  dir: string,
  work: string,
  hash: string,
  paths?: readonly string[],
  toHash?: string | null,
): Promise<void> {
  const only = paths && paths.length > 0 ? [...paths] : null;
  const pf = patchFilePath(dir, hash, toHash);
  let patch: Buffer;
  /** 逐文件回滚后要回写的剩余存档（null = 无缓存/无需回写） */
  let remainingPatch: Buffer | null = null;
  if (only) {
    let cached: Buffer | null = null;
    try {
      cached = readFileSync(pf);
    } catch {
      cached = null;
    }
    if (cached) {
      const section = filterPatchSections(cached, only);
      if (!section) return; // 结算时该文件没有改动：没有可回滚的内容
      patch = section;
      // 只剔掉本次回滚的段，其余文件继续保留 apply-conflict 保护；整份删除会
      // 让后续逐文件/整轮撤销退化成现算 diff（运行后的手改被静默退回）
      remainingPatch = excludePatchSections(cached, only);
    } else {
      if (!toHash) {
        try {
          await shadowAdd(dir, work);
        } catch (e: any) {
          throw new Error(`snapshot-stage-failed: ${e?.message ?? e}`);
        }
      }
      const d = await gitRun(
        shadowGit(dir, work, [
          "diff",
          hash,
          ...(toHash ? [toHash] : []),
          "--binary",
          "--no-color",
          "--no-ext-diff",
          "--",
          ...literalPathspecs(only),
        ]),
      );
      if (!d.ok) throw new Error(`snapshot-diff-failed: ${d.stderr}`);
      patch = d.stdout;
    }
    if (patch.length === 0) return;
    const check = await gitRun(
      userGit(work, ["apply", "-R", "--check", "--binary", "--allow-empty"]),
      { stdin: patch },
    );
    if (!check.ok) throw new Error(`apply-conflict: ${check.stderr}`);
    const ap = await gitRun(
      userGit(work, ["apply", "-R", "--binary", "--allow-empty"]),
      { stdin: patch },
    );
    if (!ap.ok) throw new Error(`apply-failed: ${ap.stderr}`);
    // 存档回写：还有剩余段就写回，全部回滚完才删——保持与工作区一致，
    // 后续撤销的 --check 才不会拿过期 patch 误报冲突
    if (remainingPatch) {
      try {
        if (remainingPatch.length > 0) writeFileSync(pf, remainingPatch);
        else rmSync(pf, { force: true });
      } catch {
        /* ignore：写失败退化为现算 diff */
      }
    }
    return;
  }
  try {
    patch = readFileSync(pf);
  } catch {
    if (!toHash) {
      try {
        await shadowAdd(dir, work);
      } catch (e: any) {
        throw new Error(`snapshot-stage-failed: ${e?.message ?? e}`);
      }
    }
    const d = await gitRun(
      shadowGit(dir, work, [
        "diff",
        hash,
        ...(toHash ? [toHash] : []),
        "--binary",
        "--no-color",
        "--no-ext-diff",
      ]),
    );
    if (!d.ok) throw new Error(`snapshot-diff-failed: ${d.stderr}`);
    patch = d.stdout;
  }
  if (patch.length === 0) {
    try {
      rmSync(pf, { force: true });
    } catch {
      /* ignore */
    }
    return; // 快照后无任何改动
  }
  const check = await gitRun(userGit(work, ["apply", "-R", "--check", "--binary", "--allow-empty"]), { stdin: patch });
  if (!check.ok) throw new Error(`apply-conflict: ${check.stderr}`);
  const ap = await gitRun(userGit(work, ["apply", "-R", "--binary", "--allow-empty"]), { stdin: patch });
  if (!ap.ok) throw new Error(`apply-failed: ${ap.stderr}`);
  try {
    rmSync(pf, { force: true });
  } catch {
    /* ignore */
  }
}

/* ------------------------------ stage / commit / branch ------------------------------ */

function literalPathspecs(paths: string[]): string[] {
  return paths.map((p) => `:(literal)${p}`);
}

async function stageImpl(cwd: string, paths: string[], on: boolean): Promise<void> {
  await ensureRepo(cwd);
  const rest =
    paths.length === 0
      ? on
        ? ["add", "-A"]
        : ["reset", "-q"]
      : on
        ? ["add", "--", ...literalPathspecs(paths)]
        : ["reset", "-q", "--", ...literalPathspecs(paths)];
  const o = await gitRun(userGit(cwd, rest));
  if (!o.ok) throw new Error(`git-stage-failed: ${o.stderr}`);
}

async function commitImpl(cwd: string, message: string): Promise<any> {
  await ensureRepo(cwd);
  if (!message.trim()) throw new Error("empty-message");
  const o = await gitRun(userGit(cwd, ["commit", "-q", "--no-verify", "-F", "-"]), {
    stdin: Buffer.from(message, "utf8"),
  });
  if (!o.ok) throw new Error(`git-commit-failed: ${o.stderr}`);
  const h = await gitRun(userGit(cwd, ["rev-parse", "HEAD"]));
  return { hash: h.stdout.toString("utf8").trim() };
}

function validateBranchName(name: string): void {
  const ok =
    name.length > 0 &&
    name.length <= 100 &&
    !name.startsWith("-") &&
    !name.startsWith(".") &&
    !name.endsWith(".lock") &&
    !name.includes("..") &&
    !name.includes("//") &&
    !name.endsWith("/") &&
    !name.endsWith(".") &&
    !name.includes("@{") &&
    /^[A-Za-z0-9._/-]+$/.test(name);
  if (!ok) throw new Error("bad-branch-name");
}

async function branchesImpl(cwd: string): Promise<any> {
  await ensureRepo(cwd);
  const sym = await gitRun(userGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]));
  const current = sym.ok ? sym.stdout.toString("utf8").trim() : null;
  const o = await gitRun(userGit(cwd, ["for-each-ref", "refs/heads", "--format=%(refname:short)%1f%(upstream:short)"]));
  if (!o.ok) throw new Error(`git-branch-failed: ${o.stderr}`);
  const branches = o.stdout
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, upstream] = line.split(UNIT_SEP);
      if (!name) return null;
      return { name, current: name === current, upstream: upstream && upstream.length > 0 ? upstream : null };
    })
    .filter(Boolean);
  return { current, detached: current === null, branches };
}

async function checkoutImpl(cwd: string, name: string, create: boolean): Promise<void> {
  await ensureRepo(cwd);
  validateBranchName(name);
  const rest = ["checkout", "-q"];
  if (create) rest.push("-b");
  rest.push(name);
  const o = await gitRun(userGit(cwd, rest));
  if (!o.ok) throw new Error(`git-checkout-failed: ${o.stderr}`);
}

/* ------------------------------ 命令注册 ------------------------------ */

export function setupGitCommands(register: (name: string, fn: (args: any) => any) => void): void {
  register("git_probe", async () => {
    const v = await gitVersion();
    return { available: v !== null, version: v };
  });

  register("git_status", async (a) => {
    const cwd = String(a.cwd);
    try {
      const r = await resolveWorkspace(cwd);
      return await statusImpl(r.run);
    } catch (err) {
      // 目录缺失是终端用户状态，不是系统错误：返回带 missing 的空状态，
      // 渲染层据此显示"工作目录不存在"，也避免每次 focus 都记一条 ERROR。
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("cwd-missing")) return missingStatus("cwd");
      if (msg.startsWith("workspace-missing")) return missingStatus("workspace");
      throw err;
    }
  });

  // 仓库发现：给「项目/工作区里有哪些仓库」一个轻量入口。读类命令，
  // 不要求 cwd 自身是仓库；cwd 不可信/无 git 时静默回空列表。
  register("git_repos", async (a) => {
    const cwd = String(a.cwd);
    try {
      const r = await resolveWorkspace(cwd);
      return { repos: await discoverRepos(r.run), missing: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("cwd-missing")) return { repos: [], missing: "cwd" };
      if (msg.startsWith("workspace-missing")) {
        return { repos: [], missing: "workspace" };
      }
      if (msg.startsWith("no-git") || msg.startsWith("cwd-not-allowed")) {
        return { repos: [], missing: null };
      }
      throw err;
    }
  });

  // 仓库摘要（改动数/领先落后）：git_repos 只回分支；面板/菜单打开时批量补。
  // 每个 cwd 单独过信任校验，跳过不可信/已删除的条目。
  register("git_repo_stats", async (a) => {
    const raw = Array.isArray(a.cwds) ? a.cwds : [];
    const cwds: string[] = [];
    const seen = new Set<string>();
    for (const value of raw) {
      if (typeof value !== "string" || !value || seen.has(value)) continue;
      seen.add(value);
      try {
        const r = await resolveWorkspace(value);
        cwds.push(r.run);
      } catch {
        // 不可信/已删除：不返回摘要，前端保留分支-only 展示
      }
      if (cwds.length >= 64) break;
    }
    return { stats: await repoStats(cwds) };
  });

  // 单仓库行级增删（+N −N）：行悬停 / 菜单打开时才调，不进批量摘要——
  // diff 比 status 重得多，不该为每个仓库都跑。
  register("git_repo_diff_lines", async (a) => {
    const cwd = typeof a.cwd === "string" ? a.cwd : "";
    if (!cwd) return { additions: 0, deletions: 0 };
    const r = await resolveWorkspace(cwd);
    return await repoDiffLines(r.run);
  });

  // 文件树「只显示变更」：root 下所有仓库的完整路径并集（root 相对）。
  register("git_changed_paths", async (a) => {
    const cwd = String(a.cwd);
    try {
      const r = await resolveWorkspace(cwd);
      const repos = await discoverRepos(r.run);
      return { ...(await changedPathsForRepos(r.run, repos)), missing: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("cwd-missing")) {
        return { paths: [], repoCount: 0, missing: "cwd" };
      }
      if (msg.startsWith("workspace-missing")) {
        return { paths: [], repoCount: 0, missing: "workspace" };
      }
      if (msg.startsWith("no-git") || msg.startsWith("cwd-not-allowed")) {
        return { paths: [], repoCount: 0, missing: null };
      }
      throw err;
    }
  });

  register("git_diff", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    await ensureRepo(r.run);
    const repoRoot = await gitRepoRootOf(r.run);
    const checkpoint = typeof a.checkpoint === "string" && a.checkpoint ? a.checkpoint : null;
    if (!checkpoint) {
      const diff = await diffHeadImpl(r.run);
      return repoRoot ? { ...diff, repoRoot } : diff;
    }
    checkHash(checkpoint);
    const toHash = typeof a.toHash === "string" && a.toHash ? a.toHash : null;
    if (toHash) checkHash(toHash);
    const sd = shadowDirFor(r.key);
    if (!existsSync(join(sd, "HEAD"))) throw new Error("no-checkpoint");
    const e = await gitRun(["--git-dir", sd, "cat-file", "-e", `${checkpoint}^{commit}`]);
    if (!e.ok) throw new Error("no-checkpoint");
    if (toHash) {
      const t = await gitRun(["--git-dir", sd, "cat-file", "-e", `${toHash}^{commit}`]);
      if (!t.ok) throw new Error("no-checkpoint");
    }
    const diff = await checkpointFilesImpl(
      sd,
      r.run,
      checkpoint,
      checkpointScope(a.paths),
      a.snapshot === true,
      toHash,
    );
    return repoRoot ? { ...diff, repoRoot } : diff;
  });

  // 产物发现：只回本轮改动文件清单，不传 patch。
  register("git_checkpoint_files", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    const hash = String(a.hash ?? "");
    checkHash(hash);
    const toHash = typeof a.toHash === "string" && a.toHash ? a.toHash : null;
    if (toHash) checkHash(toHash);
    const sd = shadowDirFor(r.key);
    if (!existsSync(join(sd, "HEAD"))) throw new Error("no-checkpoint");
    const e = await gitRun(["--git-dir", sd, "cat-file", "-e", `${hash}^{commit}`]);
    if (!e.ok) throw new Error("no-checkpoint");
    if (toHash) {
      const t = await gitRun(["--git-dir", sd, "cat-file", "-e", `${toHash}^{commit}`]);
      if (!t.ok) throw new Error("no-checkpoint");
    }
    return checkpointNameStatusImpl(
      sd,
      r.run,
      hash,
      checkpointScope(a.paths),
      toHash,
    );
  });

  register("git_show", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    return showImpl(r.run, String(a.reference), String(a.path));
  });

  // 检查点审查整文件水合：从影子仓库的 base/after 快照读 blob
  register("git_checkpoint_show", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    const hash = String(a.hash ?? "");
    checkHash(hash);
    const sd = shadowDirFor(r.key);
    if (!existsSync(join(sd, "HEAD"))) throw new Error("no-checkpoint");
    const e = await gitRun(["--git-dir", sd, "cat-file", "-e", `${hash}^{commit}`]);
    if (!e.ok) throw new Error("no-checkpoint");
    return checkpointShowImpl(sd, hash, String(a.path));
  });

  register("git_worktree_read", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    return worktreeReadImpl(r.run, String(a.path));
  });

  register("git_log", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    return logImpl(r.run, Number.isFinite(Number(a.limit)) ? Number(a.limit) : 50);
  });

  register("git_log_graph", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    return logGraphImpl(r.run, Number.isFinite(Number(a.limit)) ? Number(a.limit) : 200);
  });

  register("git_checkpoint_create", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    await ensureRepo(r.run);
    const sd = shadowDirFor(r.key);
    const hash = await withCwdLock(r.key, async () => {
      await ensureShadow(sd);
      return snapshotImpl(sd, r.run, String(a.tag ?? ""));
    });
    emitChanged(r.run);
    return { hash };
  });

  register("git_checkpoint_restore", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    await ensureRepo(r.run);
    const hash = String(a.hash);
    checkHash(hash);
    const toHash = typeof a.toHash === "string" && a.toHash ? a.toHash : null;
    if (toHash) checkHash(toHash);
    const sd = shadowDirFor(r.key);
    if (!existsSync(join(sd, "HEAD"))) throw new Error("no-checkpoint");
    const e = await gitRun(["--git-dir", sd, "cat-file", "-e", `${hash}^{commit}`]);
    if (!e.ok) throw new Error("no-checkpoint");
    if (toHash) {
      const t = await gitRun(["--git-dir", sd, "cat-file", "-e", `${toHash}^{commit}`]);
      if (!t.ok) throw new Error("no-checkpoint");
    }
    // paths = 逐文件回滚（检查点卡每行的「回滚」）；缺省整轮恢复
    const paths = Array.isArray(a.paths)
      ? a.paths.filter(
          (p: unknown): p is string => typeof p === "string" && p.length > 0,
        )
      : undefined;
    await withCwdLock(r.key, () =>
      restoreImpl(sd, r.run, hash, paths, toHash),
    );
    emitChanged(r.run);
    return { restored: true };
  });

  register("git_stage", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    const paths = Array.isArray(a.paths) ? a.paths.map(String) : [];
    await withCwdLock(r.key, () => stageImpl(r.run, paths, Boolean(a.on)));
    emitChanged(r.run);
    return { ok: true };
  });

  register("git_commit", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    const res = await withCwdLock(r.key, () => commitImpl(r.run, String(a.message ?? "")));
    emitChanged(r.run);
    return res;
  });

  register("git_branches", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    return branchesImpl(r.run);
  });

  register("git_checkout", async (a) => {
    const r = await resolveWorkspace(String(a.cwd));
    await withCwdLock(r.key, () => checkoutImpl(r.run, String(a.name), Boolean(a.create)));
    emitChanged(r.run);
    return { ok: true };
  });
}
