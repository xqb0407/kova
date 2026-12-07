/**
 * 直接暴露的 MCP 工具名前缀：`mcp__<server>__<tool>`。
 *
 * 网关侧全名是 `<server>__<tool>`（不带前缀），两者必须区分开：脚本里
 * `tools.mcp(...)` 是网关，`tools.mcp__server__tool(...)` 是直连工具。
 * 前缀是跨模块契约（MCP 装配、PTC 子工具面、UI 文案），只在这里定义。
 */
export const MCP_DIRECT_TOOL_PREFIX = "mcp__";

export function isMcpDirectToolName(name: string): boolean {
  return name.startsWith(MCP_DIRECT_TOOL_PREFIX);
}
