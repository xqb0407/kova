/**
 * 内置技能同步：把随应用打包的 control-browser / web-gui-tester 写入系统技能目录。
 *
 * 为什么不走插件：
 * - 插件要用户去市场安装/启用，浏览器自动化是内置能力，应该零安装；
 * - 原生 browser_* 工具由宿主提供，插件清单只能声明技能/MCP，无法直接调用；
 * - 系统技能目录本来就参与 skills 发现，use_skill 按需读取正文。
 *
 * 安全边界：
 * - 只覆盖 manifest 记录过的 managed 文件；用户手工创建的同名系统技能不覆盖；
 * - 版本变化时清理上一版 managed、这一版不再包含的目录；
 * - 失败非致命：记日志，浏览器工具门控会因技能缺失回退旧行为。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILTIN_SKILLS, BUILTIN_SKILLS_VERSION } from "./builtin.generated";
import { BUILTIN_SKILL_MARKER } from "./builtin-marker";
import { systemSkillsDir } from "./discovery";
import { logAt, logErr } from "../log";

const MANIFEST_FILE = ".kova-builtin-skills.json";
/** 与技能 loader 的 name 规则一致：manifest 里的 slug 只允许安全目录名。 */
const SAFE_MANAGED_SLUG = /^[a-z0-9-]+$/;

type BuiltinSkillsManifest = {
  version: string;
  syncedAt: string;
  /** 本应用实际写入并管理的技能目录名 */
  slugs: string[];
  /** 用户已有同名文件、因此被跳过的内置技能 */
  userOwned?: string[];
};

function safeSlug(value: unknown): value is string {
  return typeof value === "string" && SAFE_MANAGED_SLUG.test(value);
}

function manifestPath(dir: string): string {
  return join(dir, MANIFEST_FILE);
}

function skillFile(dir: string, name: string): string {
  return join(dir, name, "SKILL.md");
}

function readManifest(dir: string): BuiltinSkillsManifest | null {
  try {
    const raw = readFileSync(manifestPath(dir), "utf8");
    const parsed = JSON.parse(raw) as Partial<BuiltinSkillsManifest>;
    if (typeof parsed.version !== "string" || !Array.isArray(parsed.slugs)) {
      return null;
    }
    return {
      version: parsed.version,
      syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : "",
      slugs: parsed.slugs.filter(safeSlug),
      userOwned: Array.isArray(parsed.userOwned)
        ? parsed.userOwned.filter(safeSlug)
        : undefined,
    };
  } catch {
    return null;
  }
}

export type BuiltinSkillsSyncResult =
  | {
      status: "synced";
      version: string;
      skills: number;
      removed: string[];
      userOwned: string[];
    }
  | { status: "skipped"; version: string; skills: number }
  | { status: "failed"; error: string };

/** 同步一次；启动时调用，幂等。 */
export async function syncBuiltinSkills(): Promise<BuiltinSkillsSyncResult> {
  const dir = systemSkillsDir();
  try {
    const previous = readManifest(dir);
    const currentNames = new Set(BUILTIN_SKILLS.map((skill) => skill.name));
    const previousManaged = new Set(previous?.slugs ?? []);
    const allFilesPresent = BUILTIN_SKILLS.every(
      (skill) =>
        existsSync(skillFile(dir, skill.name)) &&
        (!previousManaged.has(skill.name) ||
          existsSync(join(dir, skill.name, BUILTIN_SKILL_MARKER))),
    );
    // manifest 版本相同但记录里还有本版已移除的 managed slug：不能直接跳过，
    // 否则这些旧目录永远不会被清理。
    const hasStaleManaged =
      previous?.slugs.some((slug) => !currentNames.has(slug)) ?? false;
    if (previous?.version === BUILTIN_SKILLS_VERSION && allFilesPresent && !hasStaleManaged) {
      return { status: "skipped", version: BUILTIN_SKILLS_VERSION, skills: BUILTIN_SKILLS.length };
    }

    mkdirSync(dir, { recursive: true });
    const managed: string[] = [];
    const userOwned: string[] = [];

    for (const skill of BUILTIN_SKILLS) {
      const targetDir = join(dir, skill.name);
      const targetFile = skillFile(dir, skill.name);
      const targetMarker = join(targetDir, BUILTIN_SKILL_MARKER);
      // 用户已有同名系统技能、且没有 managed 标记：保留用户文件。
      // 有标记的目录即使 manifest 丢了也按 managed 恢复，避免一次 manifest
      // 写入失败后把内置技能永久当成用户技能、再也不会更新。
      if (
        existsSync(targetFile) &&
        !previousManaged.has(skill.name) &&
        !existsSync(targetMarker)
      ) {
        userOwned.push(skill.name);
        logAt(
          "event",
          `builtin-skills: keep user-owned system skill "${skill.name}" (not overwritten)`,
        );
        continue;
      }
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(targetFile, skill.content, "utf8");
      // managed 标记：浏览器门控只认带标记的内置技能，用户手工创建的同名
      // 系统技能不会被误当成 control-browser。
      writeFileSync(targetMarker, `${skill.name}\n`, "utf8");
      managed.push(skill.name);
    }

    // 只删除上一版由本应用管理的、这一版不再包含的技能目录。
    const removed: string[] = [];
    for (const stale of previous?.slugs ?? []) {
      if (currentNames.has(stale)) continue;
      removed.push(stale);
      try {
        rmSync(join(dir, stale), { recursive: true, force: true });
      } catch (err) {
        logErr("builtin-skills: prune stale skill failed:", stale, err);
      }
    }

    const next: BuiltinSkillsManifest = {
      version: BUILTIN_SKILLS_VERSION,
      syncedAt: new Date().toISOString(),
      slugs: managed,
      ...(userOwned.length > 0 ? { userOwned } : {}),
    };
    writeFileSync(manifestPath(dir), JSON.stringify(next, null, 2) + "\n", "utf8");
    return {
      status: "synced",
      version: BUILTIN_SKILLS_VERSION,
      skills: managed.length,
      removed,
      userOwned,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logErr("builtin-skills: sync failed:", message);
    return { status: "failed", error: message };
  }
}
