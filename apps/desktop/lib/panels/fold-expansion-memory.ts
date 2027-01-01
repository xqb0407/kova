"use client";

/**
 * 内层折叠展开状态记忆（仅服务轮次折叠内部的过程子树）。
 *
 * 为什么需要：外层「已工作 X」过程面板收起时，Base UI 卸载内部组件（keepMounted=false），
 * 思考块 / 工具组 / 工具行里的本地 userOpen state 随之丢失；用户重新点开外层时，之前
 * 展开过的内容全部回到默认收起——观感上像是「一闪，刚展开的东西变了」。
 *
 * 设计边界：
 * - 只在 TurnProcess 提供的 TurnFoldMemoryContext 作用域内生效（键 = scopedTurnKey），
 *   不在轮过程里的折叠（设置页、侧栏、子代理独立面板等）完全走原有本地 state，不受影响。
 * - 只记用户在窗口内的手动开合结果（含 defaultOpen 的初始值首次挂载时不写表，避免
 *   把一次性自动展开固化成用户偏好），键 = 折叠自身的稳定 id（toolCallId / timingKey）。
 * - 会话删除时随 turn 前缀清理（可选；Map 上限保护，超出淘汰最久未访问）。
 */
import { createContext, useContext } from "react";

export type TurnFoldMemoryApi = {
  /** 读取内层折叠记忆（未点过返回 undefined，回落组件默认态） */
  read: (id: string) => boolean | undefined;
  /** 写入用户手动开合结果 */
  write: (id: string, open: boolean) => void;
};

const TurnFoldMemoryContext = createContext<TurnFoldMemoryApi | null>(null);
export const TurnFoldMemoryProvider = TurnFoldMemoryContext.Provider;
export const useTurnFoldMemory = (): TurnFoldMemoryApi | null =>
  useContext(TurnFoldMemoryContext);

const stores = new Map<string, Map<string, boolean>>();
const MAX_SCOPES = 128;
const MAX_PER_SCOPE = 256;

const getBucket = (scopeKey: string): Map<string, boolean> => {
  const hit = stores.get(scopeKey);
  if (hit) {
    // 触碰刷新 LRU
    stores.delete(scopeKey);
    stores.set(scopeKey, hit);
    return hit;
  }
  const next = new Map<string, boolean>();
  stores.set(scopeKey, next);
  while (stores.size > MAX_SCOPES) {
    const oldest = stores.keys().next().value;
    if (!oldest) break;
    stores.delete(oldest);
  }
  return next;
};

export function createTurnFoldMemory(scopeKey: string): TurnFoldMemoryApi {
  return {
    read: (id) => stores.get(scopeKey)?.get(id),
    write: (id, open) => {
      if (!id) return;
      const bucket = getBucket(scopeKey);
      bucket.delete(id);
      bucket.set(id, open);
      while (bucket.size > MAX_PER_SCOPE) {
        const oldest = bucket.keys().next().value;
        if (oldest === undefined) break;
        bucket.delete(oldest);
      }
    },
  };
}

/** 测试钩子：清空全部记忆（不对外暴露给业务组件）。 */
export function resetTurnFoldMemoryForTest(): void {
  stores.clear();
}
