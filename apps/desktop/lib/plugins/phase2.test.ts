import { describe, expect, test } from "bun:test";
import { resolvePluginAppBindings } from "./app-bindings";
import {
  pendingPluginAuthServers,
  pluginConfigNeedsAttention,
  shouldAutoPromptPluginAuth,
} from "./readiness";
import type { ConnectorCatalogEntry } from "@/lib/connectors/catalog";
import type { PiPluginEntry } from "@/lib/pi/pi-bridge";

const catalog: ConnectorCatalogEntry[] = [
  {
    id: "linear",
    title: "Linear",
    description: "Linear desc",
    category: "project",
    url: "https://mcp.linear.app/mcp",
    auth: "oauth",
    serverName: "linear",
  },
  {
    id: "github",
    title: "GitHub",
    description: "GitHub desc",
    category: "code",
    url: "https://api.githubcopilot.com/mcp",
    auth: "oauth",
    serverName: "github",
  },
];

function entry(partial: Partial<PiPluginEntry> = {}): PiPluginEntry {
  return {
    pluginId: "p@m",
    name: "p",
    marketplaceId: "m",
    marketplaceName: "M",
    version: "1.0.0",
    installedAt: "",
    manifestKind: "agent",
    sourceMissing: false,
    enabled: true,
    components: { skills: [], mcpServers: [], subagents: [], hooks: [], panels: [] },
    diagnostics: [],
    ...partial,
  };
}

describe("插件兼容二期桌面纯函数", () => {
  test("apps 绑定匹配优先级 id > provider > name，未匹配 none", () => {
    const out = resolvePluginAppBindings(
      [
        { name: "anything", id: "github", provider: "linear", sourcePath: ".app.json" },
        { name: "linear", provider: "linear", sourcePath: ".app.json" },
        { name: "GitHub", sourcePath: ".app.json" },
        { name: "unknown", id: "nope", sourcePath: ".app.json" },
      ],
      catalog,
    );
    expect(out.map((x) => [x.match, x.connector?.id])).toEqual([
      ["id", "github"],
      ["provider", "linear"],
      ["name", "github"],
      ["none", undefined],
    ]);
  });

  test("待授权服务器：仅 http 且命中 OAuth Connector", () => {
    const servers = pendingPluginAuthServers({
      components: {
        ...entry().components,
        mcpServers: [
          { name: "linear", description: "", enabled: true, transport: "http", url: "https://mcp.linear.app/mcp" },
          { name: "stdio-srv", description: "", enabled: true, transport: "stdio" },
          { name: "other", description: "", enabled: true, transport: "http", url: "https://unknown.example/mcp" },
          { name: "disabled", description: "", enabled: false, transport: "http", url: "https://api.githubcopilot.com/mcp" },
        ],
      },
    });
    expect(servers).toEqual(["linear"]);
    const show = shouldAutoPromptPluginAuth(
      entry({
        authPolicy: "on_install",
        components: {
          ...entry().components,
          mcpServers: [{ name: "linear", description: "", enabled: true, transport: "http", url: "https://mcp.linear.app/mcp" }],
        },
      }),
    );
    expect(show.show).toBe(true);
    expect(show.servers).toEqual(["linear"]);
  });

  test("配置缺口判定：仅缺 schema 之外；missing/stale 提醒，configured 不提醒", () => {
    expect(pluginConfigNeedsAttention(entry())).toBe(false);
    const schema = [{ key: "k", title: "K", type: "string" as const }];
    expect(pluginConfigNeedsAttention(entry({ configSchema: schema, configState: { state: "missing" } }))).toBe(true);
    expect(pluginConfigNeedsAttention(entry({ configSchema: schema, configState: { state: "stale" } }))).toBe(true);
    expect(pluginConfigNeedsAttention(entry({ configSchema: schema, configState: { state: "configured" } }))).toBe(false);
  });
});
