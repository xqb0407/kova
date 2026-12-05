"use client";

import { t } from "@/lib/i18n";
import type { McpAppLaunch } from "@/lib/mcp/mcp";
import {
  activatePanelTab,
  getCurrentPanelThreadId,
  getPanelTabs,
  openPanelTab,
  updatePanelTab,
} from "./panel-tabs";

/**
 * 工具行 → 右侧面板打开 MCP App（与弹窗同宿主，不再盖居中 Dialog）。
 * 同一个工具结果（toolCallId）重复点击复用已有标签；不同结果各自多开，
 * 避免第二次点击把第一次的界面内容覆盖掉。返回 false 表示当前没有
 * 面板会话桶（如面板线程尚未登记），调用方回退到 Dialog。
 */
export function openMcpAppPanel(
  app: McpAppLaunch,
  toolCallId?: string,
): boolean {
  if (typeof window === "undefined") return false;
  if (!getCurrentPanelThreadId()) return false;
  const focus = toolCallId ?? `${app.server}\u0000${app.resourceUri}`;
  const title = t("chat.mcpApp.title", { server: app.server });
  const existing = getPanelTabs().tabs.find(
    (tab) => tab.type === "mcp-app" && tab.focus === focus,
  );
  if (existing) {
    updatePanelTab(existing.id, { mcpApp: app, title, focus });
    activatePanelTab(existing.id);
  } else {
    openPanelTab("mcp-app", { mcpApp: app, title, focus });
  }
  window.dispatchEvent(new Event("agent-panel:open"));
  return true;
}
