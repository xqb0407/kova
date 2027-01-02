"use client";

import { createContext, useContext, useRef, type RefObject } from "react";

/**
 * 组内「新步骤入场」动画门控（CSS `step-arrive`：opacity 0 + blur 4px → 就位）。
 *
 * 为什么不能只看 `data-live`：折叠组收起时内容整块卸载，展开时整组行一起
 * 重挂——只按 data-live 命中会把所有行都当「新到达」重播一遍 blur-in（展开
 * 时看见整块从模糊变清晰）。这里用提交批次区分：
 * - `suppress=true`：组刚挂载/刚展开的那次提交——同帧挂载的整组行都不播；
 * - `suppress=false`：组已经开着之后的后续提交——新追加的行才播。
 * 由 ToolGroupRoot 在布局阶段提交后复位 `suppress`，决定只看行挂载的那次渲染。
 */
export type GroupArrivalState = {
  /** 组还在长（与 data-live 同义） */
  live: boolean;
  /** 本次提交是否压制入场动画（挂载即展开 / 刚展开的那一帧为 true） */
  suppress: boolean;
};

export const GroupArrivalContext = createContext<RefObject<GroupArrivalState> | null>(
  null,
);

/** 纯判定（行首次挂载的渲染期调用）：是否播放入场动画 */
export function shouldPlayGroupArrival(
  gate: GroupArrivalState | null | undefined,
): boolean {
  return !!gate && gate.live && !gate.suppress;
}

/** 行组件首次挂载时调用：返回这一行是否应播入场动画（之后不再随状态变化） */
export function useGroupArrivalAnimation(): boolean {
  const gateRef = useContext(GroupArrivalContext);
  const decided = useRef<boolean | null>(null);
  if (decided.current === null) {
    decided.current = shouldPlayGroupArrival(gateRef?.current);
  }
  return decided.current ?? false;
}
