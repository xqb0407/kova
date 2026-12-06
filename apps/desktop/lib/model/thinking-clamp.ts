import {
  THINKING_LEVELS,
  type ThinkingLevel,
} from "@/lib/settings/thinking-settings";

/**
 * 把档位收敛到模型支持集里最近的一档（与 pi-ai clampThinkingLevel 同语义：
 * 优先向上找更高档，没有则向下找，仍无则取支持集里最低的一档）。
 *
 * 对话页的线程档位是全局/会话记忆，可能高于当前模型的支持集——例如默认
 * 「最高」、模型最高只到「高」。显示层必须按这个结果落位，否则
 * `levels.indexOf(thinkingLevel)` 返回 -1 会被折成第 0 档「关闭」，与实际
 * 下发的 pi-ai 钳制值不一致。
 *
 * supported 为 undefined 表示目录未加载/未知，不做收窄；空数组 = 只剩 off。
 */
export function clampThinkingLevelToSupported(
  level: ThinkingLevel,
  supported: readonly ThinkingLevel[] | undefined,
): ThinkingLevel {
  if (!supported || supported.length === 0) return level;
  if (supported.includes(level)) return level;

  const requested = THINKING_LEVELS.indexOf(level);
  for (let i = requested + 1; i < THINKING_LEVELS.length; i++) {
    if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
  }
  for (let i = requested - 1; i >= 0; i--) {
    if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
  }
  return THINKING_LEVELS.find((candidate) => supported.includes(candidate)) ?? "off";
}
