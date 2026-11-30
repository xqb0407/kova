/**
 * 资源管理器的 桌面桥调用封装。
 *
 * 同一份静态产物也会被远程网关当网页 serve，那里没有 桌面桥 IPC——所以每个函数
 * 在非桌面环境返回 null / 空结果，页面据此显示"仅桌面端可用"的空状态，而不是
 * 抛出一串 `invoke is not a function`。
 */

import { Channel, invoke, unregisterChannel } from "@/desktop-bridge/core";
import { isDesktop } from "@/lib/desktop-env";
import type { CleanResult, Sample, SessionUsage, Storage, StorageProgress, VacuumResult } from "./types";

/** 进程与系统资源快照（调用方每 2s 拉一次；CPU 靠两次刷新之间的差值） */
export async function fetchSample(): Promise<Sample | null> {
  if (!isDesktop()) return null;
  return invoke<Sample>("resource_sample");
}

/** 数据目录占用扫描（异步分批扫，不按住主进程；onProgress 逐类目回推） */
export async function fetchStorage(
  onProgress?: (p: StorageProgress) => void,
): Promise<Storage | null> {
  if (!isDesktop()) return null;
  if (!onProgress) return invoke<Storage>("resource_storage_scan");
  const progress = new Channel<StorageProgress>();
  progress.onmessage = onProgress;
  try {
    return await invoke<Storage>("resource_storage_scan", { progress });
  } finally {
    // 资源窗口是长驻的：不注销的话每次重算都在 channelHandlers 里漏一个条目
    unregisterChannel(progress.__channelId);
  }
}

/** 清理白名单类目：logs / browser-data / model-cache / traces / checkpoints …
 *  retention 类目可传 olderThanDays 或 all（全部）；不传则用主进程默认保留期。 */
export async function cleanStorage(
  ids: string[],
  opts: { olderThanDays?: number; all?: boolean } = {},
): Promise<CleanResult | null> {
  if (!isDesktop()) return null;
  return invoke<CleanResult>("resource_storage_clean", { ids, ...opts });
}

/** 每个会话的转录/轨迹/工具输出体积（清理确认框估算释放量） */
export async function fetchSessionUsage(): Promise<SessionUsage | null> {
  if (!isDesktop()) return null;
  return invoke<SessionUsage>("resource_session_usage");
}

/** 会话批量删除后整理数据库（VACUUM）；失败不抛，返回 ok=false 供界面提示 */
export async function vacuumStorage(): Promise<VacuumResult | null> {
  if (!isDesktop()) return null;
  return invoke<VacuumResult>("resource_vacuum_db");
}

/** 在文件管理器中打开某个类目的路径（主进程只放行本应用自己的数据根） */
export async function revealPath(path: string): Promise<void> {
  if (!isDesktop()) return;
  await invoke("resource_reveal", { path });
}

/** 打开（或唤回）资源管理器窗口。已存在时只聚焦，不会开出第二个 */
export async function openResourceManager(): Promise<void> {
  if (!isDesktop()) return;
  await invoke("resource_open_window");
}

/** 是否具备真实数据源（网页端为 false，页面显示空状态） */
export function hasResourceSource(): boolean {
  return isDesktop();
}
