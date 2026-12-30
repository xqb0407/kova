/**
 * ACP/本地模式的工具执行器（vendored from apps/electron/main/tool-exec.ts）。
 *
 * sidecar 在本地 SQLite 模式下没有 Electron 宿主，`hostToolCall("tool")` 必须
 * 由本进程执行。这里移植桌面端核心路径：bash / task_output / task_stop /
 * read / write / edit / http，保持与宿主完全相同的信封形状与
 * read 去重 / 超时转后台 / 进程树 kill / 输出脱敏语义。
 *
 * 有意差异（ACP v1）：
 * - screenshot / browser_* 不提供（桌面 UI 专属，工具表已过滤，这里兜底报错）；
 * - 密钥来自本地 SQLite 明文表（见 ./secrets.ts），不经过 Electron 解密；
 * - 沙箱 / shell 解析 / 路径裁决从桌面端同名模块移植（见 ./sandbox.ts 等）。
 *
 * 同步纪律：修改 bash/read/write/edit/http 语义时，必须同时检查
 * apps/electron/main/tool-exec.ts，避免桌面端与 ACP 行为漂移。
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  mkdirSync,
  appendFileSync,
  readdirSync,
  rmSync,
  chmodSync,
  lstatSync,
  renameSync,
  readlinkSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolveReal, sep } from "node:path";
import { unavailableMessage, type SandboxPlan } from "pi-sandbox";
import { applyBatchEdits, applyEditMatch, editMatchedNote } from "pi-edit-match";
import { envFromResolved, redact, takeResolved, type SecretPair } from "./secrets";
import {
  isUnavailableBlocking,
  parseSandboxPlan,
  sandboxEnvOverrides,
  wrapSandboxCommand,
  type SandboxBackend,
} from "./sandbox";
import {
  assertNetworkAllowed,
  assertReadAllowed,
  assertWriteAllowed,
  sandboxInfo,
} from "./path-guard";
import {
  activeThreadSecrets,
  redactToolResult,
  rememberThreadSecrets,
} from "./secrets";
import { logErr } from "../log";
import { resolveShellCommand } from "./shell-resolve";

const MAX_TOOL_OUTPUT = 30 * 1024;
/** bash 收集上限 = 杀进程阈值。30KB 只是把给模型的窗口：30KB..10MB 之间的输出
 *  照常收集、进程正常跑完（verbose build/test 不再被误杀），全量落盘供模型
 *  用 read 追读；超过 10MB 才判失控杀进程。 */
const MAX_BASH_COLLECT_BYTES = 10 * 1024 * 1024;
/** 全量落盘文件的保留期（写入时惰性清理） */
const FULL_OUTPUT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_READ_BYTES = 64 * 1024;
/** 前台 bash 默认同步等待窗口：窗口内没退出就自动转后台（不杀进程）。 */
const DEFAULT_BASH_YIELD_MS = 15_000;
const MAX_BASH_TIMEOUT_MS = 600_000;
/** 生效的默认 yield 窗口：`PI_BASH_YIELD_MS` 测试缝可覆写，非法值回落默认。 */
function defaultBashYieldMs(): number {
  const raw = Number(process.env.PI_BASH_YIELD_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_BASH_YIELD_MS;
  return Math.max(1, Math.min(Math.trunc(raw), MAX_BASH_TIMEOUT_MS));
}
/** 等待窗口文案：默认 15s 显示 "15s"；子秒测试缝显示 "200ms"，不写成 0s。 */
function waitWindowLabel(timeoutMs: number): string {
  return timeoutMs < 1000 ? `${timeoutMs}ms` : `${Math.floor(timeoutMs / 1000)}s`;
}
const READER_JOIN_GRACE_MS = 2_000;
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const MAX_HTTP_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES_CAP = 10 * 1024 * 1024;
const READ_STATE_CAP = 4096;
const MAX_BG_OUTPUT = 256 * 1024;
const MAX_BG_TASKS = 32;
const TASK_OUTPUT_WAIT_MAX_MS = 30_000;

/* --------------------------- 阅读去重（read-state） --------------------------- */

type ReadStateEntry = {
  hash: string;
  /** 最近一次写入该记录的来源；只有 Read 的完整未截断视图参与 Wasted call 去重 */
  source: "read" | "write" | "edit" | "bash";
  /** 局部视图标记：Read 的 offset/limit 存在时记录，完整读时省略 */
  offset?: number;
  limit?: number;
  /** Read 输出被 MAX_READ_BYTES 截断时标记，截断视图不参与去重也不能作为写前依据 */
  truncated?: boolean;
};
type ReadStateMap = { entries: Map<string, ReadStateEntry>; order: string[] };
const readState: ReadStateMap = { entries: new Map(), order: [] };

/** 驱逐容量（生产固定 4096；测试缝可调小以驱动真实驱逐路径） */
let readStateCap = READ_STATE_CAP;

/** 测试缝：缩小 read-state LRU 容量（仅测试使用；用完请恢复默认） */
export function setReadStateCapForTests(cap: number): void {
  readStateCap = Math.max(1, Math.trunc(cap));
}

function contentHash(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** read-state 键：把同一文件的不同路径写法归到同一项——相对/绝对、`..`、
 *  分隔符、symlink 别名与 Windows 大小写（文件操作仍用原路径，只影响去重台账）。
 *  否则同一文件换种写法会让 read 去重漏报 Wasted call。 */
function readStateKey(full: string, owner?: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(full);
  } catch {
    resolved = resolveReal(full);
  }
  const pathKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  // read-state 按会话（threadId，即信封 owner）隔离：A 会话读过的文件不能让 B 会话
  // 直接覆盖而不触发「未读先写」保护（同目录并发会话最常见的事故源之一）。
  return `${owner ?? ""}\u0000${pathKey}`;
}

function recordContent(
  full: string,
  bytes: Buffer,
  meta: { source: ReadStateEntry["source"]; offset?: number; limit?: number; truncated?: boolean },
  owner?: string,
): void {
  const key = readStateKey(full, owner);
  const fresh = !readState.entries.has(key);
  readState.entries.set(key, { hash: contentHash(bytes), ...meta });
  if (fresh) {
    readState.order.push(key);
  } else {
    // 已登记的 key 移到队尾：按最近使用驱逐。热点文件反复 read/write 时
    // 若不刷新位置，会按首次登记顺序被挤掉，后续 read 去重漏报 Wasted call
    const index = readState.order.indexOf(key);
    if (index >= 0) {
      readState.order.splice(index, 1);
      readState.order.push(key);
    }
  }
  while (readState.order.length > readStateCap) {
    const old = readState.order.shift();
    if (old !== undefined) readState.entries.delete(old);
  }
  persistReadState();
}

/* --------------------------- read-state 落盘恢复 --------------------------- */

/** 落盘文件（null = 只走内存，不落盘：未配置/测试）。 */
let readStateFile: string | null = null;
/** 文件里最多留最近多少条：写盘成本与恢复覆盖面的折中。 */
const READ_STATE_PERSIST_LIMIT = 256;

type PersistedReadStateRow = {
  key: string;
  hash: string;
  source: ReadStateEntry["source"];
  offset?: number;
  limit?: number;
};

/**
 * 配置 read-state 落盘文件并灌回内存（幂等：同一路径只加载一次；传 null 清空）。
 *
 * 为什么需要：readState 原本只在内存，进程一换就清空（桌面工具 worker 空闲
 * 回收、应用重启、ACP 重连），之前读过的文件全变成「未读」，编辑即被
 * read it first 拒掉。这里把可用视图按 owner + 路径落一份 JSON（只有路径与
 * sha256，不含正文），新进程灌回 Map：哈希仍要与当前磁盘字节一致才放行，
 * 重启期间被改过的文件照样要求重读。截断视图不落盘（它本来就不能当写前依据）。
 */
export function configureReadStateStore(file: string | null): void {
  if (file === readStateFile) return;
  readStateFile = file;
  readState.entries.clear();
  readState.order.length = 0;
  if (!file) return;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return; // 首次运行/文件不存在：空表起步
  }
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    return; // 损坏的文件当不存在：下次写入会重建
  }
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Partial<PersistedReadStateRow>;
    if (typeof r.key !== "string" || typeof r.hash !== "string") continue;
    if (r.source !== "read" && r.source !== "write" && r.source !== "edit" && r.source !== "bash") continue;
    if (readState.entries.has(r.key)) continue;
    readState.entries.set(r.key, {
      hash: r.hash,
      source: r.source,
      ...(typeof r.offset === "number" ? { offset: r.offset } : {}),
      ...(typeof r.limit === "number" ? { limit: r.limit } : {}),
    });
    readState.order.push(r.key);
  }
  // 文件里的顺序即 LRU 顺序（旧→新）；超容量从最旧开始丢
  while (readState.order.length > readStateCap) {
    const old = readState.order.shift();
    if (old !== undefined) readState.entries.delete(old);
  }
}

/** 把当前可用视图写盘（尽力而为：失败静默，不影响工具结果）。 */
function persistReadState(): void {
  const file = readStateFile;
  if (!file) return;
  try {
    const rows: PersistedReadStateRow[] = [];
    for (const key of readState.order.slice(-READ_STATE_PERSIST_LIMIT)) {
      const entry = readState.entries.get(key);
      if (!entry || entry.truncated) continue;
      rows.push({
        key,
        hash: entry.hash,
        source: entry.source,
        ...(entry.offset === undefined ? {} : { offset: entry.offset }),
        ...(entry.limit === undefined ? {} : { limit: entry.limit }),
      });
    }
    mkdirSync(dirname(file), { recursive: true });
    // 原子写：进程被杀在写盘途中时，宁可留下一份旧状态（哈希对不上会要求重读），
    // 也不要写半截 JSON —— 损坏文件会被当成空表，等于整个状态都丢了
    // （下面捕获后静默，与直接 writeFileSync 失败同口径）
    writeFileAtomic(file, Buffer.from(JSON.stringify(rows), "utf8"));
  } catch {
    /* 落盘失败只影响下次重启后的恢复，静默 */
  }
}

/**
 * 写前读状态守卫：已有文件须在本会话有非截断的读视图（Read/Write/Edit 或可信的
 * Bash 读命令回填；带 offset/limit 的局部读也算——放宽是为了大文件分页读完一页
 * 即可改，真正的防覆盖底线是下面的 contentHash 必须与磁盘现值一致）。
 * 未读或仅截断读视图要求先读一页；内容变更要求重读后再改。
 */
function ensureReadStateBytes(
  full: string,
  filePath: string,
  verb: string,
  current: Buffer,
  owner?: string,
): void {
  const entry = readState.entries.get(readStateKey(full, owner));
  if (!entry) {
    throw new Error(
      `refusing to ${verb} ${filePath}: read it first, then retry. (Never overwrite a file you have not read in this session.)`,
    );
  }
  // 截断与“没读过”分开报：文件大于单次读上限（MAX_READ_BYTES）时整读必然截断，
  // 只说 read it first 会让人反复整读、反复被拒。带 offset/limit 读任意一页
  // 即登记为可用视图（range 视图不算截断），随后即可写。
  if (entry.truncated) {
    throw new Error(
      `refusing to ${verb} ${filePath}: your last read was truncated (file is ${current.length} bytes, one read returns at most ${MAX_READ_BYTES}). ` +
        "Read any page with offset/limit — a single page is enough to satisfy this check — then retry.",
    );
  }
  if (entry.hash !== contentHash(current)) {
    throw new Error(
      `refusing to ${verb} ${filePath}: it changed since you last read it. Read it again and retry.`,
    );
  }
}

function ensureReadState(full: string, filePath: string, verb: string, owner?: string): void {
  try {
    ensureReadStateBytes(full, filePath, verb, readFileSync(full), owner);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("refusing")) throw e;
    // 不存在/不可读：交给真正的写路径报错，守卫不抢答
  }
}

/* ---------------------- Bash 读命令回填 read-state ---------------------- */

const MAX_BASH_BACKFILL_BYTES = 10 * 1024 * 1024;

type BashReadSource = { filePath: string };

function isConcreteReadPath(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "-" &&
    !/[*?[\]{}]/.test(value) &&
    !value.includes("\0")
  );
}

/**
 * 把单条简单读命令拆成 argv：拒绝管道/重定向/命令链/变量展开/通配符/引号内
 * 动态语法；支持单/双引号与反斜杠转义。只用于保守识别，解析不确定一律返回 null。
 */
function tokenizeSimpleReadCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  const text = command.trim();
  if (!text) return null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\" && i + 1 < text.length) {
        const next = text[i + 1]!;
        // 双引号内反斜杠只转义 $ ` " \ 换行；其余字符前的反斜杠是字面量（Windows 路径常见）
        if (next === "$" || next === "`" || next === '"' || next === "\\") {
          i += 1;
          current += next;
        } else if (next === "\n") {
          i += 1;
        } else {
          current += ch;
        }
        continue;
      }
      if (ch === "$" || ch === "`") return null;
      current += ch;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      inToken = true;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      current += text[i]!;
      inToken = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if ("|&;<>()\n\r`$".includes(ch)) return null;
    if ("*?[{}~".includes(ch)) return null;
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens.length > 0 ? tokens : null;
}

function parseHeadTailArgs(
  args: string[],
  defaultCount: number,
): { filePath: string; count: number } | null {
  let count: number | undefined;
  let filePath: string | undefined;
  const positive = (v: string | undefined): number | null => {
    if (v === undefined || !/^\d+$/.test(v)) return null;
    const n = Number(v);
    return n > 0 ? n : null;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-n" || arg === "--lines") {
      const n = positive(args[++i]);
      if (n === null) return null;
      count = n;
      continue;
    }
    if (arg.startsWith("--lines=")) {
      const n = positive(arg.slice("--lines=".length));
      if (n === null) return null;
      count = n;
      continue;
    }
    if (/^-n\d+$/.test(arg)) {
      const n = positive(arg.slice(2));
      if (n === null) return null;
      count = n;
      continue;
    }
    if (/^-\d+$/.test(arg)) {
      const n = positive(arg.slice(1));
      if (n === null) return null;
      count = n;
      continue;
    }
    if (arg.startsWith("-")) return null;
    if (filePath !== undefined) return null;
    filePath = arg;
  }
  if (!isConcreteReadPath(filePath)) return null;
  return { filePath, count: count ?? defaultCount };
}

/**
 * 保守识别单文件读命令：cat / head / tail / sed -n 'Np|A,Bp' / grep|egrep|fgrep。
 * 仅支持无管道、无重定向、无命令链、无变量/通配符展开的字面量命令；不满足即放弃。
 */
function parseBashReadSources(command: string): BashReadSource[] {
  const argv = tokenizeSimpleReadCommand(command);
  if (!argv || argv.length < 2) return [];
  const [name, ...args] = argv;
  if (name === "cat") {
    let filePath: string | undefined;
    for (const arg of args) {
      if (arg === "-n" || arg === "--number") continue;
      if (arg.startsWith("-") || filePath !== undefined) return [];
      filePath = arg;
    }
    return isConcreteReadPath(filePath) ? [{ filePath }] : [];
  }
  if (name === "head" || name === "tail") {
    const parsed = parseHeadTailArgs(args, 10);
    return parsed ? [{ filePath: parsed.filePath }] : [];
  }
  if (name === "sed") {
    let quiet = false;
    let script: string | undefined;
    let filePath: string | undefined;
    for (const arg of args) {
      if (arg.startsWith("-")) {
        if (arg.startsWith("--")) {
          if (arg === "--in-place" || arg.startsWith("--in-place=")) return [];
          if (arg === "--expression" || arg === "--file") return [];
          if (arg === "--quiet" || arg === "--silent") {
            quiet = true;
            continue;
          }
          return [];
        }
        if (arg.includes("i") || arg === "-e" || arg === "-f") return [];
        if (!/^-n+$/.test(arg)) return [];
        quiet = true;
        continue;
      }
      if (script === undefined) script = arg;
      else if (filePath === undefined) filePath = arg;
      else return [];
    }
    if (!quiet || script === undefined || !isConcreteReadPath(filePath)) return [];
    if (!/^(?:\d+|\d+,\d+)p$/.test(script)) return [];
    return [{ filePath }];
  }
  if (name === "grep" || name === "egrep" || name === "fgrep") {
    const allowedLong = new Set([
      "--line-number",
      "--ignore-case",
      "--word-regexp",
      "--line-regexp",
      "--extended-regexp",
      "--fixed-strings",
      "--basic-regexp",
      "--perl-regexp",
      "--with-filename",
      "--no-filename",
      "--color=never",
      "--color=auto",
    ]);
    let pattern: string | undefined;
    let filePath: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg.startsWith("-") && arg !== "-") {
        if (arg === "-A" || arg === "-B" || arg === "-C") {
          const value = args[++i];
          if (value === undefined || !/^\d+$/.test(value)) return [];
          continue;
        }
        if (
          /^-[ABC]\d+$/.test(arg) ||
          /^--(?:after-context|before-context|context)=\d+$/.test(arg) ||
          /^-[niwxEFGPHh]+$/.test(arg) ||
          allowedLong.has(arg)
        ) {
          continue;
        }
        return [];
      }
      if (pattern === undefined) pattern = arg;
      else if (filePath === undefined) filePath = arg;
      else return [];
    }
    if (pattern === undefined || !isConcreteReadPath(filePath)) return [];
    return [{ filePath }];
  }
  return [];
}

/** Bash 前台成功且输出未截断后，把保守识别的单文件读命令回填为已读状态 */
function backfillReadStateFromBash(
  cwd: string,
  command: string,
  sandbox?: SandboxPlan,
  owner?: string,
): void {
  let sources: BashReadSource[];
  try {
    sources = parseBashReadSources(command);
  } catch {
    return;
  }
  if (sources.length === 0) return;
  for (const source of sources) {
    try {
      assertReadAllowed(sandbox, cwd, source.filePath);
      const full = resolvePath(cwd, source.filePath);
      const stat = statSync(full);
      if (!stat.isFile() || stat.size > MAX_BASH_BACKFILL_BYTES) continue;
      const bytes = readFileSync(full);
      if (bytes.subarray(0, Math.min(bytes.length, 64 * 1024)).includes(0)) continue;
      recordContent(full, bytes, { source: "bash" }, owner);
    } catch {
      // Bash 已返回，回填失败不能改变结果
    }
  }
}

/* ------------------------------ 在飞工具与进程树 ------------------------------ */

interface CancelEntry {
  cancelled: boolean;
  pid?: number;
  /** 发起线程 id（sidecar 随工具信封带，见 envelope.owner）：abort(threadId) 时按它定向取消 */
  owner?: string;
}
const inFlight = new Map<string, CancelEntry>();

class CancelGuard {
  entry: CancelEntry = { cancelled: false };
  constructor(private id: string, owner?: string) {
    this.entry.owner = owner && owner.length > 0 ? owner : undefined;
    if (id) inFlight.set(id, this.entry);
  }
  attachPid(pid: number): void {
    this.entry.pid = pid;
    if (this.entry.cancelled) killTree(pid);
  }
  isCancelled(): boolean {
    return this.entry.cancelled;
  }
  release(): void {
    if (this.id && inFlight.get(this.id) === this.entry) inFlight.delete(this.id);
  }
}

export function cancelTool(id: string): void {
  const entry = inFlight.get(id);
  if (!entry) return; // 已完成/非工具：no-op
  entry.cancelled = true;
  if (entry.pid !== undefined) killTree(entry.pid);
}

/**
 * 按线程取消在飞的前台工具（pi_abort 联动）：用户在界面点"停止"时，光结束模型流
 * 不够——宿主里正在跑的 bash 会继续跑到自身等待窗口到点（默认 15s，长命令会挂满全程）。
 * owner 由 sidecar 随工具信封带上（envelope.owner = 发起线程 id）。
 * threadId=null 表示全局中断 → 收掉全部前台工具；runInBackground 的任务在
 * 独立的 bgTasks 表里，按设计跨回合存活，不受此影响。
 */
export function cancelToolsByOwner(owner: string | null): number {
  let n = 0;
  for (const [id, entry] of [...inFlight]) {
    if (owner !== null && entry.owner !== owner) continue;
    entry.cancelled = true;
    if (entry.pid !== undefined) killTree(entry.pid);
    inFlight.delete(id);
    n += 1;
  }
  return n;
}

export function cancelAllTools(): void {
  for (const entry of inFlight.values()) {
    entry.cancelled = true;
    if (entry.pid !== undefined) killTree(entry.pid);
  }
  inFlight.clear();
}

/**
 * 进程退出 / ACP 断开时的整体清理：前台在飞进程与后台任务一并收掉。
 * 后台任务按设计跨回合存活，但进程退出后没有 owner 能再 task_output，
 * 留着只会变成孤儿进程。
 */
export function disposeLocalHost(): void {
  cancelAllTools();
  for (const task of bgTasks.values()) {
    task.killed = true;
    killTree(task.pid);
  }
  bgTasks.clear();
  readState.entries.clear();
  readState.order.length = 0;
  // 落盘文件仍留在磁盘（下次启动要灌回）；只把“已加载”指针解开，
  // 让重新 install 时 configureReadStateStore 同一路径能再加载一次
  readStateFile = null;
}

/** 在飞前台工具数（切换任务产物位置前的忙判定：有工具在跑就不搬目录） */
export function activeToolCount(): number {
  return inFlight.size;
}

export function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    } catch {
      /* ignore */
    }
    return;
  }
  // 负 pid = 整个进程组（detached spawn 后 pgid 即 pid）；组已空时单点兜底
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* ignore */
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* ignore */
  }
}

/* ------------------------------ shell / env 解析 ------------------------------ */

/** git insteadOf 加速 env：白名单键名，非字符串值丢弃（对齐 accel_env） */
function accelEnv(inner: any): Record<string, string> {
  const map = inner?.accelEnv;
  if (!map || typeof map !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    if (k !== "GIT_CONFIG_COUNT" && !k.startsWith("GIT_CONFIG_KEY_") && !k.startsWith("GIT_CONFIG_VALUE_")) continue;
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function strParam(p: any, key: string): string {
  const v = p?.[key];
  if (typeof v !== "string") throw new Error(`missing param: ${key}`);
  return v;
}

function resolvePath(cwd: string, p: string): string {
  if (/^([a-zA-Z]:[\\/]|[\/])/.test(p)) return p;
  return join(cwd, p);
}

/**
 * symlink 越界守卫（与桌面端 tool-exec.ts 同款）：词法路径在工作区**内**、
 * 但 realpath 经 symlink 落到工作区外时拒绝——区内链接写到区外，会绕过
 * 写根审批。词法路径本身就在区外的写入（/tmp 临时脚本、审批放行的区外
 * 目标）不做此判定——那是审批/沙箱的既有管辖。
 */
function assertNoSymlinkEscape(cwd: string, full: string, action: string): void {
  const root = resolveReal(cwd);
  const lexical = resolveReal(full);
  if (!lexical.startsWith(root + sep) && lexical !== root) {
    return; // 词法路径在区外：审批/沙箱的既有管辖，不做 symlink 判定
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return; // cwd 不存在：后续 write 自会失败，这里不做判定
  }
  let probe = lexical;
  // 自 probe 起尚未判定的尾段：上溯祖先时逐级摘下，解析悬空链接时接回其目标之后
  const tail: string[] = [];
  for (let links = 0; ; ) {
    let real: string;
    try {
      real = realpathSync(probe);
    } catch {
      // probe 不存在。若它本身是悬空 symlink（目标不存在），写入会落到链接目标上——
      // 必须先把目标解析出来接着判；直接上溯祖先放行的话，区内链接能把文件建到区外
      let linkTarget: string | undefined;
      try {
        if (lstatSync(probe).isSymbolicLink()) linkTarget = readlinkSync(probe);
      } catch {
        linkTarget = undefined; // 普通的不存在（不是链接）
      }
      if (linkTarget !== undefined) {
        if (++links > 40) {
          throw new Error(`${action} refused: ${probe} is a symlink chain that is too deep or loops.`);
        }
        probe = join(
          isAbsolute(linkTarget) ? resolveReal(linkTarget) : resolveReal(dirname(probe), linkTarget),
          ...tail,
        );
        tail.length = 0;
        continue;
      }
      // 不存在：上溯到最近的现存祖先再判（写入时会沿该祖先创建）
      const parent = dirname(probe);
      if (parent === probe) return;
      tail.unshift(basename(probe));
      probe = parent;
      continue;
    }
    if (real === realRoot || real.startsWith(realRoot + sep)) return;
    throw new Error(
      `${action} refused: ${probe} resolves (through symlinks) to ${real}, which is outside the workspace (${realRoot}). ` +
        "Edit the real path instead, or remove the symlink.",
    );
  }
}

function imageMime(filePath: string): string | null {
  const ext = (filePath.split(/[.\\/]/).pop() ?? "").toLowerCase();
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
  };
  return map[ext] ?? null;
}

/* ------------------------------ bash 全量输出落盘 ------------------------------ */

// 与 apps/electron/main/tool-exec.ts 的同名段保持逐字同步（同步纪律，
// 见文件头注释）；仅日志出口不同（本侧只有 logErr）。

let toolOutputDir: string | null = null;

/** 配置 bash 截断全量的落盘目录。宿主启动时指向 <userData>/tool-output
 *  （与转录同级敏感度，不放 /tmp）；未配置时回退 KOVA_DATA_DIR 或系统临时目录。
 *  测试用临时目录覆盖。落盘失败绝不影响工具结果。 */
export function configureToolOutputDir(dir: string): void {
  toolOutputDir = dir;
}

function resolveToolOutputDir(): string {
  if (toolOutputDir) return toolOutputDir;
  const dataDir = process.env.KOVA_DATA_DIR?.trim();
  return join(dataDir || tmpdir(), "kova-tool-output");
}

/** 落盘文件名里的线程段：只留文件名安全字符 */
function fileStemOf(owner: string): string {
  const stem = owner.replace(/[^\w.-]/g, "_").slice(0, 80);
  return stem || "unknown";
}

/** 把收集到的完整输出写盘，返回路径；任何失败都返回 null（尽力而为的旁路） */
function saveFullToolOutput(owner: string, text: string): string | null {
  try {
    const dir = resolveToolOutputDir();
    mkdirSync(dir, { recursive: true });
    // 惰性清理：写入时顺带删超过保留期的旧文件
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {}
    for (const name of names) {
      try {
        const path = join(dir, name);
        if (Date.now() - statSync(path).mtimeMs > FULL_OUTPUT_RETENTION_MS) rmSync(path, { force: true });
      } catch {}
    }
    // 随机段防同名：同一并行批次里两个 bash 同毫秒完成会互相覆盖
    const path = join(dir, `bash-${fileStemOf(owner)}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
    const buf = Buffer.from(text, "utf8");
    writeFileSync(path, buf.length > MAX_BASH_COLLECT_BYTES ? buf.subarray(0, MAX_BASH_COLLECT_BYTES) : buf);
    return path;
  } catch (e: any) {
    logErr(`save full bash output failed: ${e?.message ?? e}`);
    return null;
  }
}

/* ------------------------------ 前台 bash ------------------------------ */

async function runBash(
  cwd: string,
  command: string,
  timeoutMs: number,
  guard: CancelGuard,
  secrets: SecretPair[],
  accel: Record<string, string>,
  owner: string,
  sandbox?: SandboxPlan,
): Promise<any> {
  const shell = resolveShellCommand();
  const wrapped = sandbox ? wrapSandboxCommand(command, sandbox) : null;
  if (sandbox && !wrapped && isUnavailableBlocking(sandbox)) {
    throw new Error(unavailableMessage("seatbelt"));
  }
  const backend: SandboxBackend = wrapped?.backend ?? "none";
  const file = wrapped?.file ?? shell.file;
  const args = wrapped?.args ?? [...shell.prefixArgs, command];
  const sandboxEnv = sandboxEnvOverrides(sandbox, backend);
  if (sandboxEnv.TMPDIR) {
    try {
      mkdirSync(sandboxEnv.TMPDIR, { recursive: true });
    } catch {
      /* 目录创建失败交给命令自身报错 */
    }
  }
  const child = spawn(file, args, {
    cwd: cwd || undefined,
    env: { ...process.env, ...envFromResolved(secrets), ...accel, ...sandboxEnv },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  if (child.pid === undefined) throw new Error(`failed to spawn ${file}: no pid`);
  guard.attachPid(child.pid);

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let killedByOverflow = false;
  // 纯等待窗口到点（非输出超限杀进程）：诊断码 timeout_backgrounded/timeout_killed 的
  // 数据源。killedByOverflow 时不置位——输出超限杀进程不是等待窗口到点。
  let timedOut = false;
  const collect = (buf: Buffer) => {
    // 收集上限 = 杀进程阈值（10MB）：30KB..10MB 之间的输出照常收集，
    // 进程正常跑完，全量落盘供模型 read 追读
    if (totalBytes >= MAX_BASH_COLLECT_BYTES) return;
    chunks.push(buf);
    totalBytes += buf.length;
    if (totalBytes >= MAX_BASH_COLLECT_BYTES && !killedByOverflow) {
      killedByOverflow = true;
      killTree(child.pid!);
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  const exitState: { done: boolean; code: number | null } = { done: false, code: null };
  const exitPromise = new Promise<void>((res) => {
    child.on("exit", (code) => {
      exitState.done = true;
      exitState.code = code;
      res();
    });
  });

  // 轮询取消/等待窗口（镜像 Rust try_wait 循环：15ms 步进）
  const start = Date.now();
  let cancelled = guard.isCancelled();
  for (;;) {
    if (exitState.done) break;
    if (cancelled) {
      killTree(child.pid!);
      break;
    }
    if (Date.now() - start >= timeoutMs) {
      if (killedByOverflow) {
        // 输出超限已在杀进程（collect 里的 killTree）：进程在死，转后台没意义，
        // 走原有杀路径返回（exitCode 为 null 时的 timeout 文案，历史行为）
        break;
      }
      timedOut = true;
      // 等待窗口到点不杀：长 build/测试前功尽弃，模型只能原样重跑。降级为后台任务——
      // 已收集的输出与进程都保留，模型稍后 task_output 续读（对齐"显式
      // runInBackground 跨回合存活"的语义；owner 随行，task_output/task_stop
      // 的线程归属检查不受影响）。兜底：转换本身出错才回落杀进程路径。
      try {
        child.stdout?.off("data", collect);
        child.stderr?.off("data", collect);
        const task: BgTask = {
          command,
          pid: child.pid!,
          chunks,
          bytes: totalBytes,
          killed: false,
          running: true,
          exitCode: null,
          secrets,
          owner,
          source: "timeout",
          startedAt: start,
        };
        const collectBg = (buf: Buffer) => {
          if (task.killed) return;
          task.chunks.push(buf);
          task.bytes += buf.length;
          if (task.bytes > MAX_BG_OUTPUT) {
            let merged = Buffer.concat(task.chunks);
            merged = merged.subarray(merged.length - MAX_BG_OUTPUT);
            task.chunks = [merged];
            task.bytes = merged.length;
          }
        };
        child.stdout?.on("data", collectBg);
        child.stderr?.on("data", collectBg);
        child.on("exit", (code, signal) => {
          task.exitCode = code === null ? (signal ? null : -1) : code;
          if (code === null && signal) task.exitCode = null;
          task.running = false;
        });
        const id = registerBgTask(task);
        guard.release(); // 先出在飞表：线程取消不再误杀这个已后台化的进程
        const out = redact(Buffer.concat(chunks).toString("utf8"), secrets);
        return {
          output:
            `${out}\n[still running after ${waitWindowLabel(timeoutMs)} — the process was NOT killed; ` +
            `it was converted to background task ${id} and keeps running across turns. ` +
            `The output above is partial. Read collected output and status with task_output (taskId=${id}); ` +
            `kill it with task_stop (taskId=${id}) if it is no longer needed.]`,
          taskId: id,
          running: true,
          timedOut: true,
          exitCode: null,
          truncated: false,
          cancelled: false,
          sandbox: sandboxInfo(sandbox, backend),
        };
      } catch (e: any) {
        logErr(`bash backgrounding after yield window failed, falling back to kill: ${e?.message ?? e}`);
        killTree(child.pid!);
        break;
      }
    }
    await Promise.race([exitPromise, sleep(15)]);
    if (guard.isCancelled()) cancelled = true; // 出口兜底：取消优先于超时
  }
  // 等退出与流收尾（上限 2s，对齐 READER_JOIN_GRACE_MS）
  const drainDeadline = Date.now() + READER_JOIN_GRACE_MS;
  while (!exitState.done && Date.now() < drainDeadline) await sleep(20);
  // 给 stdout/stderr close 一点余量收尾尾行
  const closeAll = Promise.all([
    child.stdout ? once(child.stdout, "close") : Promise.resolve(),
    child.stderr ? once(child.stderr, "close") : Promise.resolve(),
  ]);
  await Promise.race([closeAll, sleep(150)]);

  let outBuf = Buffer.concat(chunks);
  const collectedBytes = outBuf.length;
  let truncated = false;
  let fullOutText: string | null = null;
  if (outBuf.length > MAX_TOOL_OUTPUT) {
    // 全量文本在切片前取出（收集上限 10MB，一次性转字符串可控）
    fullOutText = outBuf.toString("utf8");
    outBuf = outBuf.subarray(0, MAX_TOOL_OUTPUT);
    truncated = true;
  }
  let out = outBuf.toString("utf8");
  const exitCode: number | null = exitState.done ? exitState.code : null;
  // exitCode=null 有三种互斥来源，文案必须与 timedOut 诊断码一致——
  // 旧文案把「信号自杀」也写成 "timeout after Ns"，模型会以为等更久有用
  // （与 killedByOverflow 同类的文案/诊断码矛盾，见下）。
  const elapsedSeconds = Math.floor((Date.now() - start) / 1000);
  const status = cancelled
    ? "\n[cancelled]"
    : exitCode === 0
      ? ""
      : exitCode === null
        ? killedByOverflow
          ? `\n[killed: output exceeded the ${Math.floor(MAX_BASH_COLLECT_BYTES / 1024 / 1024)}MB collection cap — the process was stopped mid-run. Its state is unknown; do not assume it completed. The collected portion is in the full-output file whose path appears at the end of this result; split the work into smaller steps or pass runInBackground:true and poll with task_output.]`
          : timedOut
            ? `\n[could not be moved to background after ${waitWindowLabel(timeoutMs)} — the process was killed before completion. Output above is what was collected before the kill. For long-running commands pass runInBackground:true and poll with task_output, or split the work into shorter steps.]`
            : `\n[terminated by signal after ${elapsedSeconds}s — exit code unavailable. Output above is what was collected. If this was intentional, ignore; otherwise check the command for a stray kill/self-termination.]`
        : exitCode === 1 && out.trim() === ""
          ? // 保留 `[exit code: 1]` 原样形状：结构化 isError 优先（bashExitIsFailure 已对
            // 这类输出豁免置位），文本标记退为旧转录/外部读方兜底；不能改形状。
            `\n[exit code: 1] no stdout — for grep/rg/find/diff/test this usually means "no matches" / "false", not a failure: do not conclude that a file or the repo changed.`
          : `\n[exit code: ${exitCode}]`;
  const sandboxHint =
    backend === "seatbelt" && exitCode !== null && exitCode !== 0
      ? "\n[sandbox] write isolation is active; 'Operation not permitted' means the path is outside the allowed write roots."
      : "";
  out = redact(out, secrets);
  // 全量落盘（先按本次 bash 的密钥表脱敏再写盘；read 工具回读时还会按线程
  // 密钥再脱敏一次）：模型窗口只有 30KB，完整收集输出写进文件并在 suffix 给出
  // 路径，模型用 read 追读——不再只能"缩窄命令重跑"。落盘失败回退旧文案。
  let fullOutputPath: string | null = null;
  let suffix = "";
  if (truncated && fullOutText !== null) {
    fullOutputPath = saveFullToolOutput(owner, redact(fullOutText, secrets));
    const cutKb = Math.max(1, Math.round((collectedBytes - MAX_TOOL_OUTPUT) / 1024));
    const cappedNote = collectedBytes > MAX_BASH_COLLECT_BYTES ? " (first 10MB)" : "";
    suffix = fullOutputPath
      ? `\n…[output truncated at ${cutKb}KB. Full output${cappedNote}: ${fullOutputPath} — read it for the full output]`
      : "\n…[output truncated]";
  }
  // Seatbelt 的拒绝通常以 EPERM 文案出现；只在这类失败上标 denied，
  // 避免把 grep 无匹配之类的普通非零退出误标成沙箱拒绝。
  const sandboxDenied =
    backend === "seatbelt" &&
    exitCode !== null &&
    exitCode !== 0 &&
    /Operation not permitted|Permission denied/i.test(out);
  if (!cancelled && exitCode === 0 && !truncated) {
    backfillReadStateFromBash(cwd, command, sandbox, owner);
  }
  guard.release();
  return {
    output: `${out}${status}${suffix}${sandboxHint}`,
    truncated,
    exitCode,
    cancelled,
    // 等待窗口到点后转后台失败回落杀进程才带 timedOut；输出超限杀进程与用户取消
    // 都不是。cancelled 优先：用户中断语义压过等待窗口到点。
    timedOut: timedOut && !cancelled,
    // 收集到的 stdout/stderr 是否为空（不含末尾追加的状态标记）：给包层
    // 「exit 1 且无输出 = grep/diff 的语义，不算失败」提供结构化判据，
    // 不必去扫输出文本里自己刚追加的那句标记。
    noOutput: out.trim().length === 0,
    ...(fullOutputPath ? { fullOutputPath } : {}),
    sandbox: sandboxInfo(sandbox, backend, sandboxDenied ? "write" : undefined),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}
function once(emitter: NodeJS.EventEmitter, ev: string): Promise<void> {
  return new Promise((res) => emitter.once(ev, () => res()));
}

/* ------------------------------ 后台 bash 任务 ------------------------------ */

interface BgTask {
  command: string;
  pid: number;
  chunks: Buffer[];
  bytes: number;
  killed: boolean;
  running: boolean;
  exitCode: number | null;
  secrets: SecretPair[];
  owner: string;
  /** explicit = 模型主动 runInBackground；timeout = 等待窗口到点自动转后台 */
  source: "explicit" | "timeout";
  startedAt: number;
}
const bgTasks = new Map<number, BgTask>();
let bgNextId = 1;

/** 登记后台任务并分配 id：表满时优先驱逐一条已结束的旧任务（超时降级与显式
 *  runInBackground 共用同一张表、同一套上限） */
function registerBgTask(task: BgTask): number {
  if (bgTasks.size >= MAX_BG_TASKS) {
    let oldestDone: number | null = null;
    for (const [id, t] of bgTasks) {
      if (!t.running) {
        oldestDone = id;
        break;
      }
    }
    if (oldestDone !== null) bgTasks.delete(oldestDone);
  }
  const id = bgNextId++;
  bgTasks.set(id, task);
  return id;
}

async function runBashBackground(
  cwd: string,
  command: string,
  secrets: SecretPair[],
  accel: Record<string, string>,
  owner: string,
  sandbox?: SandboxPlan,
): Promise<any> {
  const shell = resolveShellCommand();
  const wrapped = sandbox ? wrapSandboxCommand(command, sandbox) : null;
  if (sandbox && !wrapped && isUnavailableBlocking(sandbox)) {
    throw new Error(unavailableMessage("seatbelt"));
  }
  const backend: SandboxBackend = wrapped?.backend ?? "none";
  const file = wrapped?.file ?? shell.file;
  const args = wrapped?.args ?? [...shell.prefixArgs, command];
  const sandboxEnv = sandboxEnvOverrides(sandbox, backend);
  if (sandboxEnv.TMPDIR) {
    try {
      mkdirSync(sandboxEnv.TMPDIR, { recursive: true });
    } catch {
      /* 目录创建失败交给命令自身报错 */
    }
  }
  const child = spawn(file, args, {
    cwd: cwd || undefined,
    env: { ...process.env, ...envFromResolved(secrets), ...accel, ...sandboxEnv },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  if (child.pid === undefined) throw new Error(`failed to spawn ${file}: no pid`);
  const pid = child.pid;

  const task: BgTask = {
    command,
    pid,
    chunks: [],
    bytes: 0,
    killed: false,
    running: true,
    exitCode: null,
    secrets,
    owner,
    source: "explicit",
    startedAt: Date.now(),
  };
  const collect = (buf: Buffer) => {
    if (task.killed) return;
    task.chunks.push(buf);
    task.bytes += buf.length;
    if (task.bytes > MAX_BG_OUTPUT) {
      // 超限丢头部保尾部
      let merged = Buffer.concat(task.chunks);
      merged = merged.subarray(merged.length - MAX_BG_OUTPUT);
      task.chunks = [merged];
      task.bytes = merged.length;
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  child.on("exit", (code, signal) => {
    task.exitCode = code === null ? (signal ? null : -1) : code;
    if (code === null && signal) task.exitCode = null;
    task.running = false;
  });

  const id = registerBgTask(task);
  return {
    output:
      `Started in background (task ${id}). The process keeps running across turns and is NOT killed when this turn is cancelled. Use task_output with taskId=${id} to read collected output and check status; use task_stop with taskId=${id} to kill it. Do not poll in a tight loop — do other work first, then check again.`,
    taskId: id,
    sandbox: sandboxInfo(sandbox, backend),
  };
}

function ownedTask(id: number, owner: string): BgTask {
  const task = bgTasks.get(id);
  if (!task) {
    throw new Error(`no such background task: ${id} (it may have been reaped after completion)`);
  }
  if (owner && task.owner && task.owner !== owner) {
    throw new Error(
      `background task ${id} belongs to another thread; it is not readable or stoppable from here. Only task ids issued to this thread may be used.`,
    );
  }
  return task;
}

async function handleTaskOutput(inner: any, owner: string, guard: CancelGuard): Promise<any> {
  const id = Number(inner?.taskId);
  if (!Number.isFinite(id) || id <= 0) throw new Error("taskId is required");
  const taskId = Math.trunc(id);
  const task = ownedTask(taskId, owner);
  const rawWait = Number(inner?.waitMs);
  const waitMs = Number.isFinite(rawWait)
    ? Math.max(0, Math.min(Math.trunc(rawWait), TASK_OUTPUT_WAIT_MAX_MS))
    : 0;
  if (waitMs > 0 && task.running) {
    const deadline = Date.now() + waitMs;
    while (task.running && bgTasks.get(taskId) === task && !guard.isCancelled()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(50, remaining));
    }
  }
  const out = redact(Buffer.concat(task.chunks).toString("utf8"), task.secrets);
  const status = task.running
    ? "\n[still running]"
    : task.exitCode === 0
      ? "\n[exited cleanly]"
      : task.exitCode === null
        ? ""
        : `\n[exited with code ${task.exitCode}]`;
  return {
    output: `${out}${status}`,
    running: task.running,
    exitCode: task.exitCode,
    noOutput: out.trim().length === 0,
  };
}

function handleTaskStop(inner: any, owner: string): any {
  const id = Number(inner?.taskId);
  if (!Number.isFinite(id) || id <= 0) throw new Error("taskId is required");
  const task = ownedTask(Math.trunc(id), owner);
  if (!task.running) {
    return { output: `task ${id} already exited.`, running: false };
  }
  task.killed = true;
  killTree(task.pid);
  return { output: `task ${id} killed: ${task.command.slice(0, 120)}`, running: false };
}

/* ------------------------------ read / write / edit ------------------------------ */

function readTextFile(cwd: string, filePath: string): { raw: Buffer; full: string } {
  const full = resolvePath(cwd, filePath);
  let raw: Buffer;
  try {
    raw = readFileSync(full);
  } catch (e: any) {
    throw new Error(`failed to read ${filePath}: ${e?.message ?? e}`);
  }
  return { raw, full };
}

/** write/edit 成功后附加的新鲜提示：内容已在上下文里，别再重读确认。 */
const FILE_STATE_FRESH_SUFFIX =
  " (file state is current in your context — no need to Read it back)";

function handleRead(inner: any, sandbox?: SandboxPlan, owner?: string): any {
  const filePath = strParam(inner, "file_path");
  const cwd = typeof inner?.cwd === "string" ? inner.cwd : "";
  assertReadAllowed(sandbox, cwd, filePath);
  const sandboxMeta = sandboxInfo(sandbox, "host");
  const { raw, full } = readTextFile(cwd, filePath);
  const mime = imageMime(filePath);
  if (mime) {
    const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
    if (raw.length > MAX_IMAGE_BYTES) {
      return {
        output:
          `${filePath} is an image (${Math.floor(raw.length / 1024)} KB) too large to attach inline (>2MiB). ` +
          `Downscale it first, e.g. \`sips -Z 1600 "${filePath}" --out small.png\`, then read the downscaled copy.`,
        sandbox: sandboxMeta,
      };
    }
    recordContent(full, raw, { source: "read" }, owner);
    return {
      output: `Image attached: ${mime}, ${Math.floor(raw.length / 1024)} KB`,
      base64: raw.toString("base64"),
      mimeType: mime,
      bytes: raw.length,
      sandbox: sandboxMeta,
    };
  }
  if (raw.subarray(0, Math.min(raw.length, 64 * 1024)).includes(0)) {
    throw new Error(`${filePath} is a binary file and cannot be read as text`);
  }
  // 全文重读的显式纠偏：只有上一次「完整、未截断的 Read」且内容哈希一致时才
  // 返回 Wasted call；Write/Edit 之后、局部读之后或上次输出被截断时，模型都
  // 没有完整看过当前内容，必须正常返回正文。带 offset/limit 的读取一律放行。
  const cached = readState.entries.get(readStateKey(full, owner));
  if (
    inner?.offset === undefined &&
    inner?.limit === undefined &&
    cached?.source === "read" &&
    cached.offset === undefined &&
    cached.limit === undefined &&
    cached.truncated !== true &&
    cached.hash === contentHash(raw)
  ) {
    return {
      output:
        "Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead. " +
        "If that read is no longer in your context (e.g. after a summary), read again with offset=1 to reload it.",
      sandbox: sandboxMeta,
    };
  }
  const text = raw.toString("utf8");
  const allLines = text.split("\n");
  // offset 防护：非法值（NaN/垃圾字符串）回落 1；越界时不静默给空结果，
  // 显式告知 EOF 位置，模型不至于误判文件为空而重试
  const offsetRaw = Math.trunc(Number(inner?.offset ?? 1));
  const offset = Number.isFinite(offsetRaw) && offsetRaw >= 1 ? offsetRaw : 1;
  const limitRaw = inner?.limit;
  // limit 钳到 ≥1：负数/0 会切出空结果且无任何标记（与 offset 越界同类问题）
  const limit = typeof limitRaw === "number" && Number.isFinite(limitRaw)
    ? Math.max(1, Math.trunc(limitRaw))
    : allLines.length;
  const start = Math.max(0, offset - 1);
  if (start >= allLines.length) {
    return {
      output:
        `offset ${offset} is beyond EOF (${allLines.length} total lines). ` +
        "There is no content at or after this line.",
      totalLines: allLines.length,
      sandbox: sandboxMeta,
    };
  }
  const end = Math.min(start + limit, allLines.length);
  let slice = allLines
    .slice(start, end)
    .map((line, i) => `${start + i + 1}\t${line}`)
    .join("\n");
  let truncated = false;
  if (Buffer.byteLength(slice, "utf8") > MAX_READ_BYTES) {
    truncated = true;
    const buf = Buffer.from(slice, "utf8").subarray(0, MAX_READ_BYTES);
    const kept = buf.toString("utf8");
    // 续读路标：按保留文本的换行数推出下一行号（截断可能切在半行上，next 是
    // 近似值——差一行无妨，模型带 offset 重读自然对齐）
    const nextOffset = start + kept.split("\n").length;
    slice = `${kept}\n…[truncated at ${MAX_READ_BYTES} bytes — continue with offset=${nextOffset} and a limit, or search for the specific section instead. This truncated view blocks Write/Edit; reading any single page (offset/limit) clears it.]`;
  }
  const more =
    end < allLines.length ? `\n…[${allLines.length - end} more lines, total ${allLines.length}]` : "";
  const fullRead = inner?.offset === undefined && inner?.limit === undefined;
  // 截断视图只登记“读过但没看全”：已有未截断且内容一致的记录时别顶掉它——
  // 否则「读一页 → 整读确认」会把可写状态弄丢，大文件又得重新分页。
  const keepUsable =
    truncated &&
    cached !== undefined &&
    cached.truncated !== true &&
    cached.hash === contentHash(raw);
  if (!keepUsable) {
    recordContent(full, raw, {
      source: "read",
      ...(fullRead ? {} : { offset, limit }),
      ...(truncated ? { truncated: true } : {}),
    }, owner);
  }
  return { output: `${slice}${more}`, totalLines: allLines.length, sandbox: sandboxMeta };
}

function guardJson(filePath: string, content: string): void {
  if (!/\.[jJ][sS][oO][nN]$/.test(filePath)) return;
  try {
    JSON.parse(content);
  } catch (e: any) {
    throw new Error(
      `${filePath} would not be valid JSON after this change (${e?.message ?? e}); write the whole file with corrected content instead of a partial edit`,
    );
  }
}

/**
 * 原子写（与宿主 apps/electron/main/tool-exec.ts 同名函数逐字一致，见文件头同步纪律）：
 * 同目录临时文件 + rename 替换——进程在写入途中被杀/崩溃时，目标要么是完整的
 * 旧内容、要么是完整的新内容，不会是截断的半截文件。
 *
 * 以下情形退回「直接覆盖写」，与改动前行为逐字节一致：
 * - 目标是 symlink：解析到真实文件后再原子替换，保持"写到链接指向的文件"；
 *   悬空链接无法解析 → 沿链接原地创建目标
 * - 目标不是普通文件（目录、FIFO、socket、设备）或有多个硬链接（nlink > 1）：
 *   rename 会把它整个换成普通文件 / 让其它链接停在旧内容
 * - 临时文件建不出来 / rename 被挡（EACCES/EPERM/EBUSY/ENAMETOOLONG：目录不可写、
 *   sticky 目录下他人的文件、Windows 上目标被其它进程占用、文件名接近长度上限
 *   放不下 .tmp- 后缀）——功能优先于原子性
 *
 * 写失败（抛错）会先删掉临时文件再报错，目标分毫未动。进程在临时文件写入途中
 * 被杀（SIGKILL 等）则来不及清理，最多留下一个 `<目标>.tmp-*` 文件，目标不受影响。
 */
function writeFileAtomic(full: string, bytes: Buffer): void {
  let target = full;
  let existing: Stats | undefined;
  try {
    existing = lstatSync(full);
  } catch {
    existing = undefined; // 不存在：按新文件原子写
  }
  if (existing?.isSymbolicLink()) {
    try {
      target = realpathSync(full);
      existing = statSync(target);
    } catch {
      writeFileSync(full, bytes); // 悬空链接：沿链接创建目标（旧行为）
      return;
    }
  }
  if (existing && (!existing.isFile() || existing.nlink > 1)) {
    writeFileSync(target, bytes); // 非普通文件 / 多硬链接：原地写（旧行为）
    return;
  }
  const tmp = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tmp, bytes);
    // rename 换入的是新 inode：把原文件的权限位带过来（可执行脚本不能被改成 0644）。
    // 走到这里 existing 要么不存在、要么是单链接的普通文件
    if (existing) {
      try {
        chmodSync(tmp, existing.mode & 0o7777);
      } catch {
        chmodSync(tmp, existing.mode & 0o777);
      }
    }
    renameSync(tmp, target);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
    if (isAtomicWriteBlocked(e)) {
      writeFileSync(target, bytes);
      return;
    }
    throw e;
  }
}

/** 临时文件建不出来或 rename 被挡（目录权限 / 文件占用 / 文件名过长）：退回原地写 */
function isAtomicWriteBlocked(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "EACCES" || code === "EPERM" || code === "EBUSY" || code === "ENAMETOOLONG";
}

function handleWrite(inner: any, sandbox?: SandboxPlan, owner?: string): any {
  const filePath = strParam(inner, "file_path");
  const content = strParam(inner, "content");
  const cwd = typeof inner?.cwd === "string" ? inner.cwd : "";
  assertWriteAllowed(sandbox, cwd, filePath);
  const sandboxMeta = sandboxInfo(sandbox, "host");
  const full = resolvePath(cwd, filePath);
  const append = inner?.mode === "append";
  // symlink 越界守卫：词法路径在区内、真实落点在区外时拒绝（绕过写根审批）
  assertNoSymlinkEscape(cwd, full, append ? "append" : "write");
  let isFile = false;
  try {
    isFile = statSync(full).isFile();
  } catch {
    isFile = false;
  }
  if (isFile) ensureReadState(full, filePath, append ? "append to" : "overwrite", owner);
  if (append && isFile) {
    // append 的片段单独 parse 必然失败（如 JSON 中段），要校验“已有内容 + 本次追加”
    let existing = "";
    try {
      existing = readFileSync(full, "utf8");
    } catch {
      existing = "";
    }
    guardJson(filePath, existing + content);
  } else {
    guardJson(filePath, content);
  }
  const parent = dirname(full);
  if (parent) {
    try {
      mkdirSync(parent, { recursive: true });
    } catch (e: any) {
      throw new Error(`failed to create dirs for ${filePath}: ${e?.message ?? e}`);
    }
  }
  // 编码一次：字节数、落盘与 read-state 登记共用同一份 Buffer
  const bytes = Buffer.from(content, "utf8");
  if (append) {
    try {
      appendFileSync(full, content, "utf8");
    } catch (e: any) {
      throw new Error(`failed to append ${filePath}: ${e?.message ?? e}`);
    }
    try {
      recordContent(full, readFileSync(full), { source: "write" }, owner);
    } catch {
      /* ignore */
    }
    return {
      output: `Appended ${bytes.length} bytes to ${filePath}${FILE_STATE_FRESH_SUFFIX}`,
      sandbox: sandboxMeta,
    };
  }
  try {
    writeFileAtomic(full, bytes);
  } catch (e: any) {
    throw new Error(`failed to write ${filePath}: ${e?.message ?? e}`);
  }
  recordContent(full, bytes, { source: "write" }, owner);
  return {
    output: `Wrote ${bytes.length} bytes to ${filePath}${FILE_STATE_FRESH_SUFFIX}`,
    sandbox: sandboxMeta,
  };
}

/** edit 参数归一：sidecar 的 prepareEditArguments 已把模型参数规范成 edits[]，
 *  这里兜底直呼本执行器的调用与旧形态。三处执行点共用同一份归一语义
 *  （同步纪律；与 apps/electron/main/tool-exec.ts、tools/remote/remote-tool-call.ts
 *  的同名函数逐字一致，仅参数名不同）。 */
function normalizeEditMembers(inner: any): {
  members: Array<{ oldText: string; newText: string }>;
  replaceAll: boolean;
} {
  const asMember = (value: any): { oldText: string; newText: string } | null => {
    if (!value || typeof value !== "object") return null;
    const oldText =
      typeof value.oldText === "string" ? value.oldText : typeof value.old_string === "string" ? value.old_string : null;
    const newText =
      typeof value.newText === "string" ? value.newText : typeof value.new_string === "string" ? value.new_string : null;
    return oldText !== null && newText !== null ? { oldText, newText } : null;
  };
  let members: Array<{ oldText: string; newText: string }> = [];
  if (Array.isArray(inner?.edits)) {
    members = (inner.edits as unknown[]).map(asMember).filter((m): m is { oldText: string; newText: string } => m !== null);
  } else {
    const single = asMember(inner?.edits);
    if (single) members = [single];
  }
  if (members.length === 0) {
    const legacy = asMember({ old_string: inner?.old_string, new_string: inner?.new_string });
    if (legacy) members = [legacy];
  }
  return { members, replaceAll: inner?.replace_all === true };
}

function handleEdit(inner: any, sandbox?: SandboxPlan, owner?: string): any {
  const filePath = strParam(inner, "file_path");
  const { members, replaceAll } = normalizeEditMembers(inner);
  if (members.length === 0) {
    throw new Error("edit input is invalid: provide edits[] (oldText/newText) or legacy old_string/new_string");
  }
  if (replaceAll && members.length > 1) {
    throw new Error("replace_all applies to single-edit calls only; batch edits must each match uniquely");
  }
  const cwd = typeof inner?.cwd === "string" ? inner.cwd : "";
  assertWriteAllowed(sandbox, cwd, filePath);
  const sandboxMeta = sandboxInfo(sandbox, "host");
  const { raw, full } = readTextFile(cwd, filePath);
  if (raw.subarray(0, Math.min(raw.length, 64 * 1024)).includes(0)) {
    throw new Error(`${filePath} is a binary file and cannot be edited as text`);
  }
  ensureReadStateBytes(full, filePath, "edit", raw, owner);
  assertNoSymlinkEscape(cwd, full, "edit");
  const text = raw.toString("utf8");
  // 单成员（含 replace_all 语义）走原单条管线：文案与行为逐字节不变；
  // 多成员走批量管线（对同一份原文件独立匹配、整批原子、重叠拒绝）。
  // 宽策略只在 exact 零命中时参与——今天能成功的路径不变
  if (members.length === 1) {
    const { oldText: oldString, newText: newString } = members[0]!;
    const applied = applyEditMatch({ content: text, filePath, oldString, newString, replaceAll });
    if (!applied.ok) throw new Error(applied.error);
    const { updated, count, strategy } = applied;
    guardJson(filePath, updated);
    // 编码一次：落盘与 read-state 登记共用同一份 Buffer
    const bytes = Buffer.from(updated, "utf8");
    try {
      writeFileAtomic(full, bytes);
    } catch (e: any) {
      throw new Error(`failed to write ${filePath}: ${e?.message ?? e}`);
    }
    recordContent(full, bytes, { source: "edit" }, owner);
    return {
      output: `Replaced ${count} occurrence(s) in ${filePath}${editMatchedNote(strategy)}${FILE_STATE_FRESH_SUFFIX}`,
      sandbox: sandboxMeta,
    };
  }
  const applied = applyBatchEdits({ content: text, filePath, edits: members });
  if (!applied.ok) throw new Error(applied.error);
  guardJson(filePath, applied.updated);
  // 编码一次：落盘与 read-state 登记共用同一份 Buffer
  const bytes = Buffer.from(applied.updated, "utf8");
  try {
    writeFileAtomic(full, bytes);
  } catch (e: any) {
    throw new Error(`failed to write ${filePath}: ${e?.message ?? e}`);
  }
  recordContent(full, bytes, { source: "edit" }, owner);
  const note = applied.notes.length > 0 ? ` (${applied.notes.join("; ")})` : "";
  return {
    output: `Successfully replaced ${applied.count} block(s) in ${filePath}${note}${FILE_STATE_FRESH_SUFFIX}`,
    sandbox: sandboxMeta,
  };
}

/* ------------------------------ http ------------------------------ */

function isTextualContentType(ct: string): boolean {
  const c = ct.toLowerCase();
  const prefixes = ["text/", "application/json", "application/xml", "application/javascript", "application/x-www-form-urlencoded"];
  const suffixes = ["+json", "+xml"];
  return prefixes.some((p) => c.startsWith(p)) || suffixes.some((s) => c.includes(s));
}

async function handleHttp(
  inner: any,
  sandbox?: SandboxPlan,
  signal?: AbortSignal,
): Promise<any> {
  assertNetworkAllowed(sandbox);
  const sandboxMeta = sandboxInfo(sandbox, "host");
  const urlS = strParam(inner, "url");
  let url: URL;
  try {
    url = new URL(urlS);
  } catch (e: any) {
    throw new Error(`invalid url: ${e?.message ?? e}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`unsupported url scheme: ${url.protocol.replace(":", "")}`);
  }
  const method = String(inner?.method ?? "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(method)) {
    throw new Error(`unsupported method: ${method}`);
  }
  const headers = new Headers();
  if (inner?.headers && typeof inner.headers === "object") {
    for (const [k, v] of Object.entries(inner.headers)) {
      if (typeof v !== "string") throw new Error(`header ${k}: value must be a string`);
      headers.set(k, v);
    }
  }
  let body: string | undefined;
  if (inner?.body !== undefined && inner?.body !== null) {
    if (typeof inner.body === "string") {
      body = inner.body;
    } else if (typeof inner.body === "object") {
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
      body = JSON.stringify(inner.body);
    } else {
      throw new Error("body must be a string or object");
    }
  }
  const timeoutMs = clampNum(inner?.timeoutMs, DEFAULT_HTTP_TIMEOUT_MS, 1, MAX_HTTP_TIMEOUT_MS);
  const maxBytes = clampNum(inner?.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, 1, MAX_RESPONSE_BYTES_CAP);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onExternalAbort = () => ac.abort();
  const cleanupAbort = () => signal?.removeEventListener("abort", onExternalAbort);
  if (signal) {
    // ACP Stop 要能中断在飞的 WebFetch/WebSearch；正常结束/超时后取消监听，
    // 避免同一轮大量请求在 prompt signal 上累积监听。
    if (signal.aborted) ac.abort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  let resp: Response;
  try {
    resp = await fetch(urlS, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : body, signal: ac.signal, redirect: "follow" });
  } catch (e: any) {
    clearTimeout(timer);
    cleanupAbort();
    const aborted = e?.name === "AbortError";
    throw new Error(aborted ? `request timed out after ${timeoutMs}ms: ${urlS}` : `request failed: ${e?.message ?? e}`);
  }
  clearTimeout(timer);

  // 只读 max+1 探测字节
  const buf: Buffer[] = [];
  let total = 0;
  const reader = resp.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        buf.push(Buffer.from(value));
        total += value.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          break;
        }
      }
    }
  }
  let bodyBuf = Buffer.concat(buf);
  const truncated = bodyBuf.length > maxBytes;
  if (truncated) bodyBuf = bodyBuf.subarray(0, maxBytes);

  const contentType = resp.headers.get("content-type") ?? "application/octet-stream";
  const declared = Number(resp.headers.get("content-length"));
  const responseHeaders: Record<string, string> = {};
  resp.headers.forEach((v, k) => {
    responseHeaders[k] = v;
  });
  const textual = isTextualContentType(contentType);
  cleanupAbort();
  return {
    output: textual ? bodyBuf.toString("utf8") : bodyBuf.toString("base64"),
    status: resp.status,
    statusText: resp.statusText ?? "",
    ok: resp.ok,
    url: resp.url || urlS,
    contentType,
    headers: responseHeaders,
    totalBytes: Number.isFinite(declared) ? declared : bodyBuf.length,
    truncated,
    encoding: textual ? "utf-8" : "base64",
    sandbox: sandboxMeta,
  };
}

function clampNum(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : def;
  return Math.max(min, Math.min(max, n));
}

/* ------------------------------ 总入口 ------------------------------ */

export async function handleTool(
  id: string,
  p: any,
  signal?: AbortSignal,
): Promise<any> {
  const envelopeOwner0 = typeof p?.owner === "string" ? p.owner : "";
  const guard = new CancelGuard(id, envelopeOwner0);
  try {
    const name = strParam(p, "name");
    const sandbox = parseSandboxPlan(p?.sandbox);
    const inner = p?.params && typeof p.params === "object" ? { ...p.params } : {};
    if (inner.cwd === undefined || inner.cwd === null) inner.cwd = p?.cwd ?? null;
    const envelopeOwner = typeof p?.owner === "string" ? p.owner : "";
    const result = await (async () => {
    switch (name) {
      case "bash": {
        const cwd = typeof p?.cwd === "string" ? p.cwd : ".";
        const command = strParam(inner, "command");
        const secrets = takeResolved(p);
        // 线程级登记：之后 read/browser/http/task_output 的输出也要脱敏，
        // 防止模型把密钥写进文件再读回来绕过 bash 输出脱敏。
        rememberThreadSecrets(envelopeOwner, secrets);
        const accel = accelEnv(inner);
        if (inner?.runInBackground === true) {
          return runBashBackground(cwd, command, secrets, accel, envelopeOwner, sandbox);
        }
        const timeoutMs =
          typeof inner?.timeout === "number" && Number.isFinite(inner.timeout)
            ? Math.max(1_000, Math.min(Math.trunc(inner.timeout), MAX_BASH_TIMEOUT_MS))
            : defaultBashYieldMs();
        return runBash(cwd, command, timeoutMs, guard, secrets, accel, envelopeOwner, sandbox);
      }
      case "task_output":
        return handleTaskOutput(inner, envelopeOwner, guard);
      case "task_stop":
        return handleTaskStop(inner, envelopeOwner);
      case "read":
        return handleRead(inner, sandbox, envelopeOwner);
      case "write":
        return handleWrite(inner, sandbox, envelopeOwner);
      case "edit":
        return handleEdit(inner, sandbox, envelopeOwner);
      case "http":
        return handleHttp(inner, sandbox, signal);
      case "screenshot":
        throw new Error("screenshot is not available in ACP/local mode (desktop UI only)");
      default:
        if (name.startsWith("browser_")) {
          throw new Error(
            `browser tool "${name}" is not available in ACP/local mode (desktop UI only)`,
          );
        }
        throw new Error(`unknown host tool: ${name}`);
    }
    })();
    return redactToolResult(result, activeThreadSecrets(envelopeOwner));
  } finally {
    guard.release();
  }
}
