/**
 * 会话拖拽规则（纯函数）：拖拽源门控 + 落点判定。
 *
 * 与 session-drag.tsx 的 DOM 管线解耦：指针事件只负责收集状态（谁在被拖、
 * 命中了哪个组头），这里决定「这行能不能开始拖」「这个组头能不能收」
 * 「是不是拖回了自己所属项目」。逻辑放在 lib 是为了能直接单测，不需要
 * 渲染侧栏或模拟指针。
 */

/** 组头判定所需的最小字段（ThreadListProjectGroup 的子集） */
export type SessionDropGroup = {
  cwd: string;
  projectId?: string;
  /** 远程项目：cwd 是远端机器上的路径 */
  remoteName?: string;
};

export type SessionDropTarget = {
  cwd: string;
  projectId?: string;
};

/**
 * 拖拽源门控：一行会话能否进入拖拽。
 *
 * 与 session-drag.tsx 的控制器入口同口径——控制器不再自己判 blocked，
 * 由这里单点决定，避免组件里的 `&&` 链和单测各写一份。
 * - 没有控制器（移动端抽屉、批量模式外的树）/ 非桌面：不可拖；
 * - 未落盘的草稿会话（无 sessionId）：没有后端身份可换绑；
 * - 运行中 / 有挂起审批与问题：流转中的工具参数按旧目录审阅；
 * - worktree 会话：后端明确拒绝换目录（resolve.ts setSessionCwd）。
 */
export function canStartSessionDrag(args: {
  hasController: boolean;
  desktop: boolean;
  batchActive: boolean;
  sessionId: string | null | undefined;
  running: boolean;
  hasPendingInteraction: boolean;
  worktreeId?: string | null;
}): boolean {
  return (
    args.hasController &&
    args.desktop &&
    !args.batchActive &&
    Boolean(args.sessionId) &&
    !args.running &&
    !args.hasPendingInteraction &&
    !args.worktreeId
  );
}

/**
 * 组头作为拖拽落点的有效目标；null = 不接收。
 *
 * 远程组头不接收：它的 cwd 是远端路径，本地会话拖过去会把 cwd 指向本地
 * 不存在的目录，还会清掉远程绑定（set_session_cwd 的换目录语义）。
 * 空 cwd 的兜底组同样不接收——没有可换绑的目标。
 */
export function sessionDropTarget(
  group: SessionDropGroup,
): SessionDropTarget | null {
  if (group.remoteName || !group.cwd) return null;
  return {
    cwd: group.cwd,
    ...(group.projectId ? { projectId: group.projectId } : {}),
  };
}

/**
 * 是否拖回了会话自己所属的项目（同目录语义，松手静默取消）。
 *
 * 共享同一 primary 的两个项目靠 projectId 区分：cwd 相同但项目不同仍是
 * 有效移动（换绑归属）。任一侧没有 projectId 时按「都没有」才算自己——
 * 老会话（无项目归属）拖到同 cwd 的项目卡是有效落点。
 */
export function isSameDropTarget(args: {
  ownCwd: string;
  ownProjectId: string | null;
  hitCwd: string | null;
  hitProjectId: string | null;
}): boolean {
  const { ownCwd, ownProjectId, hitCwd, hitProjectId } = args;
  if (!hitCwd || hitCwd !== ownCwd) return false;
  if (hitProjectId && ownProjectId) return hitProjectId === ownProjectId;
  return !hitProjectId && !ownProjectId;
}

/** 悬停高亮与松手落点的最终意图：null = 当前命中的组头不接收 */
export function resolveDropIntent(args: {
  ownCwd: string;
  ownProjectId: string | null;
  hitCwd: string | null;
  hitProjectId: string | null;
}): { cwd: string; projectId: string | null } | null {
  if (!args.hitCwd) return null;
  if (isSameDropTarget(args)) return null;
  return { cwd: args.hitCwd, projectId: args.hitProjectId };
}
