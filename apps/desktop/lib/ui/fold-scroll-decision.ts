/**
 * 折叠动画期间的回钉决策（纯函数，便于单测）。
 *
 * 背景：折叠块开合会改变聊天视口里内容的总高度。浏览器有个硬规则——
 * 滚动位置超出新的可滚动上限时会被**夹取**（直接改成上限值，位置信息
 * 就此丢失）。所以「内容在阅读位置下方变矮」时，视口位置会被拉走一截；
 * 等内容长回来，如果这时再把位置写回原值，视口就会**猛地跳一截**——
 * 这就是用户说的「被拉下来又被拉回去」。
 *
 * 三种结果：
 *  · pin  —— 钉位可达：把位置写回钉位（阅读位置原样不动）。
 *  · lost —— 钉位不可达（内容已经比钉位还矮）：位置已被浏览器夹走，
 *            硬写没有意义（写完立刻被夹掉），而且内容长回来后那次
 *            写入会突然生效 → 又被拉回去。本段动画就此放手。
 *  · none —— 什么都不做（用户自己滚过了 / 位置本来就是钉位 / 已放手）。
 */

export type FoldRepinDecision = "none" | "pin" | "lost";

export interface FoldRepinInput {
  /** 动画开始时的滚动位置（钉位） */
  pinnedTop: number;
  /** 当前可滚动上限 = scrollHeight - clientHeight */
  maxTop: number;
  /** 当前滚动位置 */
  scrollTop: number;
  /** 动画期间用户自己滚过 */
  userInterrupted: boolean;
  /** 本段动画已经放手过（位置被夹走后不再回钉） */
  positionLost: boolean;
}

/** 位置容差：亚像素误差不算"位置变了" */
const EPS = 0.5;

export const decideFoldRepin = (input: FoldRepinInput): FoldRepinDecision => {
  if (input.userInterrupted || input.positionLost) return "none";
  if (Math.abs(input.scrollTop - input.pinnedTop) <= EPS) return "none";
  // 钉位可达 → 写回去（补完垫片之后，范围已经容得下钉位）
  if (input.pinnedTop <= input.maxTop + 1) return "pin";
  // 钉位不可达 → 位置已经被浏览器夹走
  return "lost";
};
