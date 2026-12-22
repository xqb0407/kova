"use client";

import { useCallback, useEffect, useRef, useState, type FC } from "react";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import { saveBrowserConfig, useBrowserConfig } from "@/lib/settings/browser-config";
import { isDesktop } from "@/lib/desktop-env";
import { ComputerControlSettings } from "./computer-control-settings";

const desktopCore = () => import("@/desktop-bridge/core");

/** 单个配置档的导入计数（与主进程 browser-import / browser-logins 的 profiles
 *  条目同形）：cookie 侧按域名给 domains，密码侧按 origin 给 origins。 */
type ImportProfileSummary = {
  browser: string;
  profile: string;
  imported: number;
  skipped: number;
  domains?: string[];
  origins?: string[];
};

/** 导入摘要（与主进程 browser-import / browser-logins 的返回同形）：只有计数、
 *  配置档与涉及的站点——cookie 值/密码永远不出主进程。 */
type ImportSummary = {
  /** 是否只统计不写入；设置页走的是一键导入，恒为 false */
  dryRun: boolean;
  profiles: ImportProfileSummary[];
  totalImported: number;
  totalSkipped: number;
  notes: string[];
  /** Windows 上浏览器运行时会独占锁住 cookie 库：true 表示"等用户退出浏览器" */
  locked?: boolean;
};

/** 把两份摘要压成"涉及多少配置档、哪些站点"：只统计真正导入了内容的配置档，
 *  站点清单交给调用方截取展示（几十个域名不能一次全塞进 toast）。 */
function importScope(
  cookies: ImportSummary,
  logins: ImportSummary,
): { profiles: number; sites: string[] } {
  const profiles = new Set<string>();
  const sites = new Set<string>();
  for (const p of [...(cookies.profiles ?? []), ...(logins.profiles ?? [])]) {
    if (!p || p.imported <= 0) continue;
    profiles.add(`${p.browser}/${p.profile}`);
    for (const d of p.domains ?? []) if (d) sites.add(d);
    for (const o of p.origins ?? []) {
      if (!o) continue;
      try {
        sites.add(new URL(o).hostname);
      } catch {
        sites.add(o);
      }
    }
  }
  return { profiles: profiles.size, sites: [...sites].sort() };
}

/** 已存密码（fill-only）：只有站点与账号 */
type SavedLoginRow = { origin: string; username: string; updatedAt: number };

/** agent 站点授权记录（per-host）。capability 是带前缀的键
 *  （`agent.evaluate` / `agent.console` / `agent.network`，见主进程
 *  browser-debug-policy 的 AGENT_DEBUG_PERMISSION），显示前要剥掉前缀再查 i18n。
 *  state=ask 是显式记录（每次询问），没有记录才是默认放行。 */
type ConsentRow = { origin: string; capability: string; state: "allow" | "deny" | "ask" };

/** 仅本次会话有效的授权（未落盘）：主进程在 browser_debug_consent_list 的返回值
 *  里以 sessionGrants 给出，用户在这里可以单独撤销。 */
type SessionGrantRow = { origin: string; capability: string };

/** 剥掉站点权限键的 `agent.` 前缀，得到 i18n 用的能力名 */
const bareCapability = (capability: string): string =>
  capability.startsWith("agent.") ? capability.slice("agent.".length) : capability;

/** 有中文/英文词条的能力（缺词条时回退显示裸能力名，不硬编文案） */
const KNOWN_CAPABILITIES = new Set(["evaluate", "console", "network"]);

/**
 * browser_debug_consent_list 的两种回程都认：老版本直接是站点记录数组；
 * 新版本是 `{ grants, sessionGrants }`（sessionGrants = 仅本次会话的临时授权）。
 * 缺字段一律按空数组，网页端/命令缺失时不至于整块空白报错。
 */
function parseConsentList(raw: unknown): {
  grants: ConsentRow[];
  sessionGrants: SessionGrantRow[];
} {
  const asGrants = (value: unknown): ConsentRow[] =>
    Array.isArray(value) ? (value as ConsentRow[]) : [];
  if (Array.isArray(raw)) return { grants: asGrants(raw), sessionGrants: [] };
  const obj = (raw ?? {}) as {
    grants?: unknown;
    consents?: unknown;
    sessionGrants?: unknown;
  };
  const sessionGrants = Array.isArray(obj.sessionGrants)
    ? (obj.sessionGrants as SessionGrantRow[]).filter(
        (row) => typeof row?.origin === "string" && typeof row?.capability === "string",
      )
    : [];
  return { grants: asGrants(obj.grants ?? obj.consents), sessionGrants };
}

/**
 * 电脑控制页（设置 → 智能体 → 电脑控制）。
 *
 * 把「AI 能操作什么」收在同一页：应用内的浏览器（网页）与本机桌面窗口。
 * 上半屏是本机桌面授权（屏幕截图、只读投屏总开关，见 computer-control-settings），
 * 下半屏是浏览器这个"AI 在应用自己的窗口里操作第三方网页"的面——能力开关、
 * 登录态导入、数据清理与逐站点授权是同一件事的四个面，放一起用户才看得全
 * "我到底放开了多少"。
 *
 * 事实源：能力开关在 sidecar（SQLite kv，browser_* 工具 execute 实时门控，这里
 * 只做镜像）；导入摘要、已存密码与站点授权都来自主进程命令。
 */
export const BrowserSettings: FC = () => {
  const t = useT();
  const browserTools = useBrowserConfig();
  /** 数据清理：进行中的操作（按钮置灰防重复点击）与"清除全部"二次确认 */
  const [clearing, setClearing] = useState<"cache" | "all" | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [logins, setLogins] = useState<SavedLoginRow[]>([]);
  /** 密码库文件损坏：主进程按空库处理（不阻塞 fill，也不阻塞重新导入），
   *  但界面必须让用户知道"为什么已存密码忽然空了" */
  const [loginsCorrupted, setLoginsCorrupted] = useState(false);
  /** 损坏 toast 的一次性闸门（组件挂载期内） */
  const corruptedToastShown = useRef(false);
  const [consents, setConsents] = useState<ConsentRow[]>([]);
  /** 仅本次会话的临时授权（未落盘）：可在这里单独撤销 */
  const [sessionGrants, setSessionGrants] = useState<SessionGrantRow[]>([]);
  /** 新增改判表单：默认放行后，没有记录就没有行可改判——想收紧的人得有入口 */
  const [newOrigin, setNewOrigin] = useState("");
  const [newCapability, setNewCapability] = useState<"evaluate" | "console" | "network">(
    "evaluate",
  );
  const [newDecision, setNewDecision] = useState<"allow" | "deny" | "ask">("deny");
  const [importing, setImporting] = useState(false);
  const [confirmClearLogins, setConfirmClearLogins] = useState(false);

  const refreshIdentity = useCallback(async () => {
    if (!isDesktop()) return;
    try {
      const { invoke } = await desktopCore();
      const [nextLogins, rawConsents, loginsStatus] = await Promise.all([
        invoke<SavedLoginRow[]>("browser_logins_list").catch(() => [] as SavedLoginRow[]),
        invoke<unknown>("browser_debug_consent_list").catch(() => [] as ConsentRow[]),
        // 老版本宿主没有这条命令：缺省按"健康"处理，别让提示误报
        invoke<{ corrupted?: boolean }>("browser_logins_status").catch(() => null),
      ]);
      const parsed = parseConsentList(rawConsents);
      setLogins(Array.isArray(nextLogins) ? nextLogins : []);
      setConsents(parsed.grants);
      setSessionGrants(parsed.sessionGrants);
      const corrupted = loginsStatus?.corrupted === true;
      setLoginsCorrupted(corrupted);
      // 同一次挂载只打扰一次：区块里的 warning 常驻，toast 只负责"第一次看见"
      if (corrupted && !corruptedToastShown.current) {
        corruptedToastShown.current = true;
        toast.add({
          title: t("settings.browserControl.loginsStoreCorrupted"),
          description: t("settings.browserControl.loginsStoreCorruptedDesc"),
          type: "warning",
        });
      }
    } catch {
      /* 主进程不可用（网页端/沙箱）：保持空清单 */
    }
  }, [t]);

  useEffect(() => {
    void refreshIdentity();
  }, [refreshIdentity]);

  /** 走主进程的 session 清理（browser_clear_cache / browser_clear_data）：
   *  清渲染缓存保留登录态；清全部连 Cookie/站点数据一起清并重载面板。
   *  直接用资源管理器删磁盘目录在应用运行时清不干净（session 占着句柄）。 */
  const runClear = async (mode: "cache" | "all") => {
    if (clearing) return;
    setClearing(mode);
    try {
      const { invoke } = await desktopCore();
      await invoke(mode === "cache" ? "browser_clear_cache" : "browser_clear_data");
      toast.add({
        title:
          mode === "cache"
            ? t("settings.browserControl.cacheCleared")
            : t("settings.browserControl.dataCleared"),
        description: mode === "cache" ? undefined : t("settings.browserControl.dataClearedDesc"),
        type: "success",
      });
      if (mode === "all") await refreshIdentity();
    } catch {
      toast.error(t("settings.browserControl.clearFailed"));
    } finally {
      setClearing(null);
      setConfirmClearAll(false);
    }
  };

  /** 一次性导入（cookie 进隔离分区；密码走 safeStorage 加密落盘），一次点击
   *  两件事都做：串行调用，避免同时弹两次钥匙串授权。结果用一条 toast 回报
   *  两边的条数 + 导入范围（多少配置档/站点、前几个站点）+ 主进程给的说明
   *  （钥匙串被拒、版本过新跳过多少条这类）。 */
  const runImport = async () => {
    if (importing) return;
    setImporting(true);
    try {
      const { invoke } = await desktopCore();
      let cookies = await invoke<ImportSummary>("browser_import_cookies", {});
      let loginsSummary = await invoke<ImportSummary>("browser_import_logins", {});
      // Windows 上浏览器会独占锁住 cookie 库（连读都 EBUSY）。这里不等用户再点一次：
      // 提示一次后持续重试，用户按提示退出浏览器就会自动继续导入。
      if (cookies.locked || loginsSummary.locked) {
        toast.add({
          title: t("settings.browserControl.importWaiting"),
          description: t("settings.browserControl.importWaitingDesc"),
        });
      }
      for (let attempt = 0; attempt < 12 && (cookies.locked || loginsSummary.locked); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        cookies = await invoke<ImportSummary>("browser_import_cookies", {});
        loginsSummary = await invoke<ImportSummary>("browser_import_logins", {});
      }
      const notes = [...(cookies.notes ?? []), ...(loginsSummary.notes ?? [])];
      const scope = importScope(cookies, loginsSummary);
      const imported = cookies.totalImported + loginsSummary.totalImported;
      // 站点示例只列前 3 个：导入范围常常几十个域名，一次全塞进去没人看得完
      const sample = scope.sites.slice(0, 3).join(", ");
      const description = [
        t("settings.browserControl.importScope", {
          cookies: cookies.totalImported,
          logins: loginsSummary.totalImported,
          profiles: scope.profiles,
          sites: scope.sites.length,
        }),
        sample ? t("settings.browserControl.importScopeSample", { sample }) : "",
        ...notes,
      ]
        .filter(Boolean)
        .join(" ");
      if (imported > 0) {
        toast.add({
          title: t("settings.browserControl.importDone", {
            cookies: cookies.totalImported,
            logins: loginsSummary.totalImported,
          }),
          description,
          type: "success",
        });
      } else {
        toast.add({
          title: t("settings.browserControl.importNothing"),
          description,
          type: "warning",
        });
      }
      await refreshIdentity();
    } catch {
      toast.error(t("settings.browserControl.importFailed"));
    } finally {
      setImporting(false);
    }
  };

  const clearLogins = async () => {
    try {
      const { invoke } = await desktopCore();
      await invoke("browser_clear_logins");
      setConfirmClearLogins(false);
      await refreshIdentity();
      toast.add({ title: t("settings.browserControl.loginsCleared"), type: "success" });
    } catch {
      toast.error(t("settings.browserControl.actionFailed"));
    }
  };

  /** 三种都落盘（ask = 每次在面板里询问）；主进程同时撤掉该站点能力的会话临时授权 */
  const setConsent = async (row: ConsentRow, decision: "allow" | "deny" | "ask") => {
    try {
      const { invoke } = await desktopCore();
      await invoke("browser_debug_consent_set", {
        origin: row.origin,
        capability: row.capability,
        decision,
      });
      await refreshIdentity();
    } catch {
      toast.error(t("settings.browserControl.actionFailed"));
    }
  };

  /** 撤销「仅本次会话」的授权：按「改成每次询问」调用——主进程清掉该站点能力的
   *  会话级放行，并落一条 ask 记录（之后每次都在面板里问）。 */
  const revokeSessionGrant = async (row: SessionGrantRow) => {
    try {
      const { invoke } = await desktopCore();
      await invoke("browser_debug_consent_set", {
        origin: row.origin,
        capability: row.capability,
        decision: "ask",
      });
      await refreshIdentity();
    } catch {
      toast.error(t("settings.browserControl.actionFailed"));
    }
  };

  /** 新增一条站点改判：origin 必须是完整 http(s) 地址（主进程按 origin 归一） */
  const addConsent = async () => {
    const origin = newOrigin.trim();
    if (!origin) return;
    try {
      const { invoke } = await desktopCore();
      await invoke("browser_debug_consent_set", {
        origin,
        capability: `agent.${newCapability}`,
        decision: newDecision,
      });
      setNewOrigin("");
      await refreshIdentity();
    } catch {
      toast.error(t("settings.browserControl.actionFailed"));
    }
  };

  const capabilityLabel = (capability: string): string => {
    const bare = bareCapability(capability);
    return KNOWN_CAPABILITIES.has(bare)
      ? t(`settings.browserControl.capability.${bare}`)
      : bare;
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="flex w-full max-w-5xl flex-col gap-8 self-center px-8 py-8">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t("settings.browserControl.title")}</h1>
          <p className="text-muted-foreground mt-1 text-sm leading-relaxed">
            {t("settings.browserControl.desc")}
          </p>
        </div>

        {/* 本机桌面：投屏总开关与屏幕截图（越的是应用边界，授权对象不是网页，
            所以单独一节放在浏览器能力之前） */}
        <ComputerControlSettings />

        {/* 能力开关：浏览器驱动与像素截图。像素截图另起无头 Chrome 拍页面画面，
            只读 URL、不碰桌面，所以和浏览器驱动同组。 */}
        <section className="flex flex-col gap-2">
          <h3 className="flex items-center gap-1.5 pt-1 text-ui font-semibold">
            {t("settings.browserControl.ability")}
          </h3>
          <div className="bg-muted/50 divide-none flex flex-col rounded-2xl p-2">
            <SettingRow
              label={t("settings.browserControl.browserDrive")}
              desc={t("settings.browserControl.browserDriveDesc")}
            >
              <Switch
                checked={browserTools.enabled}
                onCheckedChange={(v) => {
                  saveBrowserConfig({ ...browserTools, enabled: v }).catch(() => {
                    toast.error(t("settings.agentConfig.saveFailed"));
                  });
                }}
              />
            </SettingRow>
            <SettingRow
              label={t("settings.browserControl.pixelShot")}
              desc={t("settings.browserControl.pixelShotDesc")}
            >
              <Switch
                checked={browserTools.pixelShot}
                onCheckedChange={(v) => {
                  saveBrowserConfig({ ...browserTools, pixelShot: v }).catch(() => {
                    toast.error(t("settings.agentConfig.saveFailed"));
                  });
                }}
              />
            </SettingRow>
          </div>
        </section>

        {/* 登录态导入：一次性把本机浏览器的 Cookie 与密码搬进面板的隔离分区，
            AI 打开这些站点时就是已登录态。 */}
        <section className="flex flex-col gap-2">
          <h3 className="flex items-center gap-1.5 pt-1 text-ui font-semibold">
            {t("settings.browserControl.identity")}
          </h3>
          <p className="text-muted-foreground text-sm leading-relaxed">
            {t("settings.browserControl.identityDesc")}
          </p>
          <div className="bg-muted/50 divide-none flex flex-col rounded-2xl p-2">
            <SettingRow
              label={t("settings.browserControl.importIdentity")}
              desc={t("settings.browserControl.importIdentityDesc")}
            >
              <Button
                variant="outline"
                className="bg-background"
                size="sm"
                disabled={importing || !isDesktop()}
                onClick={() => void runImport()}
              >
                {importing
                  ? t("settings.browserControl.importing")
                  : t("settings.browserControl.importAction")}
              </Button>
            </SettingRow>
            <SettingRow
              label={t("settings.browserControl.savedLogins", { count: logins.length })}
              desc={t("settings.browserControl.savedLoginsDesc")}
            >
              <Button
                variant="destructive"
                size="sm"
                disabled={logins.length === 0 || !isDesktop()}
                onClick={() => setConfirmClearLogins(true)}
              >
                {t("settings.browserControl.clearLogins")}
              </Button>
            </SettingRow>
          </div>
          {/* 密码库文件损坏：按空库处理 + 重新导入即可覆盖重建。不阻塞导入——
              导入本身就是把文件整体重写一遍（损坏的旧内容随之消失） */}
          {loginsCorrupted ? (
            <p
              role="status"
              className="bg-destructive/10 text-destructive rounded-2xl px-3 py-2 text-ui leading-5"
            >
              {t("settings.browserControl.loginsStoreCorrupted")}{" "}
              {t("settings.browserControl.loginsStoreCorruptedDesc")}
            </p>
          ) : null}
          {logins.length > 0 ? (
            <div className="bg-muted/30 flex max-h-48 flex-col gap-1 overflow-y-auto rounded-2xl px-3 py-2">
              {logins.map((login) => (
                <div
                  key={`${login.origin}|${login.username}`}
                  className="flex items-center justify-between gap-3 text-ui leading-5"
                >
                  <span className="truncate font-medium">{login.origin}</span>
                  <span className="text-muted-foreground shrink-0 truncate">{login.username}</span>
                </div>
              ))}
            </div>
          ) : null}
        </section>

        {/* 浏览器数据：与上面的能力开关不同，这组是数据管理（不涉及 AI 授权）。
            清缓存保留登录态；清全部连 Cookie/站点数据一起清、所有网站退出登录 */}
        <section className="flex flex-col gap-2">
          <h3 className="flex items-center gap-1.5 pt-1 text-ui font-semibold">
            {t("settings.browserControl.browserData")}
          </h3>
          <p className="text-muted-foreground text-sm leading-relaxed">
            {t("settings.browserControl.browserDataDesc")}
          </p>
          <div className="bg-muted/50 divide-none flex flex-col rounded-2xl p-2">
            <SettingRow
              label={t("settings.browserControl.clearCache")}
              desc={t("settings.browserControl.clearCacheDesc")}
            >
              <Button
                variant="outline"
                className="bg-background"
                size="sm"
                disabled={clearing !== null || !isDesktop()}
                onClick={() => void runClear("cache")}
              >
                {clearing === "cache"
                  ? t("settings.browserControl.clearing")
                  : t("settings.browserControl.clearCacheAction")}
              </Button>
            </SettingRow>
            <SettingRow
              label={t("settings.browserControl.clearAll")}
              desc={t("settings.browserControl.clearAllDesc")}
            >
              <Button
                variant="destructive"
                size="sm"
                disabled={clearing !== null || !isDesktop()}
                onClick={() => setConfirmClearAll(true)}
              >
                {clearing === "all"
                  ? t("settings.browserControl.clearing")
                  : t("settings.browserControl.clearAllAction")}
              </Button>
            </SettingRow>
          </div>
        </section>

        {/* agent 站点授权：默认全部放行；这里的记录用来按站点收紧（禁止 / 每次询问） */}
        <section className="flex flex-col gap-2">
          <h3 className="flex items-center gap-1.5 pt-1 text-ui font-semibold">
            {t("settings.browserControl.consent")}
          </h3>
          <p className="text-muted-foreground text-sm leading-relaxed">
            {t("settings.browserControl.consentDesc")}
          </p>
          <div className="bg-muted/50 divide-none flex flex-col rounded-2xl p-2">
            {consents.length === 0 && sessionGrants.length === 0 ? (
              <p className="text-muted-foreground px-3 py-2 text-ui leading-5">
                {t("settings.browserControl.consentEmpty")}
              </p>
            ) : null}
            {consents.map((row) => (
              <div
                key={`${row.origin}|${row.capability}`}
                className="flex min-h-11 items-center justify-between gap-4 rounded-xl px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{row.origin}</div>
                  <div className="text-muted-foreground text-ui leading-5">
                    {capabilityLabel(row.capability)}
                  </div>
                </div>
                <div className="shrink-0">
                  <Select
                    value={row.state}
                    onValueChange={(v) => void setConsent(row, v as "allow" | "deny" | "ask")}
                    items={[
                      { value: "allow", label: t("settings.browserControl.consentAllow") },
                      { value: "deny", label: t("settings.browserControl.consentDeny") },
                      { value: "ask", label: t("settings.browserControl.consentAsk") },
                    ]}
                  >
                    <SelectTrigger size="sm" className="bg-background w-28 border">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="allow">
                        {t("settings.browserControl.consentAllow")}
                      </SelectItem>
                      <SelectItem value="deny">
                        {t("settings.browserControl.consentDeny")}
                      </SelectItem>
                      <SelectItem value="ask">
                        {t("settings.browserControl.consentAsk")}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ))}
            {/* 会话级授权：只在本次会话有效，没有落盘记录可选"允许/禁止"，
                所以给的是撤销入口（改判为每次询问） */}
            {sessionGrants.length > 0 ? (
              <>
                <p className="text-muted-foreground px-3 pt-2 pb-1 text-ui leading-5">
                  {t("settings.browserControl.sessionGrantsHint")}
                </p>
                {sessionGrants.map((row) => (
                  <div
                    key={`session|${row.origin}|${row.capability}`}
                    className="flex min-h-11 items-center justify-between gap-4 rounded-xl px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium">{row.origin}</span>
                        <span className="bg-muted text-muted-foreground shrink-0 rounded-full px-2 py-0.5 text-[11px] leading-4">
                          {t("settings.browserControl.sessionOnly")}
                        </span>
                      </div>
                      <div className="text-muted-foreground text-ui leading-5">
                        {capabilityLabel(row.capability)}
                      </div>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      className="bg-background shrink-0"
                      onClick={() => void revokeSessionGrant(row)}
                    >
                      {t("settings.browserControl.revoke")}
                    </Button>
                  </div>
                ))}
              </>
            ) : null}
            {/* 默认放行后，没有记录就没有行可改判——想收紧的人必须有个显式入口 */}
            <div className=" mt-1 flex flex-wrap items-center justify-between gap-2  px-3 pt-2 pb-1">
              <Input
                value={newOrigin}
                onChange={(e) => setNewOrigin(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void addConsent();
                }}
                placeholder={t("settings.browserControl.consentOriginPlaceholder")}
                aria-label={t("settings.browserControl.consentOriginLabel")}
                className="bg-background  h-8  flex-1 border-none! min-w-0 flex-1 text-sm"
              />
          <div className="flex items-center flex-wrap gap-2">
                <Select
                value={newCapability}
                onValueChange={(v) =>
                  setNewCapability(v as "evaluate" | "console" | "network")
                }
                items={(["evaluate", "console", "network"] as const).map((capability) => ({
                  value: capability,
                  label: capabilityLabel(`agent.${capability}`),
                }))}
              >
                <SelectTrigger size="sm" className="bg-background  w-auto">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(["evaluate", "console", "network"] as const).map((capability) => (
                    <SelectItem key={capability} value={capability}>
                      {capabilityLabel(`agent.${capability}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={newDecision}
                onValueChange={(v) => setNewDecision(v as "allow" | "deny" | "ask")}
                items={[
                  { value: "allow", label: t("settings.browserControl.consentAllow") },
                  { value: "deny", label: t("settings.browserControl.consentDeny") },
                  { value: "ask", label: t("settings.browserControl.consentAsk") },
                ]}
              >
                <SelectTrigger size="sm" className="bg-background border-none! w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="allow">
                    {t("settings.browserControl.consentAllow")}
                  </SelectItem>
                  <SelectItem value="deny">
                    {t("settings.browserControl.consentDeny")}
                  </SelectItem>
                  <SelectItem value="ask">
                    {t("settings.browserControl.consentAsk")}
                  </SelectItem>
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                size="sm"
                className="bg-background ml-auto shrink-0"
                disabled={!newOrigin.trim() || !isDesktop()}
                onClick={() => void addConsent()}
              >
                {t("settings.browserControl.consentAdd")}
              </Button>
          </div>
            </div>
          </div>
        </section>

        {!isDesktop() ? (
          <p className="text-muted-foreground text-ui leading-5">
            {t("settings.browserControl.webOnlyHint")}
          </p>
        ) : null}
      </div>

      {/* 「清除全部」二次确认：不可撤销 + 会退出所有登录，值得一次停顿 */}
      <AlertDialog open={confirmClearAll} onOpenChange={setConfirmClearAll}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.browserControl.clearAllConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.browserControl.clearAllConfirmDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="default" disabled={clearing !== null}>
              {t("settings.browserControl.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              size="default"
              disabled={clearing !== null}
              onClick={() => void runClear("all")}
            >
              {clearing === "all"
                ? t("settings.browserControl.clearing")
                : t("settings.browserControl.clearAllAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 「清空密码库」二次确认：密码只存在本机，清了要重新导入 */}
      <AlertDialog open={confirmClearLogins} onOpenChange={setConfirmClearLogins}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings.browserControl.clearLoginsConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.browserControl.clearLoginsConfirmDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="default">{t("settings.browserControl.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" size="default" onClick={() => void clearLogins()}>
              {t("settings.browserControl.clearLogins")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};
