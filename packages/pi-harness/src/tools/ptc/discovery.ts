/**
 * PTC 的脚本内工具发现：接 pi-codemode 1.9 的 `discovery` 模块。
 *
 * 模型在 run_code 里写 `await api("...")` / `await api({ query })` 按名字或
 * 主题查工具签名，`searchTools` / `describeTool` / `describeNamespace` 保留给
 * 老习惯。目录就是传给沙箱的同一份 `bridge.tools`（PTC 子工具面），MCP 直连
 * 工具按 `mcp__<server>__<tool>` 归到 `mcp__<server>` 命名空间，和 prelude 的
 * `tools.mcp__<server>.<tool>()` 简写同名。
 *
 * 发现全局只读目录、不执行任何子工具，因此不进审批链；它们也不占
 * `PTC_MAX_CHILD_CALLS` 的子调用预算。
 */
import {
  DISCOVERY_GLOBALS,
  discover,
  type DiscoveryCatalog,
  type DiscoveryNamespace,
} from "@earendil-works/pi-codemode/discovery";
import type { CodemodeTool } from "@earendil-works/pi-codemode";
import { MCP_DIRECT_TOOL_PREFIX } from "../../mcp/tool-name";

/**
 * 直连 MCP 工具的命名空间：`mcp__<server>__<tool>` → `mcp__<server>`。
 * 非直连工具返回 undefined。装配侧会把连续 `_` 折叠成单个，所以 prefix 后的
 * 第一个 `__` 一定落在 server/tool 边界（或边界处多出的 `_`）上；server/tool
 * 自带首尾下划线时多出的 `_` 会落到成员名，但 prelude 的成员访问按同一前缀
 * 解析，脚本里仍可照常调用。
 */
export function mcpToolNamespace(toolName: string): string | undefined {
  if (!toolName.startsWith(MCP_DIRECT_TOOL_PREFIX)) return undefined;
  const rest = toolName.slice(MCP_DIRECT_TOOL_PREFIX.length);
  const separator = rest.indexOf("__");
  if (separator <= 0) return undefined;
  return `${MCP_DIRECT_TOOL_PREFIX}${rest.slice(0, separator)}`;
}

/** 由脚本可见的工具表建发现目录；没有直连 MCP 工具时命名空间为空。 */
export function buildDiscoveryCatalog(
  tools: readonly CodemodeTool[],
): DiscoveryCatalog {
  const namespaces = new Map<string, DiscoveryNamespace>();
  const catalogTools = tools.map((tool) => {
    const namespace = mcpToolNamespace(tool.name);
    if (namespace && !namespaces.has(namespace)) {
      const server = namespace.slice(MCP_DIRECT_TOOL_PREFIX.length);
      namespaces.set(namespace, {
        name: namespace,
        description: `Tools exposed directly by the "${server}" MCP server.`,
        aliases: [server],
      });
    }
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      namespace,
    };
  });
  return { tools: catalogTools, namespaces: [...namespaces.values()] };
}

/**
 * 四个发现全局。目录在第一次调用时才建，纯查询的脚本不付建目录的成本；
 * 工具表是执行开始时的快照，与沙箱里的 `tools` 一致。
 *
 * `signature`/`description` 供 `renderDeclarations` 把它们声明进脚本可见
 * 的 API 清单，模型不用猜参数形状。
 */
export function createDiscoveryGlobals(
  tools: readonly CodemodeTool[],
): CodemodeTool[] {
  let catalog: DiscoveryCatalog | undefined;
  const meta: Record<
    string,
    { description: string; signature: string }
  > = {
    api: {
      description:
        "Look up tools without calling them: a namespace or tool name in any spelling, or `{ query, namespace?, limit? }` for a search. Answers in compact TypeScript.",
      signature:
        "(...lookups: (string | { query: string; namespace?: string; limit?: number })[]): Promise<string>",
    },
    searchTools: {
      description: "Ranked search over the catalog's tools; hits carry a full sample.",
      signature:
        "(query: string, options?: { namespace?: string; limit?: number }): Promise<{ name: string; description: string }[]>",
    },
    describeTool: {
      description: "One tool's declaration with its whole description.",
      signature: "(name: string): Promise<string | undefined>",
    },
    describeNamespace: {
      description: "A namespace's description and the identifiers of its tools.",
      signature:
        "(name: string): Promise<{ name: string; description?: string; tools: string[] } | undefined>",
    },
  };
  return DISCOVERY_GLOBALS.map((name) => ({
    name,
    spread: true,
    description: meta[name]?.description,
    signature: meta[name]?.signature,
    execute: (args) => {
      catalog ??= buildDiscoveryCatalog(tools);
      return discover(catalog, name, args as unknown[]);
    },
  }));
}
