import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch } from "../../src/protocol/protocol";
import { resetSkillsForTest } from "../../src/skills/skills";
import { resetSubagentsForTest } from "../../src/subagent/subagent-definitions";
import { resetHooksForTest } from "../../src/agent/hooks";
import { resetPluginsForTest } from "../../src/plugins/plugins";
import { resetMcpConfigForTest } from "../../src/mcp/mcp-config";
import { resetStorageForTest } from "../../src/storage/hostdb";
import { initStorage } from "../../src/storage/storage";

const ENV_KEYS = [
  "PI_SKILLS_DIR",
  "PI_GLOBAL_COMMANDS_DIR",
  "PI_SUBAGENTS_DIR",
  "PI_MCP_CONFIG",
  "PI_PLUGINS_DIR",
  "PI_COMPAT_SKILLS_DIR",
  "PI_CONFIG_SYNC_BACKUP_DIR",
] as const;
const prev = new Map<string, string | undefined>();
let root = "";
const lines: string[] = [];
let origWrite: typeof process.stdout.write;

function parseLast(): Record<string, unknown> {
  const line = lines.filter(Boolean).at(-1) ?? "{}";
  return JSON.parse(line) as Record<string, unknown>;
}

describe("配置同步协议帧（dispatch）", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "kova-config-protocol-"));
    for (const key of ENV_KEYS) prev.set(key, process.env[key]);
    process.env.PI_SKILLS_DIR = join(root, "skills");
    process.env.PI_GLOBAL_COMMANDS_DIR = join(root, "commands");
    process.env.PI_SUBAGENTS_DIR = join(root, "subagents");
    process.env.PI_MCP_CONFIG = join(root, "mcp.json");
    process.env.PI_PLUGINS_DIR = join(root, "plugins");
    process.env.PI_COMPAT_SKILLS_DIR = join(root, "compat-skills");
    process.env.PI_CONFIG_SYNC_BACKUP_DIR = join(root, "backups");
    mkdirSync(join(root, "commands"), { recursive: true });
    writeFileSync(join(root, "commands", "hello.md"), "hello command\n", "utf8");
    initStorage(join(root, "state.db"), join(root, "sessions"));
    origWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
      lines.push(String(c));
      return true;
    };
  });

  afterAll(() => {
    (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
      origWrite as unknown as (c: unknown) => boolean;
    resetHooksForTest();
    resetSkillsForTest();
    resetSubagentsForTest();
    resetPluginsForTest();
    resetMcpConfigForTest();
    resetStorageForTest();
    for (const key of ENV_KEYS) {
      const value = prev.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("export → preview → apply 帧类型与字段", async () => {
    await dispatch("cfg1", { type: "config_export_pack", categories: ["commands"] });
    const pack = parseLast();
    expect(pack.type).toBe("config_pack");
    const data = String(pack.data);
    expect(data).toContain("hello command");
    expect((pack.summary as { counts: { commands: number } }).counts.commands).toBe(1);

    await dispatch("cfg2", { type: "config_preview_pack", data });
    const preview = parseLast();
    expect(preview.type).toBe("config_preview");
    const categories = preview.categories as Array<{
      id: string;
      items: Array<{ id: string; status: string }>;
    }>;
    expect(categories[0]?.id).toBe("commands");
    expect(categories[0]?.items[0]?.id).toBe("hello.md");
    expect(categories[0]?.items[0]?.status).toBe("same");

    await dispatch("cfg3", { type: "config_apply_pack", data, selections: [] });
    const applied = parseLast();
    expect(applied.type).toBe("config_applied");
    expect(applied.items).toEqual([]);
  });

  test("export 缺口令/坏包走标准错误（dispatch 抛出，由帧层转换）", async () => {
    await expect(
      dispatch("cfg4", { type: "config_export_pack", includeSecrets: true }),
    ).rejects.toThrow(/口令/);
    await expect(
      dispatch("cfg5", { type: "config_preview_pack", data: "not-json" }),
    ).rejects.toThrow(/JSON/);
  });
});
