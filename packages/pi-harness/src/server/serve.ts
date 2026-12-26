/**
 * `--serve`：把同一份 harness 以常驻网络服务形态运行（无 Electron）。
 *
 * 数据层沿用 `--standalone` 的独立 dataDir（本地 SQLite + local-host + 无桌面 UI 工具），
 * 网络层由 `gateway.ts` 把 NDJSON 帧通过 WebSocket 暴露出去；客户端（TUI、SDK、
 * 现有远程网页）在 stdio/WS 两种 transport 下说同一套协议。
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { logErr } from "../log";
import { handleLine } from "../protocol/protocol";
import { setFrameSink } from "../protocol/stream";
import { startAgentGateway, type AgentGateway } from "./gateway";

export const DEFAULT_SERVE_HOST = "127.0.0.1";
export const DEFAULT_SERVE_PORT = 8787;

export type ServeCliOptions = {
  host: string;
  port: number;
  token: string;
  tokenFromFile: boolean;
  tokenFile: string;
  webDir: string | null;
  publicUrl: string | null;
  allowAdmin: boolean;
};

export type ServeHandle = {
  gateway: AgentGateway;
  info: {
    event: "listening";
    host: string;
    port: number;
    pid: number;
    httpUrl: string;
    wsUrl: string;
    pairUrl: string;
    dataDir: string;
    webDir: string | null;
    allowAdmin: boolean;
    tokenFile: string | null;
  };
  close(): Promise<void>;
};

export function isServeMode(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return argv.includes("--serve") || env.KOVA_SERVE === "1" || env.KOVA_SERVE === "true";
}

function readOption(argv: readonly string[], name: string): string | undefined {
  const eq = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === name) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${name} requires a value`);
      }
      return next;
    }
    if (arg.startsWith(eq)) {
      return arg.slice(eq.length);
    }
  }
  return undefined;
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_SERVE_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid --port: ${raw}（需为 0..65535 的整数）`);
  }
  return port;
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* Windows chmod 语义有限 */
  }
}

function writePrivateFile(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows chmod 语义有限 */
  }
}

function tokenFilePath(dataDir: string): string {
  return join(dataDir, "server", "token");
}

const MIN_EXPLICIT_TOKEN_LENGTH = 16;

function loadOrCreateToken(dataDir: string, explicit: string | undefined): {
  token: string;
  file: string;
  fromFile: boolean;
} {
  const file = tokenFilePath(dataDir);
  const explicitTrimmed = explicit?.trim();
  if (explicitTrimmed && explicitTrimmed.length > 0) {
    if (explicitTrimmed.length < MIN_EXPLICIT_TOKEN_LENGTH) {
      throw new Error(
        `explicit server token is too short (need at least ${MIN_EXPLICIT_TOKEN_LENGTH} characters)`,
      );
    }
    return { token: explicitTrimmed, file, fromFile: false };
  }
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing.length > 0) {
      try {
        chmodSync(file, 0o600);
      } catch {
        /* Windows chmod 语义有限 */
      }
      return { token: existing, file, fromFile: true };
    }
  } catch {
    /* 首次启动 */
  }
  ensurePrivateDir(dirname(file));
  const token = randomBytes(32).toString("hex");
  writePrivateFile(file, `${token}\n`);
  return { token, file, fromFile: true };
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 同一 dataDir 只允许一个服务进程，避免 SQLite 并发写坏。 */
function acquireDataDirLock(dataDir: string): () => void {
  const file = join(dataDir, "server.lock");
  const tryCreate = (): (() => void) => {
    const fd = openSync(file, "wx", 0o600);
    try {
      writeSync(
        fd,
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n",
      );
    } finally {
      closeSync(fd);
    }
    return () => {
      try {
        unlinkSync(file);
      } catch {
        /* 已删除 */
      }
    };
  };
  try {
    return tryCreate();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    let stale = false;
    let existingPid: number | null = null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown };
      if (typeof parsed.pid === "number") existingPid = parsed.pid;
    } catch {
      stale = true;
    }
    if (existingPid !== null && existingPid !== process.pid && pidAlive(existingPid)) {
      throw new Error(
        `another kova server is already running on this data dir (pid ${existingPid}, lock: ${file})`,
      );
    }
    if (!stale && existingPid === null) stale = true;
    if (stale || (existingPid !== null && !pidAlive(existingPid))) {
      try {
        unlinkSync(file);
      } catch {
        /* 竞争失败则让下面的 open 报错 */
      }
      // 清理上一个（已死）实例留下的 server.json，避免外部工具读到过期端口/配对码
      try {
        unlinkSync(join(dataDir, "server.json"));
      } catch {
        /* 不存在或已被清理 */
      }
      return tryCreate();
    }
    throw new Error(`data dir lock is held: ${file}`);
  }
}

function isLanIp(ip: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127 || (a === 169 && b === 254)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function lanIps(): string[] {
  const out: string[] = [];
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const i of list ?? []) {
        if (i.family === "IPv4" && !i.internal && isLanIp(i.address) && !out.includes(i.address)) {
          out.push(i.address);
        }
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

function defaultWebDirCandidates(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const cwd = process.cwd();
  const exeDir = dirname(process.execPath);
  return [
    join(cwd, "renderer-out"),
    join(cwd, "apps/electron/renderer-out"),
    join(cwd, "apps/desktop/out"),
    resolve(here, "../../../../apps/electron/renderer-out"),
    resolve(here, "../../../../apps/desktop/out"),
    join(exeDir, "renderer-out"),
    join(exeDir, "web"),
    join(exeDir, "..", "renderer-out"),
  ];
}

function resolveWebDir(explicit: string | undefined, env: NodeJS.ProcessEnv): string | null {
  // 空白值按未设置处理：否则 KOVA_WEB_DIR="   " 会挡住 KOVA_SERVER_WEB_DIR 与默认探测。
  const raw =
    explicit?.trim() || env.KOVA_WEB_DIR?.trim() || env.KOVA_SERVER_WEB_DIR?.trim() || undefined;
  if (raw) {
    const dir = resolve(raw);
    let ok = false;
    try {
      ok = statSync(dir).isDirectory();
    } catch {
      ok = false;
    }
    if (!ok) throw new Error(`--web-dir is not a directory: ${dir}`);
    return dir;
  }
  for (const candidate of defaultWebDirCandidates()) {
    try {
      if (statSync(candidate).isDirectory()) return resolve(candidate);
    } catch {
      /* 下一个候选 */
    }
  }
  return null;
}

function httpHostForUrl(host: string): string {
  if (host === "0.0.0.0" || host === "::" || host === "[::]") return "127.0.0.1";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

function publicUrls(publicUrl: string): { httpUrl: string; wsUrl: string } {
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    throw new Error(`invalid --public-url: ${publicUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("--public-url must start with http:// or https://");
  }
  const basePath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  const httpUrl = `${url.origin}${basePath}`;
  const wsUrl = `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}${basePath}/ws`;
  return { httpUrl, wsUrl };
}

export function encodePairPayload(payload: { v: 1; host: string; code: string }): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function resolveServeOptions(argv: readonly string[], env: NodeJS.ProcessEnv, dataDir: string): ServeCliOptions {
  const host = (readOption(argv, "--host") ?? env.KOVA_SERVER_HOST ?? DEFAULT_SERVE_HOST).trim() || DEFAULT_SERVE_HOST;
  const port = parsePort(readOption(argv, "--port") ?? env.KOVA_SERVER_PORT);
  const explicitToken = readOption(argv, "--token") ?? env.KOVA_SERVER_TOKEN;
  const token = loadOrCreateToken(dataDir, explicitToken);
  const webDir = resolveWebDir(readOption(argv, "--web-dir"), env);
  const publicUrlRaw = (readOption(argv, "--public-url") ?? env.KOVA_SERVER_PUBLIC_URL)?.trim();
  const allowAdmin =
    hasFlag(argv, "--allow-admin") ||
    env.KOVA_SERVER_ALLOW_ADMIN === "1" ||
    env.KOVA_SERVER_ALLOW_ADMIN === "true";
  return {
    host,
    port,
    token: token.token,
    tokenFromFile: token.fromFile,
    tokenFile: token.file,
    webDir,
    publicUrl: publicUrlRaw ? publicUrlRaw : null,
    allowAdmin,
  };
}

export async function startServeMode(args: {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  dataDir: string;
}): Promise<ServeHandle> {
  const { argv, env, dataDir } = args;
  ensurePrivateDir(dataDir);
  // 先拿单实例锁再解析/生成 token：否则两个同时首启的进程可能各自生成 token，
  // 竞争锁失败的进程会把获胜进程的 token 文件覆盖成自己的，导致客户端读到失效 token。
  const releaseLock = acquireDataDirLock(dataDir);

  let gateway: AgentGateway | null = null;
  let handle: ServeHandle | null = null;
  try {
    const options = resolveServeOptions(argv, env, dataDir);
    // 启动前先把 frame sink 指到网关；listen 完成前的极少数帧无连接可收，直接丢弃。
    setFrameSink((frame) => {
      gateway?.handleAgentFrame(frame);
    });
    gateway = await startAgentGateway({
      host: options.host,
      port: options.port,
      token: options.token,
      webDir: options.webDir,
      allowAdmin: options.allowAdmin,
      policy: "allowlist",
      onClientLine: (line) => {
        // shutdown 命令一到达就进入关停态：拒绝新升级与后续客户端命令，但在飞轮次的
        // 结算帧仍可经 handleAgentFrame 回送。
        try {
          const frame = JSON.parse(line) as { type?: unknown };
          if (frame?.type === "shutdown") gateway?.beginShutdown();
        } catch {
          /* 非法 JSON 由 handleLine 自己处理 */
        }
        handleLine(line);
      },
      log: (message) => logErr(message),
    });

    const actualPort = gateway.port;
    const pairCode = gateway.pairCode;
    let httpUrl: string;
    let wsUrl: string;
    if (options.publicUrl) {
      ({ httpUrl, wsUrl } = publicUrls(options.publicUrl));
    } else {
      const hostForUrl = httpHostForUrl(options.host);
      httpUrl = `http://${hostForUrl}:${actualPort}`;
      wsUrl = `ws://${hostForUrl}:${actualPort}/ws`;
    }
    const pairUrl = `${httpUrl}/#h=${encodePairPayload({ v: 1, host: wsUrl, code: pairCode })}`;
    const info: ServeHandle["info"] = {
      event: "listening",
      host: options.host,
      port: actualPort,
      pid: process.pid,
      httpUrl,
      wsUrl,
      pairUrl,
      dataDir,
      webDir: options.webDir,
      allowAdmin: options.allowAdmin,
      tokenFile: options.tokenFromFile ? options.tokenFile : null,
    };

    const serverInfoPath = join(dataDir, "server.json");
    writePrivateFile(
      serverInfoPath,
      JSON.stringify(
        {
          pid: process.pid,
          host: options.host,
          port: actualPort,
          httpUrl,
          wsUrl,
          pairUrl,
          dataDir,
          webDir: options.webDir,
          startedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
    );

    // 机器可读就绪行（一行 JSON）+ 人类可读提示，全部走 stderr（stdout 不承载 serve 输出）。
    process.stderr.write(`${JSON.stringify(info)}\n`);
    logErr(
      `[serve] Kova agent server listening on ${httpUrl} (ws ${wsUrl}, data ${dataDir})`,
    );
    logErr(`[serve] web UI: ${options.webDir ?? "not built (API-only)"}; admin commands: ${options.allowAdmin ? "on" : "off"}`);
    logErr(`[serve] open pair link: ${pairUrl}`);
    if (actualPort !== 0 && options.host === "0.0.0.0") {
      for (const ip of lanIps()) {
        const lanHttp = `http://${ip}:${actualPort}`;
        const lanWs = `ws://${ip}:${actualPort}/ws`;
        const lanPair = `${lanHttp}/#h=${encodePairPayload({ v: 1, host: lanWs, code: pairCode })}`;
        logErr(`[serve] lan pair link: ${lanPair}`);
      }
    }
    if (options.tokenFromFile) {
      logErr(`[serve] token file: ${options.tokenFile}`);
    } else {
      logErr("[serve] token supplied by flag/env (not persisted)");
    }

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      try {
        await gateway?.close();
      } finally {
        setFrameSink(null);
        try {
          unlinkSync(serverInfoPath);
        } catch {
          /* 已删除 */
        }
        releaseLock();
      }
    };

    handle = { gateway, info, close };
    return handle;
  } catch (err) {
    if (gateway) {
      await gateway.close().catch(() => undefined);
    }
    setFrameSink(null);
    releaseLock();
    throw err;
  }
}
