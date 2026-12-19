/**
 * 电脑控制工具的技能门控（对应内置 computer-use 技能）。
 *
 * 与 browser-skill.ts 的 control-browser 门控同一套规则：
 * - 电脑控制总开关关闭 → 一律不下发（硬门，见 computer-config.ts）；
 * - 内置 computer-use 技能不存在 / 被用户禁用 / 被同名工作区技能遮蔽 →
 *   视为用户不启用该门控，回退旧行为（总开关开着工具就照常可用）；
 * - 内置技能生效但本线程还没通过 use_skill 加载它 → 不下发 computer_*；
 * - 加载后（按内置技能文件路径核对台账）→ 下发。
 *
 * 注册门控由 tools.ts 在 buildTools 时读取；use_skill 加载后由
 * sessions/resolve.ts 的 SkillLoadedCallback 重建工具表。
 */
import { loadedSkillPaths, loadedSkills } from "../secrets/secrets";
import { skillsSnapshot, type SkillsSnapshot } from "../skills/discovery";
import { getComputerConfig } from "./computer-config";
import { findBuiltinSkillEntry } from "./browser-skill";

export const CONTROL_COMPUTER_SKILL = "computer-use";
/** 判断当前工具表里是否存在电脑控制工具时用的稳定标记。 */
export const COMPUTER_TOOL_MARKER = "computer_windows";

type SkillEntry = SkillsSnapshot["entries"][number];

/** 找到生效的内置 computer-use 系统技能条目（启用、未被遮蔽、由本应用 seed）。 */
export function findControlComputerSkillEntry(
  snapshot: SkillsSnapshot,
): SkillEntry | null {
  return findBuiltinSkillEntry(snapshot, CONTROL_COMPUTER_SKILL);
}

/**
 * 当前线程是否已经通过 use_skill 加载过 computer-use。
 * 传入内置技能路径时只认该路径：同名插件/工作区技能不能解锁门控。
 */
export function controlComputerSkillLoaded(
  threadId: string,
  skillPath?: string,
): boolean {
  if (skillPath) return loadedSkillPaths(threadId).includes(skillPath);
  return loadedSkills(threadId).includes(CONTROL_COMPUTER_SKILL);
}

/**
 * 当前线程是否应该拿到 computer_* 工具。
 * 传入 snapshot 可复用调用方已经算好的技能快照（buildTools / reloadSkills）。
 */
export function computerToolsAllowed(input: {
  cwd: string;
  externalDirs: readonly string[];
  threadId: string;
  snapshot?: SkillsSnapshot;
}): boolean {
  if (!getComputerConfig().enabled) return false;
  const snapshot = input.snapshot ?? skillsSnapshot(input.cwd, input.externalDirs);
  // 没有内置门控技能：保持旧行为（兼容未 seed / 用户禁用 / 同名遮蔽）。
  const entry = findControlComputerSkillEntry(snapshot);
  if (!entry) return true;
  return controlComputerSkillLoaded(input.threadId, entry.path);
}
