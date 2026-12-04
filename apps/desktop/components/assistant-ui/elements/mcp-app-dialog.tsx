"use client";

/**
 * MCP App 弹窗宿主：右侧面板不可用时的兜底形态（例如面板线程尚未登记）。
 * 资源读取、CSP/sandbox 与 postMessage JSON-RPC 桥都在 mcp-app-host，
 * 本文件只负责 Dialog 外壳、头部与刷新/关闭。
 */
import { useState } from "react";
import { RefreshCwIcon, XIcon } from "lucide-react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { t } from "@/lib/i18n";
import type { McpAppLaunch } from "@/lib/mcp/mcp";
import { McpAppHost } from "./mcp-app-host";

export function McpAppDialog({
  app,
  open,
  onOpenChange,
}: {
  app: McpAppLaunch | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [nonce, setNonce] = useState(0);

  const title = app
    ? t("chat.mcpApp.title", { server: app.server })
    : t("chat.mcpApp.title", { server: "" });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(82vh,780px)] w-[min(94vw,960px)] max-w-none flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-none"
      >
        <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
          <div className="min-w-0">
            <DialogTitle className="truncate text-sm font-medium">{title}</DialogTitle>
            <DialogDescription className="truncate text-xs text-muted-foreground">
              {app?.resourceUri}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-8 place-items-center rounded-lg"
              onClick={() => setNonce((value) => value + 1)}
              aria-label={t("chat.mcpApp.retry")}
            >
              <RefreshCwIcon className="size-4" />
            </button>
            <DialogClose
              aria-label={t("common.action.close")}
              className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-8 place-items-center rounded-lg"
            >
              <XIcon className="size-4" />
            </DialogClose>
          </div>
        </div>
        <div className="min-h-0 flex-1 bg-background">
          <McpAppHost
            app={app}
            reloadKey={nonce}
            onRetry={() => setNonce((value) => value + 1)}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
