/**
 * 本地文件（非 vendored）：自动化任务触发时的执行入口（M2.1）。
 *
 * 每次运行 = 一个全新的 agent 会话（计划决策"每次新建独立会话"）：
 *  - threadId `automation:<taskId>:<historyEntryId>` 全新 → resolveSession 以
 *    sessionId=undefined 走建会话分支（显式 id 会被当作续流会话校验存在性，
 *    报 session not found）；会话随转录 JSONL 持久化，事后可回溯；
 *    真实 sessionId 记入 lastRunSessions，M2.2 通知帧/前端跳转用；
 *  - prompt 原样投递（用户创建任务时写的正文，不加任何前后缀——无人值守约束
 *    全在结构性层）；审批档位经 automation/policy.ts 按线程键裁决（需审批工具
 *    即时裁决、Question 即答即回、MCP 非 full 拒、plan 模式不可达），
 *    无人值守永不挂起；
 *  - task.model 可用则只替换本 run 的模型（绝不走全局 set_model，那会把用户
 *    交互会话的模型一起劫持走）；
 *  - timeoutMs 超时走协议同款 abort 路径（中止代理并结算挂起项）；
 *  - 成功返回 / 失败 throw —— vendored 调度器以 runner 抛错为 error 记账。
 */
import { logErr } from "../log";
import { buildAutomationItem } from "../inbox/items";
import { upsertInboxItem } from "../inbox/store";
import { getModels } from "../model/model-catalog";
import { sessionRename } from "../storage/hostdb";
import {
  dispatch,
  dispatchPrompt,
  mgmtResolveSession,
  type PromptTurnOutcome,
} from "../protocol/protocol";
import type { Running } from "../types";
import { primaryFolder, projectById } from "../agent/projects";
import {
  normalizeToolPolicyProfile,
  registerAutomationThread,
  unregisterAutomationThread,
} from "./policy";
import type { ScheduledTask, ScheduledTaskRunContext, ScheduledTaskRunner } from "./index";

/** 任务未填 timeoutMs 时的兜底运行上限（够跑分钟级长任务，防孤儿 turn 永挂） */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

function cwdOf(task: ScheduledTask): string | undefined {
  const dir = task.workspaceDir?.trim();
  if (dir) return dir;
  // 显式项目归属：工作目录留空时用项目主目录（避免落到任务工作区）
  const project = task.projectId ? projectById(task.projectId) : null;
  return project ? primaryFolder(project) || undefined : undefined;
}

/**
 * 触发时投给 agent 的消息文本 = 用户创建任务时写的 prompt 原文。
 * 刻意不做任何包裹（不加「无人值守」引导、不加任务名、不加交付说明）：用户
 * 看到的就是 agent 看到的。无人值守约束由结构保证，不靠提示词自觉——审批
 * 即时裁决见 policy.ts，Question 即答即回见 question-tools.ts，plan 模式
 * 不可达见 modes.ts。
 */
export function automationPromptText(task: Pick<ScheduledTask, "prompt">): string {
  return task.prompt.trim();
}

/**
 * L1：事件触发时把 prompt 里的 {{trigger.summary}} 占位替换成触发摘要。
 * prompt 没写占位符就不注入任何上下文（模板不添加用户没要求的信息）。
 * summary 为空时占位替换成 "(no trigger detail)"——让模型知道事件没有细节，
 * 而不是把字面占位符当成任务内容。
 */
export function applyTriggerTemplate(
  prompt: string,
  trigger: ScheduledTaskRunContext["trigger"] | undefined,
): string {
  if (!prompt.includes("{{trigger.summary}}")) return prompt;
  const summary = trigger?.summary?.trim() || "(no trigger detail)";
  // replacer 函数而不是字符串：摘要里的 `$&`/`$1` 不能被当成替换模式
  return prompt.replaceAll("{{trigger.summary}}", () => summary);
}

/** per-task 模型：仅替换本 run 的 state.model（systemPrompt 由 runPromptTurn
 *  轮前以 state.model 重排，无需在此重建）；解析不到/无凭据则回落默认模型并记日志 */
async function applyTaskModel(run: Running, task: ScheduledTask): Promise<void> {
  const provider = task.model?.provider?.trim();
  const modelId = task.model?.model?.trim();
  if (!provider || !modelId || modelId === "unknown") return;
  const catalog = getModels();
  const model = catalog.getModel(provider, modelId);
  const auth = model ? await catalog.getAuth(provider).catch(() => undefined) : undefined;
  if (!model || !auth) {
    logErr(`automation: task model ${provider}/${modelId} unavailable, using default model`);
    return;
  }
  run.agent.state.model = model;
  // 工具表按主模型图像能力条件注册 see_image：per-task 模型换掉后整表重建
  // （轮前重排 systemPrompt 只改提示词，不动工具表）。
  // 动态导入：sessions/resolve 经 automation 链回到 protocol.ts（防环）。
  try {
    const { reloadToolsForRun } = await import("../sessions/resolve");
    await reloadToolsForRun(run);
  } catch (err) {
    logErr("automation: reload tools after task model change failed:", err);
  }
}

/** 每次运行的会话标题 = 任务名 + 触发时刻。不显式命名的话，标题兜底串是
 *  首条消息截断——同一任务每次运行的 prompt 一模一样，侧边栏里全是重复标题；
 *  智能总结标题也是对同一 prompt 摘要，同样重复。建会话后立即改名，后续
 *  sessionTouch 只回填空标题、智能标题守卫（已改名 ≠ 兜底串）自动跳过。 */
export function automationRunTitle(
  task: Pick<ScheduledTask, "name" | "prompt">,
  startedAt: string,
  trigger?: ScheduledTaskRunContext["trigger"],
): string {
  const triggerTag = trigger?.type ? `[${trigger.type}] ` : "";
  const name =
    (triggerTag +
      (task.name?.trim() || task.prompt.trim().replace(/\s+/g, " ").slice(0, 24) || "定时任务")).slice(
      0,
      80,
    );
  const d = new Date(startedAt);
  if (Number.isNaN(d.getTime())) return name;
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${name} ${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** historyEntryId -> 本次运行真实的 agent sessionId（建会话即记，成功失败都留）。
 *  调度器 runHistory 每任务 ≤25 条，键随历史有界；不做清理以便事后回溯。 */
const lastRunSessions = new Map<string, string>();
export function getAutomationRunSession(historyEntryId: string): string | undefined {
  return lastRunSessions.get(historyEntryId);
}

export async function runAutomationTask(
  task: ScheduledTask,
  run: ScheduledTaskRunContext,
): Promise<void> {
  const threadId = `automation:${task.id}:${run.historyEntryId}`;
  const reqId = `auto-${run.historyEntryId}`;
  const profile = normalizeToolPolicyProfile(task.toolPolicyProfile);
  const timeoutMs =
    typeof task.timeoutMs === "number" && task.timeoutMs > 0 ? task.timeoutMs : DEFAULT_TIMEOUT_MS;

  registerAutomationThread(threadId, profile);
  let outcome: PromptTurnOutcome | undefined;
  let timedOut = false;
  let realSessionId: string | undefined;
  try {
    // 投给 agent 的就是用户创建任务时写的 prompt 原文（保存时已校验非空），
    // 不加任何前缀/包裹（见 automationPromptText）；事件触发时支持
    // {{trigger.summary}} 占位（未写占位 = 原文，语义不变）
    const prompt = applyTriggerTemplate(automationPromptText(task), run.trigger);
    if (!prompt) throw new Error(`automation task ${task.id} has an empty prompt`);
    // 预建会话走管理队列（与 runPromptTurn 的会话准备段同队串行）；
    // sessionId 传 undefined 才会新建（显式 id 被当作续流校验）。随后
    // dispatchPrompt 内 resolveSession 命中 running 表 fast path 复用同一实例
    const sess = await mgmtResolveSession(
      threadId,
      undefined,
      cwdOf(task),
      task.projectId,
    );
    realSessionId = sess.sessionId;
    lastRunSessions.set(run.historyEntryId, sess.sessionId);
    // 抢在轮初落盘前定名：侧边栏行从出现起就是可区分的标题；改名失败只丢
    // 个性化标题（回落 prompt 截断），绝不阻断运行
    try {
      await sessionRename(sess.sessionId, automationRunTitle(task, run.startedAt, run.trigger));
    } catch (err) {
      logErr(`automation: title rename failed for session ${sess.sessionId}:`, err);
    }
    await applyTaskModel(sess, task);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      timer = setTimeout(() => {
        timedOut = true;
        logErr(`automation: task ${task.id} exceeded ${timeoutMs}ms, aborting run`);
        void dispatch("", { type: "abort", threadId });
      }, timeoutMs);
      timer.unref?.();
      await dispatchPrompt(
        reqId,
        {
          threadId,
          sessionId: sess.sessionId,
          cwd: cwdOf(task),
          text: prompt,
          // 无人值守任务的注入文本不是用户提交，UserPromptSubmit 钩子据此跳过
          internal: true,
        },
        (o) => {
          outcome = o;
        },
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  } finally {
    unregisterAutomationThread(threadId);
  }

  if (timedOut) {
    throw new Error(`automation run timed out after ${timeoutMs}ms`);
  }
  if (!outcome) {
    throw new Error("automation run ended without an outcome (unexpected queue hand-off)");
  }
  if (!outcome.ok) {
    throw new Error(outcome.errorText ?? "automation run failed");
  }
  logErr(`automation: task ${task.id} completed (session ${realSessionId})`);
}

/** 用户 Stop/取消的确定性文案：已处理，不是需要重跑的失败 */
function isStoppedAutomationError(message: string): boolean {
  return /run aborted by stop request|aborted by user|stopped by user/i.test(message);
}

/** 运行结果写入 Inbox；失败只记日志，绝不影响调度器结算 */
function recordAutomationInbox(
  task: ScheduledTask,
  run: ScheduledTaskRunContext,
  ok: boolean,
  error?: string,
  stopped = false,
): void {
  try {
    const item = buildAutomationItem({
      taskId: task.id,
      taskName: task.name,
      runId: run.historyEntryId,
      ok,
      ...(stopped ? { stopped: true } : {}),
      ...(error ? { error } : {}),
      sessionId: getAutomationRunSession(run.historyEntryId),
      ...(task.projectId ? { projectId: task.projectId } : {}),
      ...(run.trigger ? { trigger: run.trigger } : {}),
      finishedAt: new Date().toISOString(),
    });
    // 用户主动停的 run 直接进历史；无需用户再处理
    upsertInboxItem(item, { markRead: stopped });
  } catch (err) {
    logErr("automation: inbox record failed:", err);
  }
}

/**
 * 带 Inbox 记账的运行入口。生产路径（protocol handlers/automations.ts 的
 * automation_run）与进程内调度器都必须走这里，确保成功/失败都会收件。
 */
export async function runAutomationTaskWithInbox(
  task: ScheduledTask,
  run: ScheduledTaskRunContext,
): Promise<void> {
  try {
    await runAutomationTask(task, run);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordAutomationInbox(task, run, false, message, isStoppedAutomationError(message));
    throw error;
  }
  recordAutomationInbox(task, run, true);
}

export const automationRunner: ScheduledTaskRunner = async (task, run) => {
  await runAutomationTaskWithInbox(task, run);
};
