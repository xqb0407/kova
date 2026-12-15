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
  /** 执行目录/回收站目录是否仍在磁盘上。trashed 但 exists=false 表示
   *  trash 已被外部清理（或目录是外部删除后登记的），此时不可恢复；
   *  旧宿主不返回该字段（undefined = 未知，按可恢复处理）。 */
  exists: z.boolean().optional(),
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
