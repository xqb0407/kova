/**
 * 浏览器工具的技能门控（对应内置 control-browser 技能）。
 *
 * 工具面分成两组：
 * - 核心组（CORE_BROWSER_TOOL_NAMES，驱动/读页面：navigate/snapshot/tabs/
 *   click/type/press/scroll/hover/select/check/back/forward/reload/state/
 *   wait_for）：只受总开关管，**常驻工具表**（没有桌面交互面的 IM 轮次由
 *   tools.ts 另行排除，那里没有 <webview> 可驱动）。门控靠"模型先想到 use_skill"
 *   才生效，实测会话里模型看不到工具就直接退回 WebFetch，浏览器沦为调试
 *   专用；核心组常驻让 Web 任务至少有工具可试。
 * - 扩展组（console/network/evaluate/inject_css/fill_login/dialog/shot/
 *   resize/drag）：高权限/高成本通道，仍按技能门控。
 *
 * 扩展组的规则：
 * - 浏览器开关关闭 → 一律不下发；
 * - 内置 control-browser 技能生效但本线程还没通过 use_skill 加载它 → 不下发扩展组；
 * - 加载后（loadedSkills 里出现 control-browser）→ 下发；
 * - 用户**显式禁用**内置技能（enabled=false）→ 扩展组也不下发（核心组不受影响）；
 * - 技能不存在 / 被同名工作区技能遮蔽 / 手造同名非 managed 技能 → 视为这条
 *   门控装不上，回退旧行为（扩展组照常可用）；
 *
 * 核心组不看技能状态；注册门控由 tools.ts 在 buildTools 时读取；use_skill
 * 加载后由 sessions/resolve.ts 的 onSkillLoaded 回调重建工具表。
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadedSkillPaths, loadedSkills } from "../secrets/secrets";
import { BUILTIN_SKILL_MARKER } from "../skills/builtin-marker";
import { skillsSnapshot, type SkillsSnapshot } from "../skills/discovery";
import { getBrowserConfig } from "./browser-config";

export const CONTROL_BROWSER_SKILL = "control-browser";
/** 扩展组的门控标记：核心组常驻后 navigate 不再能代表门控状态。 */
export const BROWSER_EXTENDED_TOOL_MARKER = "browser_evaluate";

/** 核心组：只要浏览器总开关开着就常驻（见文件头注释的取舍）。 */
export const CORE_BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_tabs",
  "browser_open_tab",
  "browser_close_tab",
  "browser_focus_tab",
  "browser_click",
  "browser_type",
  "browser_press",
  "browser_hover",
  "browser_scroll",
  "browser_select",
  "browser_check",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_state",
  "browser_wait_for",
]);

/** 核心组是否下发：只看总开关，技能是否生效/加载都不影响。 */
export function browserCoreToolsAllowed(): boolean {
  return getBrowserConfig().enabled;
}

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
 * 按名字找内置系统技能条目，只看名字/来源/managed 标记与「是否被遮蔽」，
 * 不关心 enabled——启用与显式禁用两条分支共用同一套筛选。
 * browser / computer 两套工具门控共用；名字不同、规则相同。
 */
function findManagedSkillEntry(
  snapshot: SkillsSnapshot,
  name: string,
  wantEnabled: boolean,
): SkillEntry | null {
  return (
    snapshot.entries.find(
      (entry) =>
        entry.scope === "system" &&
        entry.name === name &&
        entry.enabled === wantEnabled &&
        !entry.shadowed &&
        !entry.disableModelInvocation &&
        hasBuiltinSkillMarker(entry),
    ) ?? null
  );
}

/**
 * 按名字找「生效的内置系统技能」条目（启用、未被遮蔽、带 managed 标记）。
 * browser / computer 两套工具门控共用；名字不同、规则相同。
 */
export function findBuiltinSkillEntry(
  snapshot: SkillsSnapshot,
  name: string,
): SkillEntry | null {
  return findManagedSkillEntry(snapshot, name, true);
}

/**
 * 用户**显式禁用**的同名内置技能条目（启用=false；仍要求 managed 标记与未遮蔽）。
 * 与「根本没 seed / 被同名技能遮蔽 / 手造同名非 managed 技能」区分开：前者是
 * 用户明确说「不要这东西」，后者只是这条门控装不上，不该连带拿掉能力。
 */
export function findDisabledBuiltinSkillEntry(
  snapshot: SkillsSnapshot,
  name: string,
): SkillEntry | null {
  return findManagedSkillEntry(snapshot, name, false);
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
 * **扩展组**（console/network/evaluate 等）是否应该下发；核心组见
 * browserCoreToolsAllowed。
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
  const entry = findControlBrowserSkillEntry(snapshot);
  if (entry) return controlBrowserSkillLoaded(input.threadId, entry.path);
  // 用户显式禁用了内置技能：目录里已经读不到使用说明，扩展组（evaluate /
  // console / fill_login 等）不再下发——没有说明的高危通道不如不给。核心组
  // 不受影响（见 browserCoreToolsAllowed）。
  // 注：设置页里内置技能卡片是锁死的（builtinManaged → Switch disabled），
  // 正常拼不出 disabled；这条分支防的是旧数据/手改与将来解锁开关。
  if (findDisabledBuiltinSkillEntry(snapshot, CONTROL_BROWSER_SKILL)) return false;
  // 其余「找不到生效条目」的情况：未 seed（旧版本 / standalone / ACP）、被
  // 同名工作区/插件技能遮蔽、手造同名非 managed 技能——保持旧回退：能力不消失。
  return true;
}
