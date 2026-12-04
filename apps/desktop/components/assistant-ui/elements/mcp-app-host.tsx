"use client";

/**
 * MCP Apps 宿主内容层（Dialog 与右侧面板共用）：把
 * tool._meta.ui.resourceUri 对应的 ui:// HTML 渲染进沙箱 iframe，并实现最小
 * 但完整的 postMessage JSON-RPC 桥：
 * - ui/initialize / initialized 握手
 * - host → app: tool-input / tool-result / host-context-changed
 * - app → host: tools/call、resources/read、ui/open-link、ui/message、
 *   ui/request-display-mode、ui/update-model-context（明确报不支持）、ping
 * - ui/notifications/size-changed 自适应高度
 *
 * 安全边界：iframe sandbox 只给 allow-scripts（不给 same-origin），CSP 按
 * 资源声明的 csp domains 注入；工具调用只走 sidecar 的 app 可见性白名单。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2Icon, RefreshCwIcon } from "lucide-react";
import { useAui } from "@assistant-ui/react";
import { openExternal } from "@/lib/external-link";
import {
  callMcpAppTool,
  readMcpAppResource,
  type McpAppLaunch,
} from "@/lib/mcp/mcp";
import { getWorkspace } from "@/lib/workspace/workspace-store";
import { t } from "@/lib/i18n";
import type { PiMcpAppResourceMeta } from "@/lib/pi/pi-bridge";

type ResourceState =
  | { status: "loading" }
  | { status: "ready"; html: string; meta?: PiMcpAppResourceMeta }
  | { status: "error"; error: string };

type RpcRequest = {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
};

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function allowedDomains(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values
    .filter(
      (value): value is string =>
        typeof value === "string" &&
        /^(https:\/\/|http:\/\/localhost|http:\/\/127\.0\.0\.1|wss:\/\/|ws:\/\/localhost|ws:\/\/127\.0\.0\.1)/i.test(
          value,
        ),
    )
    .map((value) => value.replace(/["\s;]/g, ""))
    .slice(0, 32);
}

/** base64 → bytes：显式长度 + 循环，避免 Uint8Array.from 对 4MB 资源逐项回调 */
function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** 把服务端声明的 CSP 注入 srcdoc；没声明的外部资源一律拒绝 */
function injectCsp(html: string, meta: PiMcpAppResourceMeta | undefined): string {
  const resource = allowedDomains(meta?.csp?.resourceDomains).join(" ");
  const connect = allowedDomains(meta?.csp?.connectDomains).join(" ");
  const frame = allowedDomains(meta?.csp?.frameDomains).join(" ");
  const base = allowedDomains(meta?.csp?.baseUriDomains).join(" ");
  const directives = [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' data: blob: ${resource}`.trim(),
    `style-src 'unsafe-inline' ${resource}`.trim(),
    `img-src data: blob: ${resource}`.trim(),
    `font-src data: ${resource}`.trim(),
    `media-src data: blob: ${resource}`.trim(),
    `connect-src ${connect || "'none'"}`,
    `frame-src ${frame || "'none'"}`,
    `base-uri ${base || "'none'"}`,
    "form-action 'none'",
  ];
  const tag = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(
    directives.join("; "),
  )}">`;
  if (/<head(\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(\s[^>]*)?>/i, (match) => `${match}${tag}`);
  }
  return `${tag}${html}`;
}

function iframeAllow(meta: PiMcpAppResourceMeta | undefined): string | undefined {
  const permissions = meta?.permissions;
  if (!permissions) return undefined;
  const allow: string[] = [];
  if (permissions.camera) allow.push("camera");
  if (permissions.microphone) allow.push("microphone");
  if (permissions.geolocation) allow.push("geolocation");
  if (permissions.clipboardWrite) allow.push("clipboard-write");
  return allow.length ? allow.join("; ") : undefined;
}

function messageText(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const record = params as { content?: unknown; structuredContent?: unknown };
  const content = record.content;
  let text: string | undefined;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    // MCP Apps 官方形状：content 是 [{ type: "text", text }] 数组
    const parts = content
      .filter(
        (part): part is { type?: unknown; text?: unknown } =>
          typeof part === "object" && part !== null,
      )
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string);
    if (parts.length > 0) text = parts.join("\n");
  } else if (typeof content === "object" && content !== null) {
    // 兼容早期实现的 { text } 形状
    const legacy = (content as { text?: unknown }).text;
    if (typeof legacy === "string") text = legacy;
  }
  if (record.structuredContent !== undefined) {
    try {
      let json = JSON.stringify(record.structuredContent, null, 2);
      // 与工具结果同量级的上限：结构化回执可能很大，别把输入框撑爆
      if (json && json.length > 65_536) {
        json = `${json.slice(0, 65_536)}\n…(truncated)`;
      }
      if (json !== undefined) {
        text = `${text?.trim() ? `${text}\n\n` : ""}\`\`\`json\n${json}\n\`\`\``;
      }
    } catch {
      /* 不可序列化：保留文本部分 */
    }
  }
  return text;
}

/** 宿主主题以 Kova 的实际主题类为准（设置页可手动切深浅/跟随系统），
 *  不能只看 prefers-color-scheme，否则 app 会和界面反色。 */
function currentTheme(): "light" | "dark" {
  return typeof document !== "undefined" &&
    document.documentElement.classList.contains("dark")
    ? "dark"
    : "light";
}

export function McpAppHost({
  app,
  reloadKey = 0,
  fill = false,
  onRetry,
}: {
  app: McpAppLaunch | null;
  /** 父层刷新按钮的计数器：变化即重读 ui:// 资源并重挂 iframe */
  reloadKey?: number;
  /** 面板形态：iframe 撑满容器高度；Dialog 形态按 app 上报的高度自适应 */
  fill?: boolean;
  /** 错误态的重试入口（父层负责 bump reloadKey） */
  onRetry?: () => void;
}) {
  const aui = useAui();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const initializedRef = useRef(false);
  const toolDataSentRef = useRef(false);
  /** 资源读取的世代号：刷新/换 app 时旧请求晚到不能覆盖新结果 */
  const loadSeqRef = useRef(0);
  const appRef = useRef(app);
  appRef.current = app;
  const [resource, setResource] = useState<ResourceState>({ status: "loading" });
  const [height, setHeight] = useState(420);
  const [slowLoading, setSlowLoading] = useState(false);
  /** 桥监听器先于 iframe 挂载：app 可能在 srcdoc 脚本里立刻发 ui/initialize，
   *  晚一帧挂 window.message 会丢掉握手（真实 MCP App 不一定重试）。 */
  const [bridgeReady, setBridgeReady] = useState(false);
  useEffect(() => {
    setBridgeReady(true);
  }, []);

  const load = useCallback(async () => {
    if (!app?.resourceUri || !app.server) return;
    const seq = ++loadSeqRef.current;
    setResource({ status: "loading" });
    initializedRef.current = false;
    toolDataSentRef.current = false;
    try {
      const res = await readMcpAppResource(
        app.server,
        app.resourceUri,
        app.cwd || getWorkspace(),
      );
      if (seq !== loadSeqRef.current) return;
      if (res.mimeType && !res.mimeType.startsWith("text/html")) {
        throw new Error(`MCP App resource is not HTML (${res.mimeType})`);
      }
      const html =
        res.content ??
        (res.blob ? new TextDecoder().decode(b64ToBytes(res.blob)) : "");
      if (!html.trim()) {
        setResource({ status: "error", error: t("chat.mcpApp.empty") });
        return;
      }
      setResource({ status: "ready", html, ...(res.meta ? { meta: res.meta } : {}) });
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setResource({
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, [app?.resourceUri, app?.server, app?.cwd]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  // 慢加载提示：资源读取链路要经过 sidecar 懒连接 + MCP resources/read，
  // 服务器没起来时最长会等几十秒。超过 8s 给一句「还在等谁」，
  // 否则空转的 spinner 看起来像 UI 卡死。
  useEffect(() => {
    if (resource.status !== "loading") {
      setSlowLoading(false);
      return;
    }
    const timer = setTimeout(() => setSlowLoading(true), 8000);
    return () => clearTimeout(timer);
  }, [resource.status]);

  const sendToApp = useCallback((message: unknown) => {
    iframeRef.current?.contentWindow?.postMessage(message, "*");
  }, []);

  /** 当前宿主上下文：initialize 应答与 resize 通知共用同一份形状 */
  const buildHostContext = useCallback(() => {
    const rect = iframeRef.current?.parentElement?.getBoundingClientRect();
    return {
      theme: currentTheme(),
      displayMode: "inline",
      availableDisplayModes: ["inline"],
      containerDimensions: {
        width: Math.round(rect?.width ?? 880),
        maxHeight: Math.round(rect?.height ?? 760),
      },
      platform: "desktop",
      locale: navigator.language,
      userAgent: navigator.userAgent,
    };
  }, []);

  const reply = useCallback(
    (id: string | number | undefined, result: unknown) => {
      if (id === undefined) return;
      sendToApp({ jsonrpc: "2.0", id, result });
    },
    [sendToApp],
  );

  const replyError = useCallback(
    (id: string | number | undefined, message: string, code = -32000) => {
      if (id === undefined) return;
      sendToApp({ jsonrpc: "2.0", id, error: { code, message } });
    },
    [sendToApp],
  );

  const sendToolData = useCallback(() => {
    const current = appRef.current;
    if (!current || toolDataSentRef.current) return;
    toolDataSentRef.current = true;
    sendToApp({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: current.arguments ?? {} },
    });
    sendToApp({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        content: current.content ?? [],
        ...(current.structuredContent !== undefined
          ? { structuredContent: current.structuredContent }
          : {}),
        ...(current.isError ? { isError: true } : {}),
      },
    });
  }, [sendToApp]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframe = iframeRef.current;
      if (!iframe || event.source !== iframe.contentWindow) return;
      const msg = event.data as RpcRequest | string | null;
      if (typeof msg === "string") return;
      if (!msg || typeof msg !== "object") return;
      const method = msg.method;
      const id = msg.id;
      if (!method) return;
      const params = msg.params as Record<string, unknown> | undefined;
      switch (method) {
        case "ui/initialize": {
          reply(id, {
            protocolVersion: "2026-01-26",
            hostCapabilities: {
              openLinks: {},
              serverTools: {},
              serverResources: {},
              logging: {},
            },
            hostInfo: { name: "Kova", version: "1.2.5" },
            hostContext: buildHostContext(),
          });
          return;
        }
        case "ui/notifications/initialized": {
          if (!initializedRef.current) {
            initializedRef.current = true;
            sendToolData();
          }
          return;
        }
        case "tools/call": {
          const name = typeof params?.name === "string" ? params.name : "";
          const callArgs =
            typeof params?.arguments === "object" &&
            params.arguments !== null &&
            !Array.isArray(params.arguments)
              ? (params.arguments as Record<string, unknown>)
              : {};
          if (!name) {
            replyError(id, "tools/call: name is required", -32602);
            return;
          }
          void callMcpAppTool(
            appRef.current?.server ?? "",
            name,
            callArgs,
            appRef.current?.cwd || getWorkspace(),
          )
            .then((res) => reply(id, res.result))
            .catch((err) =>
              replyError(id, err instanceof Error ? err.message : String(err)),
            );
          return;
        }
        case "resources/read": {
          const uri = typeof params?.uri === "string" ? params.uri : "";
          if (!uri) {
            replyError(id, "resources/read: uri is required", -32602);
            return;
          }
          void readMcpAppResource(
            appRef.current?.server ?? "",
            uri,
            appRef.current?.cwd || getWorkspace(),
          )
            .then((res) => {
              const content: Record<string, unknown> = {
                uri: res.uri,
                mimeType: res.mimeType,
              };
              if (res.content !== undefined) content.text = res.content;
              else if (res.blob) content.blob = res.blob;
              if (res.meta) content._meta = { ui: res.meta };
              reply(id, { contents: [content] });
            })
            .catch((err) =>
              replyError(id, err instanceof Error ? err.message : String(err)),
            );
          return;
        }
        case "ui/open-link": {
          const url = typeof params?.url === "string" ? params.url : "";
          try {
            const parsed = new URL(url);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
              replyError(id, "Invalid URL");
              return;
            }
            void openExternal(parsed.toString());
            reply(id, {});
          } catch {
            replyError(id, "Invalid URL");
          }
          return;
        }
        case "ui/message": {
          const text = messageText(params);
          if (!text?.trim()) {
            replyError(id, "Invalid message format");
            return;
          }
          try {
            const current = aui.composer.getState().text;
            aui.composer.setText(
              current.trim() ? `${current}\n\n${text}` : text,
            );
            reply(id, {});
          } catch {
            replyError(id, t("chat.mcpApp.messageUnavailable"));
          }
          return;
        }
        case "ui/request-display-mode": {
          reply(id, { mode: "inline" });
          return;
        }
        case "ui/update-model-context": {
          replyError(id, "Context updates are not supported by this host yet.");
          return;
        }
        case "ping": {
          reply(id, {});
          return;
        }
        case "ui/notifications/size-changed": {
          // 面板形态高度由容器定死：上报告的高度不参与布局，别为它反复重渲染
          if (fill) return;
          const nextHeight = Number(params?.height);
          if (Number.isFinite(nextHeight)) {
            setHeight(Math.min(Math.max(Math.round(nextHeight), 120), 760));
          }
          return;
        }
        case "notifications/message": {
          console.info("[mcp-app]", params);
          return;
        }
        default: {
          if (id !== undefined) replyError(id, `Method not found: ${method}`, -32601);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [aui, buildHostContext, fill, reply, replyError, sendToolData]);

  // 面板可拖宽：MCP App 可能按 hostContext.containerDimensions 做布局。
  // initialize 只给一次初始尺寸，后续变化用标准 host-context-changed 通知，
  // 让依赖容器宽度的 app 跟着重排。只在握手完成后发，避免抢在 initialize 前。
  useEffect(() => {
    if (resource.status !== "ready") return;
    const parent = iframeRef.current?.parentElement;
    if (!parent || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastWidth = -1;
    let lastHeight = -1;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      const width = Math.round(rect?.width ?? 0);
      const height = Math.round(rect?.height ?? 0);
      if (width === lastWidth && height === lastHeight) return;
      lastWidth = width;
      lastHeight = height;
      // 面板收起/浮层动画中的 0 尺寸不发：app 拿到 0 会做出不可恢复的窄布局
      if (width <= 0 || height <= 0) return;
      if (!initializedRef.current) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        sendToApp({
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: buildHostContext(),
        });
      }, 120);
    });
    observer.observe(parent);
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [resource.status, sendToApp, buildHostContext]);

  // 设置页切深浅色（根节点 class 翻转）时同步给 app；否则已渲染的 app 会
  // 一直停在旧主题，和宿主形成反色。
  useEffect(() => {
    if (resource.status !== "ready") return;
    if (typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastTheme = currentTheme();
    const observer = new MutationObserver(() => {
      if (!initializedRef.current) return;
      const nextTheme = currentTheme();
      if (nextTheme === lastTheme) return;
      lastTheme = nextTheme;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        sendToApp({
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: buildHostContext(),
        });
      }, 120);
    });
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [resource.status, sendToApp, buildHostContext]);

  if (!app) return null;
  // 第一帧先让 window.message 监听器挂上，再插入 iframe（见 bridgeReady 注释）
  if (!bridgeReady) return null;

  if (resource.status === "loading") {
    return (
      <div
        role="status"
        aria-live="polite"
        className="text-muted-foreground flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-sm"
      >
        <span className="flex items-center gap-2">
          <Loader2Icon className="size-4 animate-spin" />
          {t("chat.mcpApp.loading")}
        </span>
        {slowLoading && (
          <span className="text-muted-foreground/70 max-w-sm text-xs">
            {t("chat.mcpApp.slow")}
          </span>
        )}
      </div>
    );
  }

  if (resource.status === "error") {
    return (
      <div
        role="alert"
        className="text-destructive flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-sm"
      >
        <p className="font-medium">{t("chat.mcpApp.loadFailed")}</p>
        <p className="text-muted-foreground max-w-md break-words text-xs">{resource.error}</p>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="text-muted-foreground hover:bg-muted hover:text-foreground mt-1 inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs transition-colors"
          >
            <RefreshCwIcon className="size-3.5" />
            {t("chat.mcpApp.retry")}
          </button>
        )}
      </div>
    );
  }

  return (
    <iframe
      key={`${app?.server}:${app?.resourceUri}:${reloadKey}`}
      ref={iframeRef}
      title={app ? t("chat.mcpApp.title", { server: app.server }) : "MCP App"}
      sandbox="allow-scripts allow-forms"
      allow={iframeAllow(resource.meta)}
      referrerPolicy="no-referrer"
      className={fill ? "block h-full w-full border-0" : "block w-full border-0"}
      style={fill ? undefined : { height }}
      srcDoc={injectCsp(resource.html, resource.meta)}
    />
  );
}
