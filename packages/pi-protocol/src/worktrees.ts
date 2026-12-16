import { z } from "zod";

/** 宿主验证过的任务执行位置；projectId 是归属，path 才是工具执行根。 */
export const sessionWorktreeSchema = z.looseObject({
  id: z.string(),
  repoRoot: z.string(),
  path: z.string(),
  base: z.string(),
  baseCommit: z.string(),
  branch: z.string().optional(),
  status: z.enum(["active", "trashed", "missing", "creating"]),
});

export type SessionWorktree = z.infer<typeof sessionWorktreeSchema>;

export type WorktreeSessionRequest = {
  /** 同一草稿重试复用；宿主据此找回已创建目录及会话。 */
  requestId: string;
  projectId?: string;
  worktreeId?: string;
  repoRoot?: string;
  base?: string;
  includeUncommitted?: boolean;
  name?: string;
};

export type PreparedWorktreeSession = {
  sessionId: string;
  existing: boolean;
  projectId?: string;
  worktree: SessionWorktree;
  warnings: string[];
};
