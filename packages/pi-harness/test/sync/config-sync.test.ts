import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetHooksForTest, getHookConfigs, setHookConfigs } from "../../src/agent/hooks";
import { resetMcpConfigForTest } from "../../src/mcp/mcp-config";
import { resetPluginsForTest } from "../../src/plugins/plugins";
import { readMarketplaceRecords, writeMarketplaceRecords } from "../../src/plugins/registry";
import { resetSkillsForTest } from "../../src/skills/skills";
import { resetSubagentsForTest } from "../../src/subagent/subagent-definitions";
import { initStorage } from "../../src/storage/storage";
import { resetStorageForTest } from "../../src/storage/hostdb";
import {
  applyConfigPackText,
  exportConfigPack,
  previewConfigPackText,
} from "../../src/sync/config-sync";

const ENV_KEYS = [
  "PI_SKILLS_DIR",
  "PI_GLOBAL_COMMANDS_DIR",
  "PI_SUBAGENTS_DIR",
  "PI_MCP_CONFIG",
  "PI_PLUGINS_DIR",
  "PI_COMPAT_SKILLS_DIR",
  "PI_CONFIG_SYNC_BACKUP_DIR",
] as const;

const prevEnv = new Map<string, string | undefined>();
let root = "";

function write(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  // mkdirSync 需要实际目录（join(path,'..') 已归一化）；直接调用 dirname 更清晰
  mkdirSync(join(path, "../"), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function put(path: string, content: string): void {
  const dir = path.slice(0, path.lastIndexOf("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, content, "utf8");
}

function setRootEnv(base: string): void {
  process.env.PI_SKILLS_DIR = join(base, "skills");
  process.env.PI_GLOBAL_COMMANDS_DIR = join(base, "commands");
  process.env.PI_SUBAGENTS_DIR = join(base, "subagents");
  process.env.PI_MCP_CONFIG = join(base, "mcp.json");
  process.env.PI_PLUGINS_DIR = join(base, "plugins");
  process.env.PI_COMPAT_SKILLS_DIR = join(base, "compat-skills");
  process.env.PI_CONFIG_SYNC_BACKUP_DIR = join(base, "backups");
}

function resetRuntimeModules(): void {
  resetHooksForTest();
  resetSkillsForTest();
  resetSubagentsForTest();
  resetPluginsForTest();
  resetMcpConfigForTest();
}

function activateRoot(base: string): void {
  resetRuntimeModules();
  resetStorageForTest();
  setRootEnv(base);
  initStorage(join(base, "state.db"), join(base, "sessions"));
}

const SOURCE_SKILLS = {
  // 额外 frontmatter（license）与原始格式必须随配置包保真迁移
  "alpha.md": `---\nname: alpha-skill\ndescription: Alpha skill desc\nlicense: MIT\n---\n\nAlpha body from source.\n`,
  "beta/SKILL.md": `---\nname: beta-skill\ndescription: Beta skill desc\n---\n\nBeta body from source.\n`,
  "beta/notes/guide.md": "beta guide from source\n",
  "gamma.md": `---\nname: gamma-skill\ndescription: Gamma skill desc\n---\n\nGamma body from source.\n`,
  // 目录形态且无附属文件：导入后仍保持目录形态
  "delta/SKILL.md": `---\nname: delta-skill\ndescription: Delta skill desc\n---\n\nDelta body from source.\n`,
};
const SOURCE_COMMAND = `---\ndescription: Review code\n---\n\nReview the diff carefully.\n`;
const SOURCE_SUBAGENT = `name: Reviewer\ndescription: Review changes\ntools:\n  - read\n  - grep\nprompt: Review the code changes.\n`;
const SOURCE_MCP = {
  mcpServers: {
    github: {
      type: "stdio",
      command: "npx",
      args: ["-y", "server"],
      env: { GITHUB_TOKEN: "ghp_SUPERSECRET123456" },
    },
    web: {
      type: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer web-supersecret" },
    },
  },
};
const SOURCE_HOOKS = [
  {
    id: "h1",
    name: "notify-v2",
    command: "curl -H 'Authorization: Bearer supersecret' https://example.com/hook",
    event: "Notification",
    enabled: true,
  },
  {
    id: "h2",
    name: "plain",
    command: "echo API_KEY=abcdef123456",
    event: "Stop",
    enabled: true,
  },
];

describe("跨机配置同步：导出 → 预览 diff → 备份应用", () => {
  let sourceDir = "";
  let destDir = "";
  let exported = "";
  let encrypted = "";

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "kova-config-sync-"));
    sourceDir = join(root, "source");
    destDir = join(root, "dest");
    for (const key of ENV_KEYS) prevEnv.set(key, process.env[key]);

    // ---- source 本机配置 ----
    activateRoot(sourceDir);
    for (const [rel, content] of Object.entries(SOURCE_SKILLS)) {
      put(join(sourceDir, "skills", rel), content);
    }
    put(join(sourceDir, "commands", "check.md"), SOURCE_COMMAND);
    put(join(sourceDir, "subagents", "reviewer.yml"), SOURCE_SUBAGENT);
    put(join(sourceDir, "mcp.json"), `${JSON.stringify(SOURCE_MCP, null, 2)}\n`);
    expect(await setHookConfigs(SOURCE_HOOKS)).toBe(true);
    writeMarketplaceRecords([
      {
        id: "dir-demo",
        name: "Demo Market",
        type: "directory",
        path: "/tmp/demo-market",
        addedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
  });

  afterAll(() => {
    resetRuntimeModules();
    resetStorageForTest();
    for (const key of ENV_KEYS) {
      const value = prevEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("导出默认脱敏且不泄露明文凭据；includeSecrets 强制口令加密", async () => {
    const result = await exportConfigPack();
    exported = result.data;
    expect(result.summary.encrypted).toBe(false);
    expect(result.summary.hasRedactedValues).toBe(true);
    expect(result.summary.counts.skills).toBe(4);
    expect(result.summary.counts.commands).toBe(1);
    expect(result.summary.counts.subagents).toBe(1);
    expect(result.summary.counts.mcpServers).toBe(2);
    expect(result.summary.counts.hooks).toBe(2);
    expect(result.summary.counts.pluginRefs).toBe(1);
    expect(exported).not.toContain("ghp_SUPERSECRET123456");
    expect(exported).not.toContain("web-supersecret");
    expect(exported).not.toContain("abcdef123456");
    expect(exported).not.toContain("Bearer supersecret");
    const parsed = JSON.parse(exported) as {
      categories: {
        mcpServers: Array<{ name: string; def: { env?: Record<string, string>; headers?: Record<string, string> } }>;
        hooks: Array<{ command: string }>;
      };
    };
    const github = parsed.categories.mcpServers.find((entry) => entry.name === "github");
    expect(github?.def.env).toEqual({ GITHUB_TOKEN: "<redacted>" });
    const web = parsed.categories.mcpServers.find((entry) => entry.name === "web");
    expect(web?.def.headers).toEqual({ Authorization: "<redacted>" });
    expect(parsed.categories.hooks[0]?.command).toContain("<redacted>");
    expect(parsed.categories.hooks[0]?.command).not.toContain("supersecret");

    await expect(exportConfigPack({ includeSecrets: true })).rejects.toThrow(/口令/);
    const enc = await exportConfigPack({ includeSecrets: true, passphrase: "correct horse" });
    encrypted = enc.data;
    expect(enc.summary.encrypted).toBe(true);
    expect(enc.data).not.toContain("ghp_SUPERSECRET123456");
    expect(enc.data).not.toContain("Bearer supersecret");
    await expect(previewConfigPackText(encrypted)).rejects.toThrow(/需要口令/);
    await expect(previewConfigPackText(encrypted, "wrong")).rejects.toThrow(/口令错误/);
    const preview = await previewConfigPackText(encrypted, "correct horse");
    expect(preview.pack.encrypted).toBe(true);
    expect(preview.categories.every((cat) => cat.items.every((item) => item.status === "same"))).toBe(true);

    const subset = await exportConfigPack({ categories: ["skills"] });
    const subsetPack = JSON.parse(subset.data) as { categories: Record<string, unknown> };
    expect(Object.keys(subsetPack.categories)).toEqual(["skills"]);
    expect(subset.summary.counts.commands).toBe(0);
  });

  test("导入端：预览 diff 标出 update/new/conflict；应用保留本地独有项与只读层、写前备份", async () => {
    // ---- destination 本机配置 ----
    activateRoot(destDir);
    const compatGamma = `---\nname: gamma-skill\ndescription: Gamma compat\n---\n\nCompat readonly body.\n`;
    put(join(destDir, "skills", "alpha.md"), `---\nname: alpha-skill\ndescription: Alpha old\n---\n\nAlpha old body.\n`);
    put(join(destDir, "skills", "local-only.md"), `---\nname: local-skill\ndescription: Local only\n---\n\nKeep me.\n`);
    // 生态目录的 @org 嵌套布局也要识别为同名只读技能冲突
    put(join(destDir, "compat-skills", "@org", "gamma-skill", "SKILL.md"), compatGamma);
    put(join(destDir, "commands", "check.md"), "old review body\n");
    put(join(destDir, "commands", "local-cmd.md"), "local command\n");
    put(
      join(destDir, "subagents", "local-agent.yml"),
      "name: Local Agent\ndescription: local\ntools:\n  - read\nprompt: stay local\n",
    );
    put(
      join(destDir, "mcp.json"),
      JSON.stringify(
        {
          mcpServers: {
            github: {
              type: "stdio",
              command: "npx",
              args: ["-y", "server-old"],
              env: { GITHUB_TOKEN: "local-secret-value" },
            },
            localmcp: { type: "http", url: "https://local.example/mcp" },
          },
        },
        null,
        2,
      ) + "\n",
    );
    expect(
      await setHookConfigs([
        {
          id: "h1",
          name: "notify-old",
          command: "curl -H 'Authorization: Bearer local-secret' https://example.com/hook",
          event: "Notification",
          enabled: true,
        },
        {
          id: "h-local",
          name: "local hook",
          command: "echo keep local hook",
          event: "Stop",
          enabled: true,
        },
      ]),
    ).toBe(true);
    writeMarketplaceRecords([
      { id: "dir-demo", name: "Old Demo", type: "directory", path: "/tmp/demo-market", addedAt: "" },
      { id: "local-mkt", name: "Local Market", type: "directory", path: "/tmp/local", addedAt: "" },
    ]);

    const preview = await previewConfigPackText(exported);
    const flat = new Map(
      preview.categories.flatMap((cat) => cat.items.map((item) => [`${cat.id}:${item.id}`, item])),
    );
    expect(flat.get("skills:alpha-skill")?.status).toBe("update");
    expect(flat.get("skills:beta-skill")?.status).toBe("new");
    expect(flat.get("skills:delta-skill")?.status).toBe("new");
    expect(flat.get("skills:gamma-skill")?.status).toBe("conflict");
    expect(flat.get("skills:gamma-skill")?.selectedByDefault).toBe(false);
    expect(flat.get("commands:check.md")?.status).toBe("update");
    expect(flat.get("subagents:reviewer.yml")?.status).toBe("new");
    expect(flat.get("mcpServers:github")?.status).toBe("update");
    expect(flat.get("mcpServers:web")?.status).toBe("new");
    expect(flat.get("hooks:h1")?.status).toBe("update");
    expect(flat.get("hooks:h2")?.status).toBe("new");
    expect(flat.get("pluginRefs:marketplace:dir-demo")?.status).toBe("update");

    // 显式把冲突项也传进去：仍必须跳过，不覆盖只读生态层
    const selections = [
      ...preview.categories.flatMap((cat) =>
        cat.items
          .filter((item) => item.selectedByDefault)
          .map((item) => ({ category: cat.id, id: item.id })),
      ),
      { category: "skills" as const, id: "gamma-skill" },
    ];
    const applied = await applyConfigPackText(exported, selections);
    expect(applied.reloadErrors).toBeUndefined();
    const byKey = new Map(applied.items.map((item) => [`${item.category}:${item.id}`, item]));
    expect(byKey.get("skills:alpha-skill")?.status).toBe("applied");
    expect(byKey.get("skills:beta-skill")?.status).toBe("applied");
    expect(byKey.get("skills:delta-skill")?.status).toBe("applied");
    expect(byKey.get("skills:gamma-skill")?.status).toBe("skipped");
    expect(byKey.get("commands:check.md")?.status).toBe("applied");
    expect(byKey.get("subagents:reviewer.yml")?.status).toBe("applied");
    expect(byKey.get("mcpServers:github")?.status).toBe("applied");
    expect(byKey.get("mcpServers:web")?.status).toBe("applied");
    expect(byKey.get("hooks:h1")?.status).toBe("applied");
    expect(byKey.get("hooks:h2")?.status).toBe("applied");
    expect(byKey.get("pluginRefs:marketplace:dir-demo")?.status).toBe("applied");
    expect(applied.items.some((item) => item.status === "failed")).toBe(false);

    // 技能：新内容写入；目录式技能带附属文件；本地独有与只读冲突项都不受影响
    expect(readFileSync(join(destDir, "skills", "alpha-skill.md"), "utf8")).toBe(
      SOURCE_SKILLS["alpha.md"],
    );
    expect(readFileSync(join(destDir, "skills", "beta-skill", "SKILL.md"), "utf8")).toBe(
      SOURCE_SKILLS["beta/SKILL.md"],
    );
    expect(readFileSync(join(destDir, "skills", "beta-skill", "notes", "guide.md"), "utf8")).toBe(
      "beta guide from source\n",
    );
    expect(readFileSync(join(destDir, "skills", "delta-skill", "SKILL.md"), "utf8")).toBe(
      SOURCE_SKILLS["delta/SKILL.md"],
    );
    expect(existsSync(join(destDir, "skills", "delta-skill.md"))).toBe(false);
    expect(readFileSync(join(destDir, "skills", "local-only.md"), "utf8")).toContain("Keep me.");
    expect(
      readFileSync(join(destDir, "compat-skills", "@org", "gamma-skill", "SKILL.md"), "utf8"),
    ).toBe(compatGamma);
    expect(existsSync(join(destDir, "skills", "gamma.md"))).toBe(false);
    expect(existsSync(join(destDir, "skills", "gamma-skill.md"))).toBe(false);

    // 命令 / 子代理
    expect(readFileSync(join(destDir, "commands", "check.md"), "utf8")).toBe(SOURCE_COMMAND);
    expect(readFileSync(join(destDir, "commands", "local-cmd.md"), "utf8")).toBe("local command\n");
    expect(readFileSync(join(destDir, "subagents", "reviewer.yml"), "utf8")).toBe(SOURCE_SUBAGENT);
    expect(readFileSync(join(destDir, "subagents", "local-agent.yml"), "utf8")).toContain("Local Agent");

    // MCP：既有 github 的结构更新、但脱敏占位不覆盖本地真实 env；新 web 带占位写入；本地独有服务器保留
    const mcp = JSON.parse(readFileSync(join(destDir, "mcp.json"), "utf8")) as {
      mcpServers: Record<string, { url?: string; args?: string[]; env?: Record<string, string>; headers?: Record<string, string> }>;
    };
    expect(mcp.mcpServers.github?.args).toEqual(["-y", "server"]);
    expect(mcp.mcpServers.github?.env?.GITHUB_TOKEN).toBe("local-secret-value");
    expect(mcp.mcpServers.web?.headers?.Authorization).toBe("<redacted>");
    expect(mcp.mcpServers.localmcp?.url).toBe("https://local.example/mcp");

    // hooks：旧 h1 元数据更新、命令保留本地秘密；新 h2 写入占位；本地独有钩子保留
    await import("../../src/agent/hooks").then((m) => m.initHooks());
    const hooks = getHookConfigs();
    const h1 = hooks.find((hook) => hook.id === "h1");
    expect(h1?.name).toBe("notify-v2");
    expect(h1?.command).toBe("curl -H 'Authorization: Bearer local-secret' https://example.com/hook");
    expect(hooks.find((hook) => hook.id === "h2")?.command).toContain("<redacted>");
    expect(hooks.some((hook) => hook.id === "h-local")).toBe(true);

    // 市场：更新已有市场，保留本地独有市场
    const records = readMarketplaceRecords();
    expect(records.find((record) => record.id === "dir-demo")?.name).toBe("Demo Market");
    expect(records.some((record) => record.id === "local-mkt")).toBe(true);

    // 备份：覆盖前的内容落在 <dataDir>/config-sync-backups/<timestamp>/
    expect(applied.backupDir).toBeTruthy();
    expect(applied.backupDir!.startsWith(join(destDir, "backups"))).toBe(true);
    const backupFiles = readdirSync(applied.backupDir!, { recursive: true })
      .map(String)
      .filter((entry) => !entry.endsWith("/"));
    expect(backupFiles.some((f) => f.endsWith("mcp.json"))).toBe(true);
    expect(backupFiles.some((f) => f.endsWith(join("hooks", "hooks.json")))).toBe(true);
    expect(backupFiles.some((f) => f.endsWith(join("commands", "check.md")))).toBe(true);
    expect(backupFiles.some((f) => f.includes("alpha-skill"))).toBe(true);
    const backupReview = backupFiles.find((f) => f.endsWith(join("commands", "check.md")))!;
    expect(readFileSync(join(applied.backupDir!, backupReview), "utf8")).toBe("old review body\n");

    // 再预览：已应用项变为 same，冲突仍是 conflict；默认选择为空不产生新备份
    const previewAgain = await previewConfigPackText(exported);
    const flatAgain = new Map(
      previewAgain.categories.flatMap((cat) => cat.items.map((item) => [`${cat.id}:${item.id}`, item])),
    );
    for (const key of [
      "skills:alpha-skill",
      "skills:beta-skill",
      "skills:delta-skill",
      "commands:check.md",
      "subagents:reviewer.yml",
      "mcpServers:github",
      "mcpServers:web",
      "hooks:h1",
      "hooks:h2",
      "pluginRefs:marketplace:dir-demo",
    ]) {
      expect(flatAgain.get(key)?.status).toBe("same");
    }
    expect(flatAgain.get("skills:gamma-skill")?.status).toBe("conflict");
    const noopAgain = await applyConfigPackText(exported, undefined);
    expect(noopAgain.items).toEqual([]);
    expect(noopAgain.backupDir).toBeUndefined();

    // 显式包含凭据的加密包：解密后覆盖真实凭据（仅选中 github 用例）
    const beforeGithub = JSON.parse(readFileSync(join(destDir, "mcp.json"), "utf8")).mcpServers.github;
    expect(beforeGithub.env.GITHUB_TOKEN).toBe("local-secret-value");
    await expect(
      applyConfigPackText(encrypted, [{ category: "mcpServers", id: "github" }], "wrong"),
    ).rejects.toThrow(/口令错误/);
    const secretApply = await applyConfigPackText(
      encrypted,
      [{ category: "mcpServers", id: "github" }],
      "correct horse",
    );
    expect(secretApply.items[0]?.status).toBe("applied");
    const afterGithub = JSON.parse(readFileSync(join(destDir, "mcp.json"), "utf8")).mcpServers.github;
    expect(afterGithub.env.GITHUB_TOKEN).toBe("ghp_SUPERSECRET123456");
  });
});
