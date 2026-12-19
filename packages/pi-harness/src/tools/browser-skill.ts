/**
 * 浏览器工具的技能门控（对应内置 control-browser 技能）。
 *
 * 规则：
 * - 浏览器开关关闭 → 一律不下发；
 * - 内置 control-browser 技能不存在 / 被用户禁用 / 被同名工作区技能遮蔽 →
 *   视为用户不启用该门控，回退旧行为（浏览器工具照常可用）；
 * - 内置技能生效但本线程还没通过 use_skill 加载它 → 不下发 browser_*；
 * - 加载后（loadedSkills 里出现 control-browser）→ 下发。
 *
 * 注册门控由 tools.ts 在 buildTools 时读取；use_skill 加载后由
 * sessions/resolve.ts 的 onSkillLoaded 回调重建工具表。
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadedSkillPaths, loadedSkills } from "../secrets/secrets";
import { BUILTIN_SKILL_MARKER } from "../skills/builtin-marker";
import { skillsSnapshot, type SkillsSnapshot } from "../skills/discovery";
import { getBrowserConfig } from "./browser-config";

export const CONTROL_BROWSER_SKILL = "control-browser";
/** 判断当前工具表里是否存在浏览器工具时用的稳定标记（navigate 始终存在）。 */
export const BROWSER_TOOL_MARKER = "browser_navigate";

type SkillEntry = SkillsSnapshot["entries"][number];

/** 系统层同名技能很多是用户手工创建的；只认 seed 写入的 managed 标记。 */
export function hasBuiltinSkillMarker(entry: SkillEntry): boolean {
  try {
    return existsSync(join(dirname(entry.path), BUILTIN_SKILL_MARKER));
  } catch {
    return false;
  }
}

/**
 * 按名字找「生效的内置系统技能」条目（启用、未被遮蔽、带 managed 标记）。
 * browser / computer 两套工具门控共用；名字不同、规则相同。
 */
export function findBuiltinSkillEntry(
  snapshot: SkillsSnapshot,
  name: string,
): SkillEntry | null {
  return (
    snapshot.entries.find(
      (entry) =>
        entry.scope === "system" &&
        entry.name === name &&
        entry.enabled &&
        !entry.shadowed &&
        !entry.disableModelInvocation &&
        hasBuiltinSkillMarker(entry),
    ) ?? null
  );
}

/** 找到生效的内置 control-browser 系统技能条目（启用、未被遮蔽、带 managed 标记）。 */
export function findControlBrowserSkillEntry(
  snapshot: SkillsSnapshot,
): SkillEntry | null {
  return findBuiltinSkillEntry(snapshot, CONTROL_BROWSER_SKILL);
}

/** 内置 control-browser 技能是否处于“生效”状态（启用、未被遮蔽、由本应用 seed）。 */
export function controlBrowserSkillActive(snapshot: SkillsSnapshot): boolean {
  return findControlBrowserSkillEntry(snapshot) !== null;
}

/**
 * 当前线程是否已经通过 use_skill 加载过 control-browser。
 * 传入内置技能路径时只认该路径：同名插件/工作区技能不能解锁系统内置门控。
 */
export function controlBrowserSkillLoaded(
  threadId: string,
  skillPath?: string,
): boolean {
  if (skillPath) return loadedSkillPaths(threadId).includes(skillPath);
  return loadedSkills(threadId).includes(CONTROL_BROWSER_SKILL);
}

/**
 * 当前线程是否应该拿到 browser_* 工具。
 * 传入 snapshot 可复用调用方已经算好的技能快照（buildTools / reloadSkills）。
 */
export function browserToolsAllowed(input: {
  cwd: string;
  externalDirs: readonly string[];
  threadId: string;
  snapshot?: SkillsSnapshot;
}): boolean {
  if (!getBrowserConfig().enabled) return false;
  const snapshot = input.snapshot ?? skillsSnapshot(input.cwd, input.externalDirs);
  // 没有内置门控技能：保持旧行为（兼容未 seed / 用户禁用 / 同名遮蔽）。
  const entry = findControlBrowserSkillEntry(snapshot);
  if (!entry) return true;
  return controlBrowserSkillLoaded(input.threadId, entry.path);
}
