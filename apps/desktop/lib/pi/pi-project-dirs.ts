"use client";

/**
 * 项目虚拟目录（多代码工程合并）的前端只读 API。
 *
 * 事实源在项目实体表（sidecar 的 projects/project_folders）；文件夹的增删
 * 统一走「编辑项目」表单的 saveProject，不再从这里写。文件树切根时读取
 * 当前项目的 roots 即可。
 */
import { piSessionWorktreeMap } from "./pi-thread-adapter";
import { addPiChannelListener, type PiChannel } from "@/lib/pi/pi-channel";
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

/** 按 cwd 缓存的生效根查询（含在途请求合并） */
const rootsCache = new Map<string, Promise<string[]>>();
const rootsInvalidationListeners = new Set<() => void>();

/**
 * 会话的生效根（主根 + 附加根）：产物卡的界内/界外判定用——界外文件实时
 * 打开必被主进程 resolveRoot 拦，出卡只会得到点开报错的半残按钮。模块级
 * 缓存放缓每轮一张卡的重复往返（同源的展示新鲜度，和文件树只在打开时拉
 * 一次一致）；项目配置变更/通道换代时由下方监听清空重拉。
 */
export function fetchTrustedRoots(cwd: string): Promise<string[]> {
  let pending = rootsCache.get(cwd);
  if (!pending) {
    pending = fetchProjectDirs(cwd)
      .then((info) => info.roots.map((root) => root.path))
      .catch((error) => {
        rootsCache.delete(cwd);
        throw error;
      });
    rootsCache.set(cwd, pending);
  }
  return pending;
}

/** 清空生效根缓存并通知挂着的展示端重查 */
function clearRootsCache(): void {
  rootsCache.clear();
  for (const listener of [...rootsInvalidationListeners]) listener();
}

/** 根缓存失效订阅（projects_changed / 通道换代）：展示端据此重拉重判 */
export function subscribeTrustedRootsInvalidation(
  listener: () => void,
): () => void {
  rootsInvalidationListeners.add(listener);
  return () => rootsInvalidationListeners.delete(listener);
}

let rootsChannel: PiChannel | null = null;
let rootsTeardown: (() => void) | null = null;
let rootsTeardownPending: Promise<(() => void) | void> | null = null;

function detachRootsSync(): void {
  rootsChannel = null;
  if (rootsTeardown) {
    const f = rootsTeardown;
    rootsTeardown = null;
    f();
  }
  if (rootsTeardownPending) {
    const p = rootsTeardownPending;
    rootsTeardownPending = null;
    void p.then((f) => f?.()).catch(() => {});
  }
}

/**
 * 根缓存生命周期接在通道上：projects_changed（编辑项目增删附加根）与
 * pi-exit（sidecar 重启，worktree→项目映射可能变）都清缓存，不让陈旧的
 * 根清单陪到应用退出；装配方式同 pi-projects-sync（通道注册即挂载）。
 */
function attachRootsInvalidation(ch: PiChannel | null): void {
  if (!ch) {
    detachRootsSync();
    clearRootsCache();
    return;
  }
  if (rootsChannel === ch) return;
  detachRootsSync();
  rootsChannel = ch;
  clearRootsCache();
  if (!ch.subscribeProjectsChanged) return;
  try {
    const sub = ch.subscribeProjectsChanged(() => clearRootsCache());
    if (typeof sub === "function") rootsTeardown = sub;
    else if (sub) {
      rootsTeardownPending = Promise.resolve(sub).catch(() => {});
    }
  } catch {
    rootsTeardown = null;
    rootsTeardownPending = null;
  }
}

// 模块加载即挂监听（SSR 安全：纯 Set 操作，不触窗口）
addPiChannelListener(attachRootsInvalidation);
