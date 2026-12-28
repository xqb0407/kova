"use client";

import { useSyncExternalStore } from "react";
import {
  piRequest,
  type PiMessageStreamSettings,
} from "@/lib/pi/pi-bridge";

/**
 * 消息流显示设置镜像（显示思考过程）。
 *
 * 事实源在 sidecar kv（pi.messageStream，判定见 tools/message-stream-settings.ts）；
 * client bundle 加载即 get_message_stream_settings 水合，保存走
 * set_message_stream_settings（与 question / subagent settings 同款链路）。
 *
 * 与 question-settings 相同的两条数据安全约束：
 * 1. 水合完成前拒绝保存，避免用默认值覆盖已存配置；
 * 2. 保存按代次裁决，旧回执/旧失败不能覆盖更新的乐观状态，失败回滚到服务端确认值。
 */
export type MessageStreamSettings = PiMessageStreamSettings;

export const MESSAGE_STREAM_SETTINGS_DEFAULT: MessageStreamSettings = {
  showReasoning: true,
};

/**
 * 首帧提示缓存（localStorage）：KV 仍是唯一事实源，这里只保存最后一次
 * 服务端确认值，供模块加载时同步读出，避免「关掉思考显示」的用户在首帧
 * 先按默认开启渲染一瞬再跳成隐藏。水合成功后以 KV 回执为准并刷新缓存。
 */
const CACHE_KEY = "kova.messageStreamSettings";

function readCached(): MessageStreamSettings | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    return normalize(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeCached(settings: MessageStreamSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(settings));
  } catch {
    /* 隐私模式/存储满：仅本次进程内生效 */
  }
}

const cached = readCached();
/** 当前展示值（含乐观更新）；模块加载时先用首帧缓存，避免闪一下默认值 */
let current: MessageStreamSettings = cached ?? MESSAGE_STREAM_SETTINGS_DEFAULT;
/** 最后一次服务端确认值：失败回滚只回这里，不回未确认的乐观快照 */
let confirmed: MessageStreamSettings = cached ?? MESSAGE_STREAM_SETTINGS_DEFAULT;
let hydrated = false;
/** 保存代次：只有最新一次保存的回执/失败能改展示值 */
let saveSeq = 0;
/** 已确认回执的代次：乱序到达的旧成功不能把回滚基线拉回去 */
let confirmedSeq = 0;
const listeners = new Set<() => void>();
let initialized = false;

const SERVER_SNAPSHOT: MessageStreamSettings = MESSAGE_STREAM_SETTINGS_DEFAULT;

function normalize(raw: unknown): MessageStreamSettings {
  if (!raw || typeof raw !== "object") return { ...MESSAGE_STREAM_SETTINGS_DEFAULT };
  const showReasoning = (raw as { showReasoning?: unknown }).showReasoning;
  return {
    showReasoning:
      typeof showReasoning === "boolean"
        ? showReasoning
        : MESSAGE_STREAM_SETTINGS_DEFAULT.showReasoning,
  };
}

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getMessageStreamSettings(): MessageStreamSettings {
  return current;
}

export function useMessageStreamSettings(): MessageStreamSettings {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => SERVER_SNAPSHOT,
  );
}

/** 设置页只在 true 时允许修改：水合前写入会用默认值覆盖已存配置 */
export function useMessageStreamSettingsHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => hydrated,
    () => false,
  );
}

export function isMessageStreamSettingsHydrated(): boolean {
  return hydrated;
}

/** 强制从 sidecar 刷新镜像；设置页每次挂载可再调一次，弥补启动早期 sidecar 未就绪 */
export async function refreshMessageStreamSettings(): Promise<void> {
  const seq = saveSeq;
  try {
    const res = await piRequest<{
      type: "message_stream_settings";
      settings: MessageStreamSettings;
    }>({ type: "get_message_stream_settings" });
    // 期间有保存：以保存结果为准，别用发起时更早的服务端快照盖回去
    if (seq !== saveSeq) return;
    current = normalize(res.settings);
    confirmed = current;
    confirmedSeq = saveSeq;
    hydrated = true;
    writeCached(current);
    emit();
  } catch {
    // sidecar 不可用（启动早期/连接断开）：保持当前值；控件保持禁用，保存时仍会尝试
  }
}

/** 从 sidecar 水合镜像（client bundle 加载即调；sidecar 不可用则保持缺省） */
export async function initMessageStreamSettings(): Promise<void> {
  if (initialized) return;
  initialized = true;
  await refreshMessageStreamSettings();
}

/** 全量覆盖：乐观更新 + 失败回滚（回滚到服务端确认值） */
export async function saveMessageStreamSettings(
  next: MessageStreamSettings,
): Promise<void> {
  // 水合前保存必然用默认值覆盖真实配置
  if (!hydrated) throw new Error("message stream settings not loaded");
  const seq = ++saveSeq;
  const optimistic = normalize(next);
  current = optimistic;
  emit();
  try {
    const res = await piRequest<{
      type: "message_stream_settings";
      settings: MessageStreamSettings;
    }>({
      type: "set_message_stream_settings",
      settings: optimistic,
    });
    const normalized = normalize(res.settings);
    // 服务端已经确认了这一版：更新回滚基线，但乱序到达的旧回执不能覆盖
    // 已确认的更新版本
    if (seq >= confirmedSeq) {
      confirmedSeq = seq;
      confirmed = normalized;
    }
    // 有更新的保存在路上：UI 继续显示更新后的乐观状态，等那次回执
    if (seq !== saveSeq) return;
    current = normalized;
    writeCached(current);
    emit();
  } catch (err) {
    // 更新的保存仍在路上：最终状态以那次为准，旧失败不覆盖
    if (seq !== saveSeq) return;
    current = confirmed;
    writeCached(current);
    emit();
    throw err;
  }
}

/** 测试辅助：清内存、水合代次与初始化标记，不删 kv */
export function resetMessageStreamSettingsForTest(): void {
  current = MESSAGE_STREAM_SETTINGS_DEFAULT;
  confirmed = MESSAGE_STREAM_SETTINGS_DEFAULT;
  hydrated = false;
  saveSeq = 0;
  confirmedSeq = 0;
  initialized = false;
}

// client bundle 加载即水合（SSR 端不请求，getServerSnapshot 返回缺省）
void initMessageStreamSettings();
