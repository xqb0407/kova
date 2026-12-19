"use client";

import { useSyncExternalStore } from "react";
import { piRequest } from "@/lib/pi/pi-bridge";
import type { PiComputerConfig } from "@/lib/pi/pi-bridge";

/**
 * 「电脑控制」三项开关的前端镜像（设置 → 智能体 → 电脑控制）。
 *
 * 事实源在 sidecar——SQLite kv `pi.computer` 整包持久化，主进程（`cu_*`）与
 * harness（`computer_*` 工具）读的是**同一行**，所以这里只做镜像缓存：
 * 模块加载 `get_computer` 水合，保存走 `set_computer`（与浏览器开关同款链路）。
 *
 * 三项默认全关：
 * - enabled：面板投屏与一切电脑控制；
 * - foreground：移动系统光标 / 抢前台（本版唯一的操作通道，必须单独授权）；
 * - observeImage：把窗口画面发给模型（面板里看得见 ≠ 进模型上下文）。
 */

export type ComputerConfig = PiComputerConfig;

export const DEFAULT_COMPUTER_CONFIG: ComputerConfig = {
  enabled: false,
  foreground: false,
  observeImage: false,
};

let current: ComputerConfig = DEFAULT_COMPUTER_CONFIG;
const listeners = new Set<() => void>();
let hydrated = false;

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getComputerConfig(): ComputerConfig {
  return current;
}

export function useComputerConfig(): ComputerConfig {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => DEFAULT_COMPUTER_CONFIG,
  );
}

/** 只关心总开关的调用方（面板空态/设置页）用它，避免多订阅一份派生值 */
export function useComputerUseEnabled(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => current.enabled,
    () => false,
  );
}

/**
 * 镜像是否已经从 sidecar 读回过真实值。
 * 未水合时三个开关看着都是"关"，此时让用户拨开关是危险的（见 saveComputerConfig），
 * 所以设置页据此禁用控件。
 */
export function useComputerConfigHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => hydrated,
    () => false,
  );
}

export function isComputerUseEnabled(): boolean {
  return current.enabled;
}

/** 从 sidecar 水合镜像（模块加载调用一次；失败保持未水合，等调用方重试） */
export async function initComputerConfig(): Promise<void> {
  if (hydrated) return;
  await refreshComputerConfig();
}

/** 重读一次：侧栏每次打开、设置页挂载时都调，别让别处改过的值在这里停留旧镜像 */
export async function refreshComputerConfig(): Promise<void> {
  try {
    const res = await piRequest<{ type: "computer"; settings: ComputerConfig }>({
      type: "get_computer",
    });
    current = { ...DEFAULT_COMPUTER_CONFIG, ...res.settings };
    hydrated = true;
    emit();
  } catch {
    // sidecar 不可用（启动早期/连接断开）：保持当前镜像，hydrated 维持 false
  }
}

/**
 * 保存开关（**局部更新**）：只把改动的键发给 sidecar，合并由服务端做。
 *
 * 不再整包提交——镜像是缓存，没水合时它是默认全关，整包提交等于把用户已经
 * 开过的 foreground / observeImage 静默写回 false。乐观更新失败则回滚并抛出。
 */
export async function saveComputerConfig(patch: Partial<ComputerConfig>): Promise<void> {
  const previous = current;
  current = { ...current, ...patch };
  emit();
  try {
    const res = await piRequest<{ type: "computer"; settings: ComputerConfig }>({
      type: "set_computer",
      settings: patch,
    });
    // 以服务端回执为准（它会带回合并后的整包）
    current = { ...DEFAULT_COMPUTER_CONFIG, ...res.settings };
    hydrated = true;
    emit();
  } catch (err) {
    current = previous;
    emit();
    throw err;
  }
}

// client bundle 加载即水合（SSR 端 isDesktop() 为 false 时不请求）
void initComputerConfig();
