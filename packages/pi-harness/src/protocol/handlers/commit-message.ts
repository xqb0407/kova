/**
 * 提交信息生成命令（Git 面板提交框「AI 生成提交信息」）：渲染层聚合好本轮
 * 改动的 diff 文本，sidecar 用会话当前模型做一次独立 one-shot 概括，结果由
 * 前端回填提交框。
 *
 * 与 optimize_prompt 同款派活纪律（见 handlers/optimize.ts 头注释）：不占
 * mgmt 串行队列，handler 只做校验与派活即返回，结果用**同一个 reqId** 晚点
 * 发回；前端 piRequest 按协议表（generate_commit_message = 122s 级）等它。
 * 无独立 cancel 命令：在飞时渲染层禁用生成按钮，重复 jobId 直接报错。
 *
 * diff 由**渲染层**聚合（git_diff IPC 逐文件拼装、总量截断）——sidecar 的
 * cwd 是会话工作区，不必然等于 Git 面板当前选中仓库，所以不在这里跑 git。
 */
import { classifyAgentError, toWireError } from "../../agent/agent-errors";
import { generateCommitMessage } from "../../sessions/commit-message";
import { logErr } from "../../log";
import { getModels } from "../../model/model-catalog";
import { beginOp, endOp } from "../exit";
import { send } from "../stream";
import type { CommandHandler } from "../command";
import { resolveSessionModel } from "./optimize";

/** jobId → 在飞生成（收尾自删）。无 cancel 命令：仅用于拒绝重复并发 */
const jobs = new Set<string>();

export const handlers: Record<string, CommandHandler> = {
  generate_commit_message: async (reqId, msg) => {
    const jobId = String(msg.jobId ?? "");
    const diff = typeof msg.diff === "string" ? msg.diff : "";
    const threadId = String(msg.threadId ?? "default");
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : threadId;
    const branch = typeof msg.branch === "string" ? msg.branch : undefined;
    const recentLog = typeof msg.recentLog === "string" ? msg.recentLog : undefined;
    // 校验全部前置：被拒命令不得占用 reqId（应答由这里同步给出）
    if (!jobId) throw new Error("jobId required");
    if (!diff.trim()) throw new Error("没有可生成提交信息的改动");
    if (jobs.has(jobId)) throw new Error(`commit message job already running: ${jobId}`);
    const pick = await resolveSessionModel(threadId, sessionId, msg.model);
    if (!pick) throw new Error("没有可用模型，请先选择模型");
    const model = pick.model;

    jobs.add(jobId);
    beginOp();
    // 诊断线：diff 字符数、所用模型与来源（pi-agent.log 可回溯）
    logErr(
      "generate_commit_message:",
      `job=${jobId}`,
      `diff=${diff.length}`,
      `model=${model.provider}/${model.id}`,
      `via=${pick.via}`,
    );
    void (async () => {
      try {
        const outcome = await generateCommitMessage(
          getModels().streamSimple.bind(getModels()),
          model,
          { diff, ...(branch ? { branch } : {}), ...(recentLog ? { recentLog } : {}) },
        );
        if (!outcome.ok) {
          send({
            id: reqId,
            type: "error",
            errorText: outcome.error,
            error: toWireError(classifyAgentError(outcome.error, { opaqueFallback: "runtime" })),
          });
          return;
        }
        send({
          id: reqId,
          type: "commit_message_generated",
          jobId,
          text: outcome.text,
          model: `${model.provider}/${model.id}`,
        });
      } catch (err) {
        sendFailure(reqId, err instanceof Error ? err.message : String(err));
      } finally {
        jobs.delete(jobId);
        endOp();
      }
    })();
  },
};

/** 异步失败的应答：与 handleLine 的 catch 同形（前端 piRequest 见 error 即抛） */
function sendFailure(reqId: string, errorText: string): void {
  send({
    id: reqId,
    type: "error",
    errorText,
    error: toWireError(classifyAgentError(errorText, { opaqueFallback: "runtime" })),
  });
}
