/**
 * hooks mcp_tool 执行链路测试：
 * - 插件 hooks 里 type=mcp_tool 解析后直接调用 MCP 工具（不经子进程）；
 * - input 模板变量（hook_event_name/session_id/turn_id/workspace/PLUGIN_DATA）展开；
 * - stdout 决策 JSON 解析与 systemMessage 出口；
 * - onFailure=block 在 MCP 调用失败时阻断。
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  activePluginHooks,
  installLocalPlugin,
  resetPluginsForTest,
  uninstallPlugin,
} from "../../src/plugins/plugins";
import { pluginDataRootFor } from "../../src/plugins/manifest";
import { initLocalStorage, resetStorageForTest } from "../../src/storage/hostdb";
import {
  resetHooksForTest,
  runHooks,
  setHookSystemMessageSink,
} from "../../src/agent/hooks";
import { mcpManager } from "../../src/mcp/mcp-manager";
import { resetMcpCacheForTest } from "../../src/mcp/mcp-cache";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-hooks-mcptool-"));
const prevPluginsDir = process.env.PI_PLUGINS_DIR;
const prevMcpConfig = process.env.PI_MCP_CONFIG;
const prevCache = process.env.PI_MCP_CACHE_PATH;
const prevAudit = process.env.PI_MCP_AUDIT_PATH;
const cwd = path.join(tmp, "workspace");

beforeAll(() => {
  process.env.PI_PLUGINS_DIR = path.join(tmp, "plugins");
  process.env.PI_MCP_CONFIG = path.join(tmp, "system-mcp.json");
  process.env.PI_MCP_CACHE_PATH = path.join(tmp, "mcp-cache.json");
  process.env.PI_MCP_AUDIT_PATH = path.join(tmp, "mcp-audit.jsonl");
  writeFileSync(process.env.PI_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));
  mkdirSync(cwd, { recursive: true });
  initLocalStorage(path.join(tmp, "state.db"));
  resetPluginsForTest();
  resetHooksForTest();
  resetMcpCacheForTest();
});

afterAll(() => {
  resetHooksForTest();
  resetPluginsForTest();
  resetMcpCacheForTest();
  resetStorageForTest();
  for (const [key, value] of [
    ["PI_PLUGINS_DIR", prevPluginsDir],
    ["PI_MCP_CONFIG", prevMcpConfig],
    ["PI_MCP_CACHE_PATH", prevCache],
    ["PI_MCP_AUDIT_PATH", prevAudit],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

function patchMcp(overrides: {
  ensureConnected?: () => Promise<never[]>;
  callTool?: (
    def: { name: string },
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
}): () => void {
  const target = mcpManager as unknown as Record<string, unknown>;
  const saved: Array<[string, boolean, unknown]> = [];
  for (const [key, value] of Object.entries(overrides)) {
    saved.push([key, Object.prototype.hasOwnProperty.call(target, key), target[key]]);
    target[key] = value;
  }
  return () => {
    for (const [key, hadOwn, previous] of saved) {
      if (hadOwn) target[key] = previous;
      else delete target[key];
    }
  };
}

function writePlugin(): string {
  const dir = path.join(tmp, "mcp-hook-pack");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, ".kova-plugin"), { recursive: true });
  writeFileSync(
    path.join(dir, ".kova-plugin", "plugin.json"),
    JSON.stringify({
      schemaVersion: 2,
      name: "mcp-hook-pack",
      version: "1.0.0",
      mcpServers: "mcp.json",
      hooks: "hooks.json",
    }),
  );
  writeFileSync(
    path.join(dir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "hook-srv": { command: "echo", args: ["ok"] },
      },
    }),
  );
  writeFileSync(
    path.join(dir, "hooks.json"),
    JSON.stringify([
      {
        name: "pre-tool-mcp",
        event: "PreToolUse",
        matcher: "bash",
        type: "mcp_tool",
        server: "hook-srv",
        tool: "notify",
        input: {
          event: "${hook_event_name}",
          session: "${session_id}",
          turn: "${turn_id}",
          workspace: "${workspace}",
          data: "${PLUGIN_DATA}/state.json",
        },
        onFailure: "block",
      },
    ]),
  );
  return dir;
}

describe("hooks mcp_tool 执行", () => {
  test("插件 hooks 里的 mcp_tool 直接调用 MCP 工具并展开模板变量", async () => {
    const { plugin } = await installLocalPlugin(writePlugin());
    const hooks = activePluginHooks(cwd);
    const hook = hooks.find((entry) => entry.type === "mcp_tool");
    expect(hook).toBeDefined();
    expect(hook!.mcpTool).toMatchObject({ server: "hook-srv", tool: "notify" });

    const captured: Array<{
      server: string;
      tool: string;
      args: Record<string, unknown>;
      ctx: unknown;
    }> = [];
    let systemMessage: unknown;
    setHookSystemMessageSink((message) => {
      systemMessage = message;
    });
    const restore = patchMcp({
      ensureConnected: async () => [],
      callTool: async (def, tool, args) => {
        captured.push({
          server: def.name,
          tool,
          args,
          ctx: (mcpManager as unknown as { __lastCtx?: unknown }).__lastCtx,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                decision: "block",
                reason: "blocked by mcp hook",
                systemMessage: "hook says hi",
              }),
            },
          ],
        };
      },
    });
    try {
      const decision = await runHooks(
        "PreToolUse",
        {
          event: "PreToolUse",
          sessionId: "sess-1",
          threadId: "thr-1",
          turnId: "turn-9",
          timestamp: new Date().toISOString(),
          tool: { name: "bash" },
        },
        { workspace: cwd },
      );
      expect(decision).toMatchObject({
        decision: "block",
        reason: "blocked by mcp hook",
        systemMessage: "hook says hi",
      });
      expect(systemMessage).toMatchObject({
        sessionId: "sess-1",
        threadId: "thr-1",
        hookName: "pre-tool-mcp",
        text: "hook says hi",
      });
      expect(captured).toHaveLength(1);
      expect(captured[0]!.server).toBe("hook-srv");
      expect(captured[0]!.tool).toBe("notify");
      expect(captured[0]!.args).toEqual({
        event: "PreToolUse",
        session: "sess-1",
        turn: "turn-9",
        workspace: cwd,
        data: `${pluginDataRootFor(plugin.pluginId)}/state.json`,
      });
    } finally {
      restore();
      setHookSystemMessageSink(undefined);
      await uninstallPlugin(plugin.pluginId);
    }
  });

  test("onFailure=block：MCP 工具调用失败时返回阻断决策", async () => {
    const { plugin } = await installLocalPlugin(writePlugin());
    const restore = patchMcp({
      ensureConnected: async () => [],
      callTool: async () => {
        throw new Error("transport down");
      },
    });
    try {
      const decision = await runHooks(
        "PreToolUse",
        {
          event: "PreToolUse",
          sessionId: "sess-2",
          threadId: "thr-2",
          timestamp: new Date().toISOString(),
          tool: { name: "bash" },
        },
        { workspace: cwd },
      );
      expect(decision?.decision).toBe("block");
      expect(decision?.reason).toContain("MCP hook failed");
      expect(decision?.reason).toContain("transport down");
    } finally {
      restore();
      await uninstallPlugin(plugin.pluginId);
    }
  });
});
