/**
 * 内置技能 seed：版本化写入系统技能目录、幂等、升级剪旧、用户同名文件不覆盖。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initLocalStorage, resetStorageForTest } from "../../src/storage/hostdb";
import { BUILTIN_SKILLS, BUILTIN_SKILLS_VERSION } from "../../src/skills/builtin.generated";
import { BUILTIN_SKILL_MARKER } from "../../src/skills/builtin-marker";
import { syncBuiltinSkills } from "../../src/skills/builtin-sync";
import {
  ensureSkillsLoaded,
  resetSkillsForTest,
  skillsSnapshot,
  systemSkillsDir,
} from "../../src/skills/skills";

const tmp = mkdtempSync(join(tmpdir(), "pi-agent-builtin-skills-"));
const ws = join(tmp, "repo");
const prevSkillsDir = process.env.PI_SKILLS_DIR;

const manifestPath = () => join(systemSkillsDir(), ".kova-builtin-skills.json");

beforeAll(() => {
  initLocalStorage(join(tmp, "state.db"));
  process.env.PI_SKILLS_DIR = join(tmp, "system-skills");
  mkdirSync(process.env.PI_SKILLS_DIR, { recursive: true });
  mkdirSync(ws, { recursive: true });
});

beforeEach(() => {
  resetSkillsForTest();
  rmSync(systemSkillsDir(), { recursive: true, force: true });
  mkdirSync(systemSkillsDir(), { recursive: true });
});

afterAll(() => {
  resetSkillsForTest();
  resetStorageForTest();
  if (prevSkillsDir === undefined) delete process.env.PI_SKILLS_DIR;
  else process.env.PI_SKILLS_DIR = prevSkillsDir;
  rmSync(tmp, { recursive: true, force: true });
});

describe("syncBuiltinSkills", () => {
  test("首次 seed 写入全部内置技能与 manifest，第二次幂等跳过", async () => {
    const first = await syncBuiltinSkills();
    expect(first.status).toBe("synced");
    for (const skill of BUILTIN_SKILLS) {
      const file = join(systemSkillsDir(), skill.name, "SKILL.md");
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(skill.content);
      expect(existsSync(join(systemSkillsDir(), skill.name, BUILTIN_SKILL_MARKER))).toBe(true);
    }
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8")) as {
      version: string;
      slugs: string[];
    };
    expect(manifest.version).toBe(BUILTIN_SKILLS_VERSION);
    expect(manifest.slugs.sort()).toEqual(BUILTIN_SKILLS.map((s) => s.name).sort());

    const second = await syncBuiltinSkills();
    expect(second.status).toBe("skipped");
  });

  test("seed 后的 control-browser / web-gui-tester 技能可被发现且处于启用状态", async () => {
    await syncBuiltinSkills();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    const snapshot = skillsSnapshot(ws, []);
    for (const skill of BUILTIN_SKILLS) {
      const entry = snapshot.entries.find(
        (candidate) => candidate.name === skill.name && candidate.scope === "system",
      );
      expect(entry).toBeTruthy();
      expect(entry!.enabled).toBe(true);
      expect(entry!.shadowed).toBe(false);
      expect(entry!.builtinManaged).toBe(true);
    }
  });

  test("managed 标记丢失后重新 seed 恢复", async () => {
    await syncBuiltinSkills();
    const marker = join(systemSkillsDir(), "control-browser", BUILTIN_SKILL_MARKER);
    rmSync(marker, { force: true });
    expect(existsSync(marker)).toBe(false);

    const result = await syncBuiltinSkills();
    expect(result.status).toBe("synced");
    expect(existsSync(marker)).toBe(true);
  });

  test("manifest 丢失但文件带 managed 标记：按 managed 恢复而不是当成用户技能", async () => {
    await syncBuiltinSkills();
    rmSync(manifestPath(), { force: true });

    const result = await syncBuiltinSkills();
    expect(result.status).toBe("synced");
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8")) as {
      slugs: string[];
    };
    expect(manifest.slugs.sort()).toEqual(BUILTIN_SKILLS.map((s) => s.name).sort());
    for (const skill of BUILTIN_SKILLS) {
      expect(readFileSync(join(systemSkillsDir(), skill.name, "SKILL.md"), "utf8")).toBe(
        skill.content,
      );
    }
  });

  test("版本一致但 manifest 含本版已移除的 managed slug：仍会清理", async () => {
    await syncBuiltinSkills();
    const stale = join(systemSkillsDir(), "stale-skill");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "SKILL.md"), "old\n", "utf8");
    writeFileSync(join(stale, BUILTIN_SKILL_MARKER), "stale-skill\n", "utf8");
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8")) as {
      version: string;
      slugs: string[];
    };
    writeFileSync(
      manifestPath(),
      JSON.stringify(
        { ...manifest, slugs: [...manifest.slugs, "stale-skill"] },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const result = await syncBuiltinSkills();
    expect(result.status).toBe("synced");
    if (result.status === "synced") {
      expect(result.removed).toContain("stale-skill");
    }
    expect(existsSync(stale)).toBe(false);
  });

  test("用户已有同名系统技能时不覆盖，并记入 userOwned", async () => {
    const userDir = join(systemSkillsDir(), "control-browser");
    mkdirSync(userDir, { recursive: true });
    const userContent = "---\nname: control-browser\ndescription: 用户自己的版本\n---\n\n用户规则。\n";
    writeFileSync(join(userDir, "SKILL.md"), userContent, "utf8");

    const result = await syncBuiltinSkills();
    expect(result.status).toBe("synced");
    if (result.status !== "synced") throw new Error("unreachable");
    expect(result.userOwned).toContain("control-browser");
    expect(readFileSync(join(userDir, "SKILL.md"), "utf8")).toBe(userContent);
    expect(existsSync(join(userDir, BUILTIN_SKILL_MARKER))).toBe(false);
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8")) as {
      slugs: string[];
    };
    expect(manifest.slugs).not.toContain("control-browser");
  });

  test("manifest 里的不安全 slug 不会触发目录删除", async () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(
      manifestPath(),
      JSON.stringify(
        {
          version: "old-version",
          syncedAt: "",
          slugs: ["../outside", "stale-skill"],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const result = await syncBuiltinSkills();
    expect(result.status).toBe("synced");
    expect(existsSync(outside)).toBe(true);
    if (result.status === "synced") {
      expect(result.removed).not.toContain("../outside");
    }
  });

  test("版本变化时重写 managed 文件并剪掉旧技能目录", async () => {
    const staleDir = join(systemSkillsDir(), "stale-skill");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, "SKILL.md"), "old\n", "utf8");
    writeFileSync(
      manifestPath(),
      JSON.stringify(
        { version: "old-version", syncedAt: "", slugs: ["stale-skill"] },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const result = await syncBuiltinSkills();
    expect(result.status).toBe("synced");
    if (result.status !== "synced") throw new Error("unreachable");
    expect(result.removed).toContain("stale-skill");
    expect(existsSync(staleDir)).toBe(false);
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8")) as {
      version: string;
    };
    expect(manifest.version).toBe(BUILTIN_SKILLS_VERSION);
  });
});
