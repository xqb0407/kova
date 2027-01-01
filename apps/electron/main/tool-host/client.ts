/**
 * 主进程 → utilityProcess 工具宿主客户端。
 *
 * 把纯宿主工具（bash / read / write / edit / http / screenshot / task_*）路由到独立
 * utilityProcess；browser_* / computer_* 依赖 Electron API，继续在 main 由
 * tool-exec.handleTool 执行。
 *
 * 内存与安全边界：
 * - safeStorage 解密（resolveIntoEnvelope）留在 main；明文 secretEnvResolved 随请求
 *   信封发给 worker，仅驻留 worker 内存用于子进程 env 与输出脱敏；
 * - worker 把 bash 注入的密钥对通过 mirror 回传 main 的 secret-redaction，保证留在
 *   main 的 browser_* 工具输出也按同一套密钥脱敏；
 * - 空闲回收（无在跑工具、无运行中后台任务时超时关闭 worker 释放 RSS）在 worker 端
 *   二次校验后才退出；被重新利用时 next request 直接 ensureWorker 拉起。
 */
import { utilityProcess, type UtilityProcess } from "electron";
import { join } from "node:path";
import { kvSet } from "../store";
import { killTree } from "../tool-exec";
import { appDataDir } from "../paths";
import { logError, logInfo, logWarn } from "../logging";
import { guardStreamErrors } from "../child-stream";
import { redactSecrets } from "../pi-agent";
import {
  configureReadStateStore,
  configureToolOutputDir,
  handleTool,
  localInFlightCount,
  notifyExternalBgTaskExit,
  setActiveToolCountProvider,
  setListBgTasksDelegate,
  setReownBgTasksDelegate,
  setRunningBgTasksProvider,
  setStopBgTaskDelegate,
  setStopAllBgTasksDelegate,
  setToolControlDelegates,
  cancelToolLocal,
  cancelToolsByOwnerLocal,
  cancelAllToolsLocal,
  type BgTaskExitEvent,
  type BgTaskListInfo,
  type RunningBgTaskInfo,
} from "../tool-exec";
import { rememberThreadSecrets, activeThreadSecrets, redactToolResult } from "../secret-redaction";

const WORKER_TOOLS = new Set([
  "bash",
  "task_output",
  "task_stop",
  "read",
  "write",
  "edit",
  "http",
  "screenshot",
]);

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

let child: UtilityProcess | null = null;
let readyPromise: Promise<void> | null = null;
let readyResolve: (() => void) | null = null;
let readyTimer: NodeJS.Timeout | null = null;
let shuttingDown = false;
let disabledForSession = false;
let requestSeq = 0;

const pending = new Map<string, Pending>();

let mirrorActiveToolCount = 0;
let mirrorRunningBgTasks: RunningBgTaskInfo[] = [];
let mirrorBgList: BgTaskListInfo[] = [];
let delegatesInstalled = false;

function useUtilityMode(): boolean {
  const raw = (process.env.KOVA_TOOL_HOST ?? "auto").trim().toLowerCase();
  return !(raw === "inproc" || raw === "0" || raw === "false");
}

function ensureWorker(): Promise<void> {
  // 已就绪：直接复用同一个 child（绝不能因 readyPromise 已结算而再 fork 新进程，
  // 否则任务表被分散到多个 worker 里，task_output 会查不到别的 worker 的后台任务）
  if (child && readyResolve === null) return Promise.resolve();
  if (readyPromise && child) return readyPromise;
  if (shuttingDown || disabledForSession) {
    return Promise.reject(new Error("tool-host unavailable (disabled)"));
  }
  readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyTimer = setTimeout(() => {
      logError("[tool-host] worker did not become ready in 15s");
      readyResolve = null;
      try {
        child?.kill();
      } catch {
        /* ignore */
      }
      reject(new Error("tool-host ready timeout"));
    }, 15_000);
    readyTimer.unref?.();
  });

  const scriptPath = join(__dirname, "tool-host.cjs");
  let proc: UtilityProcess;
  try {
    proc = utilityProcess.fork(scriptPath, [], {
      serviceName: "Kova Tool Host",
      // stdout 用 ignore：worker 走 parentPort IPC 回结果，日志走 stderr；
      // 若开 pipe 而不读，stdout 缓冲写满（如 console.log 堆积）会卡死 worker。
      stdio: ["ignore", "ignore", "pipe"],
      execArgv: [...(process.execArgv ?? []), "--expose-gc"].filter(
        (a) => a !== "--inspect" && !a.startsWith("--inspect="),
      ),
      env: {
        ...process.env,
        KOVA_DATA_DIR: appDataDir(),
        PI_BASH_YIELD_MS: process.env.PI_BASH_YIELD_MS ?? "",
      },
    });
  } catch (e: any) {
    readyPromise = null;
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
  child = proc;
  guardStreamErrors(proc.stderr, (e) => logWarn(`[tool-host] stderr error: ${e.message}`));

  proc.stderr?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.trim()) logInfo(`[tool-host] ${redactSecrets(line)}`);
    }
  });

  proc.on("message", (msg: any) => handleWorkerMessage(msg, proc));
  proc.on("exit", (code: number) => {
    if (child !== proc) return;
    child = null;
    readyPromise = null;
    if (readyTimer) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
    readyResolve = null;
    mirrorActiveToolCount = 0;
    mirrorRunningBgTasks = [];
    mirrorBgList = [];
    const err = new Error(`tool-host exited (code=${code})`);
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
    // 清掉指向已死进程的代理，恢复主进程本地状态（避免假 no-op 代理残留）
    clearDelegates();
    if (!shuttingDown && useUtilityMode() !== false) {
      // auto 模式下意外退出：本会话回退 in-process，避免反复崩溃重启循环
      if ((process.env.KOVA_TOOL_HOST ?? "auto").toLowerCase() !== "utility") {
        logWarn(`[tool-host] worker exited unexpectedly (code=${code}); fallback in-process for session`);
        disabledForSession = true;
      } else {
        logWarn(`[tool-host] worker exited (code=${code}); will respawn on next call`);
      }
    }
  });

  // 失败时清掉 rejected Promise 供下次重试（成功路径上面已用 child && readyResolve===null 短路）
  const promiseRef = readyPromise;
  void promiseRef.finally(() => {
    if (readyPromise === promiseRef) readyPromise = null;
  }).catch(() => undefined);
  return readyPromise;
}

function handleWorkerMessage(msg: any, from: UtilityProcess): void {
  if (child !== from || !msg || typeof msg !== "object") return;
  switch (msg.type) {
    case "ready":
      if (readyTimer) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      readyResolve?.();
      readyResolve = null;
      break;
    case "bye":
      // worker 正常退出：清掉 child 引用（exit 事件稍后也会触发，幂等）
      break;
    case "idle-busy":
      // 空闲回收被 worker 拒绝（它那边仍有活干）：不篡改本地计数，30s 后再尝试
      scheduleIdleStop(30_000);
      break;
    case "result": {
      const p = typeof msg.rpcId === "string" ? pending.get(msg.rpcId) : undefined;
      if (!p) return;
      pending.delete(msg.rpcId);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.value);
      else p.reject(new Error(String(msg.error ?? "tool-host error")));
      break;
    }
    case "mirror": {
      if (typeof msg.activeToolCount === "number") mirrorActiveToolCount = msg.activeToolCount;
      if (Array.isArray(msg.runningBgTasks)) mirrorRunningBgTasks = msg.runningBgTasks;
      if (Array.isArray(msg.bgList)) mirrorBgList = msg.bgList;
      if (msg.threadSecrets && typeof msg.threadSecrets.owner === "string") {
        rememberThreadSecrets(msg.threadSecrets.owner, msg.threadSecrets.values ?? []);
      }
      break;
    }
    case "bg-exit":
      if (msg.event) notifyExternalBgTaskExit(msg.event as BgTaskExitEvent);
      break;
    case "bg-persist":
      try {
        kvSet(String(msg.key), String(msg.value));
      } catch (e: any) {
        logWarn(`[tool-host] bg-persist failed: ${e?.message ?? e}`);
      }
      break;
    default:
      break;
  }
}

function clearDelegates(): void {
  delegatesInstalled = false;
  setToolControlDelegates(null);
  setActiveToolCountProvider(null);
  setRunningBgTasksProvider(null);
  setListBgTasksDelegate(null);
  setReownBgTasksDelegate(null);
  setStopBgTaskDelegate(null);
  setStopAllBgTasksDelegate(null);
}

function installDelegates(): void {
  delegatesInstalled = true;
  setToolControlDelegates({
    cancelTool: (id) => {
      post({ type: "cancel", toolId: id });
      cancelToolLocal(id);
    },
    cancelToolsByOwner: (owner) => {
      post({ type: "cancel-owner", owner });
      return cancelToolsByOwnerLocal(owner);
    },
    cancelAllTools: () => {
      post({ type: "cancel-all" });
      cancelAllToolsLocal();
    },
  });
  setActiveToolCountProvider(() => mirrorActiveToolCount + localInFlightCount());
  setRunningBgTasksProvider(() => mirrorRunningBgTasks);
  setListBgTasksDelegate((owner?: string) =>
    owner ? mirrorBgList.filter((t) => t.owner === owner) : mirrorBgList,
  );
  setReownBgTasksDelegate((oldOwner, newOwner) => {
    post({ type: "reown-bg", oldOwner, newOwner });
    // 乐观更新本地镜像（worker 随后会推权威 mirror 覆盖）
    let moved = 0;
    mirrorBgList = mirrorBgList.map((t) => {
      if (t.owner !== oldOwner) return t;
      moved += 1;
      return { ...t, owner: newOwner };
    });
    mirrorRunningBgTasks = mirrorRunningBgTasks.map((t) =>
      t.owner === oldOwner ? { ...t, owner: newOwner } : t,
    );
    return moved;
  });
  setStopBgTaskDelegate((id) => post({ type: "stop-bg", id }));
  setStopAllBgTasksDelegate(() => {
    post({ type: "stop-all-bg" });
    mirrorRunningBgTasks = [];
    mirrorBgList = mirrorBgList.map((t) => (t.running ? { ...t, running: false } : t));
  });
}

function post(msg: unknown): void {
  if (!child) return;
  try {
    child.postMessage(msg);
  } catch (e: any) {
    logWarn(`[tool-host] postMessage failed: ${e?.message ?? e}`);
  }
}

const IDLE_STOP_MS = (() => {
  const raw = process.env.KOVA_TOOL_HOST_IDLE_MS;
  if (raw === undefined || raw === "") return 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 60_000;
})();
let idleTimer: NodeJS.Timeout | null = null;

function scheduleIdleStop(delayMs = IDLE_STOP_MS): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (delayMs <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (
      shuttingDown ||
      !child ||
      pending.size > 0 ||
      mirrorActiveToolCount > 0 ||
      mirrorRunningBgTasks.length > 0
    ) {
      return;
    }
    // 请求空闲关闭：worker 内会再次确认无在跑工具、无后台任务，否则回 idle-busy
    logInfo("[tool-host] idle timeout; asking worker to release memory");
    post({ type: "idle-shutdown" });
  }, delayMs);
  idleTimer.unref?.();
}

export async function runToolViaHost(id: string, envelope: Record<string, unknown>): Promise<unknown> {
  configureToolOutputDir(join(appDataDir(), "tool-output"));
  const name = String(envelope?.name ?? "");
  if (!WORKER_TOOLS.has(name)) {
    return handleTool(id, envelope);
  }
  if (shuttingDown || disabledForSession || !useUtilityMode()) {
    // in-proc 分支（worker 未启用/初始化失败）的 read-state 也要跨进程存活；
    // worker 分支有自己的一份（entry.ts），两边同指一个文件
    configureReadStateStore(join(appDataDir(), "read-state.json"));
    return handleTool(id, envelope);
  }
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  try {
    await ensureWorker();
  } catch (e: any) {
    logError(`[tool-host] ensureWorker failed, fallback in-process: ${e?.message ?? e}`);
    clearDelegates();
    if ((process.env.KOVA_TOOL_HOST ?? "auto").toLowerCase() !== "utility") {
      disabledForSession = true;
    }
    configureReadStateStore(join(appDataDir(), "read-state.json"));
    return handleTool(id, envelope);
  }
  if (!delegatesInstalled) installDelegates();

  const rpcId = `th-${++requestSeq}-${Date.now().toString(36)}`;
  const owner = typeof envelope?.owner === "string" ? envelope.owner : "";
  try {
    const raw = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(rpcId)) return;
        pending.delete(rpcId);
        post({ type: "cancel", toolId: id });
        reject(new Error(`tool-host request timed out: ${name}`));
      }, 11 * 60 * 1000);
      timer.unref?.();
      pending.set(rpcId, { resolve, reject, timer });
      post({ type: "tool", rpcId, toolId: id, envelope });
    });
    // 纵深防御：worker 空闲重启后内存中的线程密钥台账会清空，main 侧台账（TTL 24h）
    // 仍保留——在 main 出口再脱敏一次，堵住跨进程重启导致的脱敏窗口。
    return owner ? redactToolResult(raw, activeThreadSecrets(owner)) : raw;
  } finally {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    scheduleIdleStop();
  }
}

/** 应用退出前清场：杀在飞工具 + 杀所有后台任务，2s 未退出则强杀 worker */
export async function stopToolHost(): Promise<void> {
  shuttingDown = true;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.reject(new Error("tool-host shutting down"));
  }
  pending.clear();
  // 先取已知后台任务 pid 快照再清代理：若 worker 卡死被 SIGKILL 强杀，
  // process.on('exit') 不执行，由主进程兜底杀这些进程组（与 killTree 同语义）。
  const bgPids = mirrorRunningBgTasks.map((t) => t.pid).filter((pid) => pid > 1);
  clearDelegates();
  const proc = child;
  child = null;
  const killOrphans = () => {
    for (const pid of bgPids) {
      try {
        killTree(pid);
      } catch {
        /* ignore */
      }
    }
  };
  if (!proc) {
    killOrphans();
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      killOrphans();
      resolve();
    }, 2_000);
    timer.unref?.();
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.postMessage({ type: "shutdown" });
    } catch {
      clearTimeout(timer);
      killOrphans();
      resolve();
    }
  });
}
