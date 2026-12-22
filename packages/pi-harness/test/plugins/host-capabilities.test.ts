/**
 * 宿主能力（Host Bindings）测试：
 * - 原生 v2 binding 解析/校验；
 * - 工具暴露矩阵（技能未加载 / 加载后 / 非交互 surface / 宿主设置关闭 / 插件停用）；
 * - 逐调用审批标记（computer action=act）与网关错误路径；
 * - 版本/能力目录与静态状态。
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  installLocalPlugin,
  listInstalledPlugins,
  parsePluginManifest,
  resetPluginsForTest,
  setPluginEnabled,
  uninstallPlugin,
} from "../../src/plugins/plugins";
import {
  resetSkillsForTest,
  ensureSkillsLoaded,
  setSkillEnabled,
  skillsSnapshot,
} from "../../src/skills/skills";
import { noteSkillLoaded, resetSecretsForTest } from "../../src/secrets/secrets";
import { initLocalStorage, resetStorageForTest } from "../../src/storage/hostdb";
import {
  buildHostCapabilityTools,
  hasActiveHostBindings,
  hostCapabilityNeedsRebuildForSkill,
} from "../../src/tools/host-capabilities";
import {
  hostBindingStaticState,
  hostCapabilityToolName,
  isHostCapabilitySupported,
} from "../../src/plugins/host-capabilities";
import type { PluginHostBinding } from "../../src/plugins/manifest";
import {
  resetBrowserConfigForTest,
  setBrowserConfigForTest,
} from "../../src/tools/browser-config";
import {
  resetComputerConfigForTest,
  setComputerConfigForTest,
} from "../../src/tools/computer-config";
import { resetImageGenConfigForTest } from "../../src/tools/imagegen-config";
import { approvalRequiredForTool } from "../../src/agent/modes";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-hostcap-"));
const prevPluginsDir = process.env.PI_PLUGINS_DIR;
const threadId = "thread-hostcap";
const cwd = path.join(tmp, "workspace");

function writeFile(root: string, rel: string, content: string | object): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content));
}

function makeBinding(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    bindingId: "browser-control",
    logicalToolName: "browser.control",
    hostCapability: { id: "browser.use", version: 1 },
    requiredSkills: ["browser-demo"],
    allowedSurfaces: ["interactive"],
    ...overrides,
  };
}

function createPlugin(name: string, options?: { includeComputer?: boolean }): string {
  const dir = path.join(tmp, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFile(dir, ".kova-plugin/plugin.json", {
    schemaVersion: 2,
    name,
    displayName: "Capability Pack",
    version: "1.0.0",
    skills: ["skills"],
    hostBindings: options?.includeComputer
      ? ["bindings/browser.binding.json", "bindings/computer.binding.json"]
      : ["bindings/browser.binding.json"],
  });
  writeFile(
    dir,
    "skills/browser-demo/SKILL.md",
    "---\nname: browser-demo\ndescription: Demo skill for host capability.\n---\n\nLoad me.\n",
  );
  writeFile(dir, "bindings/browser.binding.json", makeBinding());
  if (options?.includeComputer) {
    writeFile(
      dir,
      "bindings/computer.binding.json",
      makeBinding({
        bindingId: "computer-control",
        logicalToolName: "computer.control",
        hostCapability: { id: "computer.use", version: 1 },
      }),
    );
  }
  return dir;
}

beforeAll(async () => {
  process.env.PI_PLUGINS_DIR = path.join(tmp, "plugins");
  mkdirSync(cwd, { recursive: true });
  initLocalStorage(path.join(tmp, "state.db"));
  resetPluginsForTest();
  resetSkillsForTest();
  resetSecretsForTest();
  resetBrowserConfigForTest();
  resetComputerConfigForTest();
  setBrowserConfigForTest({ enabled: true, pixelShot: false });
  setComputerConfigForTest({ enabled: true });
  await ensureSkillsLoaded(cwd, []);
});

afterAll(() => {
  resetPluginsForTest();
  resetSkillsForTest();
  resetSecretsForTest();
  resetBrowserConfigForTest();
  resetComputerConfigForTest();
  resetStorageForTest();
  if (prevPluginsDir === undefined) delete process.env.PI_PLUGINS_DIR;
  else process.env.PI_PLUGINS_DIR = prevPluginsDir;
  rmSync(tmp, { recursive: true, force: true });
});

describe("原生 v2 hostBindings 解析", () => {
  test("合法 binding 归一为 PluginHostBinding，静态状态 available", () => {
    const dir = createPlugin("hostcap-parse");
    const m = parsePluginManifest(dir);
    expect(m.schemaVersion).toBe(2);
    expect(m.hostBindings).toHaveLength(1);
    const b = m.hostBindings![0]!;
    expect(b).toMatchObject({
      schemaVersion: 1,
      bindingId: "browser-control",
      logicalToolName: "browser.control",
      hostCapability: { id: "browser.use", version: 1 },
      requiredSkills: ["browser-demo"],
      allowedSurfaces: ["interactive"],
      sourcePath: "bindings/browser.binding.json",
    });
    expect(isHostCapabilitySupported(b)).toBe(true);
    expect(hostBindingStaticState(b)).toBe("available");
  });

  test("非法 binding / 未知能力只记诊断，不阻断插件；静态状态 unsupported", () => {
    const dir = createPlugin("hostcap-invalid");
    // 覆盖 binding 为未知能力 + 非法 surface 的第二条
    writeFile(
      dir,
      "bindings/browser.binding.json",
      makeBinding({ hostCapability: { id: "browser.use", version: 99 } }),
    );
    writeFile(dir, "bindings/extra.binding.json", makeBinding({ allowedSurfaces: ["subagent"] }));
    writeFile(
      dir,
      ".kova-plugin/plugin.json",
      {
        schemaVersion: 2,
        name: "hostcap-invalid",
        version: "1.0.0",
        skills: ["skills"],
        hostBindings: [
          "bindings/browser.binding.json",
          "bindings/extra.binding.json",
          "bindings/missing.binding.json",
        ],
      },
    );
    const m = parsePluginManifest(dir);
    expect(m.hostBindings).toHaveLength(1);
    const b: PluginHostBinding = m.hostBindings![0]!;
    expect(b.hostCapability).toEqual({ id: "browser.use", version: 99 });
    expect(isHostCapabilitySupported(b)).toBe(false);
    expect(hostBindingStaticState(b)).toBe("unsupported");
    expect(m.diagnostics.some((d) => d.includes("allowedSurfaces"))).toBe(true);
    expect(m.diagnostics.some((d) => d.includes("missing.binding.json"))).toBe(true);
  });
});

describe("Host Binding 工具暴露与安全边界", () => {
  test("技能未加载不暴露；use_skill 台账登记后暴露；surface/设置/停用逐层门控", async () => {
    const dir = createPlugin("hostcap-runtime", { includeComputer: true });
    const { plugin } = await installLocalPlugin(dir);
    resetSkillsForTest();
    await ensureSkillsLoaded(cwd, []);
    const snapshot = skillsSnapshot(cwd, []);
    const entry = snapshot.entries.find(
      (e) => e.scope === "plugin" && e.pluginId === plugin.pluginId && e.name === "browser-demo",
    );
    expect(entry).toBeDefined();
    expect(entry!.path).toContain("browser-demo");

    // 1) 技能尚未加载：不暴露
    let tools = buildHostCapabilityTools({
      cwd,
      threadId,
      interactive: true,
      imagesReadable: true,
      skillSnapshot: snapshot,
    });
    expect(tools).toHaveLength(0);
    expect(hasActiveHostBindings()).toBe(true);
    expect(hostCapabilityNeedsRebuildForSkill({ name: "browser-demo" })).toBe(true);
    expect(hostCapabilityNeedsRebuildForSkill({ name: "unrelated" })).toBe(false);

    // 2) 加载技能：两个 binding 暴露（browser + computer）
    noteSkillLoaded(threadId, "browser-demo", entry!.path);
    tools = buildHostCapabilityTools({
      cwd,
      threadId,
      interactive: true,
      imagesReadable: true,
      skillSnapshot: snapshot,
    });
    expect(tools.map((t) => t.name)).toEqual([
      hostCapabilityToolName(plugin.name, "browser-control"),
      hostCapabilityToolName(plugin.name, "computer-control"),
    ]);

    // 3) 非交互 surface：全部不暴露
    expect(
      buildHostCapabilityTools({
        cwd,
        threadId,
        interactive: false,
        imagesReadable: true,
        skillSnapshot: snapshot,
      }),
    ).toHaveLength(0);

    // 4) 网关未知 action：返回可读错误，不触发宿主调用
    const browserTool = tools[0]!;
    const unknown = await browserTool.execute(
      "call-1",
      { action: "not-a-real-action", input: {} } as never,
      undefined,
    );
    const text = (unknown.content[0] as { text?: string }).text ?? "";
    expect(text).toContain("Unknown browser action");

    // 5) 审批：computer act 需要逐次审批；其它动作/浏览器动作不额外审批
    const computerTool = tools[1]!;
    expect(approvalRequiredForTool(computerTool.name, { action: "act" })).toBe(true);
    expect(approvalRequiredForTool(computerTool.name, { action: " act " })).toBe(true);
    expect(approvalRequiredForTool(computerTool.name, { action: "windows" })).toBe(false);
    expect(approvalRequiredForTool(browserTool.name, { action: "navigate" })).toBe(false);

    // 6) 宿主设置关闭：重新构建不出现；旧工具每次调用再校验并拒绝
    setBrowserConfigForTest({ enabled: false });
    const afterDisable = buildHostCapabilityTools({
      cwd,
      threadId,
      interactive: true,
      imagesReadable: true,
      skillSnapshot: snapshot,
    });
    expect(afterDisable.map((t) => t.name)).toEqual([
      hostCapabilityToolName(plugin.name, "computer-control"),
    ]);
    const denied = await browserTool.execute(
      "call-2",
      { action: "navigate", input: {} } as never,
      undefined,
    );
    expect((denied.content[0] as { text?: string }).text).toContain("disabled in Settings");
    setBrowserConfigForTest({ enabled: true });

    // 7) 插件停用：旧工具调用拒绝，重新构建为空
    await setPluginEnabled(plugin.pluginId, false);
    const stale = await browserTool.execute(
      "call-3",
      { action: "navigate", input: {} } as never,
      undefined,
    );
    expect((stale.content[0] as { text?: string }).text).toContain("no longer enabled");
    expect(
      buildHostCapabilityTools({
        cwd,
        threadId,
        interactive: true,
        imagesReadable: true,
        skillSnapshot: snapshot,
      }),
    ).toHaveLength(0);
    expect(hasActiveHostBindings()).toBe(false);
    // 插件停用重建后：旧工具名对应的审批元数据被清理（不残留在全局表里）
    expect(approvalRequiredForTool(computerTool.name, { action: "act" })).toBe(false);

    await uninstallPlugin(plugin.pluginId);
    expect(listInstalledPlugins().find((p) => p.pluginId === plugin.pluginId)).toBeUndefined();
  });

  test("requiredSkills 被停用：工具立即消失，旧句柄执行被拒；重新启用后恢复", async () => {
    const dir = createPlugin("hostcap-skill-toggle");
    const { plugin } = await installLocalPlugin(dir);
    resetSkillsForTest();
    await ensureSkillsLoaded(cwd, []);
    const snapshot = skillsSnapshot(cwd, []);
    const entry = snapshot.entries.find(
      (e) => e.scope === "plugin" && e.pluginId === plugin.pluginId && e.name === "browser-demo",
    );
    expect(entry).toBeDefined();
    noteSkillLoaded(threadId, "browser-demo", entry!.path);

    const tools = buildHostCapabilityTools({
      cwd,
      threadId,
      interactive: true,
      imagesReadable: true,
      skillSnapshot: snapshot,
    });
    expect(tools).toHaveLength(1);
    const oldTool = tools[0]!;

    await setSkillEnabled("plugin", "browser-demo", false, undefined, plugin.pluginId);
    const disabledSnapshot = skillsSnapshot(cwd, []);
    expect(
      buildHostCapabilityTools({
        cwd,
        threadId,
        interactive: true,
        imagesReadable: true,
        skillSnapshot: disabledSnapshot,
      }),
    ).toHaveLength(0);
    const denied = await oldTool.execute(
      "call-denied",
      { action: "navigate", input: { url: "https://example.com" } } as never,
      undefined,
    );
    expect((denied.content[0] as { text?: string }).text).toContain(
      "requires active loaded skill",
    );

    await setSkillEnabled("plugin", "browser-demo", true, undefined, plugin.pluginId);
    const restored = buildHostCapabilityTools({
      cwd,
      threadId,
      interactive: true,
      imagesReadable: true,
      skillSnapshot: skillsSnapshot(cwd, []),
    });
    expect(restored).toHaveLength(1);

    await uninstallPlugin(plugin.pluginId);
  });

  test("扩展能力 web.use / panel.open / imagegen.use：技能解锁 + 各自设置门控", async () => {
    const dir = path.join(tmp, "hostcap-expanded");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFile(dir, ".kova-plugin/plugin.json", {
      schemaVersion: 2,
      name: "hostcap-expanded",
      displayName: "Expanded Capabilities",
      version: "1.0.0",
      skills: ["skills"],
      hostBindings: [
        "bindings/web.binding.json",
        "bindings/panel.binding.json",
        "bindings/imagegen.binding.json",
      ],
    });
    writeFile(
      dir,
      "skills/expanded-demo/SKILL.md",
      "---\nname: expanded-demo\ndescription: Demo skill for expanded host capabilities.\n---\n\nLoad me.\n",
    );
    const binding = (bindingId: string, capabilityId: string) =>
      makeBinding({
        bindingId,
        logicalToolName: `${capabilityId}.control`,
        hostCapability: { id: capabilityId, version: 1 },
        requiredSkills: ["expanded-demo"],
      });
    writeFile(dir, "bindings/web.binding.json", binding("web-control", "web.use"));
    writeFile(dir, "bindings/panel.binding.json", binding("panel-control", "panel.open"));
    writeFile(dir, "bindings/imagegen.binding.json", binding("imagegen-control", "imagegen.use"));

    const { plugin } = await installLocalPlugin(dir);
    resetImageGenConfigForTest();
    resetSkillsForTest();
    await ensureSkillsLoaded(cwd, []);
    const snapshot = skillsSnapshot(cwd, []);
    const entry = snapshot.entries.find(
      (e) => e.scope === "plugin" && e.pluginId === plugin.pluginId && e.name === "expanded-demo",
    );
    expect(entry).toBeDefined();
    noteSkillLoaded(threadId, "expanded-demo", entry!.path);

    const build = () =>
      buildHostCapabilityTools({
        cwd,
        threadId,
        interactive: true,
        imagesReadable: true,
        skillSnapshot: snapshot,
      });
    let tools = build();
    expect(tools.map((tool) => tool.name)).toEqual([
      hostCapabilityToolName(plugin.name, "web-control"),
      hostCapabilityToolName(plugin.name, "panel-control"),
    ]);
    const webTool = tools[0]!;
    const panelTool = tools[1]!;
    expect(webTool.description).toContain("fetch");
    expect(panelTool.description).toContain("file | panel");
    const unknownWeb = await webTool.execute(
      "call-web",
      { action: "nope", input: {} } as never,
      undefined,
    );
    expect((unknownWeb.content[0] as { text?: string }).text).toContain("Unknown web action");
    const unknownPanel = await panelTool.execute(
      "call-panel",
      { action: "nope", input: {} } as never,
      undefined,
    );
    expect((unknownPanel.content[0] as { text?: string }).text).toContain(
      "Unknown panel action",
    );

    // imagegen 默认关闭：binding 存在也不暴露；开启后重建出现
    resetImageGenConfigForTest({
      enabled: true,
      provider: "test-provider",
      modelId: "test-model",
    });
    tools = build();
    expect(tools.map((tool) => tool.name)).toContain(
      hostCapabilityToolName(plugin.name, "imagegen-control"),
    );
    const imageTool = tools.find(
      (tool) => tool.name === hostCapabilityToolName(plugin.name, "imagegen-control"),
    )!;
    expect(imageTool.description).toContain("generate");
    const unknownImage = await imageTool.execute(
      "call-image",
      { action: "nope", input: {} } as never,
      undefined,
    );
    expect((unknownImage.content[0] as { text?: string }).text).toContain(
      "Unknown imagegen action",
    );

    resetImageGenConfigForTest();
    await uninstallPlugin(plugin.pluginId);
  });

  test("workspace.use@1：按 permissions.filesystem.workspaceRead/Write 限制动作", async () => {
    const makeWorkspacePlugin = (name: string, permissions?: Record<string, unknown>) => {
      const dir = path.join(tmp, name);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      writeFile(dir, ".kova-plugin/plugin.json", {
        schemaVersion: 2,
        name,
        version: "1.0.0",
        skills: ["skills"],
        hostBindings: ["bindings/ws.binding.json"],
        ...(permissions !== undefined ? { permissions } : {}),
      });
      writeFile(
        dir,
        "skills/ws-demo/SKILL.md",
        "---\nname: ws-demo\ndescription: Workspace host capability skill.\n---\n\nUse workspace.\n",
      );
      writeFile(
        dir,
        "bindings/ws.binding.json",
        makeBinding({
          bindingId: "ws-control",
          logicalToolName: "workspace.control",
          hostCapability: { id: "workspace.use", version: 1 },
          requiredSkills: ["ws-demo"],
        }),
      );
      return dir;
    };
    const mockTool = (name: string, seen: Array<{ name: string; input: unknown }>) =>
      ({
        name,
        label: name,
        description: name,
        parameters: {} as never,
        execute: async (_id: string, input: unknown) => {
          seen.push({ name, input });
          return {
            content: [{ type: "text", text: `${name}:${JSON.stringify(input)}` }],
            details: undefined,
          };
        },
      }) as unknown as AgentTool;
    const makeWorkspaceTools = (seen: Array<{ name: string; input: unknown }>) => ({
      read: mockTool("read", seen),
      write: mockTool("write", seen),
      edit: mockTool("edit", seen),
      glob: mockTool("glob", seen),
      grep: mockTool("grep", seen),
    });

    // 只授权读：only read/glob/grep 出现在 action 中；写动作明确拒绝
    const readOnly = await installLocalPlugin(
      makeWorkspacePlugin("hostcap-ws-read", {
        filesystem: { workspaceRead: true, workspaceWrite: false },
      }),
    );
    expect(
      hostBindingStaticState(
        readOnly.plugin.manifest.hostBindings![0]!,
        readOnly.plugin.manifest,
      ),
    ).toBe("available");
    resetSkillsForTest();
    await ensureSkillsLoaded(cwd, []);
    let snapshot = skillsSnapshot(cwd, []);
    const readSkill = snapshot.entries.find(
      (e) => e.scope === "plugin" && e.pluginId === readOnly.plugin.pluginId,
    );
    noteSkillLoaded(threadId, "ws-demo", readSkill!.path);
    const seen: Array<{ name: string; input: unknown }> = [];
    const readTools = buildHostCapabilityTools({
      cwd,
      threadId,
      interactive: true,
      imagesReadable: true,
      skillSnapshot: snapshot,
      workspaceTools: makeWorkspaceTools(seen),
    });
    expect(readTools).toHaveLength(1);
    expect(readTools[0]!.description).toContain("read | glob | grep");
    expect(readTools[0]!.description).not.toContain("write");
    const readResult = await readTools[0]!.execute(
      "c-read",
      { action: "read", input: { file_path: "a.txt" } } as never,
      undefined,
    );
    expect((readResult.content[0] as { text?: string }).text).toContain(
      'read:{"file_path":"a.txt"}',
    );
    const deniedWrite = await readTools[0]!.execute(
      "c-write",
      { action: "write", input: { file_path: "a.txt", content: "x" } } as never,
      undefined,
    );
    expect((deniedWrite.content[0] as { text?: string }).text).toContain(
      "filesystem.workspaceWrite",
    );
    await uninstallPlugin(readOnly.plugin.pluginId);

    // 支持显式 permissions:{} → 默认拒绝，不暴露 workspace 能力
    const denied = await installLocalPlugin(makeWorkspacePlugin("hostcap-ws-deny", {}));
    expect(
      hostBindingStaticState(
        denied.plugin.manifest.hostBindings![0]!,
        denied.plugin.manifest,
      ),
    ).toBe("needs-permission");
    resetSkillsForTest();
    await ensureSkillsLoaded(cwd, []);
    snapshot = skillsSnapshot(cwd, []);
    const denySkill = snapshot.entries.find(
      (e) => e.scope === "plugin" && e.pluginId === denied.plugin.pluginId,
    );
    noteSkillLoaded(threadId, "ws-demo", denySkill!.path);
    expect(
      buildHostCapabilityTools({
        cwd,
        threadId,
        interactive: true,
        imagesReadable: true,
        skillSnapshot: snapshot,
        workspaceTools: makeWorkspaceTools(seen),
      }),
    ).toHaveLength(0);
    await uninstallPlugin(denied.plugin.pluginId);

    // 未显式声明 permissions 的原生 v2 保持兼容放行：读写动作全开
    const legacy = await installLocalPlugin(makeWorkspacePlugin("hostcap-ws-legacy"));
    resetSkillsForTest();
    await ensureSkillsLoaded(cwd, []);
    snapshot = skillsSnapshot(cwd, []);
    const legacySkill = snapshot.entries.find(
      (e) => e.scope === "plugin" && e.pluginId === legacy.plugin.pluginId,
    );
    noteSkillLoaded(threadId, "ws-demo", legacySkill!.path);
    const legacyTools = buildHostCapabilityTools({
      cwd,
      threadId,
      interactive: true,
      imagesReadable: true,
      skillSnapshot: snapshot,
      workspaceTools: makeWorkspaceTools(seen),
    });
    expect(legacyTools).toHaveLength(1);
    expect(legacyTools[0]!.description).toContain("read | glob | grep | write | edit");
    await uninstallPlugin(legacy.plugin.pluginId);
  });
});
