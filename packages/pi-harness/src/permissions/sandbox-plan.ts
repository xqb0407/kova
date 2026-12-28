/**
 * 会话级沙箱计划：把 cwd / 外部目录 / 本机 write roots / 配置编译成纯数据，
 * 由 host 负责执行。短 TTL 缓存避免每条命令重复读权限清单。
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSandboxPlan,
  type SandboxPlan,
} from "pi-sandbox";
import type { Running } from "../types";
import {
  isProjectRegistryAvailable,
  projectById,
  projectFolderDirs,
  projectsContaining,
  samePath,
} from "../agent/projects";
import { activePlugins, currentPluginsStateVersion, pluginDataRootFor } from "../plugins/plugins";
import { pluginDataWriteAllowed } from "../plugins/permissions";
import { loadWriteRoots } from "./write-roots";
import { getSandboxConfig, sandboxConfigVersion } from "./sandbox-config";

const PLAN_TTL_MS = 1_000;

type CacheEntry = {
  at: number;
  version: number;
  pluginsVersion: number;
  plan: SandboxPlan | null;
};
let cache = new WeakMap<Running, CacheEntry>();
const tempRoots = new Map<string, string>();

/** 每个会话一个稳定的临时目录；host 也会把它写进 plan 的可写根。 */
export function sandboxTempRoot(sessionId: string): string {
  const existing = tempRoots.get(sessionId);
  if (existing) return existing;
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "session";
  const dir = join(tmpdir(), "kova-sandbox", safe);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* 目录创建失败交给后续命令报错；不要因此中断工具 */
  }
  tempRoots.set(sessionId, dir);
  return dir;
}

export async function sandboxPlanForRun(run: Running): Promise<SandboxPlan | null> {
  // 全局开关：off = 退回旧行为；workspace = 开发/灰度强制开启（覆盖 kv 缺省）。
  const env = process.env.KOVA_SANDBOX;
  if (env === "off") return null;
  const config = getSandboxConfig();
  if (env === "workspace" && config.tier === "off") {
    config.tier = "workspace";
  }
  if (config.tier === "off") return null;

  const version = sandboxConfigVersion();
  const pluginsVersion = currentPluginsStateVersion();
  const now = Date.now();
  const cached = cache.get(run);
  if (
    cached &&
    cached.version === version &&
    cached.pluginsVersion === pluginsVersion &&
    now - cached.at < PLAN_TTL_MS
  ) {
    return cached.plan;
  }

  let writeRoots: string[] = [];
  try {
    writeRoots = (await loadWriteRoots(run.cwd)).effective;
  } catch {
    // 清单坏了不能把沙箱整个关掉：没有额外根时仍按工作区隔离。
    writeRoots = [];
  }
  // 已启用插件只需要写自己的数据目录（PLUGIN_DATA）。插件安装根故意不加入可写
  // 根：MCP/hook 本身在沙箱外运行，本来就能写自身目录；把安装根暴露给 agent 的
  // 写工具，会让提示词注入可以篡改插件代码并在下次启动时执行，违背沙箱目的。
  // 授权文件仍由 buildSandboxPlan 的 denyWritePaths 保护。
  for (const plugin of activePlugins()) {
    if (!pluginDataWriteAllowed(plugin.manifest)) continue;
    writeRoots.push(pluginDataRootFor(plugin.pluginId));
  }

  // worktree 会话的 run.externalDirs 刻意为空（防止把另一份检出当成附加目录），
  // 但项目级附加目录是宿主上的共享目录，不在 worktree 内——文件树已经按原项目
  // 清单放行切换浏览（见 desktop pi-project-dirs 的 worktree 分支），沙箱写根
  // 必须与那个展示口径对齐，否则「看得见、写不进」。仍排除原主目录（另一份
  // 检出）与 worktree 自身；repoRoot 不属于任何项目时自然得到空清单。
  // run.externalDirs 只做并集保留：worktree 会话若经显式改目录挂过附加根，
  // 不能因为项目反查失败被静默丢掉。
  let externalForPlan = run.externalDirs;
  if (run.worktreeId && run.worktree) {
    const project = run.projectId ? projectById(run.projectId) : null;
    const source =
      project ??
      (isProjectRegistryAvailable()
        ? projectsContaining(run.worktree.repoRoot)[0]
        : null);
    const derived = source
      ? projectFolderDirs(source).filter(
          (dir) =>
            !samePath(dir.path, run.cwd) && !samePath(dir.path, run.worktree!.repoRoot),
        )
      : [];
    // 并集后仍兜底排除 repoRoot：worktree 的隔离前提是不改另一份检出，
    // 即使 run.externalDirs 被显式改目录路径带进了原主目录也不能放行。
    externalForPlan = [...run.externalDirs, ...derived].filter(
      (dir) => !samePath(dir.path, run.worktree!.repoRoot),
    );
  }

  const plan = buildSandboxPlan({
    cwd: run.cwd,
    externalDirs: externalForPlan.map((dir) => dir.path),
    writeRoots,
    tempRoot: sandboxTempRoot(run.sessionId),
    config,
    platform: process.platform,
    homeDir: homedir(),
    env: process.env,
    pathExists: existsSync,
  });

  cache.set(run, { at: now, version, pluginsVersion, plan });
  return plan;
}

/** 设置页改档位/权限后立即失效；不传 run 则清空全部。 */
export function invalidateSandboxPlans(run?: Running): void {
  if (run) cache.delete(run);
  else cache = new WeakMap<Running, CacheEntry>();
}
