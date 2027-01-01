import { describe, expect, test } from "bun:test";
import { splitMcpDirectToolName, toolCategory } from "./tool-category";

describe("toolCategory", () => {
  test("mcp 网关与 mcp__server__tool 直连工具都归 MCP", () => {
    expect(toolCategory("mcp")).toBe("mcp");
    expect(toolCategory("mcp__dbx__dbx_execute_query")).toBe("mcp");
    expect(toolCategory("mcp_status")).toBeUndefined();
  });

  test("原有类别与 browser 前缀兜底不变", () => {
    expect(toolCategory("bash")).toBe("terminal");
    expect(toolCategory("write")).toBe("modify");
    expect(toolCategory("browser_click")).toBe("browser");
    expect(toolCategory("mystery_tool")).toBeUndefined();
  });
});

describe("splitMcpDirectToolName", () => {
  test("拆出服务器与工具名（下划线在两侧名内保留）", () => {
    expect(splitMcpDirectToolName("mcp__dbx__dbx_execute_query")).toEqual({
      server: "dbx",
      tool: "dbx_execute_query",
    });
    expect(splitMcpDirectToolName("mcp__my_server__run_sql")).toEqual({
      server: "my_server",
      tool: "run_sql",
    });
  });

  test("非直连/命名空间/畸形名返回 null", () => {
    expect(splitMcpDirectToolName("mcp")).toBeNull();
    expect(splitMcpDirectToolName("mcp__github")).toBeNull();
    expect(splitMcpDirectToolName("mcp____tool")).toBeNull();
    expect(splitMcpDirectToolName("read")).toBeNull();
  });
});
