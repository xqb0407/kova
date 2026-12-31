/**
 * Kova 无 Electron 宿主后端入口（P0）。
 *
 * 启动序列严格对齐 apps/electron/main/index.ts 的后端部分，仅去掉 GUI 专属装配：
 * 互斥锁 → initPaths → 日志 → 备份恢复挂点 → initStore → 孤儿任务回收 →
 * 主密钥初始化（OSCrypt Keychain）→ 明文密钥迁移 → 恢复消毒 → 共享凭据镜像 →
 * setupIpc + registerAllCommands（全部 287 个命令原样注册）→ 收件箱连接器 →
 * 附件清理 → automation 调度器预热 → kova-worker sidecar 预热（宿主模式 PI_SESSIONS_DIR）→
 * 远程网关/隧道按持久化恢复 → UHP（若开启）→ IM 恢复 → webhook / 触发器。
 *
 * 与 Electron 版共享数据目录时的铁律：
 *  - 必须先获取 instance-lock（同一份 state.db 同一时刻只归一个宿主写）；
 *  - KOVA_CREDENTIALS_FILE 指向沙箱时绝不重建用户的 ~/.kova/credentials.json（e2e 隔离铁律）。
 */
import { existsSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

// 在 import 主进程模块之前先钉住 sidecar / automation 二进制位置：
// 主进程源码按 Electron 的 dist/main.cjs 相对位置查找 ../binaries，bundle 到 native-host/dist 后目录层级不同。
for (const [envKey, binName] of [
  ["KOVA_WORKER_BIN", "kova-worker"],
  ["KOVA_AUTOMATION_BIN", "kova-automation"],
] as const) {
  if (!process.env[envKey]) {
    const candidate = join(__dirname, "binaries", binName);
    if (existsSync(candidate)) process.env[envKey] = candidate;
  }
}
void dirname;

// 这些模块从 apps/electron/main 原样引入（electron 依赖已由构建期 alias 到 electron-shim）
import { initPaths, appDataDir } from "../../electron/main/paths";
import { initLogging, logError, logInfo, logWarn } from "../../electron/main/logging";
import { setupIpc } from "../../electron/main/ipc";
import { registerAllCommands } from "../../electron/main/registry";
import { getDb, initStore, kvGet, kvSet } from "../../electron/main/store";
import { encrypt, initSecretCipher, isSecretCipherReady, decrypt } from "../../electron/main/secret";
import { migrateSecretsToEncrypted } from "../../electron/main/secret-migration";
import { syncCredentialFile } from "../../electron/main/credential-file-sync";
import { seedSharedCredentialsIfRequested } from "./seed-shared-credentials";
import { applyPendingRestore, applyRestoreSanitize } from "../../electron/main/backup";
import { startAttachmentPruneTimer } from "../../electron/main/fs-cmds";
import * as pi from "../../electron/main/pi-agent";
import * as automation from "../../electron/main/automation-service";
import * as remote from "../../electron/main/remote";
import * as quit from "../../electron/main/quit";
import { autoStartUhpServer } from "../../electron/main/uhp";
import { startImSubsystem, stopImSubsystem } from "../../electron/main/im/im-commands";
import { initWebhookKv, startWebhookServer, stopWebhookServer } from "../../electron/main/webhook-server";
import { startTriggerWatchers, stopTriggerWatchers } from "../../electron/main/trigger-watchers";
import { noteInboxChanged } from "../../electron/main/tray-status";
import { initInboxConnectors, stopInboxConnectors } from "../../electron/main/inbox-connectors";
import { reapOrphanBgTasks, setBgOrphanKv, cancelAllTools, stopAllBgTasks } from "../../electron/main/tool-exec";
import { killAllPty } from "../../electron/main/pty";
import { app, __nativeBridge, BrowserWindow, __createVirtualWindow } from "./electron-shim";
import { acquireDataDirLock, releaseDataDirLock } from "./instance-lock";
import { startNativeWsServer, type NativeWsServer } from "./ws-server";

// 跟 index.ts 一样的依赖注入：tool-exec 孤儿任务登记读写 kv
setBgOrphanKv({ get: kvGet, set: kvSet });

const args = process.argv.slice(2);
function argValue(flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1]!.startsWith("--")) return args[idx + 1];
  const eq = args.find((a) => a.startsWith(flag + "="));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

function outJson(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function readVersion(): string {
  try {
    const p = resolve(__dirname, "..", "..", "electron", "package.json");
    const doc = JSON.parse(readFileSyncUtf8Safe(p) || "{}") as { version?: string };
    if (doc.version) return doc.version;
  } catch {
    /* ignore */
  }
  return "0.0.0-native";
}

function readFileSyncUtf8Safe(p: string): string | null {
  try {
    return existsSync(p) ? require("node:fs").readFileSync(p, "utf8") : null;
  } catch {
    return null;
  }
}

function writeBootState(dataDir: string, state: Record<string, unknown>): void {
  try {
    const dir = join(dataDir, "native-host");
    require("node:fs").mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `boot-${process.pid}-${randomBytes(3).toString("hex")}.json`);
    const target = join(dir, "boot-state.json");
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, updatedAt: Date.now(), ...state }, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch {
    /* ignore */
  }
}

let wsServer: NativeWsServer | null = null;
let shuttingDown = false;

async function gracefulShutdown(relaunch: boolean): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logInfo(`[native-host] graceful shutdown starting (relaunch=${relaunch})`);

  // 顺序对齐 quit.ts quitImmediately
  automation.beginAutomationShutdown();
  const safe = async (label: string, fn: () => unknown | Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      logWarn(`[native-host] shutdown ${label}: ${e instanceof Error ? e.message : e}`);
    }
  };

  // 先关 WS 监听（不再收新命令；老连接保留到收尾完再统一断开）
  if (wsServer) await safe("wsServer", () => wsServer!.close());

  await safe("cancelAllTools", () => cancelAllTools());
  await safe("stopAutomationService", () => automation.stopAutomationService());
  await safe("pi.killOnExit", () => pi.killOnExit());
  await safe("remote.stopOnExit", () => remote.stopOnExit());
  await safe("tunnel.stopNow", async () => (await import("../../electron/main/tunnel")).stopNow());
  await safe("stopImSubsystem", () => stopImSubsystem());
  await safe("stopInboxConnectors", () => stopInboxConnectors());
  await safe("stopWebhookServer", () => stopWebhookServer());
  await safe("stopTriggerWatchers", () => stopTriggerWatchers());
  await safe("killAllPty", () => killAllPty());
  await safe("stopAllBgTasks", () => stopAllBgTasks());

  releaseDataDirLock();
  logInfo("[native-host] shutdown complete");
  if (relaunch) {
    process.exit(98); // 供外层启动脚本识别重启请求
    return;
  }
  process.exit(0);
}

// 强杀兜底（SIGKILL 无法捕获，其余信号/异常退出尽力收尸）
function emergencyCleanup(): void {
  releaseDataDirLock();
  try {
    cancelAllTools();
  } catch {}
  try {
    pi.piKillNow();
  } catch {}
  try {
    automation.killAutomationNow();
  } catch {}
  try {
    killAllPty();
  } catch {}
}

async function main(): Promise<void> {
  // 1. 路径与日志（在获得锁之前不能碰 store，但要知道 dataDir；initPaths 只建目录和 mkdir）
  initPaths();
  const dataDir = appDataDir();
  initLogging();

  // 2. 独占锁：确保没有另一个 native-host 或正在运行的 Electron 桌面版在写同一份 state.db
  try {
    acquireDataDirLock(dataDir);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    outJson({ event: "fatal", stage: "data-dir-lock", error: msg });
    logError(`[native-host] ${msg}`);
    process.exit(3);
  }
  process.on("exit", emergencyCleanup);
  writeBootState(dataDir, { stage: "locked", dataDir });

  // 3. 存储与备份恢复（与 index.ts 完全同序）
  applyPendingRestore();
  initStore();
  try {
    const reaped = reapOrphanBgTasks();
    if (reaped > 0) logWarn(`[native-host] reaped ${reaped} orphan background task(s)`);
  } catch (e) {
    logWarn(`[native-host] bg orphan reap failed: ${e instanceof Error ? e.message : e}`);
  }

  const version = readVersion();
  app.setAppPathForNative(resolve(__dirname));

  // 4. 虚拟主窗口：保证 tray-status、theme-agent（getWindow("main")）等有稳定宿主对象，
  //    并在第一个真实 GPUI 客户端连上 label=main 时转交焦点广播给它。
  const initialWin = __createVirtualWindow({ label: "main" });
  import("../../electron/main/ipc").then((m) => m.trackWindow("main", initialWin as never)).catch(() => undefined);

  // 5. 装配 IPC 与全部 287 个桌面命令（必须在 sidecar 预热的 ready 门之前）
  setupIpc();
  registerAllCommands();
  initInboxConnectors();
  pi.setRemoteModule(remote as any);
  startAttachmentPruneTimer();
  quit.installQuitGuard();
  __nativeBridge.setQuitHandler(gracefulShutdown);

  process.on("SIGINT", () => void gracefulShutdown(false));
  process.on("SIGTERM", () => void gracefulShutdown(false));
  process.on("uncaughtException", (err) => {
    logError(`[native-host] uncaughtException: ${err?.stack ?? err}`);
    void gracefulShutdown(false);
  });

  // 6. 先起 WS 服务，再初始化主密钥和后台服务——客户端即使早连上来也能调只读命令
  wsServer = await startNativeWsServer({
    dataDir,
    appVersion: version,
    port: Number(argValue("--port") ?? process.env.KOVA_NATIVE_PORT ?? "0") || 0,
    onQuitRequested: (relaunch) => void gracefulShutdown(relaunch),
    log: (m) => logInfo(m),
  });

  writeBootState(dataDir, { stage: "ws-listening", port: wsServer.port, dataDir });
  outJson({
    event: "native-host-listening",
    pid: process.pid,
    port: wsServer.port,
    wsUrl: `ws://127.0.0.1:${wsServer.port}`,
    tokenFile: join(dataDir, "native-host", "token"),
    dataDir,
    appVersion: version,
  });
  logInfo(`[native-host] ws listening on 127.0.0.1:${wsServer.port} (dataDir=${dataDir})`);

  // 7. 主密钥与凭据迁移 / 镜像（必须在 initStore 之后、sidecar 跑业务之前）
  const cipherBackend = await initSecretCipher();
  const cipherReady = isSecretCipherReady();
  writeBootState(dataDir, { stage: "cipher-ready", cipherBackend, cipherReady });

  if (cipherReady) {
    try {
      const migrated = migrateSecretsToEncrypted(getDb(), encrypt);
      logInfo(
        `[secret] migration: migrated=${migrated.migrated} legacy=${migrated.legacy} failed=${migrated.failed}`,
      );
    } catch (e) {
      logError(`[secret] migration failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  try {
    applyRestoreSanitize();
  } catch (e) {
    logError(`[backup] restore sanitize failed: ${e instanceof Error ? e.message : e}`);
  }
  if (cipherReady) {
    // 独立数据目录首次启动时从桌面端共享镜像填充凭据/模型；随后 syncCredentialFile
    // 会把本地数据写回数据目录内部的 shared-credentials.json（由 KOVA_CREDENTIALS_FILE
    // 限制，绝不触碰用户级 ~/.kova/credentials.json）。
    seedSharedCredentialsIfRequested();
    try {
      syncCredentialFile(getDb());
    } catch (e) {
      logError(`[credential-file] startup sync failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  // 8. 定时任务调度器 + sidecar 预热（与 index.ts 一致）
  if (process.env.KOVA_AUTOMATION_INPROC !== "1") {
    if (automation.automationBinaryAvailable()) {
      void automation.ensureAutomationSpawned().catch((e) => logError(`[automation] warm start failed: ${e?.message ?? e}`));
    } else {
      process.env.KOVA_AUTOMATION_INPROC = "1";
      logWarn("[automation] binary unavailable; sidecar will schedule in-process");
    }
  }
  void pi.ensureSpawned().catch((e) => logError(`[worker] warm start failed: ${e?.message ?? e}`));

  // 9. 恢复远程网关/隧道、UHP、IM、Webhook、触发器。
  // 注意：共享数据库里存着用户在桌面版开过的 remote.enabled / tunnel.enabled，
  // native-host 不能默认替用户在 0.0.0.0 暴露局域网端口（用户开桌面版网关是为了连桌面版）。
  // 默认仅显式设 KOVA_NATIVE_RESTORE_REMOTE=1 时才自动恢复远程网关/隧道与 UHP。
  if (process.env.KOVA_NATIVE_RESTORE_REMOTE === "1") {
    void remote.autoStartRemote();
    void autoStartUhpServer();
  } else {
    // 通知订阅方 remote 当前未运行（供设置页显示准确状态）
    const { emitToWindows } = await import("../../electron/main/ipc");
    emitToWindows("remote:status", { running: false });
  }
  void (async () => {
    try {
      const line = await pi.piRequestInternal({
        payload: { type: "list_inbox", limit: 1 },
        timeoutMs: 12_000,
      });
      const parsed = JSON.parse(line) as { counts?: Record<string, unknown> };
      noteInboxChanged(parsed.counts);
    } catch {
      /* sidecar 未就绪，等自发帧 */
    }
  })();
  void startImSubsystem().catch((e) => logError(`[im] restore failed: ${e?.message ?? e}`));
  initWebhookKv(kvGet, kvSet);
  void startWebhookServer().catch((e) => logError(`[webhook] start failed: ${e?.message ?? e}`));
  try {
    startTriggerWatchers(kvGet("workspace"));
  } catch (e: any) {
    logError(`[triggers] start failed: ${e?.message ?? e}`);
  }

  // 父进程死亡看门狗：GPUI 前端被强杀（kill -9 / 崩溃）时 Rust 析构钩子不会执行，
  // native-host 必须自行发现父进程消失并优雅退出，防止残留进程永远占着数据目录锁。
  const parentPid = process.ppid;
  if (parentPid > 1) {
    const watchdog = setInterval(() => {
      const reparented = process.ppid === 1 || process.ppid !== parentPid;
      let parentAlive = false;
      try {
        process.kill(parentPid, 0);
        parentAlive = true;
      } catch (e) {
        parentAlive = (e as NodeJS.ErrnoException).code === "EPERM";
      }
      if (reparented || !parentAlive) {
        logWarn(`[native-host] 父进程 (${parentPid}) 已退出，开始自动优雅收尾`);
        void gracefulShutdown(false);
      }
    }, 2000);
    watchdog.unref?.();
  }

  writeBootState(dataDir, { stage: "ready", port: wsServer.port, cipherBackend });
  logInfo(`[native-host] native backend ready (data: ${dataDir}, windows=${BrowserWindow.getAllWindows().length}, cipher=${cipherBackend})`);

  // 诊断自测入口（仅 KOVA_NATIVE_SELF_CHECK=1 时执行；供冒烟脚本验证 host_query 与命令表）
  if (process.env.KOVA_NATIVE_SELF_CHECK === "1") {
    void (async () => {
      try {
        const pong = await pi.piRequestInternal({ payload: { type: "ping" }, timeoutMs: 20_000 });
        const credCheck = getDb().prepare("SELECT provider, api_key FROM credentials LIMIT 20").all() as Array<{ provider: string; api_key: string }>;
        const decryptable = credCheck.filter((r) => decrypt(String(r.api_key)).ok).length;
        outJson({
          event: "self-check",
          ok: true,
          ping: JSON.parse(pong)?.type,
          cipherBackend,
          credTotal: credCheck.length,
          credDecryptable: decryptable,
        });
      } catch (e) {
        outJson({ event: "self-check", ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }
}

void main().catch((e) => {
  const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
  process.stderr.write(`[native-host] fatal startup error: ${msg}\n`);
  outJson({ event: "fatal", error: String(e instanceof Error ? e.message : e) });
  emergencyCleanup();
  process.exit(1);
});

void decrypt; // 保持引用用于类型对齐
