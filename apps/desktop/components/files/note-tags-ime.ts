/**
 * 标签输入框的输入法回车判定（纯函数，单测覆盖）。
 *
 * WKWebView / 部分 Chromium 组合输入下，回车确认候选词的 keydown 可能带
 * `isComposing=false`，或在 `compositionend` 之后才送达；只判断
 * `isComposing/keyCode===229` 会把「确认候选词」误当成「提交标签」。
 * 与聊天输入框同一套规则（见 agent-thread/composer.tsx）：
 * - 组合中的 Enter：不提交，只记下这次候选词确认走的是 Enter；
 * - 组合结束 120ms 内紧跟的普通 Enter：确实是同一次确认的回声，吞掉；
 * - 其余 Enter 才是提交标签。
 */

export const IME_ENTER_ECHO_MS = 120;

export type TagEnterAction = "ignore" | "swallow" | "add" | "none";

export function tagEnterAction(args: {
  key: string;
  isComposing: boolean;
  keyCode: number;
  /** 组合期间是否见过 Enter（= 候选词靠 Enter 确认） */
  composingEnterSeen: boolean;
  /** 距离最近一次 compositionend 的毫秒数；从未组合过为 null */
  msSinceCompositionEnd: number | null;
}): TagEnterAction {
  if (args.key !== "Enter") return "none";
  if (args.isComposing || args.keyCode === 229) return "ignore";
  if (
    args.composingEnterSeen &&
    args.msSinceCompositionEnd !== null &&
    args.msSinceCompositionEnd <= IME_ENTER_ECHO_MS
  ) {
    return "swallow";
  }
  return "add";
}
