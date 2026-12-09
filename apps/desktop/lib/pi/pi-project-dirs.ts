"use client";

/**
 * 项目虚拟目录（多代码工程合并）的前端只读 API。
 *
 * 事实源在项目实体表（sidecar 的 projects/project_folders）；文件夹的增删
 * 统一走「编辑项目」表单的 saveProject，不再从这里写。文件树切根时读取
 * 当前项目的 roots 即可。
 */
import { piSessionWorktreeMap } from "./pi-thread-adapter";
import {
  piRequest,
  type PiExternalDir,
  type PiProjectDirsResponse,
} from "@/lib/pi/pi-bridge";

export type ProjectDirsInfo = {
  /** 项目主目录（会话 cwd 的默认归属） */
  main: string;
  /** main + 附加根（main 在首位） */
  roots: PiExternalDir[];
  /** 针对请求 cwd 的生效附加目录（cwd 是某个根时排除自己） */
  dirs: PiExternalDir[];
  /** 当前不存在的根路径（配置保留，提示词/检索跳过） */
  missing: string[];
};

function toInfo(res: PiProjectDirsResponse): ProjectDirsInfo {
  return {
    main: res.main,
    roots: res.roots,
    dirs: res.dirs,
    missing: res.missing ?? [],
  };
}

export async function fetchProjectDirs(
  cwd: string,
  projectId?: string,
): Promise<ProjectDirsInfo> {
  // worktree 会话：主根 = worktree 目录；附加根沿用原项目（repoRoot 归属）
  // 的清单——附加目录是宿主上的共享目录，不在 worktree 内，主进程
  // resolveRoot 本来就放行项目 folders，文件树可以照常切换浏览。
  // 此前直接短路成单根（label "Worktree"），多项目工作区的附加目录在
  // worktree 会话里永远切不过去。
  const worktree = [...piSessionWorktreeMap.values()].find(
    (entry) => entry.path === cwd,
  );
  if (worktree) {
    const base = await piRequest<PiProjectDirsResponse>({
      type: "get_project_dirs",
      cwd: worktree.repoRoot,
    }).catch(() => null);
    const info = base ? toInfo(base) : null;
    // 附加根：原项目的生效附加目录（排除 worktree 自身与原主目录，原主目录
    // 是另一份检出，混进切换器容易改错树）
    const extra = (info?.dirs ?? []).filter((dir) => dir.path !== cwd);
    const missing = new Set(info?.missing ?? []);
    if (worktree.status !== "active") missing.add(cwd);
    return {
      main: cwd,
      roots: [
        { path: cwd, label: worktree.branch ?? "Worktree" },
        ...extra,
      ],
      dirs: extra,
      missing: [...missing],
    };
  }
  const res = await piRequest<PiProjectDirsResponse>({
    type: "get_project_dirs",
    cwd,
    ...(projectId ? { projectId } : {}),
  });
  return toInfo(res);
}
