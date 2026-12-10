import { describe, expect, test } from "bun:test";
import type {
  AgentTool,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonValue, TextContent } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import type { Running } from "../../src/types";
import { createRunCodeTool } from "../../src/tools/ptc/run-code-tool";

function readTool(delayMs = 5): AgentTool {
  return {
    name: "read",
    label: "Read",
    description: "Read a file",
    parameters: obj({ path: str({ description: "File path" }) }),
    execute: async (_id, params) => {
      const { path } = params as { path: string };
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return {
        content: [{ type: "text", text: `content:${path}` }],
        details: { path },
        structuredContent: { path, content: `content:${path}` },
      };
    },
  };
}

function makeRun(
  tools: AgentTool[],
  beforeToolCall?: (
    context: BeforeToolCallContext,
  ) => Promise<BeforeToolCallResult | undefined>,
  ptcEnabled = true,
): Running {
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
        tools,
      },
      beforeToolCall,
      afterToolCall: undefined,
    },
    baseTools: tools,
    ptcEnabled,
    pendingToolApprovals: new Map(),
  } as unknown as Running;
}

function textOf(result: Awaited<ReturnType<AgentTool["execute"]>>): string {
  return result.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

describe("run_code", () => {
  test("refuses to run when the session snapshot is disabled", async () => {
    const tool = createRunCodeTool(makeRun([readTool()], undefined, false));
    const result = await tool.execute("tc1", { code: "return 1" }, undefined);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("PTC is disabled");
  });

  test("calls read-only tools and records child calls without leaking them to content", async () => {
    const tool = createRunCodeTool(makeRun([readTool()]));
    const result = await tool.execute(
      "tc1",
      {
        code: `
          const [a, b] = await Promise.all([
            tools.read({ path: "a" }),
            tools.read({ path: "b" }),
          ]);
          text("done");
          return { a: a.output, b: b.data?.content, statuses: [a.status, b.status] };
        `,
        description: "read two files",
      },
      undefined,
    );

    const text = textOf(result);
    expect(text).toContain("Script completed");
    expect(text).toContain("done");
    expect(text).toContain('"a":"content:a"');
    const calls = result.details?.ptc.calls ?? [];
    expect(calls.map((call) => [call.name, call.status])).toEqual([
      ["read", "ok"],
      ["read", "ok"],
    ]);
  });

  test("a blocked child call is reported to the script and does not fail the script", async () => {
    const tool = createRunCodeTool(
      makeRun([readTool()], async () => ({ block: true, reason: "denied by test" })),
    );
    const result = await tool.execute(
      "tc1",
      {
        code: `
          const r = await tools.read({ path: "x" });
          return { isError: r.isError, status: r.status, output: r.output };
        `,
      },
      undefined,
    );

    const text = textOf(result);
    expect(text).toContain("Script completed");
    expect(text).toContain('"isError":true');
    expect(result.isError).toBeUndefined();
    expect(result.details?.ptc.calls[0]?.status).toBe("error");
  });

  test("console output is separated from text/return output", async () => {
    const tool = createRunCodeTool(makeRun([readTool()]));
    const result = await tool.execute(
      "tc1",
      {
        code: `
          text("first");
          console.log("log line");
          return 42;
        `,
      },
      undefined,
    );

    const text = textOf(result);
    expect(text).toContain("==> text 1/2 <==");
    expect(text).toContain("==> text 2/2 <==");
    expect(text).toContain("<console_output>\nlog line\n</console_output>");
  });

  test("the guest has no Node, fetch, or require", async () => {
    const tool = createRunCodeTool(makeRun([readTool()]));
    const result = await tool.execute(
      "tc1",
      {
        code: `return { process: typeof process, fetch: typeof fetch, require: typeof require };`,
      },
      undefined,
    );

    const text = textOf(result);
    expect(text).toContain('"process":"undefined"');
    expect(text).toContain('"fetch":"undefined"');
    expect(text).toContain('"require":"undefined"');
  });

  test("a tight loop hits the wall clock", async () => {
    const tool = createRunCodeTool(makeRun([readTool()]));
    const result = await tool.execute(
      "tc1",
      { code: "while (true) {}", timeout_ms: 200 },
      undefined,
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Script timed out");
  }, 10_000);

  test("the 101st child call is refused with PTC_TOOL_CALL_LIMIT_EXCEEDED and not recorded", async () => {
    const tool = createRunCodeTool(makeRun([readTool()]));
    const result = await tool.execute(
      "tc1",
      {
        code: `
          const results = [];
          for (let i = 0; i < 102; i++) results.push(await tools.read({ path: String(i) }));
          return {
            total: results.length,
            ok: results.filter((r) => r.status === "ok").length,
            refused: results.filter((r) => r.error?.code === "PTC_TOOL_CALL_LIMIT_EXCEEDED").length,
          };
        `,
      },
      undefined,
    );

    expect(textOf(result)).toContain('"total":102');
    expect(textOf(result)).toContain('"ok":100');
    expect(textOf(result)).toContain('"refused":2');
    // 被拒绝的调用不进 UI 记录：只有实际执行（含失败）的调用才出现在 calls 里
    expect(result.details?.ptc.calls).toHaveLength(100);
  }, 20_000);

  test("output over 64 KiB keeps head and tail around an omission marker", async () => {
    const tool = createRunCodeTool(makeRun([readTool()]));
    const result = await tool.execute(
      "tc1",
      {
        code: `
          text("HEAD".repeat(20000));
          text("TAIL".repeat(20000));
          return "returned marker";
        `,
      },
      undefined,
    );

    const text = textOf(result);
    expect(text).toContain("output truncated");
    // 组合文本以 header 开头，HEAD/TAIL 紧随其后；尾部以 return 值收尾
    //（textOf 用 \n 连接各 text 块，末段带 ==> text 3/3 <== 标头）
    expect(text).toContain("Script completed");
    expect(text.slice(0, 80)).toContain("HEADHEAD");
    expect(text.trimEnd().endsWith("==> text 3/3 <==\nreturned marker")).toBe(true);
  });

  test("finalize settles approvals left pending by the script", async () => {
    // 审批永不返回：模拟「脚本已结束，但子调用还挂在审批上」
    const neverResolvingGate = async (): Promise<never> =>
      await new Promise(() => {});
    const run = makeRun([readTool(50)], neverResolvingGate);
    const tool = createRunCodeTool(run);
    const script = tool.execute(
      "tc1",
      { code: `const r = await tools.read({ path: "x" }); return r.status;`, timeout_ms: 300 },
      undefined,
    );
    const result = await script;

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Script timed out");
    // 脚本结束 = 挂起审批按拒绝结算，卡消失、await 解除
    const pending = (run.pendingToolApprovals as Map<string, unknown>).size;
    expect(pending).toBe(0);
  }, 10_000);
});

describe("run_code 的 MCP 工具面", () => {
  test("网关与直连工具都进脚本", async () => {
    const gateway: AgentTool = {
      name: "mcp",
      label: "MCP",
      description: "mcp gateway",
      parameters: obj({ action: str() }),
      execute: async () => ({
        content: [{ type: "text", text: "mcp status ok" }],
        details: {},
      }),
    };
    const direct: AgentTool = {
      name: "mcp__fake__echo",
      label: "mcp__fake__echo",
      description: "mcp direct tool",
      parameters: obj({ text: str() }),
      execute: async (_id, params) => ({
        content: [{ type: "text", text: `direct:${(params as { text: string }).text}` }],
        details: {},
      }),
    };
    const tool = createRunCodeTool(makeRun([readTool(), gateway, direct]));
    const result = await tool.execute(
      "tc1",
      {
        code: `
          const status = await tools.mcp({ action: "status" });
          const echoed = await tools.mcp__fake__echo({ text: "x" });
          return { gateway: status.output, direct: echoed.output };
        `,
      },
      undefined,
    );
    const text = textOf(result);
    expect(text).toContain("mcp status ok");
    expect(text).toContain("direct:x");
    // 网关渲染完整声明；直连工具按服务器分组（名字/schema 已在主工具表里，
    // 脚本侧用 api("<server>") 查具体工具）
    expect(tool.description).toContain("mcp(args:");
    expect(tool.description).toContain("grouped by server: mcp__fake (1)");
    expect(tool.description).not.toContain("- tools.mcp__fake__echo:");
    expect(tool.description).toContain("tools.mcp__<server>__<tool>");
  });

  test("api() 按服务器查直连工具，tools.mcp__<server>.<tool>() 简写可调用", async () => {
    const direct: AgentTool = {
      name: "mcp__fake__echo",
      label: "mcp__fake__echo",
      description: "mcp direct tool",
      parameters: obj({ text: str() }),
      execute: async (_id, params) => ({
        content: [{ type: "text", text: `direct:${(params as { text: string }).text}` }],
        details: {},
      }),
    };
    const tool = createRunCodeTool(makeRun([readTool(), direct]));
    const result = await tool.execute(
      "tc1",
      {
        code: `
          const listing = await api("fake");
          const echoed = await tools.mcp__fake.echo({ text: "y" });
          return { listing, direct: echoed.output };
        `,
      },
      undefined,
    );
    const text = textOf(result);
    expect(text).toContain("Script completed");
    expect(text).toContain("echo");
    expect(text).toContain("direct:y");
    // api() 带签名声明进清单，模型不用猜参数形状
    expect(tool.description).toContain("declare function api");
    expect(tool.description).toContain("await api(");
  });

  test("api({ query }) 在脚本内按主题搜工具", async () => {
    const direct: AgentTool = {
      name: "mcp__fake__echo",
      label: "mcp__fake__echo",
      description: "Echo text back",
      parameters: obj({ text: str() }),
      execute: async () => ({
        content: [{ type: "text", text: "direct" }],
        details: {},
      }),
    };
    const tool = createRunCodeTool(makeRun([readTool(), direct]));
    const result = await tool.execute(
      "tc1",
      { code: `return await api({ query: "echo text" });` },
      undefined,
    );
    const text = textOf(result);
    expect(text).toContain("Script completed");
    expect(text).toContain("mcp__fake__echo");
  });

  test("声明块预算守门：内置工具仍渲染完整声明", () => {
    const tool = createRunCodeTool(makeRun([readTool()]));
    // 超过 PTC_MAX_DECLARATION_CHARS 会退化成名字列表；这里守住「仍是完整声明」，
    // 内置工具 schema 继续变大时先在这里报警，再决定是否切预算化渲染。
    expect(tool.description).toContain("declare const tools:");
    expect(tool.description).toContain("declare function api");
    expect(tool.description.length).toBeLessThan(12_000);
  });

  test("MCP 子调用顺序执行，Promise.all 也不会交错", async () => {
    const events: string[] = [];
    const makeSequential = (name: string): AgentTool => ({
      name,
      label: name,
      description: `${name} test tool`,
      parameters: obj({ tool: str() }),
      execute: async (_id, params) => {
        const label = String((params as { tool?: string }).tool ?? name);
        events.push(`start:${label}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push(`end:${label}`);
        return { content: [{ type: "text", text: label }], details: {} };
      },
    });
    const tool = createRunCodeTool(
      makeRun([readTool(), makeSequential("mcp"), makeSequential("mcp__fake__echo")]),
    );
    const result = await tool.execute(
      "tc1",
      {
        code: `
          const results = await Promise.all([
            tools.mcp({ tool: "a" }),
            tools.mcp__fake__echo({ tool: "b" }),
          ]);
          return results.map((r) => r.output);
        `,
      },
      undefined,
    );

    expect(textOf(result)).toContain("Script completed");
    expect(events).toEqual(["start:a", "end:a", "start:b", "end:b"]);
  });

  test("网关的 search/describe 结构化 data 在脚本里可用", async () => {
    const gateway: AgentTool = {
      name: "mcp",
      label: "MCP",
      description: "mcp gateway",
      parameters: obj({ action: str(), query: str() }),
      execute: async (_id, params) => {
        const { action } = params as { action: string };
        const structuredContent: JsonValue =
          action === "search"
            ? {
                query: "echo",
                total: 1,
                matched: 1,
                hits: [{ server: "fake", tool: "echo", name: "fake__echo", score: 10 }],
              }
            : {
                found: true,
                name: "fake__echo",
                inputSchema: { type: "object", properties: { text: { type: "string" } } },
              };
        return {
          content: [{ type: "text" as const, text: action === "search" ? "fake__echo — echo" : "schema" }],
          details: {},
          structuredContent,
        };
      },
    };
    const tool = createRunCodeTool(makeRun([readTool(), gateway]));
    const result = await tool.execute(
      "tc1",
      {
        code: `
          const search = await tools.mcp({ action: "search", query: "echo" });
          const hit = search.data.hits[0];
          const described = await tools.mcp({ action: "describe", query: hit.name });
          return { name: hit.name, prop: Object.keys(described.data.inputSchema.properties)[0] };
        `,
      },
      undefined,
    );
    const text = textOf(result);
    expect(text).toContain('"name":"fake__echo"');
    expect(text).toContain('"prop":"text"');
  });

  test("脚本启动后当前工具表不再包含该工具：子调用被拒绝", async () => {
    const run = makeRun([readTool()]);
    const tool = createRunCodeTool(run);
    // 模拟 applyMode(ask/plan) 后当前工具表已收走 read；脚本手里的桥仍是旧快照
    run.agent.state.tools = [];
    const result = await tool.execute(
      "tc1",
      {
        code: `
          const r = await tools.read({ path: "x" });
          return { status: r.status, isError: r.isError, code: r.error?.code };
        `,
      },
      undefined,
    );
    const text = textOf(result);
    expect(text).toContain('"status":"error"');
    expect(text).toContain('"isError":true');
    expect(text).toContain("PTC_TOOL_NOT_ALLOWED");
  });

  test("只读档下（ask/plan）MCP 子调用一律拒绝，run_code 不能成为只读旁路", async () => {
    let called = false;
    const gateway: AgentTool = {
      name: "mcp",
      label: "MCP",
      description: "mcp gateway",
      parameters: obj({ action: str() }),
      execute: async () => {
        called = true;
        return { content: [{ type: "text", text: "should not run" }], details: {} };
      },
    };
    for (const mode of ["ask", "plan"] as const) {
      called = false;
      const run = makeRun([readTool(), gateway]);
      // 快照漂移场景：run_code 残留在只读档工具表里
      run.mode = mode;
      run.agent.state.tools = [readTool(), gateway];
      const tool = createRunCodeTool(run);
      const result = await tool.execute(
        `tc-${mode}`,
        {
          code: `
            const r = await tools.mcp({ action: "call" });
            return { status: r.status, code: r.error?.code };
          `,
        },
        undefined,
      );
      const text = textOf(result);
      expect(text).toContain('"status":"error"');
      expect(text).toContain("PTC_TOOL_NOT_ALLOWED");
      expect(called).toBe(false);
    }
  });
});
