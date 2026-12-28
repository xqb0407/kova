/**
 * Cloudflare 隧道监管（快速隧道 + 自定义固定域名命名隧道）：
 * 二进制解析（kv tunnel.binary → PATH → 常见位置 → appData/bin）→
 * - quick：`cloudflared tunnel --url http://127.0.0.1:<网关端口> --no-autoupdate`，stderr 抓 `.trycloudflare.com`；
 * - named：本地写 0700 目录下的 `config.yml`（0600）与 token 文件（0600），
 *   以 `cloudflared tunnel --config <config> --no-autoupdate run --token-file <tokenFile>` 启动，
 *   token 绝不进 argv（`ps` 不可见），落库只存 `encrypt()` 密文，状态接口只回 `hasToken`。
 *   同时常驻 127.0.0.1 回源中继（固定本地端口转发到当前网关端口），后台托管的隧道
 *   在 Cloudflare 后台把 Service 填成中继地址即可，网关换端口也不会 502。
 * 就绪后转 running，日志尾巴（40 行 × 400 字，token 脱敏）→ 一键下载（sha256 digest 校验）→
 * 停止/退出/网关停时同步收进程组并清理临时 token/config 文件，绝不留孤儿或明文残留。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { appDataDir } from "./paths";
import { decrypt, encrypt, isSecretCipherReady } from "./secret";
import { logInfo, logWarn } from "./logging";
import { killTree } from "./tool-exec";
import {
  DEFAULT_RELAY_PORT,
  buildNamedTunnelConfig,
  normalizeHostname,
  parseTunnelToken,
  redactTunnelLog,
  startLoopbackRelay,
  type LoopbackRelay,
} from "./tunnel-named";

/** 惰性 require store / ipc：避免隧道模块在加载期把 store→data→electron 具名导入与
 *  ipc→BrowserWindow 拖进纯测试环境（与 currentPort 的惰性 require 同策略） */
function kvGet(key: string): string | null {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (require("./store") as typeof import("./store")).kvGet(key);
}
function kvSet(key: string, value: string): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  (require("./store") as typeof import("./store")).kvSet(key, value);
}
function kvDelete(key: string): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  (require("./store") as typeof import("./store")).kvDelete(key);
}
function emitTunnelProgress(phase: string, done: number, total: number, message: string): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  (require("./ipc") as typeof import("./ipc")).emitToWindows("tunnel:download", { phase, done, total, message });
}

/** 测试端口覆盖（仅 bun 单测注入；null = 走真实 remote.ts 网关端口） */
let testGatewayPortOverride: (() => number | null) | null = null;

/** 仅测试用：注入网关端口获取函数，避免 require("./remote") 拉起网关依赖图 */
export function __setGatewayPortResolverForTests(fn: (() => number | null) | null): void {
  testGatewayPortOverride = fn;
}

/** 惰性取网关端口：避免与 remote.ts 形成静态循环依赖（remote 静态引本模块的 stopNow） */
function currentPort(): number | null {
  if (testGatewayPortOverride) return testGatewayPortOverride();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require("./remote") as typeof import("./remote");
  return mod.currentPort();
}

const LOG_CAP = 40;
const LOG_LINE_MAX = 400;
const BINARY_KV_KEY = "tunnel.binary";
/** 用户期望的隧道开关：跨应用重启保留；退出/网关清理只停进程，不改它 */
const ENABLED_KV_KEY = "tunnel.enabled";
/** 隧道模式：quick（默认） | named */
const MODE_KV_KEY = "tunnel.mode";
/** 自定义固定域名（非密钥，明文 kv） */
const NAMED_HOSTNAME_KV_KEY = "tunnel.named.hostname";
/** 命名隧道 Token 密文（encrypt() 输出，绝不存明文） */
const NAMED_TOKEN_ENC_KV_KEY = "tunnel.named.tokenEnc";
/** 本地回源中继绑定的固定端口（持久化，保证后台填的中继地址跨重启不变） */
const NAMED_RELAY_PORT_KV_KEY = "tunnel.named.relayPort";
const QUICK_HOST_SUFFIX = ".trycloudflare.com";
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const PROGRESS_MIN_INTERVAL_MS = 150;

const SOURCE_CUSTOM = "custom";
const SOURCE_PATH = "path";
const SOURCE_COMMON = "common";
const SOURCE_APP_DATA = "app-data";

/* ------------------------------ 状态 ------------------------------ */

const inner: {
  child: ChildProcess | null;
  pid: number | null;
  state: string;
  url: string | null;
  port: number | null;
  error: string | null;
  log: string[];
  generation: number;
  /** 当前运行实例的模式 */
  activeMode: TunnelMode;
  /** 仅进程内存持有，用于日志脱敏；绝不写 kv、绝不进 buildStatus */
  secretToken: string | null;
  /** 命名隧道临时运行目录（含 config.yml 与 token 文件） */
  runDir: string | null;
  /** 本地回源中继实例（named 模式活动期常驻） */
  relay: LoopbackRelay | null;
  relayPort: number | null;
  /** 命名隧道启动阶段云端注册连接连续失败的次数（Token 撤销/删除时 cloudflared 不退出而无限重试） */
  upstreamRegErrors: number;
} = {
  child: null,
  pid: null,
  state: "stopped",
  url: null,
  port: null,
  error: null,
  log: [],
  generation: 0,
  activeMode: "quick",
  secretToken: null,
  runDir: null,
  relay: null,
  relayPort: null,
  upstreamRegErrors: 0,
};

export type TunnelMode = "quick" | "named";

export function getTunnelMode(): TunnelMode {
  return kvGet(MODE_KV_KEY) === "named" ? "named" : "quick";
}

function setTunnelMode(mode: TunnelMode): void {
  if (mode === "named") kvSet(MODE_KV_KEY, "named");
  else kvDelete(MODE_KV_KEY); // 默认即 quick，保持 kv 干净
}

/** 已解密密文的内存缓存（避免 buildStatus 每 3 秒轮询做一次 AES-GCM 解密；
 *  以密文串本身为 key，kv 中密文一旦更换/删除自动失效重读） */
const tokenPlainCache = new Map<string, string>();
/** 上次解密失败的密文串（防重复刷 warn 日志） */
let lastUndecryptableCipher: string | null = null;

/** 读取已保存的命名隧道 token 明文（仅内存瞬时用于启动/判存，不落日志） */
function loadSavedToken(): string | null {
  const stored = kvGet(NAMED_TOKEN_ENC_KV_KEY);
  if (!stored) {
    tokenPlainCache.clear();
    lastUndecryptableCipher = null;
    return null;
  }
  const hit = tokenPlainCache.get(stored);
  if (hit !== undefined) return hit;
  const dec = decrypt(stored);
  if (!dec.ok) {
    if (lastUndecryptableCipher !== stored) {
      lastUndecryptableCipher = stored;
      logWarn(`[tunnel] saved named tunnel token cannot be decrypted: ${dec.error}`);
    }
    return null;
  }
  tokenPlainCache.clear();
  tokenPlainCache.set(stored, dec.value);
  lastUndecryptableCipher = null;
  return dec.value;
}

function hasSavedToken(): boolean {
  const stored = kvGet(NAMED_TOKEN_ENC_KV_KEY);
  if (!stored) return false;
  return tokenPlainCache.has(stored) || loadSavedToken() !== null;
}

function savedHostname(): string {
  const raw = kvGet(NAMED_HOSTNAME_KV_KEY);
  if (!raw) return "";
  try {
    return normalizeHostname(raw);
  } catch {
    return raw;
  }
}

function preferredRelayPort(): number {
  const raw = kvGet(NAMED_RELAY_PORT_KV_KEY);
  const n = raw ? Number(raw) : DEFAULT_RELAY_PORT;
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_RELAY_PORT;
}

function setState(s: string): void {
  inner.state = s;
}

function scrub(line: string): string {
  return redactTunnelLog(line, inner.secretToken);
}

function pushLog(line: string): void {
  const clipped = Array.from(scrub(line ?? "").trim()).slice(0, LOG_LINE_MAX).join("");
  if (!clipped) return;
  inner.log.push(clipped);
  while (inner.log.length > LOG_CAP) inner.log.shift();
}

/** 状态变化主动广播给所有窗口：设置页无需等 3 秒轮询即可看到 running/error/二维码更新 */
function broadcastStatus(): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const st = buildStatus();
    (require("./ipc") as typeof import("./ipc")).emitToWindows("tunnel:status", st);
  } catch {
    /* 无窗口/销毁中：状态查询兜底 */
  }
}

/* ------------------------------ 二进制解析 ------------------------------ */

function binaryFileName(): string {
  return process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
}

function searchInPath(name: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of pathEnv.split(sep).filter(Boolean)) {
    const cand = join(dir, name);
    try {
      if (statSync(cand).isFile()) return cand;
    } catch {
      /* next */
    }
  }
  return null;
}

function commonLocations(): string[] {
  if (process.platform === "win32") {
    return ["C:\\Program Files\\cloudflared\\cloudflared.exe", "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe"];
  }
  return ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared", "/usr/bin/cloudflared"];
}

function appDataBinary(): string {
  return join(appDataDir(), "bin", binaryFileName());
}

interface ResolvedBinary {
  path: string;
  source: string;
  exists: boolean;
}

/** 解析顺序：用户指定（不存在也直接返回）→ PATH → 常见位置 → appData */
function resolveBinary(): ResolvedBinary {
  const custom = kvGet(BINARY_KV_KEY);
  if (custom && custom.trim().length > 0) {
    let exists = false;
    try {
      exists = statSync(custom).isFile();
    } catch {
      exists = false;
    }
    return { path: custom, source: SOURCE_CUSTOM, exists };
  }
  const name = binaryFileName();
  const inPath = searchInPath(name);
  if (inPath) return { path: inPath, source: SOURCE_PATH, exists: true };
  for (const p of commonLocations()) {
    try {
      if (statSync(p).isFile()) return { path: p, source: SOURCE_COMMON, exists: true };
    } catch {
      /* next */
    }
  }
  const appData = appDataBinary();
  let exists = false;
  try {
    exists = statSync(appData).isFile();
  } catch {
    exists = false;
  }
  return { path: appData, source: SOURCE_APP_DATA, exists };
}

/* ------------------------------ 地址解析 ------------------------------ */

/** 从 cloudflared 输出行抓快速隧道地址（逐 token、剥框线、校验主机后缀） */
export function extractTunnelUrl(line: string): string | null {
  for (const tokenRaw of (line ?? "").split(/\s+/)) {
    const t = tokenRaw.replace(/^[|"'<>(),;]+/, "").replace(/[|"'<>(),;]+$/, "");
    const idx = t.indexOf("https://");
    if (idx < 0) continue;
    const rest = t.slice(idx + "https://".length);
    const host = rest.split(/[/?#]/)[0] ?? "";
    if (host.length > QUICK_HOST_SUFFIX.length && host.endsWith(QUICK_HOST_SUFFIX)) {
      return `https://${host}`;
    }
  }
  return null;
}

/* ------------------------------ 进程监管 ------------------------------ */

/** 命名隧道就绪日志：cloudflared 首次成功向边缘注册连接输出 "Registered tunnel connection" */
export function isNamedTunnelReadyLine(line: string): boolean {
  return /Registered tunnel connection|Registered tunnel/i.test(line ?? "");
}

/** 命名隧道云端注册失败日志（Token 被删除/重置后 cloudflared 会每隔 ~2s 重试而不退出） */
export function isNamedTunnelRegErrorLine(line: string): boolean {
  return /Register tunnel error from server side|Failed to get tunnel/i.test(line ?? "");
}

/** 启动阶段连续云端注册失败达到该次数即判为配置/Token 失效（正常网络抖动通常 1–2 次后即有成功连接） */
const NAMED_MAX_REG_ERRORS = 3;

/** 命名隧道启动超时：超 45s 仍未注册上连接，提示用户检查后台 Public Hostname/网络（不杀进程，后台若后续恢复可用） */
const NAMED_START_HINT_MS = 45_000;

function failStartGeneration(generation: number, message: string, killProcess: boolean): void {
  if (inner.generation !== generation) return;
  inner.generation += 1; // 先递增代数：让随后触发的 child 'exit' 与残余日志忽略，不覆盖本条中文原因
  inner.error = scrub(message);
  inner.url = null;
  const pid = inner.pid;
  inner.pid = null;
  inner.child = null;
  if (killProcess && pid !== null) killTree(pid);
  cleanupNamedArtifacts();
  setState("error");
  logWarn(`[tunnel] ${inner.error}`);
  broadcastStatus();
}

function pipeReader(stream: NodeJS.ReadableStream, generation: number): void {
  let buf = "";
  stream.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (inner.generation !== generation) return;
      pushLog(line);
      if (inner.activeMode === "quick") {
        if (inner.url === null) {
          const url = extractTunnelUrl(line);
          if (url && inner.generation === generation) {
            inner.url = url;
            setState("running");
            logInfo(`[tunnel] quick tunnel ready: ${url}`);
            broadcastStatus();
          }
        }
      } else if (inner.activeMode === "named") {
        if (inner.state !== "running" && isNamedTunnelReadyLine(line)) {
          if (inner.generation === generation) {
            inner.upstreamRegErrors = 0;
            setState("running");
            logInfo(`[tunnel] named tunnel ready: ${inner.url ?? ""}`);
            broadcastStatus();
          }
        } else if (inner.state === "starting" && isNamedTunnelRegErrorLine(line)) {
          inner.upstreamRegErrors += 1;
          if (inner.upstreamRegErrors >= NAMED_MAX_REG_ERRORS && inner.generation === generation) {
            failStartGeneration(
              generation,
              "Cloudflare 拒绝了隧道连接（Token 可能已被重置/删除，或隧道在后台已被停用）。请在 Cloudflare Zero Trust → Tunnels 中重新复制 Token 后再次保存。",
              true,
            );
            return;
          }
        }
      }
    }
  });
  stream.on("end", () => {
    if (buf && inner.generation === generation) {
      pushLog(buf);
      broadcastStatus();
    }
  });
}

/** 清理命名隧道临时文件、回源中继与内存中的明文 token（幂等） */
function cleanupNamedArtifacts(): void {
  inner.secretToken = null;
  if (inner.relay) {
    try {
      inner.relay.close();
    } catch {
      /* ignore */
    }
    inner.relay = null;
  }
  if (inner.runDir) {
    try {
      rmSync(inner.runDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    inner.runDir = null;
  }
}

/** 清理上次异常退出（如断电/强杀）残留在 tunnel 目录下的历史运行目录 */
function sweepStaleRunDirs(rootDir: string, exceptDir?: string): void {
  try {
    if (!existsSync(rootDir)) return;
    for (const name of readdirSync(rootDir)) {
      if (!name.startsWith("run-")) continue;
      const full = join(rootDir, name);
      if (exceptDir && full === exceptDir) continue;
      try {
        rmSync(full, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/** 仅停运行中的子进程/中继/临时文件（不清 error/url 状态展示），供内部重启与失败清理用 */
function stopProcessOnly(): void {
  inner.generation += 1;
  const pid = inner.pid;
  inner.pid = null;
  inner.child = null;
  if (pid !== null) killTree(pid);
  cleanupNamedArtifacts();
}

function stopInner(): void {
  stopProcessOnly(); // 代数先走：旧读/监控线程立即失效
  inner.url = null;
  inner.port = null;
  inner.error = null;
  inner.upstreamRegErrors = 0;
  setState("stopped");
}

interface NamedLaunchPlan {
  token: string;
  hostname: string;
  tunnelId: string;
  configYaml: string;
}

/** 启动前完成全部校验与加密解密（先校验再起中继/写临时文件，避免半启动垃圾） */
function prepareNamedLaunch(port: number): NamedLaunchPlan {
  const rawHost = kvGet(NAMED_HOSTNAME_KV_KEY);
  if (!rawHost) throw new Error("请先填写固定域名并保存命名隧道配置");
  const hostname = normalizeHostname(rawHost);
  const token = loadSavedToken();
  if (!token) throw new Error("尚未保存有效的 Tunnel Token（或密钥无法解密），请重新填写并保存");
  const { tunnelId } = parseTunnelToken(token);
  // 本地管理的隧道会直接把本地 config.yml 的 ingress 推给 Cloudflare：指到当前真实网关端口；
  // 后台管理的隧道走后台 Service（推荐填本机回源中继地址），两者都可用。
  const configYaml = buildNamedTunnelConfig({ tunnelId, hostname, servicePort: port });
  return { token, hostname, tunnelId, configYaml };
}

/** 返回本次启动的代数 generation：若期间被 stop / 新一次启动取代则返回 -1，调用方据此不写 enabled 标志与错误状态 */
async function startInner(port: number, explicitMode?: TunnelMode): Promise<number> {
  const mode: TunnelMode = explicitMode ?? getTunnelMode();

  // 先校验二进制与配置：校验不通过时抛错，绝不停掉当前可能正常运行的隧道（尤其「切模式」场景）
  const bin = resolveBinary();
  if (!bin.exists) {
    throw new Error(
      `cloudflared not found at ${bin.path}. Download it in Settings → Remote access, or install it manually (brew install cloudflared / winget install --id Cloudflare.cloudflared).`,
    );
  }
  const namedPlan = mode === "named" ? prepareNamedLaunch(port) : null;

  // 此刻才替换运行实例：清理旧子进程与中继/临时文件，声明本代代数
  stopProcessOnly();
  inner.log = [];
  inner.url = null;
  inner.error = null;
  inner.upstreamRegErrors = 0;
  inner.port = null;
  setTunnelMode(mode);
  inner.activeMode = mode;
  inner.state = "starting";
  const generation = inner.generation;
  broadcastStatus();

  let args: string[];
  if (mode === "named" && namedPlan) {
    const plan = namedPlan;
    // 1. 启动本地回源中继（127.0.0.1 固定端口 → 实时网关端口），供后台托管隧道回源使用
    const relay = await startLoopbackRelay(preferredRelayPort(), () => currentPort());
    // 防竞态关键：await 让出期间用户可能点了停止、网关停止或应用退出（代数已递增）。
    // 代数过期则立刻关掉刚绑定的中继并退出，绝不写 token 文件、绝不 spawn cloudflared。
    if (inner.generation !== generation) {
      try {
        relay.close();
      } catch {
        /* ignore */
      }
      return -1;
    }
    // 2. 写 0700 运行目录、0600 token 文件与 config.yml（argv 只出现路径，绝不出现 token）
    const rootDir = join(appDataDir(), "tunnel");
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(rootDir, 0o700);
    sweepStaleRunDirs(rootDir);
    const runDir = join(rootDir, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(runDir, 0o700);
    const tokenFile = join(runDir, "token");
    const configFile = join(runDir, "config.yml");
    try {
      writeFileSync(tokenFile, `${plan.token}\n`, { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") chmodSync(tokenFile, 0o600);
      writeFileSync(configFile, plan.configYaml, { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") chmodSync(configFile, 0o600);
    } catch (e) {
      rmSync(runDir, { recursive: true, force: true });
      relay.close();
      throw e;
    }
    inner.runDir = runDir;
    inner.relay = relay;
    inner.relayPort = relay.port;
    kvSet(NAMED_RELAY_PORT_KV_KEY, String(relay.port));
    inner.secretToken = plan.token;
    inner.url = `https://${plan.hostname}`;
    args = ["tunnel", "--config", configFile, "--no-autoupdate", "run", "--token-file", tokenFile];
  } else {
    args = ["tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"];
  }

  let child: ChildProcess;
  try {
    child = spawn(bin.path, args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32", // 自成进程组：停止时整树收
      windowsHide: true,
    });
  } catch (e) {
    cleanupNamedArtifacts();
    inner.url = null;
    throw e;
  }
  inner.child = child;
  inner.pid = child.pid ?? null;
  inner.port = port;
  inner.error = null;
  setState("starting");
  // 命名隧道 45s 未就绪：在日志尾部给出可操作提示并广播（不杀进程，网络恢复后仍会自动连上）
  const startHintTimer = setTimeout(() => {
    if (inner.generation !== generation || inner.state !== "starting") return;
    pushLog(`提示：已等待超过 ${Math.round(NAMED_START_HINT_MS / 1000)} 秒仍未连接成功，请确认 Cloudflare 后台 Public Hostname 已添加域名 ${namedPlan?.hostname ?? ""}、Service 填了上方本地回源地址，或当前网络允许访问 Cloudflare。`);
    broadcastStatus();
  }, NAMED_START_HINT_MS);
  startHintTimer.unref?.();
  logInfo(`[tunnel] cloudflared started (mode=${mode}, pid=${child.pid}, port=${port}, bin=${bin.path}, source=${bin.source})`);
  broadcastStatus();

  if (child.stderr) pipeReader(child.stderr, generation);
  if (child.stdout) pipeReader(child.stdout, generation);

  child.on("error", (e) => {
    clearTimeout(startHintTimer);
    if (inner.generation !== generation) return;
    inner.error = scrub(`cloudflared process error: ${e.message}`);
    cleanupNamedArtifacts();
    inner.url = null;
    inner.pid = null;
    inner.child = null;
    setState("error");
    logWarn(`[tunnel] ${inner.error}`);
    broadcastStatus();
  });

  child.on("exit", (code, signal) => {
    clearTimeout(startHintTimer);
    // 读线程可能还在把最后几行写进尾巴：稍等再定错误文案
    setTimeout(() => {
      if (inner.generation !== generation) return; // 主动停止：状态已由 stopInner 处理
      const last = [...inner.log].reverse().find((l) => l.trim().length > 0) ?? "";
      const base =
        code !== null ? `cloudflared exited unexpectedly (exit status: ${code})` : `cloudflared exited unexpectedly (signal: ${signal})`;
      const msg = scrub(last ? `${base}: ${last}` : base);
      inner.error = msg;
      cleanupNamedArtifacts();
      inner.url = null;
      inner.pid = null;
      inner.child = null;
      setState("error");
      logWarn(`[tunnel] ${msg}`);
      broadcastStatus();
    }, 150);
  });
  return generation;
}

function buildStatus(): any {
  const bin = resolveBinary();
  const hostname = savedHostname();
  const tokenReady = hasSavedToken();
  const relayPort = inner.relayPort ?? preferredRelayPort();
  return {
    state: inner.state,
    url: inner.url,
    port: inner.port,
    binaryPath: bin.path,
    binarySource: bin.source,
    binaryExists: bin.exists,
    error: inner.error ? scrub(inner.error) : null,
    logTail: inner.log.map((l) => scrub(l)),
    mode: getTunnelMode(),
    activeMode: inner.activeMode,
    namedHostname: hostname,
    hasToken: tokenReady,
    /** 填到 Cloudflare 后台 Public Hostname → Service 的固定本地回源地址 */
    relayServiceUrl: `http://127.0.0.1:${relayPort}`,
    /** 命名隧道固定公网地址（配置好域名即展示，方便复制） */
    namedUrl: hostname ? `https://${hostname}` : null,
  };
}

/* ------------------------------ 一键下载 ------------------------------ */

function fmtMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function emitProgress(phase: string, done: number, total: number, message: string): void {
  emitTunnelProgress(phase, done, total, message);
}

function platformAsset(): { asset: string; needsExtract: boolean } {
  if (process.platform === "darwin") {
    return process.arch === "arm64"
      ? { asset: "cloudflared-darwin-arm64.tgz", needsExtract: true }
      : { asset: "cloudflared-darwin-amd64.tgz", needsExtract: true };
  }
  if (process.platform === "win32") {
    return { asset: "cloudflared-windows-amd64.exe", needsExtract: false };
  }
  throw new Error("automatic download is only supported on macOS and Windows; install cloudflared manually on this platform");
}

async function downloadAndInstallInner(): Promise<void> {
  const { asset, needsExtract } = platformAsset();
  emitProgress("resolve", 0, 0, "正在获取下载地址");
  const api = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
  const relResp = await fetch(api, {
    redirect: "follow",
    headers: { "user-agent": "kova-desktop-cloudflared-installer", accept: "application/vnd.github+json" },
  });
  if (!relResp.ok) throw new Error(`GitHub API error: ${relResp.status}`);
  const rel: any = await relResp.json();
  const entry = (rel?.assets ?? []).find((a: any) => a?.name === asset);
  if (!entry) throw new Error(`release asset ${asset} not found`);
  const url = typeof entry.browser_download_url === "string" ? entry.browser_download_url : "";
  if (!url) throw new Error("asset has no download url");
  const digest = typeof entry.digest === "string" ? entry.digest : "";
  const expected = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : "";
  if (!expected) {
    throw new Error(
      "GitHub did not provide a sha256 digest for this asset; refusing an unverified download — install cloudflared manually instead",
    );
  }

  // 流式下载 + 节流进度
  const resp = await fetch(url, { redirect: "follow", headers: { "user-agent": "kova-desktop-cloudflared-installer" } });
  if (!resp.ok) throw new Error(`download failed: ${resp.status}`);
  const total = Number(resp.headers.get("content-length") ?? 0);
  const reader = resp.body?.getReader();
  if (!reader) throw new Error("download failed: no body");
  const chunks: Buffer[] = [];
  let received = 0;
  let lastEmit = 0;
  emitProgress("download", 0, total, "开始下载 cloudflared");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(Buffer.from(value));
      received += value.length;
      if (received > MAX_DOWNLOAD_BYTES) throw new Error(`download too large (> ${MAX_DOWNLOAD_BYTES} bytes)`);
      if (Date.now() - lastEmit >= PROGRESS_MIN_INTERVAL_MS) {
        const totalLabel = total > 0 ? fmtMb(total) : "?";
        emitProgress("download", received, total, `${fmtMb(received)} / ${totalLabel}`);
        lastEmit = Date.now();
      }
    }
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length === 0) throw new Error("download returned no data");
  emitProgress("download", bytes.length, Math.max(total, bytes.length), fmtMb(bytes.length));

  emitProgress("verify", 0, 0, "正在校验文件");
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `cloudflared download failed checksum verification (expected ${expected}, got ${got}); nothing was installed`,
    );
  }

  emitProgress("install", 0, 0, "正在安装 cloudflared");
  const dir = join(appDataDir(), "bin");
  mkdirSync(dir, { recursive: true });
  const target = join(dir, binaryFileName());
  const tmp = join(dir, `${binaryFileName()}.download`);

  try {
    if (needsExtract) {
      // 发布包是 .tgz：落盘后解出其中的 cloudflared（系统 tar，与 Rust 版解包语义一致）
      const tgz = join(dir, `${binaryFileName()}.download.tgz`);
      writeFileSync(tgz, bytes);
      const ex = spawnSync("tar", ["-xzf", tgz, "-C", dir], { windowsHide: true });
      rmSync(tgz, { force: true });
      if (ex.status !== 0) {
        throw new Error(`failed to read release archive: ${ex.stderr?.toString().trim() || `tar exit ${ex.status}`}`);
      }
      const extracted = join(dir, "cloudflared");
      if (!existsSync(extracted)) {
        throw new Error("cloudflared binary not found inside the release archive");
      }
      renameSync(extracted, tmp);
    } else {
      writeFileSync(tmp, bytes);
    }
    if (process.platform !== "win32") chmodSync(tmp, 0o755);
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }

  // 冒烟：能跑起来才算装好（下载产物损坏/Gatekeeper 拦截都在这里暴露）
  const probe = spawnSync(target, ["--version"], { encoding: "utf8", windowsHide: true });
  if (probe.status === 0) {
    logInfo(`[tunnel] cloudflared installed: ${target} (${(probe.stdout ?? "").trim()})`);
    return;
  }
  if (probe.error) {
    throw new Error(`downloaded cloudflared failed to run (${probe.error.message}); kept at ${target} for inspection`);
  }
  throw new Error(`downloaded cloudflared exited with ${probe.status} on --version; kept at ${target} for inspection`);
}

async function downloadAndInstall(): Promise<void> {
  try {
    await downloadAndInstallInner();
    emitProgress("done", 0, 0, "下载完成");
  } catch (e: any) {
    emitProgress("error", 0, 0, String(e?.message ?? e));
    throw e;
  }
}

/* ------------------------------ 开关持久化 ------------------------------ */

export function isAutoStartEnabled(): boolean {
  return kvGet(ENABLED_KV_KEY) === "true";
}

export function setAutoStartEnabled(enabled: boolean): void {
  if (enabled) kvSet(ENABLED_KV_KEY, "true");
  else kvDelete(ENABLED_KV_KEY);
}

/** 网关启动/重启后按持久化开关恢复隧道；失败落到 error 状态，不打断网关 */
export async function restoreIfEnabled(port: number): Promise<void> {
  if (!isAutoStartEnabled()) return;
  const mode = getTunnelMode();
  // 已在目标模式+目标端口上活动：无需重拉；端口变了（网关重启换端口）则重启隧道对齐
  if (
    (inner.state === "running" || inner.state === "starting") &&
    inner.activeMode === mode &&
    inner.port === port
  ) {
    return;
  }
  const genBefore = inner.generation;
  try {
    const gen = await startInner(port, mode);
    if (gen !== -1) logInfo(`[tunnel] auto-started from saved setting (mode=${mode}, port=${port})`);
  } catch (e: any) {
    // 若期间已发生其它启停（代数变化），不覆盖新状态
    if (inner.generation !== genBefore) return;
    inner.error = scrub(String(e?.message ?? e));
    inner.url = null;
    setState("error");
    logWarn(`[tunnel] auto-start failed: ${inner.error}`);
  }
}

/** 模式切换：记录模式偏好。仅当目标模式可直接启动（named 已配齐域名与 Token）且与当前活动模式不同、
 *  隧道正处于活动态时，才按新模式重启；named 尚未配齐时保留当前运行实例，由「保存并应用」再拉起。 */
async function applyModeChange(nextMode: TunnelMode, setActive?: boolean): Promise<void> {
  if (setActive != null) setTunnelMode(nextMode);
  const mode = getTunnelMode();
  const active = inner.state === "running" || inner.state === "starting";
  if (!active || inner.activeMode === mode) return;
  if (mode === "named") {
    const hasCfg = Boolean((kvGet(NAMED_HOSTNAME_KV_KEY) ?? "").trim()) && hasSavedToken();
    if (!hasCfg) return; // 等用户在表单里保存并应用
    prepareNamedLaunch(inner.port ?? currentPort() ?? DEFAULT_GATEWAY_FALLBACK_PORT);
  }
  const port = currentPort() ?? inner.port;
  if (port !== null) await startInner(port, mode);
}

const DEFAULT_GATEWAY_FALLBACK_PORT = 8787;

/* ------------------------------ 命令注册 ------------------------------ */

export function setupTunnelCommands(register: (name: string, fn: (args: any) => any) => void): void {
  register("pi_tunnel_status", async () => buildStatus());
  register("pi_tunnel_start", async (a) => {
    const port = currentPort();
    if (port === null) {
      inner.error = "远程网关未启动：请先开启上方「远程网关」，隧道才有回源目标";
      setState("error");
      throw new Error("remote gateway is not running; start the gateway first");
    }
    const requested = a?.mode === "named" || a?.mode === "quick" ? (a.mode as TunnelMode) : undefined;
    const genBefore = inner.generation;
    try {
      const gen = await startInner(port, requested);
      // 本次启动若被中途的 stop / 新启动取代（代数变化），绝不回写 enabled=true 或覆盖 error
      if (gen === -1) return buildStatus();
    } catch (e: any) {
      // inner.generation !== genBefore 说明 startInner 已接管停掉了旧实例 → 落 error 状态；
      // 若代数没变，说明失败发生在前置校验阶段，原隧道进程仍在正常运行 → 不改运行态，直接抛给前端就地提示
      if (inner.generation !== genBefore) {
        inner.error = scrub(String(e?.message ?? e));
        inner.url = null;
        setState("error");
        broadcastStatus();
      }
      throw e;
    }
    setAutoStartEnabled(true);
    return buildStatus();
  });
  register("pi_tunnel_stop", async () => {
    stopInner();
    setAutoStartEnabled(false);
    logInfo("[tunnel] stopped");
    broadcastStatus();
    return buildStatus();
  });
  register("pi_tunnel_save_named_config", async (a) => {
    const hostnameRaw = typeof a?.hostname === "string" ? a.hostname.trim() : undefined;
    const tokenRaw = typeof a?.token === "string" ? a.token.trim() : undefined;

    // 先校验全部输入（含已有 token 组合后的整体可启动性），全部通过后再一次性落盘，避免半保存状态
    const nextHostname = hostnameRaw !== undefined ? (hostnameRaw ? normalizeHostname(hostnameRaw) : "") : savedHostname();
    const nextTokenPlain = tokenRaw && tokenRaw.length > 0 ? tokenRaw : (loadSavedToken() ?? "");
    if (tokenRaw) parseTunnelToken(tokenRaw); // 抛错即无效 token，不写库
    if (!nextHostname) throw new Error("请先填写固定域名");
    normalizeHostname(nextHostname);
    if (!nextTokenPlain) throw new Error("尚未保存 Tunnel Token，请先粘贴 Token 再保存");
    parseTunnelToken(nextTokenPlain);
    if (!isSecretCipherReady()) throw new Error("密钥存储尚未初始化，请稍后重试");
    const nextTokenToSave = tokenRaw ? encrypt(tokenRaw) : null;
    const shouldStart = a?.setActive !== false;

    if (nextHostname) kvSet(NAMED_HOSTNAME_KV_KEY, nextHostname);
    else kvDelete(NAMED_HOSTNAME_KV_KEY);
    if (nextTokenToSave) kvSet(NAMED_TOKEN_ENC_KV_KEY, nextTokenToSave);

    // 保存命名配置即切到 named 模式；setActive !== false（默认）时，只要网关在线就直接启动/重启隧道
    setTunnelMode("named");
    if (shouldStart) {
      const port = currentPort();
      if (port !== null) {
        const genBefore = inner.generation;
        try {
          const gen = await startInner(port, "named");
          if (gen !== -1) setAutoStartEnabled(true);
        } catch (e: any) {
          if (inner.generation !== genBefore) {
            // startInner 已替换掉旧进程但随后失败（写临时文件/spawn 失败）→ 落 error 态；
            // 前置校验失败代数未变 → 原进程仍在跑，保持原运行态不覆盖
            inner.error = scrub(String(e?.message ?? e));
            setState("error");
            broadcastStatus();
          }
          // 配置已合法保存，把真实状态连同错误原因返回设置页展示
          return buildStatus();
        }
      }
    }
    logInfo(`[tunnel] named config saved (hostname=${nextHostname || "-"}, tokenUpdated=${Boolean(nextTokenToSave)})`);
    return buildStatus();
  });
  register("pi_tunnel_clear_token", async () => {
    // 若命名隧道正在运行（或处于错误态占用启动偏好），先停掉并关闭自动恢复，避免重启后因无 Token 反复报错
    if (inner.activeMode === "named" && inner.state !== "stopped") {
      stopInner();
      setAutoStartEnabled(false);
    }
    kvDelete(NAMED_TOKEN_ENC_KV_KEY);
    tokenPlainCache.clear();
    logInfo("[tunnel] named tunnel token cleared");
    broadcastStatus();
    return buildStatus();
  });
  register("pi_tunnel_set_mode", async (a) => {
    const mode = a?.mode === "named" ? "named" : "quick";
    await applyModeChange(mode, true);
    return buildStatus();
  });
  register("pi_tunnel_set_binary", async (a) => {
    const p = typeof a?.path === "string" ? a.path.trim() : "";
    if (p.length > 0) {
      let isFile = false;
      try {
        isFile = statSync(p).isFile();
      } catch {
        isFile = false;
      }
      if (!isFile) throw new Error(`${p} is not a file`);
      kvSet(BINARY_KV_KEY, p);
    } else {
      kvDelete(BINARY_KV_KEY);
    }
    return buildStatus();
  });
  register("pi_tunnel_download", async () => {
    await downloadAndInstall();
    return buildStatus();
  });
}

/** 同步停止（网关停止/重启、应用退出时调用；幂等，未运行无害） */
export function stopNow(): void {
  try {
    const hadActive = inner.state !== "stopped" || inner.pid !== null;
    stopInner();
    if (hadActive) broadcastStatus();
  } catch {
    /* ignore */
  }
}
