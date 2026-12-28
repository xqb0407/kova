/**
 * `panel.open@1` 宿主能力适配器：复用 open_file / open_plugin_panel 的只读 UI
 * 唤起路径（只发面板事件，不读不写文件内容）。
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { buildOpenFileTool } from "../open-file-tool";
import { buildOpenPanelTool } from "../open-panel-tool";
import type { HostCapabilityAdapter } from "./types";

const text = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  details: undefined,
});

export function createPanelHostAdapter(ctx: {
  cwd: string;
  threadId: string;
}): HostCapabilityAdapter {
  const fileTool = buildOpenFileTool(ctx.cwd, ctx.threadId);
  const panelTool = buildOpenPanelTool(ctx.cwd, ctx.threadId);
  const byAction = new Map<string, AgentTool>([
    ["file", fileTool],
    ["open_file", fileTool],
    ["panel", panelTool],
    ["plugin_panel", panelTool],
    ["open_plugin_panel", panelTool],
  ]);
  const actions = ["file", "panel"];
  return {
    id: "panel.open",
    version: 1,
    title: "侧边面板",
    description: "在用户侧边面板打开文件（file）或已安装插件面板（panel）",
    actions,
    availability() {
      return { ok: true };
    },
    requiresApproval() {
      // 只读 UI 唤起，无文件/网络副作用
      return false;
    },
    async execute(action, input, toolCallId, signal) {
      const tool = byAction.get(action);
      if (!tool) {
        return text(
          `Unknown panel action "${action}". Available actions: ${actions.join(", ")}`,
        );
      }
      try {
        return await tool.execute(toolCallId, input as never, signal);
      } catch (err) {
        return text(
          `panel action "${action}" failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
