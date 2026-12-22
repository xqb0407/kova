/**
 * `browser.use@1` 宿主能力适配器：把 binding 网关的 { action, input } 映射到
 * 现有 `browser_*` 工具执行器（buildBrowserTools），不新建浏览器实例/端口。
 */
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { buildBrowserTools } from "../browser-tools";
import { getBrowserConfig } from "../browser-config";
import type { HostCapabilityAdapter } from "./types";

const text = (message: string): AgentToolResult<unknown> => ({
  content: [{ type: "text", text: message }],
  details: undefined,
});

export function createBrowserHostAdapter(ctx: {
  threadId: string;
  imagesReadable: boolean;
}): HostCapabilityAdapter {
  const cfg = getBrowserConfig();
  const tools = buildBrowserTools(ctx.threadId).filter(
    (tool) =>
      tool.name !== "browser_shot" || (cfg.pixelShot && ctx.imagesReadable),
  );
  const byAction = new Map<string, (typeof tools)[number]>();
  for (const tool of tools) {
    byAction.set(tool.name.replace(/^browser_/, ""), tool);
    byAction.set(tool.name, tool);
  }
  const actions = tools.map((tool) => tool.name.replace(/^browser_/, ""));
  return {
    id: "browser.use",
    version: 1,
    title: "内置浏览器",
    description: "复用宿主内置浏览器面板的导航、快照与交互能力",
    actions,
    availability() {
      if (!getBrowserConfig().enabled) {
        return {
          ok: false,
          reason:
            "Browser tools are disabled in Settings (设置 → 浏览器 → 浏览器驱动). " +
            "Ask the user to enable them if they want this.",
        };
      }
      return { ok: true };
    },
    requiresApproval() {
      // 与现有 browser_* 工具一致：宿主设置 + 显式绑定技能门控，不再逐次审批
      return false;
    },
    async execute(action, input, toolCallId, signal) {
      const tool = byAction.get(action);
      if (!tool) {
        return text(
          `Unknown browser action "${action}". Available actions: ${actions.join(", ")}`,
        );
      }
      try {
        return (await tool.execute(toolCallId, input as never, signal)) as AgentToolResult<unknown>;
      } catch (err) {
        return text(
          `browser action "${action}" failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
