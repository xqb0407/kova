/**
 * `web.use@1` 宿主能力适配器：把 binding 网关的 { action, input } 映射到现有
 * WebFetch / WebSearch 工具（沿用会话沙箱策略、镜像改写、搜索总开关与配置）。
 */
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { SandboxPlan } from "pi-sandbox";
import { buildWebTools } from "../http-tools";
import type { HostCapabilityAdapter } from "./types";

const text = (message: string): AgentToolResult<unknown> => ({
  content: [{ type: "text", text: message }],
  details: undefined,
});

function actionName(toolName: string): string {
  if (toolName === "WebFetch") return "fetch";
  if (toolName === "WebSearch") return "search";
  return toolName;
}

export function createWebHostAdapter(ctx: {
  cwd: string;
  getSandbox?: () => Promise<SandboxPlan | null> | SandboxPlan | null;
}): HostCapabilityAdapter {
  const tools = buildWebTools(ctx.cwd, ctx.getSandbox);
  const byAction = new Map<string, AgentTool>();
  for (const tool of tools) {
    const short = actionName(tool.name);
    byAction.set(short, tool);
    byAction.set(short.toLowerCase(), tool);
    byAction.set(tool.name, tool);
    byAction.set(tool.name.toLowerCase(), tool);
  }
  const actions = tools.map((tool) => actionName(tool.name));
  return {
    id: "web.use",
    version: 1,
    title: "联网工具",
    description: "复用宿主 WebFetch / WebSearch（网络层、镜像与搜索设置门控）",
    actions,
    availability() {
      return { ok: true };
    },
    requiresApproval() {
      // 与宿主 WebFetch / WebSearch 一致：只读联网，不走逐次审批
      return false;
    },
    async execute(action, input, toolCallId, signal) {
      const tool = byAction.get(action) ?? byAction.get(action.toLowerCase());
      if (!tool) {
        return text(
          `Unknown web action "${action}". Available actions: ${actions.join(", ")}`,
        );
      }
      try {
        return (await tool.execute(toolCallId, input as never, signal)) as AgentToolResult<unknown>;
      } catch (err) {
        return text(
          `web action "${action}" failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
