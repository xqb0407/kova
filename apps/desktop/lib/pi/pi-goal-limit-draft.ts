"use client";

import { useSyncExternalStore } from "react";
import {
  localThreadIdForSession,
  piSessionIdForThread,
  piSessionPrefsMap,
  piStoreKeyForThread,
} from "@/lib/pi/pi-thread-adapter";

/**
 * 目标轮数上限：会话偏好（记忆）+ 本次应用运行里的显式修改（覆盖层）。
 *
 * 上限本身是**每条目标自己的**字段（Goal.maxAutoTurns，随目标落盘），但「这个会话
 * 我习惯用多少」是会话级的，落在 `sessions.goal_max_turns` 偏好列——与 model /
 * 思考档位同型（见 sidecar 的 resolve.ts 与 goal.ts 的 rememberGoalMaxTurns）。
 * 于是有两个来源，取舍是：
 *
 * - **本次运行里没改过** → 请求不带这个字段，让 sidecar 按它自己的
 *   「请求 → 会话偏好 → 默认 300」裁决。前端在这里补一个默认值只会把会话记忆冲掉。
 * - **改过** → 这个显式值优先，随首条消息发给 sidecar 建目标，并由 sidecar 回写
 *   会话偏好列，下一条目标就从这个数开始。
 *
 * 显示走 `useGoalTurnDraft`（显式值 → 会话偏好 → 默认）：条上显示的就是建目标时
 * 真正会用的那个数，不会出现「条上写 300、实际建出来 100」。
 */

/** 与 sidecar DEFAULT_MAX_AUTO_TURNS 同值；0 = 不限 */
export const DEFAULT_GOAL_TURN_DRAFT = 300;

/** 用户在条上可填的范围（0 单独表示不限），与 sidecar 的钳位口径一致 */
export const GOAL_TURN_DRAFT_MIN = 1;
export const GOAL_TURN_DRAFT_MAX = 5_000;

/** 0 = 不限 */
export type GoalTurnDraft = number;

/** threadId -> 本次运行里用户显式改过的值（没有条目 = 没改过，交给会话偏好） */
const overrides = new Map<string, GoalTurnDraft>();
const listeners = new Set<() => void>();

/**
 * 读覆盖层：先按归一键，再回退到同一 session 的草稿键。
 *
 * 首条消息发送时 controller 可能已经按 sessionId 取键，而用户在草稿期点的
 * 上限存在 `__LOCALID_` 键上；只按原始 threadId 查会让「设了 1 轮却按 300 跑」。
 */
function readOverride<T>(map: Map<string, T>, threadId: string): T | undefined {
  const direct = map.get(piStoreKeyForThread(threadId));
  if (direct !== undefined) return direct;
  const draft = localThreadIdForSession(threadId);
  return draft ? map.get(draft) : undefined;
}

/** 写覆盖层：键归一后再写；草稿期归一返回草稿 id，绑定后由读取侧反查兼容。 */
function writeOverride<T>(map: Map<string, T>, threadId: string, value: T): void {
  map.set(piStoreKeyForThread(threadId), value);
}

function emit() {
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 规整：0 = 不限原样保留；脏值回落默认；越界钳位 */
export function normalizeGoalTurnDraft(raw: unknown): GoalTurnDraft {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_GOAL_TURN_DRAFT;
  const n = Math.round(raw);
  if (n === 0) return 0;
  if (n < 0) return DEFAULT_GOAL_TURN_DRAFT;
  return Math.min(GOAL_TURN_DRAFT_MAX, Math.max(GOAL_TURN_DRAFT_MIN, n));
}

/**
 * 会话偏好列（数字字符串，"0" = 不限）→ 数值。
 * 三态：null = 本会话定过「不限」；undefined = 从未定过；number = 具体轮数。
 * `""` 与脏值都按「从未定过」——空串是列被显式清空的形态，等价于没记忆。
 */
export function parseSessionGoalTurnsPref(
  raw: string | null | undefined,
): number | null | undefined {
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n < 0) return undefined;
  return n === 0 ? null : normalizeGoalTurnDraft(n);
}

/** 某个线程当前生效的上限（显示用）：显式值 → 会话偏好 → 默认 */
export function getGoalTurnDraft(threadId: string): GoalTurnDraft {
  const explicit = readOverride(overrides, threadId);
  if (explicit !== undefined) return explicit;
  const sessionId = piSessionIdForThread(threadId);
  if (sessionId) {
    const pref = parseSessionGoalTurnsPref(piSessionPrefsMap.get(sessionId)?.goalMaxTurns);
    // pref === null 是「本会话定过不限」：要显示成 0，不能回落默认
    if (pref === null) return 0;
    if (pref !== undefined) return pref;
  }
  return DEFAULT_GOAL_TURN_DRAFT;
}

/**
 * 随 prompt 请求发送的值。
 *
 * **没改过就返回 undefined**（请求里不带这个字段），让 sidecar 走它自己的裁决。
 */
export function goalTurnDraftForSend(threadId: string): number | undefined {
  return readOverride(overrides, threadId);
}

export function setGoalTurnDraft(raw: unknown, threadId: string): void {
  const next = normalizeGoalTurnDraft(raw);
  if (readOverride(overrides, threadId) === next) return;
  writeOverride(overrides, threadId, next);
  emit();
}

export function useGoalTurnDraft(threadId: string | undefined): GoalTurnDraft {
  return useSyncExternalStore(
    subscribe,
    () => (threadId ? getGoalTurnDraft(threadId) : DEFAULT_GOAL_TURN_DRAFT),
    () => DEFAULT_GOAL_TURN_DRAFT,
  );
}

/* ---------------------- 验收标准模式与时长预算 ---------------------- */

export type GoalAcceptanceMode = "auto" | "manual" | "skip";

export const DEFAULT_GOAL_ACCEPTANCE_MODE: GoalAcceptanceMode = "auto";
/** 与 sidecar DEFAULT_MAX_DURATION_SECONDS 同值（分钟）；0 = 不限 */
export const DEFAULT_GOAL_DURATION_DRAFT = 120;
export const GOAL_DURATION_DRAFT_MIN = 1;
export const GOAL_DURATION_DRAFT_MAX = 24 * 60;

const modeOverrides = new Map<string, GoalAcceptanceMode>();
/** 本次运行里显式改过的时长（分钟；0 = 不限） */
const durationOverrides = new Map<string, number>();

export function normalizeGoalAcceptanceMode(raw: unknown): GoalAcceptanceMode {
  return raw === "manual" || raw === "skip" || raw === "auto"
    ? raw
    : DEFAULT_GOAL_ACCEPTANCE_MODE;
}

export function normalizeGoalDurationDraft(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_GOAL_DURATION_DRAFT;
  }
  const n = Math.round(raw);
  if (n === 0) return 0;
  if (n < 0) return DEFAULT_GOAL_DURATION_DRAFT;
  return Math.min(GOAL_DURATION_DRAFT_MAX, Math.max(GOAL_DURATION_DRAFT_MIN, n));
}

/** 会话偏好列 → 模式；NULL/脏值 = 从未定过 */
export function parseSessionGoalAcceptanceModePref(
  raw: string | null | undefined,
): GoalAcceptanceMode | undefined {
  return raw === "auto" || raw === "manual" || raw === "skip" ? raw : undefined;
}

/**
 * 会话偏好列（分钟文本）→ 时长。三态与轮次一致：
 * null = 本会话定过「不限」（显示 0）；undefined = 从未定过；number = 具体分钟。
 */
export function parseSessionGoalDurationPref(
  raw: string | null | undefined,
): number | null | undefined {
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n < 0) return undefined;
  return n === 0 ? null : normalizeGoalDurationDraft(n);
}

export function getGoalAcceptanceMode(threadId: string): GoalAcceptanceMode {
  const explicit = readOverride(modeOverrides, threadId);
  if (explicit !== undefined) return explicit;
  const sessionId = piSessionIdForThread(threadId);
  if (sessionId) {
    const pref = parseSessionGoalAcceptanceModePref(
      piSessionPrefsMap.get(sessionId)?.goalAcceptanceMode,
    );
    if (pref !== undefined) return pref;
  }
  return DEFAULT_GOAL_ACCEPTANCE_MODE;
}

export function getGoalDurationDraft(threadId: string): number {
  const explicit = readOverride(durationOverrides, threadId);
  if (explicit !== undefined) return explicit;
  const sessionId = piSessionIdForThread(threadId);
  if (sessionId) {
    const pref = parseSessionGoalDurationPref(
      piSessionPrefsMap.get(sessionId)?.goalMaxDuration,
    );
    if (pref === null) return 0;
    if (pref !== undefined) return pref;
  }
  return DEFAULT_GOAL_DURATION_DRAFT;
}

/** 没显式改过就返回 undefined，让 sidecar 走会话偏好/默认 */
export function goalAcceptanceModeForSend(
  threadId: string,
): GoalAcceptanceMode | undefined {
  return readOverride(modeOverrides, threadId);
}

/** 没显式改过就返回 undefined；0 = 不限 */
export function goalDurationDraftForSend(threadId: string): number | undefined {
  return readOverride(durationOverrides, threadId);
}

export function setGoalAcceptanceMode(raw: unknown, threadId: string): void {
  const next = normalizeGoalAcceptanceMode(raw);
  if (readOverride(modeOverrides, threadId) === next) return;
  writeOverride(modeOverrides, threadId, next);
  emit();
}

export function setGoalDurationDraft(raw: unknown, threadId: string): void {
  const next = normalizeGoalDurationDraft(raw);
  if (readOverride(durationOverrides, threadId) === next) return;
  writeOverride(durationOverrides, threadId, next);
  emit();
}

export function useGoalAcceptanceMode(threadId: string | undefined): GoalAcceptanceMode {
  return useSyncExternalStore(
    subscribe,
    () => (threadId ? getGoalAcceptanceMode(threadId) : DEFAULT_GOAL_ACCEPTANCE_MODE),
    () => DEFAULT_GOAL_ACCEPTANCE_MODE,
  );
}

export function useGoalDurationDraft(threadId: string | undefined): number {
  return useSyncExternalStore(
    subscribe,
    () => (threadId ? getGoalDurationDraft(threadId) : DEFAULT_GOAL_DURATION_DRAFT),
    () => DEFAULT_GOAL_DURATION_DRAFT,
  );
}

/**
 * 丢掉本次运行里对轮数/时长上限的显式覆盖（回到「读会话偏好」）。
 *
 * 用户在目标进行中用 TurnReadout/TimeReadout 改了上限：sidecar 会把这个值写回
 * 会话偏好列，但覆盖层里若还压着建目标前填的旧显式值（如草稿期填的 14），
 * 下一条目标仍会优先用它，把刚改的新上限悄悄盖掉。成功修改后调这里，让显示
 * 与后续发送都改读会话偏好（refreshSessionPrefs 已先落好新值）。
 */
export function forgetGoalLimitOverrides(threadId: string): void {
  const keys = [piStoreKeyForThread(threadId)];
  const draft = localThreadIdForSession(threadId);
  if (draft) keys.push(draft);
  for (const key of keys) {
    overrides.delete(key);
    durationOverrides.delete(key);
  }
  emit();
}

/** 测试缝 */
export function resetGoalTurnDraftForTest(): void {
  overrides.clear();
  modeOverrides.clear();
  durationOverrides.clear();
}
