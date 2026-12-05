import { afterAll, expect, test } from "bun:test";

/**
 * 应用内升级进度的全局 store：页面卸载期间下载继续，重新挂载时用宿主
 * 快照恢复进度；重复触发安装复用进行中的 Promise，不再发第二条命令。
 * 用最小 window 桩模拟 preload 暴露的 kovaHost，不碰真实 IPC。
 */

type Progress = {
  phase: string;
  done: number;
  total: number;
  message: string;
  seq: number;
};

type Status = Progress & { running: boolean; error: string | null };
type HostEvent = { event: string; payload: unknown };
type InvokeResult = { ok: true; value?: unknown } | { ok: false; error: string };

let status: Status = {
  running: false,
  phase: "idle",
  done: 0,
  total: 0,
  message: "",
  error: null,
  seq: 0,
};
let eventHandler: ((m: HostEvent) => void) | null = null;
let finishInstall: (() => void) | null = null;
/** true：模拟主进程已在下装的重复请求（update_install 立即返回 null） */
let duplicateInstall = false;
const invoked: string[] = [];

const prevWindow = (globalThis as { window?: unknown }).window;
(globalThis as { window?: unknown }).window = {
  __KOVA_DESKTOP__: true,
  kovaHost: {
    invoke: async (cmd: string): Promise<InvokeResult> => {
      invoked.push(cmd);
      if (cmd === "update_install_status") return { ok: true, value: status };
      if (cmd === "update_install") {
        if (duplicateInstall) {
          // 主进程已有下载：命令立即返回，但状态仍是 running
          status = {
            running: true,
            phase: "download",
            done: 2,
            total: 10,
            message: "下载更新",
            error: null,
            seq: status.seq + 1,
          };
          return { ok: true, value: null };
        }
        return await new Promise<InvokeResult>((resolve) => {
          finishInstall = () => resolve({ ok: true, value: null });
        });
      }
      return { ok: false, error: `unexpected command: ${cmd}` };
    },
    eventsOn: (cb: (m: HostEvent) => void) => {
      eventHandler = cb;
    },
  },
};

afterAll(() => {
  (globalThis as { window?: unknown }).window = prevWindow;
});

const update = await import("@/lib/update");

const waitFor = async (predicate: () => boolean) => {
  for (let i = 0; i < 50; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error("condition not met");
};

test("挂载时用宿主快照恢复进度（错过的 update:progress 事件可补齐）", async () => {
  status = {
    running: true,
    phase: "download",
    done: 5,
    total: 10,
    message: "下载更新",
    error: null,
    seq: 2,
  };
  await update.syncUpdateInstallState();
  expect(update.getUpdateInstallSnapshot().running).toBe(true);
  expect(update.getUpdateInstallSnapshot().progress?.done).toBe(5);
});

test("常驻进度事件持续写全局 store，error 阶段落到 error 字段", () => {
  expect(eventHandler).not.toBeNull();
  eventHandler!({
    event: "update:progress",
    payload: { phase: "download", done: 8, total: 10, message: "下载更新", seq: 3 },
  });
  expect(update.getUpdateInstallSnapshot().running).toBe(true);
  expect(update.getUpdateInstallSnapshot().progress?.done).toBe(8);

  eventHandler!({
    event: "update:progress",
    payload: { phase: "error", done: 0, total: 0, message: "下载失败", seq: 4 },
  });
  expect(update.getUpdateInstallSnapshot().running).toBe(false);
  expect(update.getUpdateInstallSnapshot().error).toBe("下载失败");
});

test("重复调用 installUpdate 复用同一 Promise，完成后进度收尾", async () => {
  status = {
    running: false,
    phase: "idle",
    done: 0,
    total: 0,
    message: "",
    error: null,
    seq: 5,
  };
  await update.syncUpdateInstallState();

  invoked.length = 0;
  const first = update.installUpdate();
  const second = update.installUpdate();
  expect(first).toBe(second);

  await waitFor(() => invoked.includes("update_install"));
  expect(update.getUpdateInstallSnapshot().running).toBe(true);
  expect(invoked.filter((cmd) => cmd === "update_install")).toHaveLength(1);

  status = {
    running: false,
    phase: "done",
    done: 1,
    total: 1,
    message: "已打开下载页",
    error: null,
    seq: 6,
  };
  finishInstall?.();
  await first;
  expect(update.getUpdateInstallSnapshot().running).toBe(false);
  expect(update.getUpdateInstallSnapshot().progress?.phase).toBe("done");
});

test("重复请求被主进程快速返回时，不要误把仍在下载的进度收掉", async () => {
  status = {
    running: false,
    phase: "idle",
    done: 0,
    total: 0,
    message: "",
    error: null,
    seq: 7,
  };
  await update.syncUpdateInstallState();

  duplicateInstall = true;
  const done = update.installUpdate();
  await done;
  duplicateInstall = false;

  expect(update.getUpdateInstallSnapshot().running).toBe(true);
  expect(update.getUpdateInstallSnapshot().progress?.phase).toBe("download");
  expect(update.getUpdateInstallSnapshot().error).toBeNull();
});
