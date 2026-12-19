"use client";

import { useCallback, useEffect, useState, type FC } from "react";
import { invoke } from "@/desktop-bridge/core";
import { listen, type UnlistenFn } from "@/desktop-bridge/event";
import { getName, getRuntimeVersion, getVersion } from "@/desktop-bridge/app";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/custom-ui/segmented";
import { SettingRow } from "@/components/custom-ui/setting-row";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { isDesktop, isWindowsPlatform } from "@/lib/desktop-env";
import { useT } from "@/lib/i18n";
import { FEEDBACK_ISSUES_URL, GITHUB_REPO_URL } from "@/lib/feedback";
import GithubMono from "@lobehub/icons/es/Github/components/Mono";
import {
  installUpdate,
  progressPct,
  syncUpdateInstallState,
  UPDATE_PHASE_LABEL,
  updateSummary,
  useUpdateInstallState,
  type UpdateInfo,
} from "@/lib/update";
import { cn } from "@/lib/utils";
import { openResourceManager } from "@/lib/resource/api";
import { Switch } from "@/components/ui/switch";
import {
  CpuIcon,
  DownloadIcon,
  FolderOpenIcon,
  HistoryIcon,
  RefreshCwIcon,
  SquareArrowOutUpRightIcon,
  Trash2Icon,
} from "lucide-react";
import { ObservabilitySection } from "./observability-settings";

type AppInfo = { name: string; version: string; runtime: string };

/** 关于页：应用信息、日志目录、问题反馈、开发者模式（DevTools，仅桌面端） */
export const AboutSettings: FC = () => {
  const t = useT();
  const desktop = isDesktop();
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [devMode, setDevMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [logPath, setLogPath] = useState<string | null>(null);
  const [cleanBusy, setCleanBusy] = useState(false);
  const [cleanMsg, setCleanMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 升级检查：状态在宿主（节流/忽略/开关都持久化），这里只展示与触发
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  // 应用内升级：下载/安装进度存在模块级 store（跑在主进程，页面切走不丢）
  const { running: installing, progress: installProgress, error: installError } =
    useUpdateInstallState();

  useEffect(() => {
    if (!desktop) return;
    (async () => {
      try {
        const [name, version, runtime] = await Promise.all([
          getName(),
          getVersion(),
          getRuntimeVersion(),
        ]);
        setInfo({ name, version, runtime });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [desktop]);

  // 开发者模式开关的状态属于主进程（dev.mode + DevTools 窗口）：挂载时读一次，
  // 之后靠 dev-mode-changed 跟随（用户直接关掉 DevTools 窗口也要跳到「关」）。
  // 监听建好之后再读初始值：两个 IPC 并发时，慢的 kv_get 会把事件刚落下的
  // 新状态覆盖回旧值。
  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let off: UnlistenFn | undefined;
    let eventSeen = false;
    void listen<{ enabled?: boolean }>("dev-mode-changed", (event) => {
      if (disposed) return;
      eventSeen = true;
      setDevMode(Boolean(event.payload?.enabled));
    }).then(async (fn) => {
      if (disposed) {
        fn();
        return;
      }
      off = fn;
      if (eventSeen) return;
      try {
        const dev = await invoke<string | null>("kv_get", { key: "dev.mode" });
        if (!disposed && !eventSeen) setDevMode(dev === "1");
      } catch {
        /* 读不到就保持关：开关点下去时 set_dev_mode 会给出真实错误 */
      }
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, [desktop]);

  const openLogs = useCallback(async () => {
    setError(null);
    try {
      setLogPath(await invoke<string>("open_logs_dir"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const cleanLogs = useCallback(
    async (beforeDays: number, label: string) => {
      setError(null);
      setCleanMsg(null);
      setCleanBusy(true);
      try {
        const removed = await invoke<number>("cleanup_logs", { beforeDays });
        setCleanMsg(t("settings.about.cleaned", { label, count: removed }));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setCleanBusy(false);
      }
    },
    [t],
  );

  const openFeedback = useCallback(async () => {
    setError(null);
    try {
      if (desktop) await invoke("open_external", { url: FEEDBACK_ISSUES_URL });
      else window.open(FEEDBACK_ISSUES_URL, "_blank", "noopener");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [desktop]);

  const openRepo = useCallback(async () => {
    setError(null);
    try {
      if (desktop) await invoke("open_external", { url: GITHUB_REPO_URL });
      else window.open(GITHUB_REPO_URL, "_blank", "noopener");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [desktop]);

  /** 更新日志是设置内的另一个分区：复用全局跳转事件，不必为它单开弹窗 */
  const openChangelog = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent("kova:open-settings-section", { detail: "changelog" }),
    );
  }, []);

  /** 升级检查：force=true（手动点）绕过节流并把错误显示出来；自动检查失败静默 */
  const checkUpdate = useCallback(async (force: boolean) => {
    setUpdateChecking(true);
    setUpdateError(null);
    try {
      setUpdate(await invoke<UpdateInfo>("update_check", { force }));
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdateChecking(false);
    }
  }, []);

  // 进「关于」页顺手取一次当前状态（宿主侧有 12h 节流，命中则不发请求）
  useEffect(() => {
    if (!desktop) return;
    void checkUpdate(false);
  }, [desktop, checkUpdate]);

  // 页面重新挂载时补一次安装进度：下载跑在主进程，切页期间错过的
  // update:progress 事件由宿主快照补齐，回来仍能看到同一个进度条
  useEffect(() => {
    if (!desktop) return;
    void syncUpdateInstallState();
  }, [desktop]);

  /** 去下载：优先当前平台直链（R2），退回 Release 页 */
  const openUpdate = useCallback(async () => {
    const url = update?.downloadUrl ?? update?.pageUrl;
    if (!url) return;
    try {
      await invoke("open_external", { url });
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    }
  }, [update]);

  /** 应用内升级：Windows / 固定签名的 macOS 下载 → sha512 校验 → 安装
   *  （Windows 弹出 NSIS 进度页）→ 自动重启（成功不会 resolve）；macOS
   *  ad-hoc 包回退下载页 */
  const installInApp = useCallback(async () => {
    try {
      await installUpdate();
    } catch {
      // 失败原因已写进全局安装状态，由下方 installError 展示；
      // 重复触发由 installUpdate 复用进行中的 Promise，不会再报一次错
    }
  }, []);

  /** 忽略/取消忽略某版本：只影响提示，不影响检查本身 */
  const toggleSkipVersion = useCallback(
    async (skip: boolean) => {
      try {
        await invoke("update_skip_version", {
          version: skip ? (update?.latest ?? null) : null,
        });
        setUpdate(await invoke<UpdateInfo>("update_check", { force: false }));
      } catch (err) {
        setUpdateError(err instanceof Error ? err.message : String(err));
      }
    },
    [update?.latest],
  );

  const setAutoCheck = useCallback(async (enabled: boolean) => {
    setUpdate((u) => (u ? { ...u, autoCheck: enabled } : u));
    try {
      await invoke("update_set_auto_check", { enabled });
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const pickDevMode = useCallback(
    async (value: "on" | "off") => {
      const enabled = value === "on";
      if (enabled === devMode || busy) return;
      setBusy(true);
      setError(null);
      try {
        await invoke("set_dev_mode", { enabled });
        setDevMode(enabled);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [devMode, busy],
  );

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="flex w-full max-w-5xl flex-col gap-8 self-center px-8 py-8">
        <h1 className="text-2xl font-bold tracking-tight">{t("settings.about.title")}</h1>

        {/* 应用信息：桌面端取 桌面壳元数据，网页端为静态降级 */}
        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold">{t("settings.about.appInfo")}</h2>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            {desktop ? (
              <>
                <SettingRow label={t("settings.about.appName")}>
                  <span className="text-muted-foreground text-sm leading-relaxed">
                    {info?.name ?? "扣瓦"}
                  </span>
                </SettingRow>
                <SettingRow label={t("settings.about.appVersion")}>
                  <span className="text-muted-foreground font-mono text-sm tabular-nums">
                    {info?.version ?? "-"}
                  </span>
                </SettingRow>
                <SettingRow label={t("settings.about.electronVersion")}>
                  <span className="text-muted-foreground font-mono text-sm tabular-nums">
                    {info?.runtime ?? "-"}
                  </span>
                </SettingRow>
              </>
            ) : (
              <SettingRow label={t("settings.about.webEdition")}>
                <span className="text-muted-foreground text-sm leading-relaxed">
                  {t("settings.about.remoteAccess")}
                </span>
              </SettingRow>
            )}
          </div>
        </section>

        {/* 应用更新：通知清单走 dl.openkova.site（宿主侧节流/忽略）；Windows 与
            固定签名的 macOS 由 electron-updater 安装（Windows 显示进度页），
            macOS ad-hoc 包回退下载页 */}
        {desktop && (
          <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold">{t("settings.about.updates")}</h2>
            <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
              <SettingRow label={t("settings.about.appUpdate")} desc={updateSummary(update)}>
                {installing ? (
                  // 下载/安装进度：Windows 由 NSIS、macOS 由 Squirrel 装完自动
                  // 重启（走不到"完成"）；回退网页下载会正常结束
                  <div className="flex w-56 flex-col gap-1.5">
                    <div className="text-muted-foreground flex items-center justify-between gap-2 text-ui leading-5">
                      <span className="min-w-0 truncate">
                        {t(UPDATE_PHASE_LABEL[installProgress?.phase ?? ""] ?? "settings.about.updating")}
                        {installProgress?.message ? ` · ${installProgress.message}` : "…"}
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {progressPct(installProgress) !== null
                          ? `${progressPct(installProgress)}%`
                          : ""}
                      </span>
                    </div>
                    <div className="bg-background h-1.5 overflow-hidden rounded-full">
                      <div
                        className="bg-foreground h-full origin-left rounded-full transition-transform duration-200"
                        style={{ transform: `scaleX(${(progressPct(installProgress) ?? 0) / 100})` }}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {update?.hasUpdate && !update.skipped ? (
                      <>
                        <Button size="sm" onClick={() => void installInApp()}>
                          <DownloadIcon className="size-4" />
                          {t(
                            isWindowsPlatform()
                              ? "settings.about.downloadAndInstall"
                              : "settings.about.openDownloadPage",
                          )}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void openUpdate()}
                        >
                          <SquareArrowOutUpRightIcon className="size-4" />
                          {t("settings.about.webDownload")}
                        </Button>
                      </>
                    ) : null}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={openChangelog}
                    >
                      <HistoryIcon className="size-4" />
                      {t("settings.changelog.title")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={updateChecking}
                      onClick={() => void checkUpdate(true)}
                    >
                      <RefreshCwIcon
                        className={cn("size-4", updateChecking && "animate-spin")}
                      />
                      {updateChecking ? t("settings.about.checking") : t("settings.about.checkUpdate")}
                    </Button>
                    {update?.hasUpdate && !update.skipped ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void toggleSkipVersion(true)}
                      >
                        {t("settings.about.skipVersion")}
                      </Button>
                    ) : null}
                    {update?.skipped ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void toggleSkipVersion(false)}
                      >
                        {t("settings.about.unskipVersion")}
                      </Button>
                    ) : null}
                  </div>
                )}
              </SettingRow>
              <SettingRow
                label={t("settings.about.autoCheck")}
                desc={t("settings.about.autoCheckDesc")}
              >
                <Switch
                  checked={update?.autoCheck ?? true}
                  onCheckedChange={(v) => void setAutoCheck(v)}
                />
              </SettingRow>
            </div>
            {updateError && (
              <div className="text-destructive text-ui leading-5">
                {t("settings.about.checkFailed", { error: updateError })}
              </div>
            )}
            {installError && (
              <div className="text-destructive text-ui leading-5">
                {t("settings.about.installFailed", { error: installError })}
              </div>
            )}
          </section>
        )}

        {/* 日志与反馈 */}
        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold">{t("settings.about.support")}</h2>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            {desktop && (
              <SettingRow
                label={t("settings.about.logsDir")}
                desc={
                  cleanMsg ??
                  logPath ??
                  t("settings.about.logsDirDesc")
                }
              >
                <div className="flex items-center gap-2">
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button size="sm" variant="outline" disabled={cleanBusy}>
                          <Trash2Icon className="size-4" />
                          {cleanBusy ? t("settings.about.cleaning") : t("settings.about.clean")}
                        </Button>
                      }
                    />
                    <DropdownMenuContent align="end" className="w-56">
                      <DropdownMenuItem
                        onClick={() => void cleanLogs(7, t("settings.about.cleanLabel7"))}
                        className="gap-2.5 py-2"
                      >
                        <div className="flex min-w-0 flex-col">
                          <span className="text-sm font-medium">{t("settings.about.logs7")}</span>
                          <span className="text-muted-foreground truncate text-ui leading-5">
                            {t("settings.about.logs7Desc")}
                          </span>
                        </div>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => void cleanLogs(30, t("settings.about.cleanLabel30"))}
                        className="gap-2.5 py-2"
                      >
                        <div className="flex min-w-0 flex-col">
                          <span className="text-sm font-medium">{t("settings.about.logs30")}</span>
                          <span className="text-muted-foreground truncate text-ui leading-5">
                            {t("settings.about.logs30Desc")}
                          </span>
                        </div>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => void cleanLogs(0, t("settings.about.cleanLabelAll"))}
                        className="gap-2.5 py-2"
                      >
                        <div className="flex min-w-0 flex-col">
                          <span className="text-destructive text-sm font-medium">{t("settings.about.logsAll")}</span>
                          <span className="text-muted-foreground truncate text-ui leading-5">
                            {t("settings.about.logsAllDesc")}
                          </span>
                        </div>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <Button size="sm" variant="outline" onClick={() => void openLogs()}>
                    <FolderOpenIcon className="size-4" />
                    {t("settings.about.open")}
                  </Button>
                </div>
              </SettingRow>
            )}
            <SettingRow label={t("settings.about.githubRepo")} desc={GITHUB_REPO_URL}>
              <Button size="sm" variant="outline" onClick={() => void openRepo()}>
                <GithubMono className="size-4" />
                {t("settings.about.open")}
              </Button>
            </SettingRow>
            <SettingRow label={t("settings.about.feedback")} desc={FEEDBACK_ISSUES_URL}>
              <Button size="sm" variant="outline" onClick={() => void openFeedback()}>
                <SquareArrowOutUpRightIcon className="size-4" />
                {t("settings.about.goFeedback")}
              </Button>
            </SettingRow>
            {/* 资源管理器：独立窗口，看本应用自己的进程/内存占用与数据目录占用 */}
            <SettingRow
              label={t("settings.about.resourceManager")}
              desc={t("settings.about.resourceManagerDesc")}
            >
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setError(null);
                  void openResourceManager().catch((err) =>
                    setError(err instanceof Error ? err.message : String(err)),
                  );
                }}
              >
                <CpuIcon className="size-4" />
                {t("settings.about.open")}
              </Button>
            </SettingRow>
          </div>
        </section>

        {/* 追踪：OTLP 导出配置（原独立「追踪」页并入） */}
        <ObservabilitySection />

        {/* 开发者：DevTools 依赖桌面端 WebView 能力，网页端隐藏 */}
        {desktop && (
          <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold">{t("settings.about.developers")}</h2>
            <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
              <SettingRow
                label={t("settings.about.devMode")}
                desc={t("settings.about.devModeDesc")}
              >
                <Segmented
                  value={devMode ? "on" : "off"}
                  options={[
                    { value: "off", label: t("settings.about.off") },
                    { value: "on", label: t("settings.about.on") },
                  ]}
                  onChange={(v) => void pickDevMode(v)}
                  disabled={busy}
                />
              </SettingRow>
            </div>
          </section>
        )}

        {error && <div className="text-destructive text-sm">{error}</div>}
      </div>
    </div>
  );
};
