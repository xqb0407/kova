"use client";

import { useSyncExternalStore } from "react";
import {
  piRequest,
  type PiQuestionSettings,
  type PiQuestionWaitMode,
} from "@/lib/pi/pi-bridge";

/**
 * Question 提问等待策略镜像：事实源在 sidecar kv（pi.question，判定见
 * tools/question-settings.ts）；client bundle 加载即 get_question_settings
 * 水合，保存走 set_question_settings（与 auto-review / subagent 同款链路）。
 *
 * 两条硬约束（都在审查里复现过）：
 * 1. 水合完成前拒绝保存：store 初始值是默认档，拿它做全量保存会把用户已存的
 *    设置（例如 goalMode=block）静默改回默认；设置页据此禁用控件。
 * 2. 保存按代次裁决：旧回执/旧失败不能覆盖更新的乐观状态；失败回滚到
 *    「最后一次服务端确认值」而不是某次未确认的乐观快照。
 */
export type QuestionWaitMode = PiQuestionWaitMode;
export type QuestionSettings = PiQuestionSettings;

/** 与 sidecar QUESTION_CONFIG_DEFAULTS 保持一致：全局 auto、目标 skip、计划 block */
export const QUESTION_SETTINGS_DEFAULT: QuestionSettings = {
  defaultMode: "auto",
  goalMode: "skip",
  planMode: "block",
};

/** 当前展示值（含乐观更新） */
let current: QuestionSettings = QUESTION_SETTINGS_DEFAULT;
/** 最后一次服务端确认值：失败回滚只回这里，不回未确认的乐观快照 */
let confirmed: QuestionSettings = QUESTION_SETTINGS_DEFAULT;
let hydrated = false;
/** 保存代次：只有最新一次保存的回执/失败能改展示值 */
let saveSeq = 0;
/** 已确认回执的代次：乱序到达的旧成功不能把回滚基线拉回去 */
let confirmedSeq = 0;
const listeners = new Set<() => void>();
let initialized = false;

// getServerSnapshot 必须是稳定引用，避免 React 判定快照每次都在变。
const SERVER_SNAPSHOT: QuestionSettings = QUESTION_SETTINGS_DEFAULT;

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getQuestionSettings(): QuestionSettings {
  return current;
}

export function useQuestionSettings(): QuestionSettings {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => SERVER_SNAPSHOT,
  );
}

/** 设置页只在 true 时允许修改：水合前写入会用默认值覆盖已存配置 */
export function useQuestionSettingsHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => hydrated,
    () => false,
  );
}

export function isQuestionSettingsHydrated(): boolean {
  return hydrated;
}

/** 强制从 sidecar 刷新镜像；设置页每次挂载可再调一次，弥补启动早期 sidecar 未就绪 */
export async function refreshQuestionSettings(): Promise<void> {
  const seq = saveSeq;
  try {
    const res = await piRequest<{ type: "question_settings"; settings: QuestionSettings }>({
      type: "get_question_settings",
    });
    // 期间有保存：以保存结果为准，别用发起时更早的服务端快照盖回去
    if (seq !== saveSeq) return;
    current = res.settings ?? QUESTION_SETTINGS_DEFAULT;
    confirmed = current;
    confirmedSeq = saveSeq;
    hydrated = true;
    emit();
  } catch {
    // sidecar 不可用（启动早期/连接断开）：保持当前值；控件保持禁用，保存时仍会尝试
  }
}

/** 从 sidecar 水合镜像（client bundle 加载即调；sidecar 不可用则保持缺省） */
export async function initQuestionSettings(): Promise<void> {
  if (initialized) return;
  initialized = true;
  await refreshQuestionSettings();
}

/** 全量覆盖：乐观更新 + 失败回滚（回滚到服务端确认值） */
export async function saveQuestionSettings(next: QuestionSettings): Promise<void> {
  // 与 hooks 的 "hooks not loaded" 同款：水合前保存必然用默认值覆盖真实配置
  if (!hydrated) throw new Error("question settings not loaded");
  const seq = ++saveSeq;
  current = next;
  emit();
  try {
    const res = await piRequest<{ type: "question_settings"; settings: QuestionSettings }>({
      type: "set_question_settings",
      settings: next,
    });
    const normalized = res.settings ?? QUESTION_SETTINGS_DEFAULT;
    // 服务端已经确认了这一版：更新回滚基线，但乱序到达的旧回执不能覆盖
    // 已确认的更新版本
    if (seq >= confirmedSeq) {
      confirmedSeq = seq;
      confirmed = normalized;
    }
    // 有更新的保存在路上：UI 继续显示更新后的乐观状态，等那次回执
    if (seq !== saveSeq) return;
    current = normalized;
    emit();
  } catch (err) {
    // 更新的保存仍在路上：最终状态以那次为准，旧失败不覆盖
    if (seq !== saveSeq) return;
    current = confirmed;
    emit();
    throw err;
  }
}

/** 测试辅助：清内存、水合代次与初始化标记，不删 kv */
export function resetQuestionSettingsForTest(): void {
  current = QUESTION_SETTINGS_DEFAULT;
  confirmed = QUESTION_SETTINGS_DEFAULT;
  hydrated = false;
  saveSeq = 0;
  confirmedSeq = 0;
  initialized = false;
}

// client bundle 加载即水合（SSR 端不请求，getServerSnapshot 返回缺省）
void initQuestionSettings();
