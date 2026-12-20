/**
 * 团队 agent 的吉祥物状态映射（纯函数，便于单测）。
 *
 * Aora Bot 的 44 态角色机里挑与团队生命周期语义最接近的一组：
 * 启动→spawning、工作中→working、等用户→alerting、完成→happy、失败→sad、
 * 停止/中断→drowsy。映射刻意只做「运行/需要人/终态」三类区分——头像太小，
 * 再多细节读不出来。
 */

const STATUS_STATE: Record<string, string> = {
  starting: "spawning",
  running: "working",
  needs_attention: "alerting",
  idle: "idle",
  paused: "drowsy",
  completed: "happy",
  failed: "sad",
  stopped: "drowsy",
  interrupted: "drowsy",
};

/** 成员状态 → Aora 动画态（未知状态回 idle）。 */
export function teamMemberAvatarState(status: string | undefined): string {
  return (status && STATUS_STATE[status]) || "idle";
}

/** 成员配色池：避开 red（在 Kova 里是危险/失败语义）与黑/白。 */
const AVATAR_COLORS = [
  "blue",
  "violet",
  "green",
  "sage",
  "orange",
  "cyan",
  "pink",
  "clay",
] as const;

function hashName(value: string): number {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return hash;
}

/** 成员名 → 稳定的吉祥物身份（id 决定 shape，配色从固定池里确定性取）。 */
export function teamMemberAvatarAgent(name: string): {
  id: string;
  name: string;
  color: string;
} {
  const id = name.trim() || "teammate";
  const color = AVATAR_COLORS[hashName(id) % AVATAR_COLORS.length]!;
  return { id: `kova-team-${id}`, name: id, color };
}
