/**
 * 兼容层测试（合成夹具，不依赖本机 Downloads）：
 * - 双清单 overlay 优先级（extensions.com.openai 替换 / 缺省用 .codex-plugin 补齐）
 * - Agent Plugins 1.1 便携 hooks.json 直接 handler
 * - extensions.com.openai 的 hooks/apps/onboardingSkill/interface
 * - Codex 顶层 userConfig（映射/数组、boolean/sensitive）
 * - commands 文件路径数组与技能/命令正文插件路径展开
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  parsePluginManifest,
  readPluginHooksFile,
  resetPluginsForTest,
} from "../../src/plugins/plugins";
import { expandPluginScriptText, expandPluginValue } from "../../src/plugins/expand";
import { commandsSnapshot } from "../../src/commands/commands";
import {
  pluginDataWriteAllowed,
  pluginSecretAllowed,
} from "../../src/plugins/permissions";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-plugin-compat-"));
const prevPluginsDir = process.env.PI_PLUGINS_DIR;

function writeFile(root: string, rel: string, content: string | object): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content));
}

function pluginDir(name: string): string {
  const dir = path.join(tmp, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

const skillDoc = (name: string, description = "Skill.") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\nRun ${name}.\n`;

beforeAll(() => {
  if (prevPluginsDir === undefined) delete process.env.PI_PLUGINS_DIR;
  else process.env.PI_PLUGINS_DIR = prevPluginsDir;
});

afterAll(() => {
  resetPluginsForTest();
  if (prevPluginsDir === undefined) delete process.env.PI_PLUGINS_DIR;
  else process.env.PI_PLUGINS_DIR = prevPluginsDir;
  rmSync(tmp, { recursive: true, force: true });
});

describe("双清单 Agent Plugins + Codex overlay", () => {
  test("根清单无 extensions.com.openai → .codex-plugin overlay 补齐 interface/hooks/apps/commands/userConfig/onboardingSkill", () => {
    const dir = pluginDir("dual-overlay");
    writeFile(dir, "plugin.json", {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "dual-overlay",
      version: "1.2.3",
      description: "Portable base",
    });
    writeFile(dir, "skills/demo/SKILL.md", skillDoc("demo", "Portable skill."));
    writeFile(dir, "mcp.json", {
      $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
      mcpServers: { srv: { type: "stdio", command: "echo", args: ["ok"] } },
    });
    writeFile(dir, "assets/icon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
    writeFile(dir, ".app.json", {
      apps: { connected_documents: { id: "connector_openai_codex_document_control" } },
    });
    writeFile(dir, "commands/setup.md", "---\ndescription: Setup\n---\nRun setup.\n");
    writeFile(dir, "commands/status.md", "---\ndescription: Status\n---\nRun status.\n");
    writeFile(dir, "skills/setup/SKILL.md", skillDoc("setup", "Setup skill."));
    writeFile(dir, "hooks/codex-hooks.json", {
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "node \"${CODEX_PLUGIN_ROOT}/hook.js\"" }] }],
      },
    });
    writeFile(dir, ".codex-plugin/plugin.json", {
      name: "dual-overlay",
      version: "1.2.3",
      interface: {
        displayName: "Dual Overlay",
        shortDescription: "Overlay description",
        category: "Productivity",
        brandColor: "#10A37F",
        capabilities: ["Interactive", "Write"],
        defaultPrompt: ["Summarize this"],
      },
      hooks: "./hooks/codex-hooks.json",
      apps: "./.app.json",
      commands: ["commands/setup.md", "commands/status.md"],
      onboardingSkill: "./skills/setup/SKILL.md",
      userConfig: {
        mode: { type: "string", title: "Mode", default: "enforce", description: "Mode desc" },
        intent_required: { type: "boolean", title: "Intent required" },
        api_key: { type: "secret", title: "API key", sensitive: true },
      },
    });
    const m = parsePluginManifest(dir);
    expect(m.manifestKind).toBe("agent");
    expect(m.displayName).toBe("Dual Overlay");
    expect(m.description).toBe("Portable base");
    expect(m.category).toBe("Productivity");
    expect(m.interfaceMeta).toMatchObject({
      brandColor: "#10A37F",
      capabilities: ["Interactive", "Write"],
      defaultPrompt: ["Summarize this"],
    });
    expect(m.components.skills).toEqual(["skills"]);
    expect(m.components.mcpServers).toEqual(["mcp.json"]);
    expect(m.components.hooks).toEqual(["hooks/codex-hooks.json"]);
    expect(m.components.commands).toEqual(["commands/setup.md", "commands/status.md"]);
    expect(m.components.apps).toBe(".app.json");
    expect(m.apps).toEqual([
      {
        name: "connected_documents",
        id: "connector_openai_codex_document_control",
        sourcePath: ".app.json",
      },
    ]);
    expect(m.onboardingSkill).toBe("skills/setup/SKILL.md");
    expect(m.icon).toBe("assets/icon.svg");
    // userConfig 默认 env 派生：CODEX_PLUGIN_OPTION_<KEY> + CLAUDE 别名
    const config = Object.fromEntries((m.config ?? []).map((f) => [f.key, f]));
    expect(config.mode).toMatchObject({
      type: "string",
      default: "enforce",
      env: "CODEX_PLUGIN_OPTION_MODE",
      envAliases: ["CLAUDE_PLUGIN_OPTION_MODE"],
    });
    expect(config.intent_required).toMatchObject({
      type: "boolean",
      env: "CODEX_PLUGIN_OPTION_INTENT_REQUIRED",
      envAliases: ["CLAUDE_PLUGIN_OPTION_INTENT_REQUIRED"],
    });
    expect(config.api_key).toMatchObject({
      type: "secret",
      env: "CODEX_PLUGIN_OPTION_API_KEY",
      envAliases: ["CLAUDE_PLUGIN_OPTION_API_KEY"],
    });
    // overlay hooks 的命令按插件根展开
    const hooks = readPluginHooksFile(
      path.join(dir, "hooks/codex-hooks.json"),
      "dual-overlay@test",
      "dual-overlay",
      [],
    );
    expect(hooks[0]?.event).toBe("Stop");
    expect(hooks[0]?.command).toContain("${CODEX_PLUGIN_ROOT}");
  });

  test("extensions.com.openai 对象替换 .codex-plugin overlay（不合并）", () => {
    const dir = pluginDir("dual-extension-wins");
    writeFile(dir, "plugin.json", {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "dual-extension-wins",
      version: "1.0.0",
      extensions: {
        "com.openai": {
          interface: { displayName: "Extension UI", shortDescription: "Ext desc" },
          hooks: "./hooks/ext.json",
        },
      },
    });
    writeFile(dir, "hooks/ext.json", {
      hooks: { Stop: [{ hooks: [{ type: "command", command: "echo ext" }] }] },
    });
    writeFile(dir, ".codex-plugin/plugin.json", {
      name: "dual-extension-wins",
      version: "1.0.0",
      interface: { displayName: "Overlay UI", shortDescription: "Overlay desc" },
      hooks: "./hooks/overlay.json",
      onboardingSkill: "./skills/overlay/SKILL.md",
    });
    writeFile(dir, "hooks/overlay.json", {
      hooks: { Stop: [{ hooks: [{ type: "command", command: "echo overlay" }] }] },
    });
    const m = parsePluginManifest(dir);
    expect(m.manifestKind).toBe("agent");
    expect(m.displayName).toBe("Extension UI");
    expect(m.description).toBe("Ext desc");
    expect(m.components.hooks).toEqual(["hooks/ext.json"]);
    expect(m.onboardingSkill).toBeUndefined();
    expect(m.diagnostics.some((d) => d.includes("overlay"))).toBe(false);
  });

  test("Agent Plugins 1.1 根 hooks.json 直接 handler 形状（{command,args}）", () => {
    const dir = pluginDir("portable-hooks");
    writeFile(dir, "plugin.json", {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "portable-hooks",
      version: "1.0.0",
    });
    writeFile(dir, "hooks.json", {
      $schema: "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json",
      hooks: {
        Stop: [{ command: "echo", args: ["done"] }],
        PreToolUse: [{ command: "echo pre" }],
      },
    });
    const m = parsePluginManifest(dir);
    expect(m.components.hooks).toEqual(["hooks.json"]);
    const hooks = readPluginHooksFile(
      path.join(dir, "hooks.json"),
      "portable-hooks@test",
      "portable-hooks",
      [],
    );
    expect(hooks).toHaveLength(2);
    expect(hooks[0]).toMatchObject({
      event: "Stop",
      type: "process",
      command: "echo",
      args: ["done"],
    });
    expect(hooks[1]).toMatchObject({
      event: "PreToolUse",
      type: "process",
      command: "echo pre",
    });
  });
});

describe("Codex hooks mcp_tool 解析与顶层 userConfig", () => {
  test("Codex 嵌套 hooks 中的 mcp_tool handler 可解析（保留 server/tool/input）", () => {
    const dir = pluginDir("mcp-tool-hooks");
    writeFile(dir, ".codex-plugin/plugin.json", {
      name: "mcp-tool-hooks",
      version: "1.0.0",
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: "mcp_tool",
                server: "node_repl",
                tool: "turn_ended",
                input: {
                  hook_event_name: "${hook_event_name}",
                  session_id: "${session_id}",
                  turn_id: "${turn_id}",
                },
              },
            ],
          },
        ],
      },
    });
    const m = parsePluginManifest(dir);
    expect(m.manifestKind).toBe("codex");
    expect(m.components.hooksInline).toHaveLength(1);
    const populated = pluginDir("mcp-tool-hooks-populated");
    writeFile(populated, ".codex-plugin/plugin.json", {
      name: "mcp-tool-hooks-populated",
      version: "1.0.0",
      hooks: "./hooks.json",
    });
    writeFile(populated, "hooks.json", {
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: "mcp_tool",
                server: "node_repl",
                tool: "turn_ended",
                input: {
                  hook_event_name: "${hook_event_name}",
                  session_id: "${session_id}",
                  turn_id: "${turn_id}",
                },
              },
            ],
          },
        ],
      },
    });
    const parsed = readPluginHooksFile(
      path.join(populated, "hooks.json"),
      "mcp-tool-hooks-populated@test",
      "mcp-tool-hooks-populated",
      [],
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      event: "Stop",
      type: "mcp_tool",
      mcpTool: {
        server: "node_repl",
        tool: "turn_ended",
        input: {
          hook_event_name: "${hook_event_name}",
          session_id: "${session_id}",
          turn_id: "${turn_id}",
        },
      },
    });
  });

  test("Codex 顶层 userConfig 数组形状（boolean/sensitive/secret）", () => {
    const dir = pluginDir("codex-userconfig-array");
    writeFile(dir, ".codex-plugin/plugin.json", {
      name: "codex-userconfig-array",
      version: "1.0.0",
      userConfig: [
        { key: "token", type: "secret", label: "Token", sensitive: true },
        { key: "use_prod", type: "boolean", label: "Use production", default: true },
        { key: "mode", type: "string", label: "Mode" },
      ],
    });
    const m = parsePluginManifest(dir);
    expect(m.manifestKind).toBe("codex");
    expect(m.config?.length).toBe(3);
    expect(m.config?.map((f) => f.key)).toEqual(["token", "use_prod", "mode"]);
    expect(m.config?.[0]).toMatchObject({
      type: "secret",
      title: "Token",
      env: "CODEX_PLUGIN_OPTION_TOKEN",
    });
    expect(m.config?.[1]).toMatchObject({
      type: "boolean",
      default: "true",
      env: "CODEX_PLUGIN_OPTION_USE_PROD",
    });
    expect(m.config?.[2]).toMatchObject({
      type: "string",
      env: "CODEX_PLUGIN_OPTION_MODE",
    });
  });
});

describe("插件路径占位符展开", () => {
  test("expandPluginValue 支持 CODEX_/CLAUDE_/KOVA_ 根与数据别名", () => {
    const ctx = { root: "/plug", dataRoot: "/data", workspace: "/ws" };
    const result = expandPluginValue(
      "${PLUGIN_ROOT}|${CLAUDE_PLUGIN_ROOT}|${CODEX_PLUGIN_ROOT}|${KOVA_PLUGIN_ROOT}|${PLUGIN_DATA}|${CLAUDE_PLUGIN_DATA}|${CODEX_PLUGIN_DATA}|${KOVA_PLUGIN_DATA}|${WORKSPACE}",
      ctx,
    );
    expect(result.missing).toEqual([]);
    expect(result.value).toBe(
      "/plug|/plug|/plug|/plug|/data|/data|/data|/data|/ws",
    );
  });

  test("expandPluginScriptText 处理裸 $CODEX_PLUGIN_ROOT / ${CLAUDE_PLUGIN_ROOT}，不破坏 shell 默认值表达式", () => {
    const ctx = { root: "/plug", dataRoot: "/data" };
    const text =
      "node $CODEX_PLUGIN_ROOT/a.js ${CLAUDE_PLUGIN_ROOT}/b.js $CLAUDE_PLUGIN_DATA/c ${CLAUDE_PLUGIN_ROOT:-fallback}";
    const expanded = expandPluginScriptText(text, ctx);
    expect(expanded).toBe(
      "node /plug/a.js /plug/b.js /data/c ${CLAUDE_PLUGIN_ROOT:-fallback}",
    );
  });
});

describe("Skill/Command 兼容细节", () => {
  test("commands 文件路径数组：commandsSnapshot 读取单文件并展开插件路径", () => {
    const pluginsRoot = path.join(tmp, "cmd-plugins");
    const prevRoot = process.env.PI_PLUGINS_DIR;
    const prevGlobal = process.env.PI_GLOBAL_COMMANDS_DIR;
    process.env.PI_PLUGINS_DIR = pluginsRoot;
    process.env.PI_GLOBAL_COMMANDS_DIR = path.join(tmp, "empty-global-commands");
    const dir = path.join(pluginsRoot, "cache", "local", "cmd-file-pack");
    writeFile(dir, ".codex-plugin/plugin.json", {
      name: "cmd-file-pack",
      version: "1.0.0",
      commands: ["commands/setup.md", "commands/status.md"],
    });
    writeFile(
      dir,
      "commands/setup.md",
      "---\ndescription: Setup command\n---\nRun $CODEX_PLUGIN_ROOT/scripts/run.sh with ${CLAUDE_PLUGIN_DATA}\n",
    );
    writeFile(dir, "commands/status.md", "---\ndescription: Status\n---\nStatus check\n");
    resetPluginsForTest();
    try {
      const list = commandsSnapshot();
      const setup = list.find((c) => c.name === "setup");
      const status = list.find((c) => c.name === "status");
      expect(setup).toBeDefined();
      expect(setup!.source).toBe("plugin");
      expect(setup!.body).toContain(`${dir}/scripts/run.sh`);
      expect(setup!.body).toContain(path.join(pluginsRoot, "plugin-data", "cmd-file-pack_local"));
      expect(status).toBeDefined();
    } finally {
      if (prevRoot === undefined) delete process.env.PI_PLUGINS_DIR;
      else process.env.PI_PLUGINS_DIR = prevRoot;
      if (prevGlobal === undefined) delete process.env.PI_GLOBAL_COMMANDS_DIR;
      else process.env.PI_GLOBAL_COMMANDS_DIR = prevGlobal;
      resetPluginsForTest();
    }
  });

  test("showcases.json：解析图文案例与回退，非法媒体只记诊断", () => {
    const dir = pluginDir("showcase-pack");
    writeFile(dir, ".kova-plugin/plugin.json", {
      schemaVersion: 2,
      name: "showcase-pack",
      version: "1.0.0",
      showcases: "showcases.json",
      exampleQueries: ["fallback query"],
    });
    writeFile(dir, "showcase/demo.png", "not-a-real-png");
    writeFile(dir, "showcases.json", {
      schemaVersion: 1,
      items: [
        { id: "one", text: "Case one", query: "Run case one", media: { type: "image", path: "showcase/demo.png", alt: "Demo" } },
        { id: "two", text: "Case two", query: "Run case two" },
        { id: "bad", text: "Bad", query: "x", media: { type: "video", path: "showcase/demo.png" } },
      ],
    });
    const m = parsePluginManifest(dir);
    expect(m.showcases?.items).toHaveLength(3);
    expect(m.showcases?.items[0]).toMatchObject({
      id: "one",
      text: "Case one",
      query: "Run case one",
      media: { type: "image", path: "showcase/demo.png", alt: "Demo" },
    });
    // 视频缺 posterPath：媒体忽略但条目保留
    expect(m.showcases?.items[2]?.media).toBeUndefined();
    expect(m.diagnostics.some((d) => d.includes("posterPath"))).toBe(true);
  });
});

describe("原生 v2 配置与权限边界", () => {
  test("schemaVersion 1：hostBindings / permissions 字段被忽略并记诊断", () => {
    const dir = pluginDir("native-v1-fields");
    writeFile(dir, ".kova-plugin/plugin.json", {
      name: "native-v1-fields",
      version: "1.0.0",
      hostBindings: ["bindings/b.binding.json"],
      permissions: { filesystem: { pluginData: true } },
    });
    const m = parsePluginManifest(dir);
    expect(m.schemaVersion).toBeUndefined();
    expect(m.hostBindings).toBeUndefined();
    expect(m.permissions).toBeUndefined();
    expect(
      m.diagnostics.some((d) => d.includes("hostBindings") && d.includes("schemaVersion 2")),
    ).toBe(true);
    expect(
      m.diagnostics.some((d) => d.includes("permissions") && d.includes("schemaVersion 2")),
    ).toBe(true);
  });

  test("空 permissions 保持严格默认拒绝；未授权 secret 字段被过滤；非法默认值丢弃", () => {
    const dir = pluginDir("native-v2-perms");
    writeFile(dir, ".kova-plugin/plugin.json", {
      schemaVersion: 2,
      name: "native-v2-perms",
      version: "1.0.0",
      permissions: { secrets: ["token_ok"] },
      config: [
        { key: "mode", type: "enum", options: ["a", "b"], default: "nope" },
        { key: "flag", type: "boolean", default: "maybe" },
        { key: "token", type: "secret", required: true },
        { key: "token_ok", type: "secret", required: true },
      ],
    });
    const m = parsePluginManifest(dir);
    expect(m.permissions).toEqual({ secrets: ["token_ok"] });
    expect(m.config?.map((f) => f.key)).toEqual(["mode", "flag", "token_ok"]);
    expect(m.config?.find((f) => f.key === "mode")?.default).toBeUndefined();
    expect(m.config?.find((f) => f.key === "flag")?.default).toBeUndefined();
    expect(m.config?.find((f) => f.key === "token_ok")?.required).toBe(true);
    expect(
      m.diagnostics.some((d) => d.includes("mode") && d.includes("default")),
    ).toBe(true);
    expect(
      m.diagnostics.some((d) => d.includes("flag") && d.includes("default")),
    ).toBe(true);
    expect(
      m.diagnostics.some(
        (d) => d.includes("config.token") && d.includes("permissions.secrets"),
      ),
    ).toBe(true);

    const emptyDir = pluginDir("native-v2-empty-perms");
    writeFile(emptyDir, ".kova-plugin/plugin.json", {
      schemaVersion: 2,
      name: "native-v2-empty-perms",
      version: "1.0.0",
      permissions: {},
    });
    const empty = parsePluginManifest(emptyDir);
    expect(empty.permissions).toEqual({});
    // 走 permissions 运行时判定：空对象 = 显式声明但未授权任何能力（默认拒绝）
    expect(pluginSecretAllowed(empty, "anything")).toBe(false);
    expect(pluginDataWriteAllowed(empty)).toBe(false);
  });

  test("permissions 非法形状不让插件回落为放行（按空权限处理）", () => {
    const dir = pluginDir("native-v2-bad-perms");
    writeFile(dir, ".kova-plugin/plugin.json", {
      schemaVersion: 2,
      name: "native-v2-bad-perms",
      version: "1.0.0",
      permissions: "all",
    });
    const m = parsePluginManifest(dir);
    expect(m.permissions).toEqual({});
    expect(m.diagnostics.some((d) => d.includes("permissions"))).toBe(true);
    expect(pluginSecretAllowed(m, "token")).toBe(false);
  });
});
