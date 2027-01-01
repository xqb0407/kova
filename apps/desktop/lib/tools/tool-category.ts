/**
 * 工具 → 分组类别（对话里的工具行/折叠组共用）：terminal=命令流水、
 * inspect=查阅（读文件/检索）、modify=编辑改动、browser=浏览器操作、
 * mcp=MCP 工具（网关 `mcp` 与 expose:direct 的 `mcp__server__tool` 直连工具）。
 *
 * 未列出的工具归通用组。browser_* 按前缀归组，不逐个枚举——sidecar 的浏览器
 * 工具族有近 20 个，枚举会随新增工具漂移；单行图标与组头图标共用这一判断。
 *
 * 放在 lib 下而不是组件目录：过程块汇总（lib/panels/work-summary）也要用它，
 * 而 lib 不应反向依赖 components。
 */
export type ToolCategory =
  | "terminal"
  | "inspect"
  | "modify"
  | "browser"
  | "mcp";

/** 具名工具 → 类别（其余见 {@link toolCategory} 的前缀兜底） */
const NAMED: Record<string, ToolCategory> = {
  bash: "terminal",
  read: "inspect",
  glob: "inspect",
  grep: "inspect",
  WebFetch: "inspect",
  WebSearch: "inspect",
  memory_read: "inspect",
  memory_search: "inspect",
  kb_search: "inspect",
  kb_read: "inspect",
  kb_write: "modify",
  edit: "modify",
  write: "modify",
  mcp: "mcp",
};

/** 直接暴露的 MCP 工具名前缀（与 sidecar mcp/tool-name.ts 同一契约） */
export const MCP_DIRECT_TOOL_PREFIX = "mcp__";

/**
 * 解析直连 MCP 工具名 `mcp__<server>__<tool>`：
 * sidecar 生成时把 server/tool 里的连续下划线压成单下划线，所以第一个 `__`
 * 就是分隔符；只有前缀（`mcp__server` 命名空间）或畸形名返回 null。
 */
export function splitMcpDirectToolName(
  toolName: string,
): { server: string; tool: string } | null {
  if (!toolName.startsWith(MCP_DIRECT_TOOL_PREFIX)) return null;
  const rest = toolName.slice(MCP_DIRECT_TOOL_PREFIX.length);
  const sep = rest.indexOf("__");
  if (sep <= 0) return null;
  const server = rest.slice(0, sep);
  const tool = rest.slice(sep + 2);
  if (!server || !tool) return null;
  return { server, tool };
}

export const toolCategory = (toolName: string): ToolCategory | undefined =>
  NAMED[toolName] ??
  (toolName.startsWith(MCP_DIRECT_TOOL_PREFIX)
    ? "mcp"
    : toolName.startsWith("browser_")
      ? "browser"
      : undefined);
