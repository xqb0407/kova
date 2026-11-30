"use client";

/**
 * 项目目录健康检查：项目 folders 存的是绝对路径，外部改名/移动后路径就失效了。
 * 这里用桌面宿主的一次 `fs_stat_many` 批量探测（绝对路径只做只读 stat），
 * 供设置页项目卡与「编辑项目」弹窗展示「目录缺失」并提供重新定位。
 *
 * 非桌面端或通道失败返回 null：调用方不做缺失标记，避免把"查不到"误判成"没了"。
 */
import { useEffect, useState } from "react";
import type { ProjectRecord } from "@/lib/pi/pi-projects";
import { fsStatMany } from "@/lib/workspace/fs";

/** Host 单次 fs_stat_many 只处理前 20 条（fs-cmds 的 MAX_STAT_PATHS）：
 *  项目多时一次全发会被静默截断，末尾项目的缺失永远探不到。按批切开。 */
const STAT_BATCH_SIZE = 20;

/** 批量判断目录是否仍然存在（且确实是目录）；返回缺失路径集合。
 *  null = 无法探测（非桌面端/桥失败），调用方应保持未知态而不是标红。 */
export async function missingFolderPaths(
  paths: readonly string[],
): Promise<Set<string> | null> {
  const unique = [...new Set(paths.map((path) => path.trim()).filter(Boolean))];
  if (unique.length === 0) return new Set();
  const missing = new Set<string>();
  for (let i = 0; i < unique.length; i += STAT_BATCH_SIZE) {
    const batch = unique.slice(i, i + STAT_BATCH_SIZE);
    const stats = await fsStatMany("", batch);
    if (!stats) return null;
    for (const entry of stats) {
      if (!entry.exists || entry.isDirectory === false) missing.add(entry.path);
    }
  }
  return missing;
}

/**
 * 订阅项目目录健康：项目注册表变化、窗口重新获得焦点/从后台恢复时重探。
 *
 * 必须带焦点触发：用户大多是切到 Finder 改名再切回来，注册表不会因此变化；
 * 只在挂载时探一次的话，红点要等重启或别的项目操作才出现。
 *
 * 返回 projectId → 缺失路径集合（探测不可用/无缺失的项目不出现）。
 */
export function useMissingProjectFolders(
  projects: readonly ProjectRecord[],
): Map<string, Set<string>> {
  const [missingByProject, setMissingByProject] = useState<
    Map<string, Set<string>>
  >(() => new Map());
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    // 焦点/可见性可能连续触发（切窗口、系统通知），2s 内只重探一次：
    // 外接盘/网络盘上的 stat 不该被焦点风暴放大。
    let lastBump = 0;
    const bump = () => {
      const now = Date.now();
      if (now - lastBump < 2_000) return;
      lastBump = now;
      setRefreshTick((n) => n + 1);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") bump();
    };
    // 焦点事件覆盖"切到 Finder 改名再切回"的主路径；可见性变化兜底
    // 最小化/恢复以及部分平台不发 focus 的情况。
    window.addEventListener("focus", bump);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", bump);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const paths = projects.flatMap((project) =>
      project.folders.map((folder) => folder.path),
    );
    void missingFolderPaths(paths).then((missing) => {
      if (!alive) return;
      const next = new Map<string, Set<string>>();
      if (missing) {
        for (const project of projects) {
          const gone = project.folders
            .map((folder) => folder.path)
            .filter((path) => missing.has(path));
          if (gone.length > 0) next.set(project.id, new Set(gone));
        }
      }
      setMissingByProject(next);
    });
    return () => {
      alive = false;
    };
  }, [projects, refreshTick]);

  return missingByProject;
}
