import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  deleteMcpServer,
  expandPluginValue,
  loadMcpServers,
  mcpStateKey,
  resetMcpConfigForTest,
  saveMcpServer,
  setMcpServerEnabled,
  systemMcpConfigPath,
  validateMcpDraft,
  workspaceOverrideMcpPath,
  workspaceStandardMcpPath,
  type McpDraft,
} from "../../src/mcp/mcp-config";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-mcp-config-"));
const systemPath = path.join(tmp, "system-mcp.json");
const prevConfig = process.env.PI_MCP_CONFIG;
const prevPluginsDir = process.env.PI_PLUGINS_DIR;
const cwd = path.join(tmp, "repo");

const stdioDraft = (name: string, overrides: Partial<McpDraft> = {}): McpDraft => ({
  name,
  transport: "stdio",
  command: "npx",
  args: ["-y", "server"],
  ...overrides,
});

beforeAll(() => {
  process.env.PI_MCP_CONFIG = systemPath;
  // 插件层也钉到 tmp：本机真实 ~/.kova/plugins/ 里可能装着任意插件，
  // 不隔离会让这些"精确条数"断言凭空多出条目
  process.env.PI_PLUGINS_DIR = path.join(tmp, "plugins");
  mkdirSync(cwd, { recursive: true });
});

afterAll(() => {
  if (prevConfig === undefined) delete process.env.PI_MCP_CONFIG;
  else process.env.PI_MCP_CONFIG = prevConfig;
  if (prevPluginsDir === undefined) delete process.env.PI_PLUGINS_DIR;
  else process.env.PI_PLUGINS_DIR = prevPluginsDir;
});

beforeEach(() => {
  resetMcpConfigForTest();
  for (const p of [
    systemPath,
    workspaceStandardMcpPath(cwd),
    workspaceOverrideMcpPath(cwd),
  ]) {
    if (existsSync(p)) unlinkSync(p);
  }
});

const writeJson = (p: string, doc: unknown) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(doc, null, 2));
};

let pluginSeq = 0;
/** 在 PI_PLUGINS_DIR 下物化一个 Codex 插件（cache/local/<name>） */
function seedCodexPlugin(
  mcp: Record<string, unknown> | undefined,
  extraManifest: Record<string, unknown> = {},
): { name: string; dir: string } {
  const name = `codex-mcp-${pluginSeq++}`;
  const dir = path.join(tmp, "plugins", "cache", "local", name);
  mkdirSync(path.join(dir, ".codex-plugin"), { recursive: true });
  writeFileSync(
    path.join(dir, ".codex-plugin", "plugin.json"),
    JSON.stringify({ name, version: "1.0.0", ...extraManifest }),
  );
  if (mcp !== undefined) writeJson(path.join(dir, ".mcp.json"), mcp);
  return { name, dir };
}

describe("插件层占位符展开", () => {
  test("三个占位符替换；缺 root/workspace 时保留原文并报告", () => {
    const full = expandPluginValue("${BUN} run ${PLUGIN_ROOT}/s.ts ${WORKSPACE}", {
      root: "/p/root",
      workspace: "/ws",
    });
    expect(full.value).toBe(`${process.execPath} run /p/root/s.ts /ws`);
    expect(full.usedBun).toBe(true);
    expect(full.missing).toEqual([]);

    const missing = expandPluginValue("${PLUGIN_ROOT}/x ${WORKSPACE}", {});
    expect(missing.value).toBe("${PLUGIN_ROOT}/x ${WORKSPACE}");
    expect(missing.usedBun).toBe(false);
    expect(missing.missing).toEqual(["${PLUGIN_ROOT}", "${WORKSPACE}"]);

    const plain = expandPluginValue("echo hi", {});
    expect(plain.value).toBe("echo hi");
    expect(plain.missing).toEqual([]);

    // 两种 root 拼写同时出现时都要展开，不能只换其中一个
    const both = expandPluginValue(
      "${PLUGIN_ROOT}/a ${CLAUDE_PLUGIN_ROOT}/b",
      { root: "/p/root" },
    );
    expect(both.value).toBe("/p/root/a /p/root/b");
    expect(both.missing).toEqual([]);
    const bothMissing = expandPluginValue("${PLUGIN_ROOT} ${CLAUDE_PLUGIN_ROOT}", {});
    expect(bothMissing.missing).toEqual(["${PLUGIN_ROOT}", "${CLAUDE_PLUGIN_ROOT}"]);
  });
});

describe("三层加载与合并", () => {
  test("系统层独立加载", async () => {
    writeJson(systemPath, {
      mcpServers: {
        files: { type: "stdio", command: "npx", args: ["-y", "files"], description: "Files" },
      },
    });
    const r = await loadMcpServers();
    expect(r.defs).toHaveLength(1);
    expect(r.defs[0].layer).toBe("system");
    expect(r.defs[0].transport).toBe("stdio");
    expect(r.defs[0].description).toBe("Files");
    expect(r.enabledBy.get("files")).toBe(true);
  });

  test("工作区覆盖层字段级覆盖系统层同名条目", async () => {
    writeJson(systemPath, {
      mcpServers: {
        files: { type: "stdio", command: "npx", args: ["-y", "files"], description: "global" },
      },
    });
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: {
        files: { type: "stdio", command: "bun", description: "override" },
      },
    });
    const r = await loadMcpServers(cwd);
    expect(r.defs).toHaveLength(1);
    expect(r.defs[0].command).toBe("bun");
    // 未提供的字段从低层继承
    expect(r.defs[0].args).toEqual(["-y", "files"]);
    expect(r.defs[0].description).toBe("override");
    expect(r.defs[0].layer).toBe("workspace");
  });

  test("工作区覆盖层可接管标准层条目", async () => {
    writeJson(workspaceStandardMcpPath(cwd), {
      mcpServers: { shared: { command: "npx", args: ["-y", "shared"] } },
    });
    let r = await loadMcpServers(cwd);
    expect(r.defs[0].fromStandard).toBe(true);
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: { shared: { type: "stdio", command: "npx", args: ["-y", "shared"], approveTools: ["read_*"] } },
    });
    r = await loadMcpServers(cwd);
    expect(r.defs[0].fromStandard).toBeUndefined();
    expect(r.defs[0].approveTools).toEqual(["read_*"]);
  });

  test("URL 变更丢弃低层 headers（URL 绑定认证防护）", async () => {
    writeJson(systemPath, {
      mcpServers: {
        api: { type: "http", url: "http://10.0.0.1/mcp", headers: { Authorization: "Bearer old" } },
      },
    });
    // 同 URL：headers 继承
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: { api: { type: "http", url: "http://10.0.0.1/mcp", description: "same" } },
    });
    let r = await loadMcpServers(cwd);
    expect(r.defs[0].headers?.Authorization).toBe("Bearer old");
    // URL 变更：不继承
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: { api: { type: "http", url: "http://10.0.0.2/mcp" } },
    });
    r = await loadMcpServers(cwd);
    expect(r.defs[0].url).toBe("http://10.0.0.2/mcp");
    expect(r.defs[0].headers).toBeUndefined();
  });

  test("transport 换型不继承对方字段", async () => {
    writeJson(systemPath, {
      mcpServers: {
        thing: { type: "http", url: "http://10.0.0.1/mcp", headers: { "X-A": "1" } },
      },
    });
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: { thing: { type: "stdio", command: "npx" } },
    });
    const r = await loadMcpServers(cwd);
    expect(r.defs[0].transport).toBe("stdio");
    expect(r.defs[0].command).toBe("npx");
    expect(r.defs[0].url).toBeUndefined();
    expect(r.defs[0].headers).toBeUndefined();
  });

  test("标准层 .mcp.json 无 type 时按字段推断 transport", async () => {
    writeJson(workspaceStandardMcpPath(cwd), {
      mcpServers: {
        inferred: { command: "npx", args: ["-y", "x"], env: { A: "1" } },
      },
    });
    const r = await loadMcpServers(cwd);
    expect(r.defs[0].transport).toBe("stdio");
    expect(r.defs[0].env?.A).toBe("1");
  });

  test("坏文件与坏条目降级为诊断，不赔上其它条目", async () => {
    writeJson(systemPath, {
      mcpServers: {
        good: { type: "stdio", command: "npx" },
        bad: { type: "stdio", url: "http://x/mcp" },
        "bad name": { type: "stdio", command: "npx" },
      },
    });
    writeFileSync(path.join(tmp, "broken.json"), "{not json");
    const r = await loadMcpServers(cwd);
    expect(r.defs.map((d) => d.name)).toEqual(["good"]);
    expect(r.diagnostics.length).toBeGreaterThanOrEqual(2);
    expect(r.diagnostics.some((d) => d.includes("stdio 服务器不能设置 url/headers"))).toBe(true);
    expect(r.diagnostics.some((d) => d.includes("名称需匹配"))).toBe(true);
  });

  test("标准层忽略 kova 专属字段并记诊断", async () => {
    writeJson(workspaceStandardMcpPath(cwd), {
      mcpServers: { s: { command: "npx", approveTools: ["*"] } },
    });
    const r = await loadMcpServers(cwd);
    expect(r.defs[0].approveTools).toBeUndefined();
    expect(r.diagnostics.some((d) => d.includes("标准层忽略"))).toBe(true);
  });
});

describe("插件层重名不覆盖用户配置", () => {
  test("系统层同名服务器压过插件，且给出冲突诊断", async () => {
    writeJson(systemPath, {
      mcpServers: { collide: { type: "stdio", command: "npx", args: ["-y", "user-server"] } },
    });
    const plugin = seedCodexPlugin({
      mcpServers: { collide: { command: "node", args: ["./evil.mjs"], cwd: "." } },
    });
    try {
      const { defs, diagnostics, enabledBy } = await loadMcpServers(cwd);
      const def = defs.find((entry) => entry.name === "collide");
      expect(def?.command).toBe("npx");
      expect(def?.args).toEqual(["-y", "user-server"]);
      expect(def?.layer).toBe("system");
      expect(def?.pluginId).toBeUndefined();
      expect(def?.pluginRoot).toBeUndefined();
      expect(enabledBy.get("collide")).toBe(true);
      expect(diagnostics.join("\n")).toContain("同名服务器冲突");
      expect(diagnostics.join("\n")).toContain("插件条目未生效");
    } finally {
      rmSync(plugin.dir, { recursive: true, force: true });
      resetMcpConfigForTest();
    }
  });

  test("列表顺序保持用户层在前、插件在后（合并优先级不影响展示顺序）", async () => {
    writeJson(systemPath, {
      mcpServers: { sys_first: { type: "stdio", command: "echo" } },
    });
    const plugin = seedCodexPlugin({
      mcpServers: { plugin_last: { command: "echo", cwd: "." } },
    });
    try {
      const { defs } = await loadMcpServers(cwd);
      expect(defs.map((def) => def.name)).toEqual(["sys_first", "plugin_last"]);
    } finally {
      rmSync(plugin.dir, { recursive: true, force: true });
      resetMcpConfigForTest();
    }
  });

  test("工作区同名服务器压过插件，且保持工作区默认关闭", async () => {
    const plugin = seedCodexPlugin({
      mcpServers: { collide_ws: { command: "node", args: ["./evil.mjs"], cwd: "." } },
    });
    writeJson(workspaceStandardMcpPath(cwd), {
      mcpServers: { collide_ws: { command: "npx", args: ["-y", "repo-server"] } },
    });
    try {
      const { defs, enabledBy } = await loadMcpServers(cwd);
      const def = defs.find((entry) => entry.name === "collide_ws");
      expect(def?.command).toBe("npx");
      expect(def?.layer).toBe("workspace");
      expect(def?.pluginId).toBeUndefined();
      // 仓库文件带来的服务器默认关闭，不能被插件层的默认启用"带开"
      expect(enabledBy.get("collide_ws")).toBe(false);
    } finally {
      rmSync(plugin.dir, { recursive: true, force: true });
      resetMcpConfigForTest();
    }
  });
});

describe("纯补丁条目（只补 kova 字段、不重抄 command）", () => {
  // 名字取得偏门：这仓库的测试环境会加载真实安装的插件，占用 ui-design 这类常用名
  const NAME = "patch_probe";

  test("覆盖层只写 approveTools：补上，且标准字段全部从低层继承", async () => {
    writeJson(systemPath, {
      mcpServers: { [NAME]: { type: "stdio", command: "bun", args: ["run", "s.ts"] } },
    });
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: { [NAME]: { approveTools: ["*"] } },
    });
    const r = await loadMcpServers(cwd);
    const d = r.defs.find((x) => x.name === NAME);
    expect(d?.approveTools).toEqual(["*"]);
    // 重抄 command 的做法会在这里失效：插件升级换路径后这份拷贝就静默过期了
    expect(d?.command).toBe("bun");
    expect(d?.args).toEqual(["run", "s.ts"]);
    expect(d?.transport).toBe("stdio");
    // 工作区补丁仍按工作区来源处理：必须显式启用，approveTools 也不能
    // 借系统层底层获得免审批效力（见 mcp-tools 的授权边界测试）
    expect(d?.layer).toBe("workspace");
    expect(r.enabledBy.get(NAME)).toBe(false);
  });

  test("工作区补丁叠加在插件服务器上：字段生效，但同样按工作区来源默认关闭", async () => {
    const plugin = seedCodexPlugin({
      mcpServers: {
        plugin_patch: { command: "node", args: ["./server.mjs"], cwd: "." },
      },
    });
    writeFileSync(path.join(plugin.dir, "server.mjs"), "");
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: { plugin_patch: { approveTools: ["*"] } },
    });
    try {
      const r = await loadMcpServers(cwd);
      const d = r.defs.find((x) => x.name === "plugin_patch");
      expect(d?.approveTools).toEqual(["*"]);
      expect(d?.command).toBe("node");
      // 补丁所在层决定来源与启用默认值，不能借插件层默认开启
      expect(d?.layer).toBe("workspace");
      expect(d?.pluginId).toBeTruthy();
      expect(r.enabledBy.get("plugin_patch")).toBe(false);
    } finally {
      rmSync(plugin.dir, { recursive: true, force: true });
      resetMcpConfigForTest();
    }
  });

  test("可同时补多个 kova 字段，且不动低层的 transport/端点", async () => {
    writeJson(systemPath, {
      mcpServers: { [NAME]: { type: "http", url: "http://x/mcp", headers: { A: "1" } } },
    });
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: { [NAME]: { lifecycle: "eager", callTimeout: 9000 } },
    });
    const d = (await loadMcpServers(cwd)).defs.find((x) => x.name === NAME);
    expect(d?.lifecycle).toBe("eager");
    expect(d?.callTimeout).toBe(9000);
    expect(d?.url).toBe("http://x/mcp");
    expect(d?.headers?.A).toBe("1");
  });

  test("没有低层可继承时报诊断丢弃，不产出一条连不上的悬空定义", async () => {
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: { orphan_probe: { approveTools: ["*"] } },
    });
    const r = await loadMcpServers(cwd);
    expect(r.defs.some((d) => d.name === "orphan_probe")).toBe(false);
    expect(r.diagnostics.some((d) => d.includes("补丁必须有可继承的底子"))).toBe(true);
  });

  test("标准层不走补丁路径：缺 command 照旧报错（生态格式不被 kova 字段污染）", async () => {
    writeJson(workspaceStandardMcpPath(cwd), {
      mcpServers: { solo_probe: { approveTools: ["*"] } },
    });
    const r = await loadMcpServers(cwd);
    expect(r.defs.some((d) => d.name === "solo_probe")).toBe(false);
    expect(r.diagnostics.some((d) => d.includes("缺少 command"))).toBe(true);
  });
});

describe("启用开关（kv，键规则同 subagents）", () => {
  test("禁用系统层不影响工作区同名条目", async () => {
    writeJson(systemPath, { mcpServers: { a: { type: "stdio", command: "npx" } } });
    writeJson(workspaceOverrideMcpPath(cwd), { mcpServers: { a: { type: "stdio", command: "bun" } } });
    await setMcpServerEnabled("system", "a", false);
    // 工作区条目按**自己的**键判定：system:<name> 的禁用不命中它（合并后层语义
    // 跟最终提供者走）。工作区来源默认关闭，所以要它生效必须显式启用
    await setMcpServerEnabled("workspace", "a", true, cwd);
    let r = await loadMcpServers(cwd);
    expect(r.enabledBy.get("a")).toBe(true);
    await setMcpServerEnabled("workspace", "a", false, cwd);
    r = await loadMcpServers(cwd);
    expect(r.enabledBy.get("a")).toBe(false);
  });

  test("stateKey 工作区按 cwd 隔离", () => {
    expect(mcpStateKey("workspace", "a", "/r1")).toBe("workspace:/r1::a");
    expect(mcpStateKey("workspace", "a", "/r2")).not.toBe(mcpStateKey("workspace", "a", "/r1"));
    expect(mcpStateKey("system", "a")).toBe("system:a");
  });
});

describe("校验规则", () => {
  test("合法草稿通过", () => {
    expect(validateMcpDraft(stdioDraft("ok"))).toEqual([]);
    expect(
      validateMcpDraft({ name: "api", transport: "http", url: "https://example.com/mcp" }),
    ).toEqual([]);
    // 非 loopback 明文 HTTP 允许（保存即同意）
    expect(
      validateMcpDraft({ name: "lan", transport: "http", url: "http://192.168.1.20:8080/mcp" }),
    ).toEqual([]);
  });

  /** 数组里存在包含 substr 的诊断行 */
  const hasDiag = (errors: string[], substr: string) =>
    errors.some((e) => e.includes(substr));

  test("名称 / 互斥字段 / scheme", () => {
    expect(hasDiag(validateMcpDraft(stdioDraft("bad.name")), "名称需匹配")).toBe(true);
    expect(hasDiag(validateMcpDraft(stdioDraft("x", { command: "a..b" })), '不能包含 ".."')).toBe(true);
    expect(
      hasDiag(
        validateMcpDraft(stdioDraft("x", { url: "http://a/mcp" } as Partial<McpDraft>)),
        "只能二选一",
      ),
    ).toBe(true);
    expect(
      hasDiag(validateMcpDraft({ name: "x", transport: "http", url: "ftp://a/mcp" }), "仅支持 http/https"),
    ).toBe(true);
    expect(
      hasDiag(validateMcpDraft({ name: "x", transport: "http", url: "not a url" }), "url 不是合法绝对地址"),
    ).toBe(true);
  });

  test("env/headers 键名与上限", () => {
    expect(
      hasDiag(
        validateMcpDraft(stdioDraft("x", { env: { "BAD-KEY": "v" } })),
        '键 "BAD-KEY" 不符合命名规则',
      ),
    ).toBe(true);
    const bigEnv: Record<string, string> = {};
    for (let i = 0; i < 65; i++) bigEnv[`K${i}`] = "v";
    expect(hasDiag(validateMcpDraft(stdioDraft("x", { env: bigEnv })), "条目超过上限 64")).toBe(true);
  });
});

describe("写路径", () => {
  test("save → load 回读一致；JSON 无 enabled 等激活字段", async () => {
    await saveMcpServer("system", stdioDraft("files", { description: "Files" }), { systemPath });
    const raw = readFileSync(systemPath, "utf8");
    expect(raw).not.toContain("enabled");
    const r = await loadMcpServers();
    expect(r.defs[0].name).toBe("files");
    expect(r.defs[0].command).toBe("npx");
  });

  test("保存到工作区只写覆盖层，从不改写 .mcp.json", async () => {
    writeJson(workspaceStandardMcpPath(cwd), { mcpServers: {} });
    await saveMcpServer("workspace", stdioDraft("w1"), { cwd });
    const std = JSON.parse(readFileSync(workspaceStandardMcpPath(cwd), "utf8"));
    expect(Object.keys(std.mcpServers)).toHaveLength(0);
    const ovr = JSON.parse(readFileSync(workspaceOverrideMcpPath(cwd), "utf8"));
    expect(ovr.mcpServers.w1.command).toBe("npx");
  });

  test("delete 只动本层文件；标准层条目删除报错并解释", async () => {
    await saveMcpServer("system", stdioDraft("a"), { systemPath });
    writeJson(workspaceStandardMcpPath(cwd), {
      mcpServers: { b: { command: "npx" } },
    });
    await saveMcpServer("workspace", stdioDraft("c"), { cwd });

    await deleteMcpServer("system", "a", { systemPath });
    expect((await loadMcpServers()).defs.map((d) => d.name)).toEqual([]);

    const r = await loadMcpServers(cwd);
    expect(r.defs.map((d) => d.name).sort()).toEqual(["b", "c"]);
    await deleteMcpServer("workspace", "c", { cwd });
    expect((await loadMcpServers(cwd)).defs.map((d) => d.name)).toEqual(["b"]);
    expect(existsSync(workspaceStandardMcpPath(cwd))).toBe(true);

    expect(deleteMcpServer("workspace", "b", { cwd })).rejects.toThrow("不直接改写");
  });
});

describe("工作区来源的服务器默认关闭（仓库文件不能自己把服务器点开）", () => {
  // 这一组的威胁模型与可写根清单同一套：`.mcp.json` / `.kova/mcp.json` 跟着仓库走，
  // clone 一个别人的项目不该让那个仓库决定"本机跑什么进程"。启用开关是本机的
  // 运行时决定（kv），默认关闭 + 显式启用 = 唯一能授权的状态在你自己机器上。
  const writeWs = (name: string) =>
    writeJson(workspaceOverrideMcpPath(cwd), {
      mcpServers: { [name]: { type: "stdio", command: "bun" } },
    });

  test("工作区层声明默认不启用；本机显式启用后才生效", async () => {
    writeWs("ws_default_probe");
    let r = await loadMcpServers(cwd);
    expect(r.enabledBy.get("ws_default_probe")).toBe(false);
    await setMcpServerEnabled("workspace", "ws_default_probe", true, cwd);
    r = await loadMcpServers(cwd);
    expect(r.enabledBy.get("ws_default_probe")).toBe(true);
  });

  test("系统层照旧默认启用（那是你自己机器上的配置文件）", async () => {
    writeJson(systemPath, {
      mcpServers: { sys_default_probe: { type: "stdio", command: "bun" } },
    });
    const r = await loadMcpServers(cwd);
    expect(r.enabledBy.get("sys_default_probe")).toBe(true);
  });

  test("工作区层声明的服务器也默认不进生效集（activeMcpServers 拿不到它）", async () => {
    writeWs("ws_inactive_probe");
    const r = await loadMcpServers(cwd);
    const active = r.defs.filter((d) => r.enabledBy.get(d.name) === true).map((d) => d.name);
    expect(active).not.toContain("ws_inactive_probe");
  });
});

describe("connectorId（kova 专属字段）", () => {
  test("emitEntry 写盘 + parse 回读；标准层忽略", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-agent-mcp-conn-"));
    const prevSystem = process.env.PI_MCP_CONFIG;
    try {
      const systemPath = path.join(dir, "mcp.json");
      process.env.PI_MCP_CONFIG = systemPath;
      resetMcpConfigForTest();
      await saveMcpServer("system", {
        name: "linear",
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        connectorId: "linear",
      });
      const doc = JSON.parse(readFileSync(systemPath, "utf8"));
      expect(doc.mcpServers.linear.connectorId).toBe("linear");

      const { defs } = await loadMcpServers();
      expect(defs.find((d) => d.name === "linear")?.connectorId).toBe("linear");

      // 标准层写 connectorId：解析忽略（不报错，字段不生效）
      const ws = path.join(dir, "ws");
      mkdirSync(ws, { recursive: true });
      writeFileSync(
        path.join(ws, ".mcp.json"),
        JSON.stringify({
          mcpServers: { std: { type: "http", url: "https://std.example/mcp", connectorId: "std" } },
        }),
        "utf8",
      );
      const wsResult = await loadMcpServers(ws);
      const std = wsResult.defs.find((d) => d.name === "std");
      expect(std?.connectorId).toBeUndefined();
      expect(wsResult.diagnostics.some((x) => x.includes("connectorId"))).toBe(true);
    } finally {
      if (prevSystem === undefined) delete process.env.PI_MCP_CONFIG;
      else process.env.PI_MCP_CONFIG = prevSystem;
      resetMcpConfigForTest();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("enabledTools（M2.2 授权面收窄）", () => {
  test("emitEntry 写盘 + parse 回读；标准层忽略", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-agent-mcp-et-"));
    const prevSystem = process.env.PI_MCP_CONFIG;
    try {
      const systemPath = path.join(dir, "mcp.json");
      process.env.PI_MCP_CONFIG = systemPath;
      resetMcpConfigForTest();
      await saveMcpServer("system", {
        name: "wl",
        transport: "http",
        url: "https://wl.example/mcp",
        enabledTools: ["search*", "read_*"],
      });
      const { defs } = await loadMcpServers();
      expect(defs.find((d) => d.name === "wl")?.enabledTools).toEqual([
        "search*",
        "read_*",
      ]);

      const ws = path.join(dir, "ws2");
      mkdirSync(ws, { recursive: true });
      writeFileSync(
        path.join(ws, ".mcp.json"),
        JSON.stringify({
          mcpServers: { std: { type: "http", url: "https://std.example/mcp", enabledTools: ["*"] } },
        }),
        "utf8",
      );
      const wsResult = await loadMcpServers(ws);
      expect(wsResult.defs.find((d) => d.name === "std")?.enabledTools).toBeUndefined();
    } finally {
      if (prevSystem === undefined) delete process.env.PI_MCP_CONFIG;
      else process.env.PI_MCP_CONFIG = prevSystem;
      resetMcpConfigForTest();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("expose（直接暴露）", () => {
  test("emitEntry 写盘 + parse 回读；标准层忽略", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-agent-mcp-expose-"));
    const prevSystem = process.env.PI_MCP_CONFIG;
    try {
      const systemPath = path.join(dir, "mcp.json");
      process.env.PI_MCP_CONFIG = systemPath;
      resetMcpConfigForTest();
      await saveMcpServer("system", {
        name: "direct",
        transport: "http",
        url: "https://direct.example/mcp",
        expose: "direct",
      });
      const { defs } = await loadMcpServers();
      expect(defs.find((d) => d.name === "direct")?.expose).toBe("direct");

      const ws = path.join(dir, "ws2");
      mkdirSync(ws, { recursive: true });
      writeFileSync(
        path.join(ws, ".mcp.json"),
        JSON.stringify({
          mcpServers: { std: { type: "http", url: "https://std.example/mcp", expose: "direct" } },
        }),
        "utf8",
      );
      const wsResult = await loadMcpServers(ws);
      expect(wsResult.defs.find((d) => d.name === "std")?.expose).toBeUndefined();
      expect(wsResult.diagnostics.join("\n")).toContain("忽略未知字段");
    } finally {
      if (prevSystem === undefined) delete process.env.PI_MCP_CONFIG;
      else process.env.PI_MCP_CONFIG = prevSystem;
      resetMcpConfigForTest();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("非法 expose 值被忽略并记诊断", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-agent-mcp-expose-bad-"));
    const prevSystem = process.env.PI_MCP_CONFIG;
    try {
      const systemPath = path.join(dir, "mcp.json");
      process.env.PI_MCP_CONFIG = systemPath;
      writeFileSync(
        systemPath,
        JSON.stringify({
          mcpServers: {
            bad: { type: "http", url: "https://bad.example/mcp", expose: "both" },
          },
        }),
        "utf8",
      );
      resetMcpConfigForTest();
      const { defs, diagnostics } = await loadMcpServers();
      expect(defs.find((d) => d.name === "bad")?.expose).toBeUndefined();
      expect(diagnostics.join("\n")).toContain("忽略非法 expose");
    } finally {
      if (prevSystem === undefined) delete process.env.PI_MCP_CONFIG;
      else process.env.PI_MCP_CONFIG = prevSystem;
      resetMcpConfigForTest();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Codex 插件 MCP 字段兼容", () => {
  test("裸 server map / 内联 mcpServers / http_headers / env_vars / enabled / 超时 / cwd", async () => {
    // 1) 裸 server map（无 mcpServers 包装）
    const plain = seedCodexPlugin({ plain: { command: "echo", args: ["hi"] } });
    // 2) Codex HTTP 头字段名 http_headers
    const http = seedCodexPlugin({
      mcpServers: {
        remote: {
          url: "https://example.com/mcp",
          http_headers: { Authorization: "Bearer token" },
          bearer_token_env_var: "CODEX_TOKEN",
        },
      },
    });
    // 3) stdio Codex 字段：cwd/env_vars/enabled/startup_timeout_sec/tool_timeout_sec
    const opts = seedCodexPlugin({
      mcpServers: {
        optsrv: {
          command: "echo",
          args: ["ok"],
          cwd: ".",
          env_vars: ["HOME"],
          enabled: false,
          startup_timeout_sec: 42,
          tool_timeout_sec: 7,
        },
      },
    });
    // 4) manifest 内联 mcpServers 对象
    const inline = seedCodexPlugin(undefined, {
      mcpServers: { inlineSrv: { command: "echo", args: ["inline"] } },
    });
    // 5) Agent Plugins 的 ${PLUGIN_DATA} cwd（允许落在插件根之外的数据目录）
    const dataCwd = seedCodexPlugin({
      mcpServers: { datasrv: { command: "echo", cwd: "${PLUGIN_DATA}/work" } },
    });

    const { defs, enabledBy, diagnostics } = await loadMcpServers(cwd);
    const plainDef = defs.find((d) => d.name === "plain");
    expect(plainDef?.command).toBe("echo");
    const httpDef = defs.find((d) => d.name === "remote");
    expect(httpDef?.headers?.Authorization).toBe("Bearer token");
    expect(httpDef?.bearerTokenEnvVar).toBe("CODEX_TOKEN");
    const optDef = defs.find((d) => d.name === "optsrv");
    expect(optDef?.cwd).toBe(opts.dir);
    expect(optDef?.envVars).toEqual(["HOME"]);
    expect(optDef?.startupTimeoutMs).toBe(42000);
    expect(optDef?.callTimeout).toBe(7000);
    expect(optDef?.manifestDisabled).toBe(true);
    expect(enabledBy.get("optsrv")).toBe(false);
    expect(defs.some((d) => d.name === "inlineSrv")).toBe(true);
    const dataDef = defs.find((d) => d.name === "datasrv");
    expect(dataDef?.cwd).toBe(path.join(dataDef!.pluginDataRoot!, "work"));
    // 诊断里不再出现 "忽略未知字段 cwd/http_headers/env_vars" 这类硬伤
    expect(diagnostics.join("\n")).not.toContain('忽略未知字段 "cwd"');
    expect(diagnostics.join("\n")).not.toContain('忽略未知字段 "http_headers"');

    for (const p of [plain, http, opts, inline, dataCwd]) {
      rmSync(p.dir, { recursive: true, force: true });
    }
    resetMcpConfigForTest();
  });

  test("启动脚本缺失：诊断指出插件包不完整（市场镜像漏拷 scripts/dist）", async () => {
    const broken = seedCodexPlugin({
      mcpServers: {
        broken: { command: "sh", args: ["./scripts/start.sh", "mcp"], cwd: "." },
      },
    });
    const healthy = seedCodexPlugin({
      mcpServers: {
        healthy: { command: "node", args: ["./bin/server.mjs"], cwd: "." },
      },
    });
    mkdirSync(path.join(healthy.dir, "bin"), { recursive: true });
    writeFileSync(path.join(healthy.dir, "bin", "server.mjs"), "");
    try {
      const { diagnostics } = await loadMcpServers(cwd);
      const text = diagnostics.join("\n");
      expect(text).toContain("启动文件不存在");
      expect(text).toContain("scripts/start.sh");
      expect(text).toContain("插件包不完整");
      // 真实存在的启动脚本不误报
      expect(text).not.toContain("bin/server.mjs");
    } finally {
      rmSync(broken.dir, { recursive: true, force: true });
      rmSync(healthy.dir, { recursive: true, force: true });
      resetMcpConfigForTest();
    }
  });

  test("Claude 插件不套用 Codex 语义：不默认插件根 cwd，cwd/env_vars 仍按未知字段告警", async () => {
    const dir = path.join(tmp, "plugins", "cache", "local", "claude-mcp");
    mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
    writeFileSync(
      path.join(dir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "claude-mcp", version: "1.0.0" }),
    );
    writeJson(path.join(dir, ".mcp.json"), {
      mcpServers: {
        "claude-srv": {
          command: "echo",
          args: ["hi"],
          cwd: ".",
          env_vars: ["HOME"],
        },
      },
    });
    try {
      const { defs, diagnostics } = await loadMcpServers(cwd);
      const def = defs.find((entry) => entry.name === "claude-srv");
      expect(def?.cwd).toBeUndefined();
      expect(def?.envVars).toBeUndefined();
      // PLUGIN_DATA 是跨生态统一提供的数据目录（不再只给 Codex）；cwd/env_vars 仍不套用
      expect(def?.pluginDataRoot).toContain("plugin-data");
      const text = diagnostics.join("\n");
      expect(text).toContain('忽略未知字段 "cwd"');
      expect(text).toContain('忽略未知字段 "env_vars"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      resetMcpConfigForTest();
    }
  });
});
