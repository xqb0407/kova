/**
 * `workspace.use@1` 宿主能力适配器：复用 buildTools 构建的宿主工作区工具实例
 * （read/glob/grep/write/edit），不复制执行逻辑，保留沙箱、检查点、读态与自动开板。
 *
 * 原生 v2 显式 `permissions.filesystem.workspaceRead/workspaceWrite` 决定哪些
 * 动作可调用；旧/兼容插件没有 permissions 时保持默认放行（宿主工具原有边界）。
 */
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { HostCapabilityAdapter, WorkspaceToolMap } from "./types";

const READ_ACTIONS = new Set(["read", "glob", "grep"]);
const WRITE_ACTIONS = new Set(["write", "edit"]);

const text = (message: string): AgentToolResult<unknown> => ({
  content: [{ type: "text", text: message }],
  details: undefined,
});

export function createWorkspaceHostAdapter(ctx: {
  workspaceTools?: WorkspaceToolMap;
  workspaceAccess?: { read: boolean; write: boolean };
}): HostCapabilityAdapter {
  const access = ctx.workspaceAccess ?? { read: true, write: true };
  const tools = ctx.workspaceTools;
  const allowed: AgentTool[] = [];
  if (tools) {
    if (access.read) allowed.push(tools.read, tools.glob, tools.grep);
    if (access.write) allowed.push(tools.write, tools.edit);
  }
  const byAction = new Map<string, AgentTool>();
  for (const tool of allowed) {
    byAction.set(tool.name, tool);
    byAction.set(tool.name.toLowerCase(), tool);
  }
  const actions = allowed.map((tool) => tool.name);
  return {
    id: "workspace.use",
    version: 1,
    title: "工作区文件",
    description: "复用宿主工作区 read/glob/grep 与 write/edit 工具（按 permissions.filesystem 授权）",
    actions,
    availability() {
      if (!tools) {
        return {
          ok: false,
          reason: "Workspace host tools are unavailable in this session.",
        };
      }
      if (actions.length === 0) {
        return {
          ok: false,
          reason:
            "Plugin permissions do not allow workspace access " +
            "(filesystem.workspaceRead / filesystem.workspaceWrite).",
        };
      }
      return { ok: true };
    },
    requiresApproval() {
      // 与宿主 read/glob/grep/write/edit 一致：不额外逐次审批，本身走沙箱/读态/检查点
      return false;
    },
    async execute(action, input, toolCallId, signal) {
      const normalized = action.trim();
      const tool = byAction.get(normalized) ?? byAction.get(normalized.toLowerCase());
      if (!tool) {
        const lower = normalized.toLowerCase();
        if (WRITE_ACTIONS.has(lower)) {
          return text(
            `Plugin permission filesystem.workspaceWrite is required for workspace action "${normalized}".`,
          );
        }
        if (READ_ACTIONS.has(lower)) {
          return text(
            `Plugin permission filesystem.workspaceRead is required for workspace action "${normalized}".`,
          );
        }
        return text(
          `Unknown workspace action "${normalized}". Available actions: ${actions.join(", ")}`,
        );
      }
      try {
        return (await tool.execute(toolCallId, input as never, signal)) as AgentToolResult<unknown>;
      } catch (err) {
        return text(
          `workspace action "${normalized}" failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
