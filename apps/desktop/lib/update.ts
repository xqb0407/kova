"use client";

/**
 * 升级通知的客户端形状与展示辅助（真正的检查在宿主 `main/update.ts`）。
 *
 * 清单托管在 R2：默认 `https://dl.openkova.site/{channel}/latest.json`
 * （preview / stable 两套；自建可用 kv `update.endpoint` 覆盖根地址）。
 * 这里不发起网络请求——命令、节流、忽略状态全在宿主侧，避免两处真相。
 */
import { useSyncExternalStore } from "react";
import { isDesktop } from "@/lib/desktop-env";
import { t } from "@/lib/i18n";

export type UpdateInfo = {
  current: string;
  /** 清单里的最新版本（从未查到过 = null） */
  latest: string | null;
  hasUpdate: boolean;
  /** preview | stable */
  channel: string;
  notes: string | null;
  pageUrl: string | null;
  /** 当前平台安装包直链（清单未提供 = null，退回 pageUrl） */
  downloadUrl: string | null;
  /** 上次成功检查的时刻（ms） */
  checkedAt: number | null;
  /** 最新版本已被用户忽略 */
  skipped: boolean;
  autoCheck: boolean;
  fromCache: boolean;
};

/** 上次检查时间：口语化（刚刚 / N 分钟前 / N 小时前 / N 天前） */
export function formatCheckedAt(ts: number | null): string {
  if (!ts) return t("settings.about.neverChecked");
  const diff = Date.now() - ts;
  if (diff < 60_000) return t("settings.about.justNow");
  if (diff < 3_600_000)
    return t("settings.about.minutesAgo", { count: Math.floor(diff / 60_000) });
  if (diff < 86_400_000)
    return t("settings.about.hoursAgo", { count: Math.floor(diff / 3_600_000) });
  return t("settings.about.daysAgo", { count: Math.floor(diff / 86_400_000) });
}

/** 关于页那一行的状态文案 */
export function updateSummary(info: UpdateInfo | null): string {
  if (!info) return t("settings.about.reading");
  const when = formatCheckedAt(info.checkedAt);
  if (!info.latest)
    return t("settings.about.summaryCurrent", { current: info.current, when });
  if (info.hasUpdate && !info.skipped) {
    return t("settings.about.summaryNew", {
      latest: info.latest,
      current: info.current,
      when,
    });
  }
  if (info.hasUpdate && info.skipped) {
    return t("settings.about.summarySkipped", {
      latest: info.latest,
      current: info.current,
    });
  }
  return t("settings.about.summaryUpToDate", { current: info.current, when });
}

/* ------------------------------ 应用内升级 ------------------------------ */

/** 升级下载/安装进度（宿主 `update:progress` 事件 / `update_install_status`） */
export type UpdateProgress = {
  /** download | install | done | error */
  phase: string;
  done: number;
  total: number;
  message: string;
  /** 宿主进度序号（旧宿主可能没有） */
  seq?: number;
};

/** 宿主侧完整安装快照（页面重新挂载时查询，补齐卸载期间错过的事件） */
export type UpdateInstallStatus = {
  running: boolean;
  phase: string;
  done: number;
  total: number;
  message: string;
  error: string | null;
  seq?: number;
};

export const UPDATE_PROGRESS_EVENT = "update:progress";

/** 进度百分比（总量未知 = null） */
export function progressPct(p: UpdateProgress | null): number | null {
  return p && p.total > 0 ? Math.min(100, Math.round((p.done / p.total) * 100)) : null;
}

/** 阶段文案前缀（关于页进度条用；toast 直接用 message） */
export const UPDATE_PHASE_LABEL: Record<string, string> = {
  download: "settings.about.phaseDownload",
  install: "settings.about.phaseInstall",
  done: "settings.about.phaseDone",
};

/* ------------------------- 安装进度的全局会话状态 ------------------------- */

/**
 * 安装动作跑在主进程，页面切走只是组件卸载，下载本身不会停。进度因此不能
 * 放在组件 state 里——这里用模块单例存一份，任何页面重新挂载都读得到；
 * `update:progress` 监听只注册一次、卸载页面也不解绑，后续进度持续写入，
 * 再配合挂载时查一次宿主快照，卸载期间错过的事件也能补上。
 */

export type UpdateInstallSnapshot = {
  running: boolean;
  progress: UpdateProgress | null;
  error: string | null;
};

const IDLE_INSTALL: UpdateInstallSnapshot = {
  running: false,
  progress: null,
  error: null,
};

let installSnapshot: UpdateInstallSnapshot = IDLE_INSTALL;
/** 已应用的最大宿主进度序号：防止查询结果比已到事件旧时倒退 */
let installSeq = -1;
const installListeners = new Set<() => void>();
const progressCallbacks = new Set<(p: UpdateProgress) => void>();

function commitInstall(next: UpdateInstallSnapshot): void {
  installSnapshot = next;
  for (const listener of installListeners) listener();
}

export function subscribeUpdateInstall(listener: () => void): () => void {
  installListeners.add(listener);
  return () => {
    installListeners.delete(listener);
  };
}

export function getUpdateInstallSnapshot(): UpdateInstallSnapshot {
  return installSnapshot;
}

/** 安装进度（全局）：关于页与任何需要展示进度的组件共用 */
export function useUpdateInstallState(): UpdateInstallSnapshot {
  return useSyncExternalStore(
    subscribeUpdateInstall,
    getUpdateInstallSnapshot,
    () => IDLE_INSTALL,
  );
}

function applyProgress(p: UpdateProgress): void {
  if (typeof p.seq === "number") {
    if (p.seq < installSeq) return;
    installSeq = p.seq;
  }
  const running = p.phase === "download" || p.phase === "install";
  commitInstall({
    running,
    progress: p,
    error: p.phase === "error" ? p.message || t("settings.about.updateFailedTitle") : null,
  });
  // error 阶段交给 invoke 的 reject 路径收尾，避免 toast 先闪一下 loading。
  // 单个消费方抛错不能拖垮全局进度事件分发。
  if (p.phase !== "error") {
    for (const cb of progressCallbacks) {
      try {
        cb(p);
      } catch {
        /* ignore */
      }
    }
  }
}

/** `update:progress` 只注册一次；页面卸载不解绑，进度持续进模块 store */
let installEventsReady: Promise<void> | null = null;
function ensureUpdateProgressListener(): Promise<void> {
  if (installEventsReady) return installEventsReady;
  installEventsReady = (async () => {
    const { listen } = await import("@/desktop-bridge/event");
    await listen<UpdateProgress>(UPDATE_PROGRESS_EVENT, (e) => applyProgress(e.payload));
  })().catch((err) => {
    installEventsReady = null;
    throw err;
  });
  return installEventsReady;
}

function applyInstallStatus(status: UpdateInstallStatus): void {
  if (typeof status.seq === "number") {
    if (status.seq < installSeq) return;
    installSeq = status.seq;
  }
  commitInstall({
    running: status.running,
    progress:
      status.phase === "idle"
        ? null
        : {
            phase: status.phase,
            done: status.done,
            total: status.total,
            message: status.message,
            seq: status.seq,
          },
    error: status.error,
  });
}

/**
 * 进页面时补一次宿主快照：组件卸载期间的事件已经错过，但主进程知道当前
 * 下到哪了。旧宿主没有该命令时静默退回纯事件驱动。
 */
export async function syncUpdateInstallState(): Promise<boolean> {
  if (!isDesktop()) return false;
  try {
    await ensureUpdateProgressListener();
    const { invoke } = await import("@/desktop-bridge/core");
    const status = await invoke<UpdateInstallStatus>("update_install_status");
    // 事件已经先到时，查询响应可能更旧：靠 seq 丢弃；没有 seq 的老宿主
    // 在本地仍在跑时不让状态倒退。
    if (!status) return false;
    if (
      installSnapshot.running &&
      typeof status.seq !== "number" &&
      !status.running
    )
      return false;
    applyInstallStatus(status);
    return true;
  } catch {
    /* 旧宿主 / 事件桥不可用：保持现有事件驱动进度，不阻断安装 */
    return false;
  }
}

let installInFlight: Promise<void> | null = null;

/**
 * 应用内升级：调宿主的 `update_install`。同一会话内重复调用复用同一个
 * Promise，不会为已经在跑的下载再发一次命令；进度统一进模块 store，
 * 页面上只订阅、不再各自监听事件。
 */
export function installUpdate(
  onProgress?: (p: UpdateProgress) => void,
): Promise<void> {
  if (onProgress) progressCallbacks.add(onProgress);
  if (installInFlight) return installInFlight;

  const run = (async () => {
    // 先对齐宿主状态（顺带注册常驻进度监听）：别的窗口 / 页面刷新前已经
    // 发起的下载直接挂上去，不再发第二次 update_install
    await syncUpdateInstallState();
    if (installSnapshot.running) return;

    commitInstall({
      running: true,
      progress: {
        phase: "download",
        done: 0,
        total: 0,
        message: t("settings.about.preparingDownload"),
      },
      error: null,
    });
    try {
      const { invoke } = await import("@/desktop-bridge/core");
      await invoke("update_install");
      // 回退网页下载（含 macOS ad-hoc 包）会正常 resolve；站内更新在下载后
      // 启动安装器并重启。主动核对终态时注意重复触发：主进程会快速返回 null、但下载
      // 仍在跑——只有拿不到宿主快照时才按"命令已结束"收尾，否则一律以宿主
      // 当前状态为准（可能是 download）。
      const synced = await syncUpdateInstallState();
      if (!synced && installSnapshot.running) {
        commitInstall({ ...installSnapshot, running: false });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      commitInstall({ ...installSnapshot, running: false, error: message });
      throw err;
    }
  })();

  installInFlight = run.finally(() => {
    installInFlight = null;
    progressCallbacks.clear();
  });
  return installInFlight;
}

/**
 * 手动「检查更新」（标题栏 帮助 → 检查更新）：force=true 绕过节流。
 *
 * 全过程用一条常驻 toast 承接：检查中 → 已是最新 / 发现新版本（可一键
 * 应用内更新）/ 检查失败。与启动时静默检查不同，手动检查的失败要可见。
 */
export async function checkForUpdatesInteractive(): Promise<void> {
  const [{ invoke }, { toast }] = await Promise.all([
    import("@/desktop-bridge/core"),
    import("@/components/ui/toast"),
  ]);
  const checkingId = toast.loading({ title: t("settings.about.checking") });
  try {
    const info = await invoke<UpdateInfo>("update_check", { force: true });
    if (!info.hasUpdate || !info.latest) {
      toast.update(checkingId, {
        status: "success",
        title: t("settings.about.upToDate"),
        description: t("settings.about.upToDateDesc", { current: info.current }),
        duration: 6000,
      });
      return;
    }
    const latest = info.latest;
    // 应用内升级失败时退回清单里的安装包直链 / Release 页
    const fallbackUrl = info.downloadUrl ?? info.pageUrl;
    toast.update(checkingId, {
      status: "info",
      title: t("settings.about.updateAvailableTitle", { version: latest }),
      description: t("settings.about.updateAvailableDesc", {
        current: info.current,
      }),
      duration: 15000,
      action: {
        label: t("settings.about.updateNow"),
        onClick: () => {
          const progressId = toast.loading({
            title: t("settings.about.updatingTo", { version: latest }),
            description: t("settings.about.preparingDownload"),
          });
          void installUpdate((p) => {
            const pct = progressPct(p);
            toast.update(progressId, {
              status: "loading",
              title: t("settings.about.updatingTo", { version: latest }),
              description: `${p.message}${pct !== null ? ` · ${pct}%` : ""}`,
            });
          })
            // 回退网页下载（含 macOS ad-hoc 包）会正常 resolve；Windows 与
            // 固定签名的 macOS 站内安装会在下载完后启动安装器并重启，走不到这里。
            // 常驻 loading 要手动收尾。
            .then(() => toast.dismiss(progressId))
            .catch((err) => {
              toast.update(progressId, {
                status: "error",
                title: t("settings.about.updateFailedTitle"),
                description: err instanceof Error ? err.message : String(err),
                duration: 12000,
                ...(fallbackUrl
                  ? {
                      action: {
                        label: t("settings.about.webDownload"),
                        onClick: () => {
                          void invoke("open_external", {
                            url: fallbackUrl,
                          }).catch(() => {});
                        },
                      },
                    }
                  : {}),
              });
            });
        },
      },
    });
  } catch (err) {
    toast.update(checkingId, {
      status: "error",
      title: t("settings.about.checkFailed", {
        error: err instanceof Error ? err.message : String(err),
      }),
      duration: 10000,
    });
  }
}
