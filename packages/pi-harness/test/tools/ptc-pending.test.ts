/**
 * PTC pending 命名空间：脚本启动时 MCP 服务器还没连上，工具不在工具表里，
 * 脚本仍可按 `tools.mcp__<server>__<tool>` 调用——桥等握手、解析、再走同一套
 * runToolCall（审批/模式门控/子调用记录）。
 */
import { describe, expect, test } from "bun:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import type { Running } from "../../src/types";
import {
  createPtcChildBridge,
  type PtcPendingNamespaceSource,
} from "../../src/tools/ptc/child-bridge";

function makeRun(mode: Running["mode"] = "agent"): Running {
  const assistant = {
    role: "assistant",
    content: [{ type: "toolCall", id: "tc1", name: "run_code", arguments: {} }],
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  } as unknown as AssistantMessage;

  return {
    agent: {
      state: {
        messages: [assistant],
        model: { api: "openai-completions", provider: "test", id: "test" },
        tools: [],
      },
      beforeToolCall: undefined,
      afterToolCall: undefined,
    },
    baseTools: [],
    mode,
    pendingToolApprovals: new Map(),
  } as unknown as Running;
}

function resolvedTool(output: string): AgentTool {
  return {
    name: "mcp__docs__search",
    label: "search",
    description: "Search docs",
    parameters: obj({ q: str({ description: "Query" }) }),
    execute: async () => ({
      content: [{ type: "text", text: output }],
      details: {},
    }),
  };
}

function source(
  overrides: Partial<PtcPendingNamespaceSource> = {},
): PtcPendingNamespaceSource {
  return {
    names: ["mcp__docs"],
    waitFor: async () => {},
    resolve: async () => resolvedTool("found docs"),
    liveTools: () => null,
    ...overrides,
  };
}

describe("PTC pending namespaces", () => {
  test("executePending resolves the written name and records the call", async () => {
    let waited = 0;
    const pending = source({
      waitFor: async () => {
        waited++;
      },
      resolve: async (namespace, name) => {
        expect(namespace).toBe("mcp__docs");
        // 脚本写下的大小写原样带进来；匹配时按 codemode 的归一规则找到真工具。
        expect(name).toBe("mcp__docs__Search");
        return resolvedTool("found docs");
      },
    });
    const bridge = createPtcChildBridge({
      run: makeRun(),
      parentToolCallId: "tc1",
      pending,
    });

    const envelope = await bridge.executePending(
      "mcp__docs__Search",
      { q: "x" },
      new AbortController().signal,
    );

    expect(envelope.status).toBe("ok");
    expect(envelope.output).toContain("found docs");
    expect(waited).toBe(0); // 握手在 execute 内进行，由 resolve 自己等待
    expect(bridge.snapshot()).toHaveLength(1);
    expect(bridge.snapshot()[0]?.name).toBe("mcp__docs__Search");

    // 解析成功后发现目录不再把该命名空间标成 connecting，并补列已到的工具。
    const discovery = bridge.pendingDiscovery();
    expect(discovery.names).toEqual([]);
    expect(discovery.tools.map((tool) => tool.name)).toContain("mcp__docs__search");
  });

  test("ask/plan 档拒绝 pending MCP 调用，且不触发解析", async () => {
    let resolved = false;
    const bridge = createPtcChildBridge({
      run: makeRun("ask"),
      parentToolCallId: "tc1",
      pending: source({
        resolve: async () => {
          resolved = true;
          return resolvedTool("should not run");
        },
      }),
    });

    const envelope = await bridge.executePending(
      "mcp__docs__search",
      {},
      new AbortController().signal,
    );

    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("PTC_TOOL_NOT_ALLOWED");
    expect(resolved).toBe(false);
  });

  test("waitForPending 只等自己认识的名字，失败不抛出", async () => {
    const waited: string[] = [];
    const bridge = createPtcChildBridge({
      run: makeRun(),
      parentToolCallId: "tc1",
      pending: source({
        waitFor: async (namespace) => {
          waited.push(namespace);
          if (namespace === "mcp__docs") throw new Error("connect failed");
        },
      }),
    });

    await bridge.waitForPending(["mcp__docs", "mcp__unknown"], new AbortController().signal);
    expect(waited).toEqual(["mcp__docs"]);
  });

  test("没有 pending 支持时 executePending 明确报错", async () => {
    const bridge = createPtcChildBridge({ run: makeRun(), parentToolCallId: "tc1" });
    await expect(
      bridge.executePending("mcp__docs__search", {}, new AbortController().signal),
    ).rejects.toThrow("no pending MCP namespaces");
    expect(bridge.pendingNamespaces).toEqual([]);
  });
});
