/**
 * `imagegen.use@1` 宿主能力适配器：复用 generate_image 工具（沿用文生图总开关、
 * 模型凭据、沙箱网络/读限制与落盘路径）。
 */
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { SandboxPlan } from "pi-sandbox";
import { buildImageGenTool } from "../imagegen-tool";
import { getImageGenConfig } from "../imagegen-config";
import type { HostCapabilityAdapter } from "./types";

const text = (message: string): AgentToolResult<unknown> => ({
  content: [{ type: "text", text: message }],
  details: undefined,
});

export function createImageGenHostAdapter(ctx: {
  cwd: string;
  getSandbox?: () => Promise<SandboxPlan | null> | SandboxPlan | null;
}): HostCapabilityAdapter {
  const tool = buildImageGenTool({
    cwd: ctx.cwd,
    ...(ctx.getSandbox ? { getSandbox: ctx.getSandbox } : {}),
  });
  const actions = ["generate"];
  return {
    id: "imagegen.use",
    version: 1,
    title: "文生图",
    description: "复用宿主文生图/图生图能力（按配置开关与模型凭据门控）",
    actions,
    availability() {
      if (!getImageGenConfig().enabled) {
        return {
          ok: false,
          reason:
            "Image generation is disabled in Settings (设置 → 模型 → 文生图). " +
            "Ask the user to enable and configure it first.",
        };
      }
      return { ok: true };
    },
    requiresApproval() {
      // 与宿主 generate_image 一致：开关 + 模型凭据门控，不额外审批
      return false;
    },
    async execute(action, input, toolCallId, signal) {
      if (action !== "generate" && action !== "generate_image") {
        return text(
          `Unknown imagegen action "${action}". Available actions: ${actions.join(", ")}`,
        );
      }
      try {
        return (await tool.execute(toolCallId, input as never, signal)) as AgentToolResult<unknown>;
      } catch (err) {
        return text(
          `imagegen action "${action}" failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
