"use client";

import { useState } from "react";
import { PlugIcon, RefreshCwIcon } from "lucide-react";
import { t } from "@/lib/i18n";
import type { PanelTab } from "@/lib/panels/panel-tabs";
import { McpAppHost } from "@/components/assistant-ui/elements/mcp-app-host";
import { TabEmpty } from "./tab-empty";

/**
 * MCP App 标签：工具结果 _meta.ui.resourceUri 对应的交互界面。
 * 与弹窗共用 mcp-app-host（资源读取 / CSP / JSON-RPC 桥），这里只加一条
 * 资源 URI + 刷新的窄工具条；iframe 撑满面板高度。
 */
export function McpAppTab({ tab }: { tab: PanelTab }) {
  const [nonce, setNonce] = useState(0);
  const app = tab.mcpApp ?? null;

  if (!app) {
    return (
      <TabEmpty
        icon={PlugIcon}
        text="MCP App 数据不可用（标签来自旧存档或工具结果已清理），请从工具行重新打开"
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-border/70 flex shrink-0 items-center justify-between gap-3 border-b px-3 py-1.5">
        <span className="text-muted-foreground truncate font-mono text-xs">
          {app.resourceUri}
        </span>
        <button
          type="button"
          onClick={() => setNonce((value) => value + 1)}
          aria-label={t("chat.mcpApp.retry")}
          title={t("chat.mcpApp.retry")}
          className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-6 shrink-0 place-items-center rounded-md transition-colors"
        >
          <RefreshCwIcon className="size-3.5" />
        </button>
      </div>
      <div className="bg-background min-h-0 flex-1">
        <McpAppHost
          app={app}
          reloadKey={nonce}
          fill
          onRetry={() => setNonce((value) => value + 1)}
        />
      </div>
    </div>
  );
}
