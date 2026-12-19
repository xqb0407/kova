import { describe, expect, test } from "bun:test";
import type { CodemodeTool } from "@earendil-works/pi-codemode";
import {
  buildDiscoveryCatalog,
  createDiscoveryGlobals,
  mcpToolNamespace,
} from "../../src/tools/ptc/discovery";

function tool(name: string, description = name): CodemodeTool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: { output: { type: "string" } } },
    execute: async () => ({ output: name }),
  };
}

describe("PTC discovery catalog", () => {
  test("groups direct MCP tools under their server namespace", () => {
    expect(mcpToolNamespace("mcp__github__search_repos")).toBe("mcp__github");
    expect(mcpToolNamespace("mcp__github")).toBeUndefined();
    expect(mcpToolNamespace("read")).toBeUndefined();

    const catalog = buildDiscoveryCatalog([
      tool("read", "Read a file"),
      tool("mcp__github__search_repos"),
      tool("mcp__github__get_issue"),
      tool("mcp__linear__list_issues"),
    ]);

    expect(catalog.namespaces.map((namespace) => namespace.name).sort()).toEqual([
      "mcp__github",
      "mcp__linear",
    ]);
    expect(catalog.namespaces.find((namespace) => namespace.name === "mcp__github")?.aliases).toEqual([
      "github",
    ]);
    expect(catalog.tools.find((entry) => entry.name === "read")?.namespace).toBeUndefined();
    expect(catalog.tools.find((entry) => entry.name === "mcp__github__get_issue")?.namespace).toBe(
      "mcp__github",
    );
  });

  test("api() answers namespaces, tool names, and searches without calling tools", async () => {
    let calls = 0;
    const tools = [
      {
        ...tool("mcp__github__search_repos", "Search repositories"),
        execute: async () => {
          calls++;
          return { output: "called" };
        },
      },
      tool("read", "Read a file"),
    ];
    const globals = createDiscoveryGlobals(tools);
    const api = globals.find((global) => global.name === "api");
    expect(api?.spread).toBe(true);

    const byAlias = String(await api?.execute(["github"], {} as never));
    expect(byAlias).toContain("search_repos");

    const byName = String(await api?.execute(["read"], {} as never));
    expect(byName).toContain("read");

    const bySearch = String(await api?.execute([{ query: "repositories" }], {} as never));
    expect(bySearch).toContain("mcp__github__search_repos");

    expect(calls).toBe(0);
  });

  test("searchTools/describeTool answer from the same catalog", async () => {
    const globals = createDiscoveryGlobals([
      tool("mcp__github__search_repos", "Search repositories"),
    ]);
    const searchTools = globals.find((global) => global.name === "searchTools");
    const describeTool = globals.find((global) => global.name === "describeTool");

    const hits = (await searchTools?.execute(["repositories"], {} as never)) as { name: string }[];
    expect(hits.map((hit) => hit.name)).toContain("mcp__github__search_repos");
    expect(String(await describeTool?.execute(["mcp__github__search_repos"], {} as never))).toContain(
      "search_repos",
    );
  });

  test("describeNamespace answers the namespace and its tools", async () => {
    const globals = createDiscoveryGlobals([
      tool("mcp__github__search_repos", "Search repositories"),
    ]);
    const describeNamespace = globals.find(
      (global) => global.name === "describeNamespace",
    );

    expect(await describeNamespace?.execute(["github"], {} as never)).toMatchObject({
      name: "mcp__github",
      tools: ["mcp__github__search_repos"],
    });
    expect(await describeNamespace?.execute(["missing"], {} as never)).toBeUndefined();
  });
});

describe("PTC discovery pending namespaces", () => {
  test("buildDiscoveryCatalog marks connecting namespaces", () => {
    const catalog = buildDiscoveryCatalog([], ["mcp__docs"]);
    expect(catalog.namespaces).toEqual([
      expect.objectContaining({
        name: "mcp__docs",
        aliases: ["docs"],
        pending: true,
      }),
    ]);
  });

  test("a lookup naming a pending namespace waits, then answers from the refreshed catalog", async () => {
    let connected = false;
    const waits: string[][] = [];
    const context = { signal: new AbortController().signal } as never;
    const globals = createDiscoveryGlobals([], {
      state: () =>
        connected
          ? {
              names: [],
              tools: [
                {
                  name: "mcp__docs__search",
                  description: "Search docs",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            }
          : { names: ["mcp__docs"], tools: [] },
      waitFor: async (names) => {
        waits.push([...names]);
        connected = true;
      },
    });
    const api = globals.find((global) => global.name === "api");

    const answer = String(await api?.execute(["docs"], context));
    expect(waits).toEqual([["mcp__docs"]]);
    expect(answer).toContain("search");
  });

  test("a cross-namespace search does not wait and reports connecting namespaces", async () => {
    const waits: string[][] = [];
    const context = { signal: new AbortController().signal } as never;
    const globals = createDiscoveryGlobals([], {
      state: () => ({ names: ["mcp__docs"], tools: [] }),
      waitFor: async (names) => {
        waits.push([...names]);
      },
    });
    const api = globals.find((global) => global.name === "api");

    const answer = String(await api?.execute([{ query: "docs" }], context));
    expect(waits).toEqual([]);
    expect(answer).toContain("still connecting");
  });
});
