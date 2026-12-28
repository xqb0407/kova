/**
 * 应用外观主题工具的技能门控（对应内置 app-theme 技能）。
 *
 * 与 browser/computer 的技能门控同一形状，但更严格：
 * - 只认 seed 写入的系统内置技能（managed 标记 + 启用 + 未遮蔽 + 可模型调用）；
 * - 本线程必须已经通过 use_skill 加载过该技能的**内置文件路径**；
 * - 找不到内置条目时整组不下发——没有说明的主题改写工具不该出现，
 *   不做浏览器式的“回退旧行为”；
 * - IM / ACP / 无桌面 UI 的形态直接排除：主题桥只驱动 Electron 主窗口。
 */
import { isAcpRuntime } from "../acp/runtime";
import { hasDesktopUi } from "../runtime-mode";
import { loadedSkillPaths } from "../secrets/secrets";
import { isImThread } from "../sessions/im-thread";
import { skillsSnapshot, type SkillsSnapshot } from "../skills/discovery";
import { findBuiltinSkillEntry } from "./browser-skill";

export const APP_THEME_SKILL = "app-theme";

/** 找到生效的内置 app-theme 系统技能条目（启用、未遮蔽、带 managed 标记）。 */
export function findAppThemeSkillEntry(
  snapshot: SkillsSnapshot,
): SkillsSnapshot["entries"][number] | null {
  return findBuiltinSkillEntry(snapshot, APP_THEME_SKILL);
}

/**
 * 当前线程是否应该拿到 theme_* 工具。
 * 传入 snapshot 可复用 buildTools / reloadSkills 已经算好的技能快照。
 */
export function themeToolsAllowed(input: {
  cwd: string;
  externalDirs: readonly string[];
  threadId: string;
  snapshot?: SkillsSnapshot;
}): boolean {
  if (!hasDesktopUi() || isAcpRuntime() || isImThread(input.threadId)) {
    return false;
  }
  const snapshot =
    input.snapshot ?? skillsSnapshot(input.cwd, [...input.externalDirs]);
  const entry = findAppThemeSkillEntry(snapshot);
  if (!entry) return false;
  // 只认内置文件的加载台账：同名工作区/插件技能不能解锁这组宿主工具。
  return loadedSkillPaths(input.threadId).includes(entry.path);
}
