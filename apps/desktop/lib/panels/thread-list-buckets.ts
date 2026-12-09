/**
 * 侧栏项目分组：置顶会话跳出所属项目/目录后，为空分组保留落点。
 *
 * 背景：会话置顶后会平铺进「置顶」区，不再出现在项目卡内；如果项目下
 * 只有这一条会话，按旧逻辑这个项目分组根本不会被创建，项目卡随之从
 * 侧栏消失（取消置顶又回来）。这里返回一张空占位卡，让项目卡留在
 * 原位，展开时由 UI 显示「会话已置顶」而不是「还没有会话」。
 */

export type PinnedSessionPlaceholder = {
  key: string;
  cwd: string;
  projectId?: string;
  indices: [];
  hideEmptyHint: true;
};

/** 项目分组键：有实体 id 用 id，旧会话/无归属用规范化目录 */
export function threadBucketKey(
  boundProjectId: string | undefined,
  cwd: string,
): string {
  return boundProjectId ? `project:${boundProjectId}` : `cwd:${cwd}`;
}

export function pinnedSessionPlaceholderBucket(
  args: {
    boundProjectId?: string;
    /** 会话记录的 cwd */
    cwd: string;
    /** 项目实体存在时的 primary 目录（规范目录可能与会话 cwd 不同） */
    primaryCwd?: string;
  },
  existingKeys: { has(key: string): boolean },
): PinnedSessionPlaceholder | null {
  const key = threadBucketKey(args.boundProjectId, args.cwd);
  if (existingKeys.has(key)) return null;
  return {
    key,
    cwd: args.primaryCwd || args.cwd,
    ...(args.boundProjectId ? { projectId: args.boundProjectId } : {}),
    indices: [],
    hideEmptyHint: true,
  };
}
