/**
 * 远程访问网关（Electron 宿主侧适配器）。
 *
 * 协议核心（pair/auth、id 重写与还原、prompt 幂等、广播白名单、拒绝清单、
 * 静态页、WS 生命周期）统一在 workspace 包 `pi-gateway`，与 standalone
 * `--serve`（packages/pi-harness/src/server）共用同一实现。
 * 本文件只保留 Electron 专属部分：
 * - 网关开关/绑定模式（kv `remote.enabled` / `remote.bind.lan`）、启动自动恢复、
 *   status 的局域网地址列表；
 * - token 走 kv 加密存储（loadOrCreateToken / revoke）；
 * - cloudflared 隧道联动（tunnel.ts）与退出清理；
 * - 与 sidecar 的写入口：转发给 pi-agent.writeRawLine，stdout 回程交给 gateway.handleAgentFrame。
 */
import { networkInterfaces } from "node:os";
import { randomUUID } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { startAgentGateway, type AgentGateway } from "pi-gateway";
import {
  REMOTE_PORT_KEY,
  REMOTE_PORT_MODE_KEY,
  formatGatewayBindError,
  needsGatewayRestart,
  normalizeStoredPortConfig,
  parseExplicitListenPort,
  parseRemotePortInput,
  parseRemotePortModeInput,
  resolveListenPort,
  type RemotePortConfig,
} from "./remote-port";
import { kvGet, kvSet, kvDelete } from "./store";
import { logError, logInfo, logWarn } from "./logging";
import { emitToWindows } from "./ipc";
import { decrypt, encrypt } from "./secret";
import * as pi from "./pi-agent";
import * as tunnel from "./tunnel";
import { rendererOutDir } from "./out-dir";

const TOKEN_KEY = "remote.token";
const BIND_LAN_KEY = "remote.bind.lan";
/** 用户期望的网关开关：跨应用重启保留；退出清理只停服务，不改它 */
const ENABLED_KEY = "remote.enabled";

function hintPage(): string {
  return (
    `<!doctype html><meta charset="utf-8"><title>Kova 远程访问</title>` +
    `<body style="font-family:system-ui;padding:2rem"><h2>网页界面尚未构建</h2>` +
    `<p>先执行 <code>bun run build:renderer</code> 生成静态产物（apps/desktop/out），` +
    `electron 版会把 <code>apps/electron/renderer-out</code> 作为远程网页 serve。</p></body>`
  );
}

function loadOrCreateToken(): string {
  const stored = kvGet(TOKEN_KEY);
  if (stored && stored.length > 0) {
    const dec = decrypt(stored);
    if (dec.ok) return dec.value;
    logWarn(`[remote] stored token undecryptable, rotating: ${dec.error}`);
  }
  const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  kvSet(TOKEN_KEY, encrypt(token));
  return token;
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

const inner: { gateway: AgentGateway | null; lan: boolean } = { gateway: null, lan: false };

function readPortConfig(): RemotePortConfig {
  return normalizeStoredPortConfig({
    mode: kvGet(REMOTE_PORT_MODE_KEY),
    port: kvGet(REMOTE_PORT_KEY),
  });
}

function writePortConfig(config: RemotePortConfig): void {
  if (config.mode === "random") kvSet(REMOTE_PORT_MODE_KEY, "random");
  else kvDelete(REMOTE_PORT_MODE_KEY); // 缺省即 fixed，保持 kv 干净
  kvSet(REMOTE_PORT_KEY, String(config.port));
}

/** 显式端口参数：数值/数字字符串作为单次监听覆盖（0 = 本次随机）；null/undefined = 用保存的配置 */
function resolveExplicitPort(raw: unknown): number | null {
  return parseExplicitListenPort(raw);
}

/** 串行化网关生命周期操作（启停/切换绑定/端口配置），避免快速重复触发并发重启 */
let gatewayQueue: Promise<void> = Promise.resolve();
function withGatewayLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = gatewayQueue.then(() => fn());
  gatewayQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 预检固定端口是否可绑定（应用新配置前先做，避免把正在运行的网关停掉才发现被占用） */
function assertPortAvailable(port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" || err.code === "EACCES") {
        reject(new Error(formatGatewayBindError(err.message, port)));
      } else {
        reject(err);
      }
    });
    server.once("listening", () => {
      server.close(() => resolve());
    });
    server.listen(port, host);
  });
}

/** 网关运行态变化广播（侧边栏远程图标高亮等实时消费方） */
function emitRunningStatus(): void {
  try {
    emitToWindows("remote:status", { running: inner.gateway !== null });
  } catch {
    /* 无窗口/窗口销毁中等：状态查询仍可用 */
  }
}

function status(): Record<string, unknown> {
  const gateway = inner.gateway;
  const info = gateway?.info();
  const p = info?.port ?? null;
  const lan = inner.lan;
  const ips = p === null ? [] : lan ? lanIps() : ["127.0.0.1"];
  const portConfig = readPortConfig();
  return {
    running: gateway !== null,
    port: p,
    portMode: portConfig.mode,
    fixedPort: portConfig.port,
    code: info?.pairCode ?? null,
    connections: info?.connections ?? 0,
    lan,
    lanAddresses: ips.map((ip) => `ws://${ip}:${p}/ws`),
    httpAddresses: ips.map((ip) => `http://${ip}:${p}`),
  };
}

/** 面向渲染层的状态：未运行时 lan 也回显持久化偏好（下次 start 生效的就是它） */
function rendererStatus(): Record<string, unknown> {
  const st = status();
  if (!st.running) {
    st.lan = kvGet(BIND_LAN_KEY) !== "false";
  }
  return st;
}

/** pi-agent stdout 的无 id 通知：统一由 tryRoute 内的 handleAgentFrame 广播。 */
export function broadcastNotification(_parsed: unknown): void {
  /* handled in tryRoute -> gateway.handleAgentFrame */
}

/** pi-agent stdout 循环调用：命中远程路由/白名单通知则消费；返回 true 表示已路由回远程请求。 */
export function tryRoute(parsed: unknown): boolean {
  return inner.gateway?.handleAgentFrame(parsed) ?? false;
}

/** 远程网关是否在跑：跑着就需要完整解析后的帧（远程端要靠它转发事件流） */
export function isGatewayActive(): boolean {
  return inner.gateway != null;
}

export function notifyTerminated(): void {
  inner.gateway?.notifyTerminated();
}

/* ------------------------------ 启动/停止 ------------------------------ */

async function startGateway(args: { port?: number | null; lan?: boolean | null }): Promise<unknown> {
  if (args?.lan != null) kvSet(BIND_LAN_KEY, args.lan ? "true" : "false");
  const lan = args?.lan != null ? Boolean(args.lan) : kvGet(BIND_LAN_KEY) === "true";
  const explicitPort = resolveExplicitPort(args?.port);
  if (inner.gateway) {
    if (inner.lan === lan) {
      kvSet(ENABLED_KEY, "true");
      return rendererStatus();
    }
    tunnel.stopNow(); // 重启可能换端口：隧道先收掉，避免 502 幽灵地址
    await stopGateway();
  }
  // 显式端口只覆盖本次启动（e2e 脚本）；缺省走保存的端口配置（random → 0 由系统分配）
  const port = explicitPort ?? resolveListenPort(readPortConfig());
  const host = lan ? "0.0.0.0" : "127.0.0.1";

  let gateway: AgentGateway;
  try {
    gateway = await startAgentGateway({
      host,
      port,
      policy: "denylist",
      token: () => loadOrCreateToken(),
      webDir: rendererOutDir(),
      hintHtml: hintPage(),
      onClientLine: (line) => pi.writeRawLine(line),
      log: (message) => logWarn(message),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(formatGatewayBindError(message, port));
  }
  inner.gateway = gateway;
  inner.lan = lan;
  kvSet(ENABLED_KEY, "true");
  logInfo(`[remote] gateway started on ${host}:${gateway.port} (lan=${lan})`);
  emitRunningStatus();
  // 切换绑定模式等重启场景：若隧道仍处于“开启”偏好，换到新端口重新拉起
  void tunnel.restoreIfEnabled(gateway.port);
  return rendererStatus();
}

/**
 * 保存端口配置并按需应用：
 * - 网关未运行：只写 kv，不改变开关偏好；
 * - 运行中且生效配置变化：预检新端口 → 停隧道/网关 → 按新配置启动（配对码重置），失败回滚旧配置并尽力恢复旧网关。
 */
async function applyPortConfig(args: { mode?: unknown; port?: unknown }): Promise<unknown> {
  const mode = parseRemotePortModeInput(args?.mode);
  const prev = readPortConfig();
  const port =
    args?.port === undefined || args?.port === null
      ? prev.port
      : parseRemotePortInput(args.port);
  const next: RemotePortConfig = { mode, port };

  const gateway = inner.gateway;
  const currentActualPort = gateway?.port ?? null;
  if (!gateway || !needsGatewayRestart(prev, next, currentActualPort)) {
    writePortConfig(next);
    return rendererStatus();
  }

  // 运行中重启：先确认新固定端口可用，失败直接抛错，原网关不受影响
  const host = inner.lan ? "0.0.0.0" : "127.0.0.1";
  if (next.mode === "fixed" && currentActualPort !== next.port) {
    await assertPortAvailable(next.port, host);
  }

  writePortConfig(next);
  tunnel.stopNow(); // 端口变化后隧道需按新端口重建，先收掉避免幽灵地址
  await stopGateway();
  try {
    await startGateway({});
  } catch (e) {
    // 竞态下新端口被抢：回滚配置并尽力把旧网关拉起来
    writePortConfig(prev);
    try {
      await startGateway({});
    } catch {
      /* 旧端口也不可用等极端情况：保持停止，原错误照常上抛 */
    }
    throw e;
  }
  return rendererStatus();
}

/** 应用启动时按上次开启状态自动恢复网关与隧道（显式关闭后不会自动再开） */
export async function autoStartRemote(): Promise<void> {
  if (kvGet(ENABLED_KEY) !== "true") return;
  if (inner.gateway) return;
  try {
    await withGatewayLock(() => startGateway({}));
    logInfo("[remote] gateway auto-started from saved setting");
  } catch (e: any) {
    logError(`[remote] auto-start failed: ${e?.message ?? e}`);
  }
}

async function stopGateway(): Promise<void> {
  const gateway = inner.gateway;
  inner.gateway = null;
  if (!gateway) return;
  await gateway.close().catch(() => undefined);
  emitRunningStatus();
}

function stopSync(): void {
  const gateway = inner.gateway;
  inner.gateway = null;
  if (gateway) void gateway.close().catch(() => undefined);
}

export function stopOnExit(): void {
  stopSync();
}

export function currentPort(): number | null {
  return inner.gateway?.port ?? null;
}

/* ------------------------------ 命令注册 ------------------------------ */

export function setupRemoteCommands(register: (name: string, fn: (args: any) => any) => void): void {
  register("pi_remote_start", async (a) =>
    withGatewayLock(() => startGateway(a ?? {})),
  );
  register("pi_remote_set_port_config", async (a) =>
    withGatewayLock(() => applyPortConfig(a ?? {})),
  );
  register("pi_remote_stop", async () =>
    withGatewayLock(async () => {
      kvDelete(ENABLED_KEY);
      // 关闭远程网关即整体关闭远程访问：隧道也跟着停掉并清除自动恢复偏好
      tunnel.setAutoStartEnabled(false);
      tunnel.stopNow();
      await stopGateway();
      logInfo("[remote] gateway stopped");
      return null;
    }),
  );
  register("pi_remote_status", async () => rendererStatus());
  register("pi_remote_refresh_code", async () => {
    if (!inner.gateway) throw new Error("remote gateway is not running");
    return inner.gateway.refreshPairCode();
  });
  register("pi_remote_revoke", async () => {
    kvDelete(TOKEN_KEY);
    inner.gateway?.kickConnections();
    logInfo("[remote] token revoked; all connections kicked");
    return status();
  });
}
