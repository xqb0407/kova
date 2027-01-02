/**
 * 会话转录分叉（协议 fork_session 与跨会话工具共用）。
 *
 * 规则沿用原 fork 行为：复制源转录到全新 sessionId，header 重写、索引行插入、
 * 模型/思考档位继承；模式/审批档不继承（安全侧选择回到默认）。调用方只拿新
 * sessionId，不在这里发送任何 prompt。
 */
import { THINKING_LEVELS } from "../model/model-catalog";
import { logErr } from "../log";
import {
  sessionInsert,
  sessionList,
  sessionPrefsSet,
  sessionTouch,
} from "../storage/hostdb";
import { sendSessionsChanged } from "../protocol/stream";
import { stripDirectiveTokens } from "./session-title-summarize";
import {
  copyTranscriptForBranch,
  writeCopiedTranscript,
} from "./transcript-copy";
import { scanTranscript } from "./transcript";

export type ForkSessionResult = {
  sessionId: string;
  messageCount: number;
};

export async function forkSessionCopy(input: {
  sourceSessionId: string;
  upToSeq?: number;
}): Promise<ForkSessionResult> {
  const sourceId = input.sourceSessionId;
  const src = (await sessionList()).find((row) => row.id === sourceId);
  if (!src) throw new Error(`session not found: ${sourceId}`);
  // 辅助会话的正文是父会话的 model-only 副本，再分叉只会把语义带得更乱。
  if (src.kind === "side_chat") {
    throw new Error("side chat session cannot be forked");
  }
  const copied = await copyTranscriptForBranch({
    sourceSessionId: sourceId,
    preserveGoalState: true,
    ...(input.upToSeq !== undefined ? { upToSeq: input.upToSeq } : {}),
  });
  // parentSession = fork 溯源；会话身份用 id 而不是路径。
  await writeCopiedTranscript(
    copied.newId,
    {
      type: "header",
      schema: 1,
      id: copied.newId,
      cwd: src.cwd,
      created_at: new Date().toISOString(),
      parentSession: sourceId,
      ...(copied.remote ? { remote: copied.remote } : {}),
    },
    copied.lines,
  );
  await sessionInsert(copied.newId, src.cwd, {
    projectId: src.projectId ?? null,
    ...(src.worktreeId ? { worktreeId: src.worktreeId } : {}),
  });
  // 转录复制只带消息行；模型/思考档位从源会话当前真值链继承，否则分叉首轮
  // 会静默回落默认模型。模式/审批档不继承。
  const srcScan = scanTranscript(sourceId);
  const inheritedModel =
    srcScan.model ??
    (src.modelProvider && src.modelId
      ? { provider: src.modelProvider, modelId: src.modelId }
      : null);
  const inheritedThinking =
    srcScan.thinkingLevel ??
    (src.thinkingLevel &&
    (THINKING_LEVELS as readonly string[]).includes(src.thinkingLevel)
      ? src.thinkingLevel
      : null);
  if (inheritedModel || inheritedThinking) {
    await sessionPrefsSet(copied.newId, {
      ...(inheritedModel
        ? { modelProvider: inheritedModel.provider, modelId: inheritedModel.modelId }
        : {}),
      ...(inheritedThinking ? { thinkingLevel: inheritedThinking } : {}),
    }).catch((error) =>
      logErr(`fork prefs inherit failed (fork=${copied.newId}):`, error),
    );
  }
  const srcTitle = src.title || stripDirectiveTokens(src.first_message).slice(0, 60);
  await sessionTouch(
    copied.newId,
    srcTitle ? `${srcTitle}（分支）` : "",
    src.first_message,
    copied.messageCount,
  );
  sendSessionsChanged("created", copied.newId);
  return { sessionId: copied.newId, messageCount: copied.messageCount };
}
