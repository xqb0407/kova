"use client";

import { piRequest, type PiResponse } from "./pi-bridge";

/** generate_commit_message 的唯一成功终态应答（error 帧由 piRequest 抛 Error；
 *  无 cancel——在飞时渲染层禁用按钮，重复 jobId 由 sidecar 直接报错） */
type GenerateResponse = Extract<
  PiResponse,
  { type: "commit_message_generated" }
>;

/** 生成成功载荷 */
export type CommitMessageResult = {
  /** 生成的提交信息（sidecar 已清洗：剥围栏/前缀、压空白） */
  text: string;
  /** 实际使用的模型（provider/modelId） */
  model: string;
};

/**
 * 提交信息生成 RPC 封装（Git 面板提交框「AI 生成提交信息」）：sidecar
 * `generate_commit_message` 派活即返回、结果晚点用同一 reqId 发回（同
 * optimize_prompt 的派活纪律，见 packages/pi-harness/src/protocol/handlers/
 * commit-message.ts——LLM 调用不占 mgmt 串行队列）。超时不传：预算由协议表
 * 给（pi-protocol/timeouts 的 generate_commit_message = 122s 级），通道自动抬。
 *
 * diff 由调用方（git-view）聚合并截断（≤16000 字符）；sidecar 只做模型概括。
 * sessionId 必须是**真会话 id**（`piSessionIdForThread` 转换后的值）：sidecar
 * 用它读会话模型真值。
 */
export async function generateCommitMessage(params: {
  threadId: string;
  sessionId?: string;
  jobId: string;
  /** 渲染层聚合的 diff 文本（≤16000 字符，超长已截断并标注） */
  diff: string;
  branch?: string;
  /** 仓库最近提交的主题行（用于对齐语言与风格） */
  recentLog?: string;
}): Promise<CommitMessageResult> {
  const res = await piRequest<GenerateResponse>({
    type: "generate_commit_message",
    threadId: params.threadId,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    jobId: params.jobId,
    diff: params.diff,
    ...(params.branch ? { branch: params.branch } : {}),
    ...(params.recentLog ? { recentLog: params.recentLog } : {}),
  });
  return { text: res.text, model: res.model };
}
