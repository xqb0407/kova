/**
 * utilityProcess 工具宿主入口（独立 Node 进程，无 BrowserWindow / safeStorage）。
 *
 * 承载纯宿主工具：bash / task_output / task_stop / read / write / edit / http /
 * screenshot。browser_* / computer_* 依赖 Electron API，留在 main 进程执行。
 *
 * 清场语义严格区分两种退出：
 * - "shutdown"（应用退出）：杀在飞工具、杀所有后台任务表，退出；
 * - "idle-shutdown"（空闲回收）：只有**worker 内确认**没有在跑工具、也没有跨回合
 *   后台任务时才退出（后台任务属于跨回合资产，绝不能因为空闲回收被杀）。
 */
import { join } from "node:path";
import { appDataDir, initPaths } from "../paths";
import { initLogging, logError, logInfo } from "../logging";
import {
  cancelAllTools as localCancelAllTools,
  cancelTool as localCancelTool,
  cancelToolsByOwner as localCancelToolsByOwner,
  configureReadStateStore,
  configureToolOutputDir,
  handleHostTool,
  listBgTasks,
  listRunningBgTasks,
  reownBgTasks as localReownBgTasks,
  setBgOrphanKv,
  setBgTaskExitListener,
  setToolMirrorListener,
  stopAllBgTasks as localStopAllBgTasks,
  stopBgTask as localStopBgTask,
  type BgTaskExitEvent,
} from "../tool-exec";
import type { SecretPair } from "../secret-env";

type MainToWorker =
  | { type: "tool"; rpcId: string; toolId: string; envelope: Record<string, unknown> }
  | { type: "cancel"; toolId: string }
  | { type: "cancel-owner"; owner: string | null }
  | { type: "cancel-all" }
  | { type: "stop-bg"; id: number }
  | { type: "stop-all-bg" }
  | { type: "reown-bg"; oldOwner: string; newOwner: string }
  | { type: "shutdown" }
  | { type: "idle-shutdown" };

function send(msg: unknown): void {
  try {
    process.parentPort?.postMessage(msg);
  } catch {
    /* 父进程已退出：忽略 */
  }
}

// 孤儿后台任务登记持久化由主进程的 SQLite 落盘（worker 不自己开 DB 连接）
setBgOrphanKv({
  get: () => null,
  set: (key, value) => {
    send({ type: "bg-persist", key, value });
  },
});

let inFlightToolCount = 0;

function sendMirror(extra?: { owner: string; values: SecretPair[] }): void {
  send({
    type: "mirror",
    activeToolCount: inFlightToolCount,
    runningBgTasks: listRunningBgTasks(),
    bgList: listBgTasks(),
    ...(extra ? { threadSecrets: extra } : {}),
  });
}

function main(): void {
  initPaths();
  initLogging();
  configureToolOutputDir(join(appDataDir(), "tool-output"));
  // read-state 跨进程存活（本 worker 空闲回收 / 重启后不用重读）；落盘文件与
  // tool-output 同级，只有路径与 sha256
  configureReadStateStore(join(appDataDir(), "read-state.json"));

  setToolMirrorListener((patch) => {
    if (patch.threadSecrets) sendMirror(patch.threadSecrets);
  });
  setBgTaskExitListener((event: BgTaskExitEvent) => {
    send({ type: "bg-exit", event });
    sendMirror();
  });

  const port = process.parentPort;
  if (!port) {
    logError("[tool-host] missing parentPort; exiting");
    process.exit(1);
    return;
  }

  port.on("message", (event: { data: MainToWorker }) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "tool": {
        inFlightToolCount += 1;
        sendMirror();
        const finishTool = (payload: unknown) => {
          send(payload);
          inFlightToolCount = Math.max(0, inFlightToolCount - 1);
          sendMirror();
        };
        void handleHostTool(msg.toolId, msg.envelope)
          .then((result) => {
            finishTool({ type: "result", rpcId: msg.rpcId, ok: true, value: result });
          })
          .catch((err: unknown) => {
            finishTool({
              type: "result",
              rpcId: msg.rpcId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        break;
      }
      case "cancel":
        localCancelTool(msg.toolId);
        break;
      case "cancel-owner":
        localCancelToolsByOwner(msg.owner);
        break;
      case "cancel-all":
        localCancelAllTools();
        sendMirror();
        break;
      case "stop-bg":
        localStopBgTask(msg.id);
        break;
      case "stop-all-bg":
        localStopAllBgTasks();
        break;
      case "reown-bg":
        localReownBgTasks(msg.oldOwner, msg.newOwner);
        break;
      case "idle-shutdown": {
        if (inFlightToolCount > 0 || listRunningBgTasks().length > 0) {
          send({ type: "idle-busy" });
          break;
        }
        send({ type: "bye" });
        setTimeout(() => process.exit(0), 20).unref?.();
        break;
      }
      case "shutdown":
        try {
          localCancelAllTools();
          localStopAllBgTasks();
        } catch {
          /* ignore */
        }
        send({ type: "bye" });
        setTimeout(() => process.exit(0), 20).unref?.();
        break;
    }
  });

  process.on("uncaughtException", (err) => {
    logError(`[tool-host] uncaughtException: ${err?.stack ?? err}`);
  });
  process.on("unhandledRejection", (err) => {
    logError(`[tool-host] unhandledRejection: ${String(err)}`);
  });
  process.on("exit", () => {
    try {
      localStopAllBgTasks();
    } catch {
      /* ignore */
    }
  });

  logInfo("[tool-host] worker ready");
  send({ type: "ready" });
}

main();
