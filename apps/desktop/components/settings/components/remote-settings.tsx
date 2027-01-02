"use client";

import { useCallback, useEffect, useMemo, useState, type FC, type ReactNode } from "react";
import { invoke } from "@/desktop-bridge/core";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { isDesktop } from "@/lib/desktop-env";
import { copyText, encodePairPayload, type PairPayload } from "@/lib/remote";
import { QRCodeSVG } from "qrcode.react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  Loader2Icon,
  RefreshCwIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Segmented } from "@/components/custom-ui/segmented";
import { useT } from "@/lib/i18n";
import InputCopy from "@/components/ui/input-copy";

type RemoteStatus = {
  running: boolean;
  port: number | null;
  /** 持久化的端口模式：fixed = 固定端口，random = 每次开启由系统随机分配 */
  portMode: "fixed" | "random";
  /** 持久化的固定端口号（随机模式下保留，切回固定端口时回填） */
  fixedPort: number;
  code: string | null;
  connections: number;
  /** 绑定模式：true = 局域网可达（0.0.0.0），false = 仅本机（127.0.0.1） */
  lan: boolean;
  /** 局域网 WS 地址列表（ws://ip:port/ws，主网卡优先；仅本机时为回环地址） */
  lanAddresses: string[];
  /** 浏览器预览地址列表（http://ip:port，主网卡优先；仅本机时为回环地址） */
  httpAddresses: string[];
};

/** 隧道状态（主进程 tunnel.ts） */
type TunnelStatus = {
  /** stopped | starting | running | error */
  state: "stopped" | "starting" | "running" | "error";
  /** 公网地址（quick 为 trycloudflare 随机域名，named 为固定域名 https URL） */
  url: string | null;
  port: number | null;
  binaryPath: string | null;
  /** custom | path | common | app-data */
  binarySource: string | null;
  binaryExists: boolean;
  error: string | null;
  logTail: string[];
  /** 当前选择的隧道模式 */
  mode?: "quick" | "named";
  /** 正在运行的实例模式 */
  activeMode?: "quick" | "named";
  namedHostname?: string;
  hasToken?: boolean;
  /** 本地回源中继地址（填到 Cloudflare 后台 Public Hostname 的 Service） */
  relayServiceUrl?: string;
  namedUrl?: string | null;
};

/** cloudflared 下载进度（Rust `tunnel:download` 事件；语义对齐 backup:progress） */
type TunnelDownload = {
  /** resolve | download | verify | install | done | error */
  phase: string;
  done: number;
  total: number;
  message: string;
};

const DOWNLOAD_PHASE_KEY: Record<string, string> = {
  resolve: "remote.settings.downloadPhaseResolve",
  download: "remote.settings.downloadPhaseDownload",
  verify: "remote.settings.downloadPhaseVerify",
  install: "remote.settings.downloadPhaseInstall",
};

/** 卡片统一两层结构：灰底外壳 + 白色内嵌面板，和设置页其余卡片保持同一套层次 */
const Card: FC<{ className?: string; children: ReactNode }> = ({
  className,
  children,
}) => (
  <div className="rounded-2xl bg-muted/40 p-1.5">
    <div className={cn("rounded-xl bg-background", className)}>{children}</div>
  </div>
);

type StatusTone = "on" | "off" | "warn" | "error";

/** 状态胶囊：圆点 + 文案，替代裸圆点和散落的颜色判断 */
const StatusChip: FC<{ tone: StatusTone; label: string }> = ({ tone, label }) => (
  <span
    className={cn(
      "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-ui leading-5 font-medium",
      tone === "on" && "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
      tone === "off" && "bg-muted-foreground/10 text-muted-foreground",
      tone === "warn" && "bg-amber-500/10 text-amber-600 dark:text-amber-400",
      tone === "error" && "bg-destructive/10 text-destructive",
    )}
  >
    <span
      className={cn(
        "size-1.5 rounded-full",
        tone === "on" && "bg-emerald-500",
        tone === "off" && "bg-muted-foreground/40",
        tone === "warn" && "bg-amber-500",
        tone === "error" && "bg-destructive",
      )}
    />
    {label}
  </span>
);

/** 远程访问页：启停 WS 网关、扫码/配对码、局域网地址。
 *  embedded=true（「远程」主区页签复用）：去掉自带标题与外层留白/限宽，
 *  版式交给宿主容器，避免双标题与大块空白。 */
export const RemoteSettings: FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const t = useT();
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [tunnel, setTunnel] = useState<TunnelStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  /** 命名隧道表单草稿 */
  const [hostnameDraft, setHostnameDraft] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  /** 端口配置草稿：模式可先在本地点选（选固定端口后手动输号再应用），输入框与就地错误 */
  const [portModeDraft, setPortModeDraft] = useState<"fixed" | "random">("random");
  const [portDraft, setPortDraft] = useState("8787");
  const [portBusy, setPortBusy] = useState(false);
  const [portError, setPortError] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [namedSavedTip, setNamedSavedTip] = useState(false);
  /** 公网访问区块的就地错误提示（显示在卡片内部，而不是页面底部看不见的位置） */
  const [tunnelError, setTunnelError] = useState<string | null>(null);
  const tunnelMode: "quick" | "named" = tunnel?.mode === "named" ? "named" : "quick";
  /** 网关相关操作（启停/绑定/端口/撤销）任一进行中都锁住网关区控件，避免并发重启 */
  const gatewayBusy = busy || portBusy;

  /** 隧道处于活动态（启动中/运行中）：轮询开关与按钮文案共用 */
  const tunnelActive =
    tunnel?.state === "running" || tunnel?.state === "starting";
  /** 当前真正在运行的隧道模式：未运行时跟随选中的 tunnelMode（须在 tunnelActive 之后声明） */
  const activeTunnelMode: "quick" | "named" = tunnelActive ? (tunnel?.activeMode ?? tunnelMode) : tunnelMode;
  /** 选中页签模式与正在运行的模式不一致（如切到 named 页签准备配置，但 quick 隧道还在跑） */
  const modeMismatch = tunnelActive && activeTunnelMode !== tunnelMode;

  // 后端持久化的域名变化时同步进输入框（不覆盖用户正在输入的草稿由下方保存后清空 token 配合）
  useEffect(() => {
    setHostnameDraft(tunnel?.namedHostname ?? "");
  }, [tunnel?.namedHostname]);
  // 后端持久化的固定端口变化时同步进输入框（首屏水合 / 应用成功后）
  useEffect(() => {
    if (status?.fixedPort != null) setPortDraft(String(status.fixedPort));
  }, [status?.fixedPort]);
  // 后端持久化的端口模式变化时同步到分段控件（首屏水合 / 应用成功后）
  useEffect(() => {
    if (status?.portMode) setPortModeDraft(status.portMode);
  }, [status?.portMode]);
  /** cloudflared 下载进度（事件驱动；一次性动作，不进 /status 轮询） */
  const [download, setDownload] = useState<TunnelDownload | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!isDesktop()) return;
    invoke<RemoteStatus>("pi_remote_status")
      .then(setStatus)
      .catch((err) =>
        setError(err instanceof Error ? err.message : String(err)),
      );
    // 隧道状态单独拉：失败不影响页面其余部分
    invoke<TunnelStatus>("pi_tunnel_status")
      .then(setTunnel)
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // 下载进度事件 + 隧道状态主动推送（ready/error/stop 即时反映，二维码无需等 3 秒轮询）
  useEffect(() => {
    if (!isDesktop()) return;
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    void import("@/desktop-bridge/event").then(({ listen }) => {
      const track = (p: Promise<() => void>) =>
        p.then((u) => {
          if (disposed) u();
          else unlisteners.push(u);
        });
      track(listen<TunnelDownload>("tunnel:download", (e) => setDownload(e.payload)));
      track(listen<TunnelStatus>("tunnel:status", (e) => {
        if (e.payload) setTunnel(e.payload);
      }));
    });
    return () => {
      disposed = true;
      for (const u of unlisteners) u();
    };
  }, []);

  // 轻量轮询：网关运行中刷新连接数；隧道启动中/运行中刷新地址与状态
  useEffect(() => {
    if (!status?.running && !tunnelActive) return;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [status?.running, tunnelActive, load]);

  const toggle = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      if (status?.running) {
        await invoke("pi_remote_stop");
      } else {
        await invoke("pi_remote_start", { port: null });
      }
      setStatus(await invoke<RemoteStatus>("pi_remote_status"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [status?.running]);

  const refreshCode = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const code = await invoke<string>("pi_remote_refresh_code");
      setStatus((s) => (s ? { ...s, code } : s));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  /** 切换绑定模式：Rust 端持久化并在网关运行中就地重启（配对码同步重置） */
  const applyLan = useCallback(async (lan: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await invoke<RemoteStatus>("pi_remote_start", { port: null, lan }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  /** 校验固定端口输入：1–65535 的十进制整数（拒绝负数/小数/字母/空值） */
  const parsePortDraft = useCallback((): number | null => {
    const raw = portDraft.trim();
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < 1 || n > 65535) {
      setPortError(t("remote.settings.portInvalid"));
      return null;
    }
    return n;
  }, [portDraft, t]);

  /** 保存/应用端口配置：未开启时只保存；运行中应用到新端口会重启网关（配对码重置） */
  const applyPortConfig = useCallback(
    async (mode: "fixed" | "random", port?: number) => {
      if (busy || portBusy) return;
      setPortBusy(true);
      setPortError(null);
      try {
        setStatus(
          await invoke<RemoteStatus>("pi_remote_set_port_config", {
            mode,
            ...(port != null ? { port } : {}),
          }),
        );
      } catch (err) {
        setPortError(err instanceof Error ? err.message : String(err));
        // 切「随机端口」失败（如网关重启异常）：回到后端真实模式，避免分段器停在一个没有「应用」按钮可重试的假状态
        if (mode === "random") setPortModeDraft(status?.portMode ?? "random");
      } finally {
        setPortBusy(false);
      }
    },
    [busy, portBusy, status?.portMode],
  );

  /** 切换端口模式：选「随机端口」立即保存并应用；选「固定端口」只展开输入框，等手动输号后点应用 */
  const switchPortMode = useCallback(
    (mode: "fixed" | "random") => {
      if (busy || portBusy) return;
      setPortModeDraft(mode);
      setPortError(null);
      if (mode === "fixed") {
        // 从随机切到固定：回填上一次保存的固定端口，不自动提交（可能被占用或需要改成别的端口）
        if ((status?.portMode ?? "random") !== "fixed") {
          setPortDraft(String(status?.fixedPort ?? 8787));
        }
        return;
      }
      // 切回随机：若后端本来就是随机（只是本地展开过固定端口输入），只收起输入框
      if ((status?.portMode ?? "random") === "random") return;
      void applyPortConfig("random");
    },
    [busy, portBusy, status?.portMode, status?.fixedPort, applyPortConfig],
  );

  /** 应用固定端口（输入框「应用」/ 回车） */
  const applyFixedPort = useCallback(() => {
    if (busy || portBusy) return;
    const port = parsePortDraft();
    if (port === null) return;
    void applyPortConfig("fixed", port);
  }, [busy, portBusy, parsePortDraft, applyPortConfig]);

  /** 撤销全部已配对设备：删除长效 token 并踢掉所有在连（需重新扫码配对） */
  const revokeAll = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await invoke<RemoteStatus>("pi_remote_revoke"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const copy = useCallback(async (text: string) => {
    if (await copyText(text)) {
      setCopied(text);
      setTimeout(() => setCopied((c) => (c === text ? null : c)), 1500);
    }
  }, []);

  const loadTunnel = useCallback(() => {
    if (!isDesktop()) return;
    invoke<TunnelStatus>("pi_tunnel_status")
      .then(setTunnel)
      .catch(() => {});
  }, []);

  /** 启停隧道（按当前选中的 quick / named 模式）；失败就地显示在公网访问卡片内 */
  const toggleTunnel = useCallback(async () => {
    setTunnelBusy(true);
    setTunnelError(null);
    setNamedSavedTip(false);
    try {
      if (tunnelActive) {
        setTunnel(await invoke<TunnelStatus>("pi_tunnel_stop"));
      } else if (tunnelMode === "named") {
        if (!(tunnel?.namedHostname ?? "").trim()) {
          setTunnelError(t("remote.settings.namedErrHostname"));
          return;
        }
        if (!tunnel?.hasToken) {
          setTunnelError(t("remote.settings.namedErrToken"));
          return;
        }
        setTunnel(await invoke<TunnelStatus>("pi_tunnel_start", { mode: "named" }));
      } else {
        setTunnel(await invoke<TunnelStatus>("pi_tunnel_start", { mode: "quick" }));
      }
    } catch (err) {
      setTunnelError(err instanceof Error ? err.message : String(err));
      loadTunnel();
    } finally {
      setTunnelBusy(false);
    }
  }, [tunnelActive, tunnelMode, tunnel?.namedHostname, tunnel?.hasToken, loadTunnel, t]);

  /** 切换隧道模式（仅记录偏好；若目标模式已具备启动条件且隧道在跑则就地重启） */
  const switchTunnelMode = useCallback(async (mode: "quick" | "named") => {
    if (mode === tunnelMode) return;
    setTunnelBusy(true);
    setTunnelError(null);
    setNamedSavedTip(false);
    try {
      const next = await invoke<TunnelStatus>("pi_tunnel_set_mode", { mode });
      setTunnel(next);
      if (next.state === "error" && next.error) setTunnelError(next.error);
    } catch (err) {
      setTunnelError(err instanceof Error ? err.message : String(err));
      loadTunnel();
    } finally {
      setTunnelBusy(false);
    }
  }, [tunnelMode, loadTunnel]);

  /** 保存固定域名与 Token（token 留空 = 保留已保存的），并按需启动/重启隧道 */
  const saveNamedConfig = useCallback(async () => {
    const host = hostnameDraft.trim();
    const tok = tokenDraft.trim();
    if (!host) {
      setTunnelError(t("remote.settings.namedErrHostname"));
      setNamedSavedTip(false);
      return;
    }
    if (!tok && !tunnel?.hasToken) {
      setTunnelError(t("remote.settings.namedErrToken"));
      setNamedSavedTip(false);
      return;
    }
    setTunnelBusy(true);
    setTunnelError(null);
    setNamedSavedTip(false);
    try {
      const next = await invoke<TunnelStatus>("pi_tunnel_save_named_config", {
        hostname: host,
        token: tok || undefined,
        setActive: true,
      });
      setTunnel(next);
      if (next.state === "error" && next.error) {
        // 配置已落库但隧道没拉起来（例如 cloudflared 缺失）：只展示错误，不显示误导性的绿色「已保存」
        setTunnelError(next.error);
        return;
      }
      setTokenDraft("");
      setNamedSavedTip(true);
    } catch (err) {
      setTunnelError(err instanceof Error ? err.message : String(err));
      loadTunnel();
    } finally {
      setTunnelBusy(false);
    }
  }, [hostnameDraft, tokenDraft, tunnel?.hasToken, loadTunnel, t]);

  /** 清除已保存的 Tunnel Token（同时停掉正在运行的命名隧道） */
  const clearNamedToken = useCallback(async () => {
    setTunnelBusy(true);
    setTunnelError(null);
    try {
      setTunnel(await invoke<TunnelStatus>("pi_tunnel_clear_token"));
      setTokenDraft("");
      setNamedSavedTip(false);
    } catch (err) {
      setTunnelError(err instanceof Error ? err.message : String(err));
      loadTunnel();
    } finally {
      setTunnelBusy(false);
    }
  }, [loadTunnel]);

  /** 一键下载 cloudflared（GitHub Releases，sha256 校验通过才安装）；进度走 tunnel:download 事件 */
  const downloadCloudflared = useCallback(async () => {
    setTunnelBusy(true);
    setError(null);
    setDownload({ phase: "resolve", done: 0, total: 0, message: t("remote.settings.downloadStarting") });
    try {
      setTunnel(await invoke<TunnelStatus>("pi_tunnel_download"));
      setDownload(null);
    } catch (err) {
      // 失败原因通常已由 tunnel:download 的 error 阶段发来；命令级失败这里兜底
      const msg = err instanceof Error ? err.message : String(err);
      setDownload((d) =>
        d?.phase === "error" ? d : { phase: "error", done: 0, total: 0, message: msg },
      );
      loadTunnel();
    } finally {
      setTunnelBusy(false);
    }
  }, [loadTunnel, t]);

  /** 手动指定 cloudflared 路径（自动解析不到时用；点「恢复自动」传 null 清除） */
  const setCloudflaredPath = useCallback(
    async (path: string | null) => {
      setTunnelBusy(true);
      setError(null);
      try {
        setTunnel(
          await invoke<TunnelStatus>("pi_tunnel_set_binary", { path }),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setTunnelBusy(false);
      }
    },
    [],
  );

  const pickCloudflared = useCallback(async () => {
    try {
      const { open } = await import("@/desktop-bridge/plugin-dialog");
      const picked = await open({
        directory: false,
        multiple: false,
        title: t("remote.settings.pickBinaryTitle"),
      });
      if (typeof picked === "string") await setCloudflaredPath(picked);
    } catch {
      // 非 桌面壳环境：无原生文件选择器
    }
  }, [setCloudflaredPath, t]);

  /** 隧道运行中的公网地址：二维码与地址列表优先用它（不在同一网络也能连） */
  const tunnelUrl = tunnel?.state === "running" ? tunnel.url : null;

  // 二维码内容：公网地址优先，其次本机预览地址（扫码直达），都没有时退回配置 JSON
  const qr = useMemo(() => {
    if (!status?.running || !status.code) return null;
    const host = tunnelUrl
      ? `${tunnelUrl.replace(/^https:/, "wss:")}/ws`
      : (status.lanAddresses[0] ?? `ws://127.0.0.1:${status.port ?? 8787}/ws`);
    const data: PairPayload = { v: 1, host, code: status.code };
    const preview = tunnelUrl ?? status.httpAddresses[0];
    if (preview) {
      return {
        value: `${preview}/#h=${encodePairPayload(data)}`,
        direct: true,
      };
    }
    return { value: JSON.stringify(data), direct: false };
  }, [
    status?.running,
    status?.code,
    status?.lanAddresses,
    status?.httpAddresses,
    status?.port,
    tunnelUrl,
  ]);

  if (!isDesktop()) {
    return (
      <div className="text-muted-foreground p-8 text-sm">
        {t("remote.settings.desktopOnly")}
      </div>
    );
  }

  const running = status?.running ?? false;
  const trimmedPortDraft = portDraft.trim();
  const portDraftNumber = Number(trimmedPortDraft);
  const portDraftValid =
    /^\d+$/.test(trimmedPortDraft) &&
    portDraftNumber >= 1 &&
    portDraftNumber <= 65535;
  const portDraftError =
    trimmedPortDraft !== "" && !portDraftValid
      ? t("remote.settings.portInvalid")
      : null;
  const shownPortError = portDraftError ?? portError;
  /** 地址列表：隧道在线时公网地址排在最前（能连的场景优先展示） */
  const httpAddrs = [tunnelUrl, ...(status?.httpAddresses ?? [])].filter(
    (a): a is string => Boolean(a),
  );
  const wsAddrs = [
    tunnelUrl ? `${tunnelUrl.replace(/^https:/, "wss:")}/ws` : null,
    ...(status?.lanAddresses ?? []),
  ].filter((a): a is string => Boolean(a));
  const tunnelSummary = !running
    ? t("remote.settings.tunnelSummaryGatewayOff")
    : !tunnel?.binaryExists
      ? t("remote.settings.tunnelSummaryNoBinary")
      : tunnel?.state === "starting"
        ? t("remote.settings.tunnelSummaryStarting")
        : tunnel?.state === "running"
          ? activeTunnelMode === "named"
            ? t("remote.settings.namedTunnelSummaryRunning", { port: tunnel.port ?? "-" })
            : t("remote.settings.tunnelSummaryRunning", { port: tunnel.port ?? "-" })
          : tunnel?.state === "error"
            ? t("remote.settings.tunnelSummaryError")
            : tunnelMode === "named"
              ? t("remote.settings.namedTunnelSummaryIdle")
              : t("remote.settings.tunnelSummaryIdle");
  /** 下载百分比（总量未知时 null，UI 退化为不确定态文案） */
  const downloadPct =
    download && download.total > 0
      ? Math.min(100, Math.round((download.done / download.total) * 100))
      : null;

  return (
    <div className={cn("flex flex-col gap-8", !embedded && "h-full overflow-y-auto")}>
      <div
        className={cn(
          "flex w-full flex-col gap-8",
          // 独立页（设置页）自管限宽与留白；嵌入模式交给宿主
          !embedded && "max-w-5xl self-center px-8 py-8",
        )}
      >
        {!embedded && <h1 className="text-2xl font-bold tracking-tight">{t("remote.settings.title")}</h1>}

        {/* 远程网关 */}
        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold">{t("remote.settings.gatewayTitle")}</h2>
            <Button
              size="sm"
              variant={running ? "outline" : "default"}
              disabled={gatewayBusy}
              onClick={() => void toggle()}
            >
              {running ? t("common.action.disable") : t("common.action.enable")}
            </Button>
          </div>
          <Card className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0">
              <div className="text-sm font-medium">{t("remote.settings.gatewayStatus")}</div>
              <div className="text-muted-foreground truncate text-sm">
                {running
                  ? t("remote.settings.gatewayRunning", {
                      port: status?.port ?? "-",
                      connections: status?.connections ?? 0,
                      scope: t(status?.lan ? "remote.settings.scopeLan" : "remote.settings.scopeLocal"),
                    })
                  : t("remote.settings.gatewayIdle")}
              </div>
            </div>
            <StatusChip
              tone={running ? "on" : "off"}
              label={running ? t("remote.settings.statusRunning") : t("remote.settings.statusClosed")}
            />
          </Card>
          {/* 监听端口配置：固定端口 / 随机端口（各数据目录独立保存） */}
          <Card className="flex flex-col gap-2.5 px-4 py-3.5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{t("remote.settings.portLabel")}</div>
                <div
                  id="remote-gateway-port-desc"
                  className="text-muted-foreground text-ui leading-5 text-pretty"
                >
                  {t("remote.settings.portDesc")}
                </div>
              </div>
              <Segmented
                value={portModeDraft}
                options={[
                  { value: "fixed", label: t("remote.settings.portModeFixed") },
                  { value: "random", label: t("remote.settings.portModeRandom") },
                ]}
                onChange={switchPortMode}
                ariaLabel={t("remote.settings.portLabel")}
                describedBy="remote-gateway-port-desc"
                disabled={gatewayBusy || !status}
              />
            </div>
            {portModeDraft === "fixed" ? (
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <Input
                    id="remote-gateway-port"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="8787"
                    value={portDraft}
                    aria-label={t("remote.settings.portLabel")}
                    aria-invalid={shownPortError ? true : undefined}
                    aria-describedby={
                      shownPortError
                        ? "remote-gateway-port-error"
                        : "remote-gateway-port-desc"
                    }
                    onChange={(e) => {
                      setPortDraft(e.target.value);
                      setPortError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Enter") applyFixedPort();
                    }}
                    className="bg-background h-8 w-24 text-sm tabular-nums"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    aria-busy={portBusy || undefined}
                    disabled={
                      gatewayBusy ||
                      !status ||
                      !portDraftValid ||
                      (status.portMode === "fixed" &&
                        portDraft.trim() === String(status.fixedPort))
                    }
                    onClick={() => applyFixedPort()}
                  >
                    {portBusy ? (
                      <Loader2Icon className="size-3.5 animate-spin" />
                    ) : null}
                    {t("remote.settings.portApply")}
                  </Button>
                </div>
                {shownPortError ? (
                  <p
                    id="remote-gateway-port-error"
                    role="alert"
                    className="text-destructive text-ui leading-5 text-pretty"
                  >
                    {shownPortError}
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                <p className="text-muted-foreground text-ui leading-5 text-pretty">
                  {t("remote.settings.portRandomHint")}
                </p>
                {portError ? (
                  <p
                    id="remote-gateway-port-error"
                    role="alert"
                    className="text-destructive text-ui leading-5 text-pretty"
                  >
                    {portError}
                  </p>
                ) : null}
              </div>
            )}
            <div className="flex flex-col gap-1">
              <p className="text-muted-foreground text-ui leading-5 text-pretty">
                {t("remote.settings.portRestartHint")}
              </p>
              {tunnelActive ? (
                <p className="text-muted-foreground text-ui leading-5 text-pretty">
                  {t("remote.settings.portTunnelHint")}
                </p>
              ) : null}
            </div>
          </Card>
        </section>

        {/* 公网访问：内置 Cloudflare 快速隧道（免费、无需账号；地址每次启动会变） */}
        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold">{t("remote.settings.publicAccess")}</h2>
            {/* 公网访问是次级动作：始终 outline，把唯一的主色强调留给
                「远程网关」的开启（critique P2 一屏一主按钮） */}
            <Button
              size="sm"
              variant="outline"
              disabled={!running || tunnelBusy || !(tunnel?.binaryExists ?? false)}
              onClick={() => void toggleTunnel()}
            >
              {tunnel?.state === "starting"
                ? t("common.action.cancel")
                : tunnelActive
                  ? t("common.action.disable")
                  : t("common.action.enable")}
            </Button>
          </div>
          <Card className="flex flex-col gap-3 px-4 py-3.5">
            {/* 隧道模式切换：快速隧道（随机地址）/ 自定义域名（固定地址） */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">{t("remote.settings.tunnelModeLabel")}</span>
              <div className="flex items-center gap-1 rounded-lg bg-muted/60 p-0.5">
                {(["quick", "named"] as const).map((m) => {
                  const selected = tunnelMode === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={selected}
                      disabled={tunnelBusy}
                      onClick={() => void switchTunnelMode(m)}
                      className={cn(
                        "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                        selected
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {m === "quick" ? t("remote.settings.tunnelModeQuick") : t("remote.settings.tunnelModeNamed")}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-sm font-medium">
                  {tunnelMode === "named" ? t("remote.settings.namedTunnelTitle") : t("remote.settings.quickTunnel")}
                </div>
                <div className="text-muted-foreground truncate text-sm">
                  {tunnelSummary}
                </div>
              </div>
              <StatusChip
                tone={
                  tunnel?.state === "running"
                    ? "on"
                    : tunnel?.state === "error"
                      ? "error"
                      : tunnel?.state === "starting"
                        ? "warn"
                        : "off"
                }
                label={
                  tunnel?.state === "running"
                    ? t("remote.settings.tunnelOnline")
                    : tunnel?.state === "starting"
                      ? t("remote.settings.tunnelConnecting")
                      : tunnel?.state === "error"
                        ? t("remote.settings.tunnelDisconnected")
                        : t("remote.settings.tunnelIdle")
                }
              />
            </div>

            {modeMismatch ? (
              <p className="rounded-md bg-amber-500/10 px-2.5 py-1.5 text-xs leading-relaxed text-amber-700 dark:text-amber-400">
                {activeTunnelMode === "quick"
                  ? t("remote.settings.tunnelMismatchQuick")
                  : t("remote.settings.tunnelMismatchNamed")}
              </p>
            ) : null}

            {tunnelMode === "named" ? (
              <div className="flex flex-col gap-2.5 rounded-lg border border-border/50 p-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="named-tunnel-hostname" className="text-xs font-medium text-muted-foreground">
                    {t("remote.settings.namedHostnameLabel")}
                  </label>
                  <Input
                    id="named-tunnel-hostname"
                    value={hostnameDraft}
                    onChange={(e) => {
                      setHostnameDraft(e.target.value);
                      setNamedSavedTip(false);
                    }}
                    placeholder={t("remote.settings.namedHostnamePlaceholder")}
                    spellCheck={false}
                    autoComplete="off"
                    className="font-mono"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="named-tunnel-token" className="text-xs font-medium text-muted-foreground">
                    {t("remote.settings.namedTokenLabel")}
                  </label>
                  <div className="flex items-center gap-2">
                    <Input
                      id="named-tunnel-token"
                      type="password"
                      value={tokenDraft}
                      onChange={(e) => {
                        setTokenDraft(e.target.value);
                        setNamedSavedTip(false);
                      }}
                      placeholder={
                        tunnel?.hasToken
                          ? t("remote.settings.namedTokenSavedPlaceholder")
                          : t("remote.settings.namedTokenEmptyPlaceholder")
                      }
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                    />
                    {tunnel?.hasToken ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={tunnelBusy}
                        onClick={() => void clearNamedToken()}
                      >
                        {t("remote.settings.namedTokenClear")}
                      </Button>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={tunnelBusy}
                    onClick={() => void saveNamedConfig()}
                  >
                    {tunnelBusy ? t("remote.settings.namedSaving") : t("remote.settings.namedSaveAndApply")}
                  </Button>
                  {namedSavedTip ? (
                    <span className="text-xs text-emerald-600 dark:text-emerald-400">
                      {t("remote.settings.namedSavedHint")}
                    </span>
                  ) : null}
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">{t("remote.settings.namedRelayLabel")}</span>
                  <InputCopy
                    value={tunnel?.relayServiceUrl || "http://127.0.0.1:18787"}
                    className="text-muted-foreground rounded-lg bg-muted/40 px-2.5 py-1.5 font-mono break-all"
                  />
                </div>

                <div className="flex flex-col gap-1.5 pt-0.5">
                  <button
                    type="button"
                    onClick={() => setGuideOpen((v) => !v)}
                    className="flex items-center gap-1 self-start text-left text-xs text-muted-foreground hover:text-foreground"
                    aria-expanded={guideOpen}
                  >
                    {guideOpen ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
                    {t("remote.settings.namedGuideToggle")}
                  </button>
                  {guideOpen ? (
                    <ol className="list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                      <li>{t("remote.settings.namedGuideStep1")}</li>
                      <li>{t("remote.settings.namedGuideStep2")}</li>
                      <li>{t("remote.settings.namedGuideStep3")}</li>
                    </ol>
                  ) : null}
                </div>
              </div>
            ) : null}

            {tunnelUrl ? (
              <InputCopy
                value={tunnelUrl}
                className="text-muted-foreground rounded-lg bg-muted/40 px-2.5 py-1.5 font-mono break-all"
              />
            ) : null}

            {!tunnel?.binaryExists ? (
              tunnelBusy ? (
                // 下载中：进度条 + 阶段文案（一次 20-40MB，光有"下载中…"像卡死）
                <div className="flex flex-col gap-1.5">
                  <div className="text-muted-foreground flex items-center justify-between gap-2 text-ui leading-5">
                    <span className="min-w-0 truncate">
                      {(() => {
                        const phase = t(DOWNLOAD_PHASE_KEY[download?.phase ?? ""] ?? "remote.settings.downloadPhaseFallback");
                        return download?.message
                          ? t("remote.settings.downloadWithMessage", { phase, message: download.message })
                          : t("remote.settings.downloadPending", { phase });
                      })()}
                    </span>
                    <span className="shrink-0 tabular-nums">
                      {downloadPct !== null ? `${downloadPct}%` : ""}
                    </span>
                  </div>
                  <div className="bg-muted h-1.5 overflow-hidden rounded-full">
                    <div
                      className="bg-foreground h-full origin-left rounded-full transition-transform duration-200"
                      style={{ transform: `scaleX(${(downloadPct ?? 0) / 100})` }}
                    />
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void downloadCloudflared()}
                  >
                    {download?.phase === "error" ? t("remote.settings.downloadAgain") : t("remote.settings.downloadButton")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void pickCloudflared()}
                  >
                    {t("remote.settings.pickPath")}
                  </Button>
                </div>
              )
            ) : tunnel.binarySource === "custom" ? (
              <div className="text-muted-foreground flex items-center gap-2 text-ui leading-5">
                <span className="min-w-0 flex-1 truncate font-mono">
                  {tunnel.binaryPath}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={tunnelBusy}
                  onClick={() => void setCloudflaredPath(null)}
                >
                  {t("remote.settings.restoreAuto")}
                </Button>
              </div>
            ) : null}

            {tunnelError ? (
              <div role="alert" className="text-destructive text-xs leading-relaxed break-words">
                {tunnelError}
              </div>
            ) : null}
            {!tunnelError && tunnel?.state === "error" && tunnel.error ? (
              <div role="alert" className="text-destructive text-xs leading-relaxed break-words">
                {tunnel.error}
              </div>
            ) : null}
            {/* 下载/校验失败的原因就地展示（不再走页面级 error 换掉整页） */}
            {download?.phase === "error" ? (
              <div className="text-destructive text-ui leading-relaxed break-all">
                {download.message}
              </div>
            ) : null}
            {(tunnel?.state === "error" || tunnel?.state === "starting") && tunnel.logTail.length ? (
              <pre className="text-muted-foreground max-h-24 overflow-y-auto rounded-lg bg-muted/40 px-2.5 py-1.5 font-mono text-ui leading-relaxed whitespace-pre-wrap">
                {tunnel.logTail.slice(-6).join("\n")}
              </pre>
            ) : null}
            {tunnelMode === "named" ? (
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("remote.settings.namedSecurityHint")}
              </p>
            ) : null}
          </Card>
        </section>

        {running && (
          <>
            {/* 扫码连接：仅本机模式下地址是 127.0.0.1，手机根本连不上（隧道在线
                时二维码改指公网地址，不受此限）——扫不开的二维码比不给更糟 */}
            {qr ? (
              <section className="flex flex-col gap-3">
                <h2 className="text-base font-semibold">{t("remote.settings.scanTitle")}</h2>
                {status?.lan || tunnelUrl ? (
                  <Card className="flex items-start gap-5 p-4">
                    <div className="shrink-0 rounded-lg bg-white p-2 ring-1 ring-black/5">
                      <QRCodeSVG value={qr.value} size={124} />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      {qr.direct ? (
                        <InputCopy
                          label={
                            tunnelUrl
                              ? t("remote.settings.qrDirectTunnel")
                              : t("remote.settings.qrDirectLocal")
                          }
                          value={qr.value}
                          className="text-muted-foreground rounded-lg bg-muted/40 mr-1 px-2.5 py-1.5 font-mono break-all "
                        />
                      ) : (
                        <p className="text-muted-foreground text-ui leading-5">
                          {t("remote.settings.qrJsonFallback")}
                        </p>
                      )}
                    </div>
                  </Card>
                ) : (
                  <Card className="text-muted-foreground px-4 py-3.5 text-sm">
                    {t("remote.settings.qrLocalOnlyHint")}
                  </Card>
                )}
              </section>
            ) : null}

            {/* 浏览器访问 */}
            <section className="flex flex-col gap-3">
              <h2 className="text-base font-semibold">{t("remote.settings.browserAccess")}</h2>
              <Card className="flex flex-col gap-0.5 p-1">
                {httpAddrs.length ? (
                  httpAddrs.map((addr) => (
                    <AddressRow
                      key={addr}
                      addr={addr}
                    />
                  ))
                ) : (
                  <div className="text-muted-foreground px-3 py-2 text-sm">
                    {t("remote.settings.noLanIpTunnel")}
                  </div>
                )}
              </Card>
              <p className="text-muted-foreground text-ui leading-5">
                {tunnelUrl
                  ? t("remote.settings.browserFootnoteTunnel")
                  : status?.lan
                    ? t("remote.settings.browserFootnoteLan")
                    : t("remote.settings.browserFootnoteLocal")}
              </p>
            </section>

            {/* WS 连接地址 */}
            <section className="flex flex-col gap-3">
              <h2 className="text-base font-semibold">{t("remote.settings.wsTitle")}</h2>
              <Card className="flex flex-col gap-0.5 p-1">
                {wsAddrs.length ? (
                  wsAddrs.map((addr) => (
                    <AddressRow
                      key={addr}
                      addr={addr}
                    />
                  ))
                ) : (
                  <div className="text-muted-foreground px-3 py-2 text-sm">
                    {t("remote.settings.noLanIp")}
                  </div>
                )}
              </Card>
              <p className="text-muted-foreground text-ui leading-5">
                {t("remote.settings.wsFootnote")}
              </p>
            </section>

            {/* 配对码 */}
            <section className="flex flex-col gap-3">
              <h2 className="text-base font-semibold">{t("remote.settings.pairCode")}</h2>
              <Card className="flex items-center gap-3 px-4 py-3.5">
                <span className="rounded-xl bg-muted/50 px-4 py-2 font-mono text-2xl tracking-[0.4em] tabular-nums">
                  {status?.code ?? "------"}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={gatewayBusy}
                  onClick={() => void refreshCode()}
                >
                  <RefreshCwIcon className="size-4" />
                  {t("remote.settings.regenerate")}
                </Button>
                {status?.code && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void copy(status.code!)}
                  >
                    {copied === status.code ? (
                      <CheckIcon className="size-4" />
                    ) : (
                      <CopyIcon className="size-4" />
                    )}
                    {t("common.action.copy")}
                  </Button>
                )}
              </Card>
              <p className="text-muted-foreground text-ui leading-5">
                {t("remote.settings.pairCodeFootnote")}
              </p>
            </section>

            {/* 安全与设备 */}
            <section className="flex flex-col gap-3">
              <h2 className="text-base font-semibold">{t("remote.settings.securityTitle")}</h2>
              <Card className="flex flex-col divide-y divide-border/60">
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{t("remote.settings.lanAccess")}</div>
                    <div className="text-muted-foreground text-sm leading-relaxed">
                      {t("remote.settings.lanDesc")}
                    </div>
                    {status?.lan ? (
                      <div className="text-destructive mt-1.5 text-ui leading-relaxed">
                        {t("remote.settings.lanWarning")}
                      </div>
                    ) : null}
                  </div>
                  <Switch
                    checked={status?.lan ?? false}
                    disabled={gatewayBusy}
                    onCheckedChange={(v) => void applyLan(v)}
                  />
                </div>
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{t("remote.settings.devicesTitle")}</div>
                    <div className="text-muted-foreground text-sm leading-relaxed">
                      {t("remote.settings.revokeDesc")}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={gatewayBusy}
                    onClick={() => void revokeAll()}
                  >
                    {t("remote.settings.revokeButton")}
                  </Button>
                </div>
              </Card>
            </section>

            {/* <div className="text-muted-foreground rounded-2xl bg-muted/40 px-5 py-4 text-ui leading-relaxed">
              {t("remote.settings.hint")}
            </div> */}
          </>
        )}

        {error && <div className="text-destructive text-sm">{error}</div>}
      </div>
    </div>
  );
};

/** 地址行：等宽展示 + 一键复制 */
const AddressRow: FC<{
  addr: string;
}> = ({ addr }) => (
  <div className="w-full flex items-center justify-between gap-2 rounded-lg px-3 py-2 transition-colors hover:bg-muted/40">
    <InputCopy value={addr} className="shrink-0" />
  </div>
);
