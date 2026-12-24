import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initStorage } from "../../src/storage/storage";
import { resetStorageForTest } from "../../src/storage/hostdb";
import { resetPluginsForTest, installLocalPlugin, uninstallPlugin } from "../../src/plugins/plugins";
import { parsePluginManifest } from "../../src/plugins/manifest";
import { readPluginHooksFile } from "../../src/plugins/manifest";
import { loadMcpServers } from "../../src/mcp/mcp-config";
import { resetMcpConfigForTest } from "../../src/mcp/mcp-config";
import {
  markPluginOnboarding,
  pluginOnboardingState,
  resetPluginOnboardingForTest,
} from "../../src/plugins/onboarding";
import {
  markPluginAuthPrompted,
  pluginAuthPromptShown,
  resetPluginAuthPromptForTest,
} from "../../src/plugins/auth-prompt";
import { pluginReadinessOf } from "../../src/plugins/readiness";
import { addMarketplace, removeMarketplace } from "../../src/plugins/plugins";

let tmp = "";
const prevPlugins = process.env.PI_PLUGINS_DIR;
const prevSkills = process.env.PI_SKILLS_DIR;
const prevInvoke = process.env.PI_DB_PATH;

function put(path: string, content: string | object): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "kova-plugin-phase2-"));
  process.env.PI_PLUGINS_DIR = join(tmp, "plugins");
  process.env.PI_SKILLS_DIR = join(tmp, "skills");
  process.env.PI_DB_PATH = join(tmp, "state.db");
  resetPluginsForTest();
  resetMcpConfigForTest();
  initStorage(join(tmp, "state.db"), join(tmp, "sessions"));
});

afterAll(() => {
  resetPluginsForTest();
  resetMcpConfigForTest();
  resetPluginOnboardingForTest();
  resetPluginAuthPromptForTest();
  resetStorageForTest();
  for (const [key, prev] of [
    ["PI_PLUGINS_DIR", prevPlugins],
    ["PI_SKILLS_DIR", prevSkills],
    ["PI_DB_PATH", prevInvoke],
  ] as const) {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("M5-1 onboardingSkill 解析与状态", () => {
  test("onboardingSkill 派生技能名；未声明的技能丢弃并诊断", () => {
    const dir = join(tmp, "onboard-plugin");
    put(join(dir, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "onboard-plugin",
      version: "1.0.0",
      skills: ["skills"],
      onboardingSkill: "./skills/setup/SKILL.md",
    });
    put(join(dir, "skills/setup/SKILL.md"), "---\nname: setup-skill\ndescription: Setup.\n---\n\nDo setup.\n");
    const manifest = parsePluginManifest(dir);
    expect(manifest.onboardingSkillName).toBe("setup-skill");

    const bad = join(tmp, "bad-onboard");
    put(join(bad, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "bad-onboard",
      version: "1.0.0",
      skills: ["skills"],
      onboardingSkill: "./docs/onboarding/SKILL.md",
    });
    put(join(bad, "skills/setup/SKILL.md"), "---\nname: setup-skill\ndescription: Setup.\n---\n\nDo setup.\n");
    put(join(bad, "docs/onboarding/SKILL.md"), "---\nname: other-skill\ndescription: Other.\n---\n\nOther.\n");
    const badManifest = parsePluginManifest(bad);
    expect(badManifest.onboardingSkill).toBeUndefined();
    expect(badManifest.onboardingSkillName).toBeUndefined();
    expect(badManifest.diagnostics.join("\n")).toContain("未在组件 skills 中声明");
  });

  test("onboarding 状态 kv：pending → completed/dismissed；技能变化回到 pending；reset", async () => {
    resetPluginOnboardingForTest();
    expect(await pluginOnboardingState("p1@m", "setup")).toBe("pending");
    await markPluginOnboarding("p1@m", "completed", "setup");
    expect(await pluginOnboardingState("p1@m", "setup")).toBe("completed");
    expect(await pluginOnboardingState("p1@m", "setup-v2")).toBe("pending");
    await markPluginOnboarding("p1@m", "dismissed", "setup");
    expect(await pluginOnboardingState("p1@m", "setup")).toBe("dismissed");
    await markPluginOnboarding("p1@m", "reset");
    expect(await pluginOnboardingState("p1@m", "setup")).toBe("pending");
  });

  test("ON_INSTALL 自动提示去重（按版本+服务器集合）", async () => {
    resetPluginAuthPromptForTest();
    expect(await pluginAuthPromptShown("p1@m", "1.0.0", ["linear", "github"])).toBe(false);
    await markPluginAuthPrompted("p1@m", "1.0.0", ["github", "linear"]);
    expect(await pluginAuthPromptShown("p1@m", "1.0.0", ["linear", "github"])).toBe(true);
    expect(await pluginAuthPromptShown("p1@m", "1.0.1", ["linear", "github"])).toBe(false);
  });
});

describe("M5-2 readiness 读模型", () => {
  test("按 authPolicy（默认 on_use）+ configState + deps 组合", () => {
    expect(pluginReadinessOf({})).toEqual({ auth: { policy: "on_use" } });
    expect(
      pluginReadinessOf({
        authPolicy: "on_install",
        configState: { state: "stale" },
        depsMissing: true,
      }),
    ).toEqual({
      auth: { policy: "on_install" },
      config: "stale",
      depsMissing: true,
    });
    expect(pluginReadinessOf({ configState: { state: "configured" } })).toEqual({
      auth: { policy: "on_use" },
    });
  });
});

describe("M6-2 便携组件 $schema 版本校验", () => {
  test("hooks $schema 不匹配忽略组件并诊断；匹配/无 $schema 正常解析", () => {
    const good = join(tmp, "hooks-good.json");
    put(good, {
      $schema: "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json",
      Stop: [{ command: "echo ok" }],
    });
    const d1: string[] = [];
    expect(readPluginHooksFile(good, "p@m", "p", d1, "1.1.0").length).toBe(1);
    expect(d1).toEqual([]);

    const d2: string[] = [];
    expect(readPluginHooksFile(good, "p@m", "p", d2, "1.0.0")).toEqual([]);
    expect(d2.join("\n")).toContain("$schema 与 plugin.json 版本不一致");

    const legacy = join(tmp, "hooks-legacy.json");
    put(legacy, { Stop: [{ command: "echo legacy" }] });
    expect(readPluginHooksFile(legacy, "p@m", "p", [], "1.1.0").length).toBe(1);
  });

  test("插件 mcp.json $schema 不匹配时忽略该组件（已安装插件）", async () => {
    resetPluginsForTest();
    resetMcpConfigForTest();
    const dir = join(tmp, "mcp-schema-plugin");
    put(join(dir, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "mcp-schema-plugin",
      version: "1.0.0",
      mcpServers: "./mcp.json",
    });
    put(join(dir, "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { bad: { type: "stdio", command: "echo", args: ["x"] } },
    });
    const { plugin } = await installLocalPlugin(dir);
    try {
      const { defs, diagnostics } = await loadMcpServers();
      expect(defs.some((d) => d.name === "bad" && d.pluginId === plugin.pluginId)).toBe(false);
      expect(diagnostics.join("\n")).toContain("$schema 与 plugin.json 版本不一致");
    } finally {
      await uninstallPlugin(plugin.pluginId).catch(() => {});
    }
  });
});

describe("M6-3 installationPolicy / deliveryTargets 解析", () => {
  test("目录市场：非法 installationPolicy 忽略；非官方 DEFAULT 降级 USER_MANAGED；deliveryTargets 白名单", async () => {
    const market = join(tmp, "phase2-market");
    put(join(market, "marketplace.json"), {
      name: "Phase2 Market",
      plugins: [
        {
          name: "policy-plugin",
          source: "./plugins/policy-plugin",
          policy: {
            installation: "DEFAULT_INSTALLED_UNREMOVABLE",
            deliveryTargets: ["desktop", "cloud", "web"],
          },
        },
        {
          name: "invalid-policy",
          source: "./plugins/invalid-policy",
          policy: { installation: "ALWAYS" },
        },
      ],
    });
    put(join(market, "plugins/policy-plugin/plugin.json"), {
      name: "policy-plugin",
      version: "1.0.0",
    });
    put(join(market, "plugins/invalid-policy/plugin.json"), {
      name: "invalid-policy",
      version: "1.0.0",
    });
    const { record, catalog } = await addMarketplace({ type: "directory", path: market });
    try {
      const entry = catalog.plugins.find((p) => p.name === "policy-plugin");
      expect(entry?.installationPolicy).toBe("USER_MANAGED");
      expect(entry?.deliveryTargets).toEqual(["desktop", "cloud"]);
      expect(catalog.diagnostics?.join("\n")).toContain("DEFAULT_INSTALLED_UNREMOVABLE 仅官方市场生效");
      expect(catalog.diagnostics?.join("\n")).toContain('deliveryTargets 含未知目标 "web"');
      expect(catalog.plugins.find((p) => p.name === "invalid-policy")?.installationPolicy).toBeUndefined();
      expect(catalog.plugins.find((p) => p.name === "invalid-policy")?.deliveryTargets).toEqual([
        "desktop",
      ]);
      expect(catalog.diagnostics?.join("\n")).toContain("installationPolicy 非法");
    } finally {
      removeMarketplace(record.id);
    }
  });

  test("清单损坏时 installed.json 的不可卸载策略仍生效（库层 guard）", async () => {
    const mktDir = join(tmp, "plugins", "cache", "rem-mkt");
    const dir = join(mktDir, "rem-plugin");
    try {
      put(join(dir, ".kova-plugin", "plugin.json"), "{bad json");
      put(join(dir, "installed.json"), {
        pluginId: "rem-plugin@rem-mkt",
        version: "1.0.0",
        installationPolicy: "DEFAULT_INSTALLED_UNREMOVABLE",
      });
      resetPluginsForTest();
      const { scanInstalledSync } = await import("../../src/plugins/store");
      const row = scanInstalledSync().find((p) => p.pluginId === "rem-plugin@rem-mkt");
      expect(row?.installationPolicy).toBe("DEFAULT_INSTALLED_UNREMOVABLE");
      await expect(uninstallPlugin("rem-plugin@rem-mkt")).rejects.toThrow("不可卸载");
    } finally {
      rmSync(mktDir, { recursive: true, force: true });
      resetPluginsForTest();
    }
  });
});
