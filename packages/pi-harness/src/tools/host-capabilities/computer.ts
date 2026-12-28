/**
 * `computer.use@1` 宿主能力适配器：映射到现有 `computer_windows` /
 * `computer_observe` / `computer_act` 执行器（保留设置开关与逐次审批语义）。
 */
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { buildComputerTools } from "../computer-tools";
import { getComputerConfig } from "../computer-config";
import type { HostCapabilityAdapter } from "./types";

const text = (message: string): AgentToolResult<unknown> => ({
  content: [{ type: "text", text: message }],
  details: undefined,
});

export function createComputerHostAdapter(ctx: {
  threadId: string;
  imagesReadable: boolean;
}): HostCapabilityAdapter {
  const tools = buildComputerTools(ctx.threadId, {
    imagesReadable: ctx.imagesReadable,
  });
  const byAction = new Map<string, (typeof tools)[number]>();
  for (const tool of tools) {
    byAction.set(tool.name.replace(/^computer_/, ""), tool);
    byAction.set(tool.name, tool);
  }
  const actions = tools.map((tool) => tool.name.replace(/^computer_/, ""));
  const isAct = (action: unknown): boolean =>
    action === "act" || action === "computer_act";
  return {
    id: "computer.use",
    version: 1,
    title: "电脑控制",
    description: "复用宿主电脑控制能力（窗口观察 / 前台输入）",
    actions,
    availability() {
      if (!getComputerConfig().enabled) {
        return {
          ok: false,
          reason:
            "Computer control is disabled in Settings (设置 → 智能体 → 电脑控制 → 电脑控制). " +
            "It is off by default because it reads and can move the user's actual desktop.",
        };
      }
      return { ok: true };
    },
    requiresApproval(args) {
      const raw = (args as { action?: unknown } | undefined)?.action;
      // 与网关 execute 同样 trim 后再判：否则 `" act "` 可绕过审批但实际仍执行 act
      const action = typeof raw === "string" ? raw.trim() : raw;
      return isAct(action);
    },
    async execute(action, input, toolCallId, signal) {
      const tool = byAction.get(action);
      if (!tool) {
        return text(
          `Unknown computer action "${action}". Available actions: ${actions.join(", ")}`,
        );
      }
      try {
        return (await tool.execute(toolCallId, input as never, signal)) as AgentToolResult<unknown>;
      } catch (err) {
        return text(
          `computer action "${action}" failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
