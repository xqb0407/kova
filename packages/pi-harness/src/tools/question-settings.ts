/**
 * Question 提问等待策略（设置 → 智能体 → 智能体配置 → 提问设置）。
 *
 * 三档语义：
 * - block：提问卡必须作答才继续（旧行为）；
 * - skip：不阻塞自主循环。目标模式下卡片照常出现、最多等 60 秒，未答按推荐项
 *   继续；其余模式下不弹卡，直接按推荐项/最合理假设继续；
 * - auto：由 Agent 决定——Question 工具的 waitForAnswer 参数说了算（缺省等待，
 *   与旧行为一致）。
 *
 * 全局默认之外，目标/计划各自可以覆盖一档：目标模式是自治循环，一张无人作答的
 * 卡会把整条目标钉死；计划模式用户本就在场参与规划，答案直接决定计划内容。
 *
 * 事实源在 SQLite kv（key pi.question）；工具 execute 每次实时读内存配置，
 * 不重建工具表（与 subagent 并发上限同款）。
 */
import { kvGet, kvSet } from "../storage/hostdb";
import { logErr } from "../log";
import type { SessionMode } from "../types";

export type QuestionWaitMode = "block" | "skip" | "auto";

export interface QuestionConfig {
  /** 全局默认（agent/ask 与未注入模式的会话读它） */
  defaultMode: QuestionWaitMode;
  /** 目标模式覆盖 */
  goalMode: QuestionWaitMode;
  /** 计划模式覆盖 */
  planMode: QuestionWaitMode;
}

export const QUESTION_SETTINGS_KV_KEY = "pi.question";

/**
 * 目标模式「跳过」的宽限期：卡片照常出现，用户在场可以随时作答；等满 60 秒
 * 仍无人回答就按推荐项继续，避免自治目标被一张卡无限期挂起。
 */
export const QUESTION_GOAL_SKIP_GRACE_MS = 60_000;

/** 缺省值：全局 auto（Agent 判断）、目标 skip（别钉死自治循环）、计划 block
 *  （规划阶段需要人参与）。与设置页的初始选中项一致。 */
export const QUESTION_CONFIG_DEFAULTS: QuestionConfig = {
  defaultMode: "auto",
  goalMode: "skip",
  planMode: "block",
};

let config: QuestionConfig = { ...QUESTION_CONFIG_DEFAULTS };
let stateLoad: Promise<void> | undefined;
/** 目标宽限的测试缩短值（undefined = 用正式常量） */
let goalSkipGraceOverride: number | undefined;

/** 目标模式「跳过」档的实际宽限 ms */
export function effectiveGoalSkipGraceMs(): number {
  return goalSkipGraceOverride ?? QUESTION_GOAL_SKIP_GRACE_MS;
}

/** 测试辅助：缩短目标宽限，避免用例真的等 60 秒 */
export function setQuestionGoalSkipGraceForTest(ms: number | undefined): void {
  goalSkipGraceOverride = ms;
}

export function isQuestionWaitMode(raw: unknown): raw is QuestionWaitMode {
  return raw === "block" || raw === "skip" || raw === "auto";
}

/** 宽松规整：非法字段逐项回落默认，配置坏掉不该让提问整个坏掉 */
export function normalizeQuestionConfig(raw: unknown): QuestionConfig {
  const out: QuestionConfig = { ...QUESTION_CONFIG_DEFAULTS };
  if (!raw || typeof raw !== "object") return out;
  const value = raw as Record<string, unknown>;
  if (isQuestionWaitMode(value.defaultMode)) out.defaultMode = value.defaultMode;
  if (isQuestionWaitMode(value.goalMode)) out.goalMode = value.goalMode;
  if (isQuestionWaitMode(value.planMode)) out.planMode = value.planMode;
  return out;
}

/** 启动装配调一次（index.ts 闸门内）；幂等（同 hooks 的 stateLoad 模式） */
export function initQuestionSettings(): Promise<void> {
  stateLoad ??= (async () => {
    try {
      const row = await kvGet(QUESTION_SETTINGS_KV_KEY);
      if (!row?.value) return;
      config = normalizeQuestionConfig(JSON.parse(row.value));
    } catch (err) {
      logErr(
        "question-settings: load failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
  return stateLoad;
}

export function getQuestionConfig(): QuestionConfig {
  return { ...config };
}

/** 全量覆盖（桌面端 set_question_settings 推送）；内存即时生效并落 kv */
export async function setQuestionConfig(raw: unknown): Promise<QuestionConfig> {
  config = normalizeQuestionConfig(raw);
  try {
    await kvSet(QUESTION_SETTINGS_KV_KEY, JSON.stringify(config));
  } catch (err) {
    logErr(
      "question-settings: save failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
  return getQuestionConfig();
}

/** 本轮的等待策略：目标/计划读各自覆盖，其余档（agent/ask/未注入）读全局默认 */
export function questionWaitModeFor(mode: SessionMode | undefined): QuestionWaitMode {
  if (mode === "goal") return config.goalMode;
  if (mode === "plan") return config.planMode;
  return config.defaultMode;
}

/** 测试辅助：清内存、装载缓存与宽限覆盖，不删 kv */
export function resetQuestionSettingsForTest(): void {
  config = { ...QUESTION_CONFIG_DEFAULTS };
  stateLoad = undefined;
  goalSkipGraceOverride = undefined;
}
