"use client";

import { invoke } from "@/desktop-bridge/core";
import { isDesktop } from "@/lib/desktop-env";
import { isPathWithin, normalizeRepoPath } from "./repo-model";

export type ReviewFileTabTarget = { cwd: string; rel: string };

/**
 * 把审查面板里的「仓库相对路径」换算成文件标签可用的「可信根 cwd + 相对路径」：
 * - fs_read_file 的 resolveRoot 只信任可信根（workspace / 项目根 / task / 资料库）
 *   及其子树；直接拿 git 仓库 cwd 当文件标签 cwd，在多仓库容器（仓库是 workspace
 *   子目录）或仓库根在项目目录上层时会被拒成 cwd-not-allowed；
 * - 仓库相对路径 f.path 是相对 git 根（repoRoot）的，不能直接配项目目录 cwd。
 *
 * 优先以 repoRoot 本身为 cwd（若它在可信根子树内，文件树根与仓库根一致）；
 * 否则把绝对路径落到最深的可信根下，返回该根与相对路径。文件在可信根外时返回
 * null：宁可提示不可打开，也不要开出一个只有报错的空标签页。
 */
export function resolveReviewFileTabTarget(input: {
  filePath: string;
  cwd: string;
  repoRoot?: string;
  trustedRoots: readonly string[];
}): ReviewFileTabTarget | null {
  const { filePath, cwd, repoRoot, trustedRoots } = input;
  const roots = trustedRoots.map(normalizeRepoPath).filter(Boolean);
  if (roots.length === 0) return null;
  const normalized = filePath.replace(/\\/g, "/");
  // 拒绝绝对路径与 .. 段：即使主进程 joinRel 也会拦截，这里先不发一个必坏的
  // 文件标签（保留文件名里普通含点的合法形态，如 `a..b.ts`）。
  if (
    !normalized ||
    /^(?:[A-Za-z]:)?\//.test(normalized) ||
    normalized.split("/").some((seg) => seg === "..")
  ) {
    return null;
  }
  const relInRepo = normalized.replace(/^\.\/+/, "");
  const root = normalizeRepoPath(repoRoot ?? cwd);
  const abs = normalizeRepoPath(`${root}/${relInRepo}`);

  // 仓库根在某个可信根子树内（常规仓库、多仓库容器的子仓库）：直接用仓库根，
  // 文件树根就是仓库根；filePath 本身即相对路径。
  if (roots.some((trusted) => isPathWithin(root, trusted))) {
    return { cwd: root, rel: relInRepo };
  }

  // 仓库根在可信根之上（例如项目目录只是大仓库的某个子目录）：换算到包含该
  // 文件的最深可信根。
  let best: string | null = null;
  for (const trusted of roots) {
    if (isPathWithin(abs, trusted) && (!best || trusted.length > best.length)) {
      best = trusted;
    }
  }
  if (best && abs.length > best.length) {
    return { cwd: best, rel: abs.slice(best.length + 1) };
  }
  // 拿到可信根但文件确实在可信根外：拒绝打开（不以旧口径静默生成坏标签）。
  return null;
}

const TRUSTED_ROOTS_TTL_MS = 1_500;
let trustedRootsCache: { at: number; roots: string[] } | null = null;

/** 主进程 canonical 可信根（含 symlink 解析后的真实路径）；调用失败返回 null */
export async function fetchFsTrustedRoots(): Promise<string[] | null> {
  if (!isDesktop()) return null;
  if (
    trustedRootsCache &&
    Date.now() - trustedRootsCache.at < TRUSTED_ROOTS_TTL_MS
  ) {
    return trustedRootsCache.roots;
  }
  try {
    const res = await invoke<{ roots: string[] }>("fs_trusted_roots");
    if (!Array.isArray(res.roots)) return null;
    const roots = res.roots.map(normalizeRepoPath).filter(Boolean);
    trustedRootsCache = { at: Date.now(), roots };
    return roots;
  } catch {
    return null;
  }
}
