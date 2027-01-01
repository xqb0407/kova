/**
 * 提交信息生成（桌面端 Git 面板提交框的「AI 生成提交信息」）：把渲染层聚合的
 * git diff 交给会话当前模型做一次**独立 one-shot** 概括，生成的提交信息回填
 * 输入框（同 prompt-optimize / session-title-summarize 通道，不进会话上下文）。
 *
 * 与 prompt-optimize 的差异：没有芯片掩码/还原（diff 里不该出现芯片），但
 * diff 体积大——渲染层已按 16000 字符截断，这里再设一道硬闸门；模型跑飞
 * （复读/注水）时按输出超长判失败，绝不把几千行塞进提交框。
 */
import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import { logErr } from "../log";
import { acquireModelRequestSlot } from "../model/concurrency-gate";

/** streamSimple 的最小形状（同 prompt-optimize：只透 signal） */
type StreamSimpleFn = (
  model: Model<Api>,
  context: Context,
  options?: { signal?: AbortSignal },
) => AsyncIterable<unknown>;

/** diff 长度闸门：渲染层已截到 16000，这里兜底防调用方失控 */
export const COMMIT_DIFF_MAX_CHARS = 24000;
/** 提交信息长度闸门：模型跑飞（复读）时判失败而不是把提交框塞爆 */
export const COMMIT_MSG_MAX_OUTPUT = 4000;

const SYSTEM_PROMPT = `你是提交信息生成器。用户消息里 <diff> 标签之间是本次待提交改动的 git diff（超长时可能被截断，截断处会有标注），<log> 标签里是仓库最近的提交（用于对齐语言与风格）。生成一条提交信息，严格遵守：
1. 第一行是不超过 72 字符的摘要，概括这批改动"做了什么、为什么"，用祈使语气，不以句号结尾。
2. 若改动包含多个相对独立的要点，第一行后空一行，用 "- " 开头列出要点（每条一行，最多 7 条，每条不超过 72 字符）。
3. 语言与 <log> 里最近提交保持一致；<log> 为空时用简体中文。
4. 忠于 diff：不得虚构没出现的改动、文件或数字。
5. 只输出提交信息本身：不要 Markdown 代码围栏、不要"提交信息："之类前缀、不要解释你的生成过程。`;

/** 组装 one-shot 请求上下文（system 规则 + 单条 user 消息，不带任何会话历史） */
function commitMessageContext(input: CommitMessageInput): Context {
  const msg: Message = {
    role: "user",
    content:
      `请根据 <diff> 标签里的改动生成一条提交信息：\n\n` +
      `<diff>\n${input.diff}\n</diff>\n` +
      (input.recentLog ? `<log>\n${input.recentLog}\n</log>\n` : "") +
      (input.branch ? `<branch>${input.branch}</branch>\n` : "") +
      `记住：只输出提交信息本身。`,
    timestamp: Date.now(),
  };
  return { systemPrompt: SYSTEM_PROMPT, messages: [msg] };
}

/** done 事件终态消息里的文本块拼接（兼容端点不走 text_delta 时兜底） */
function textFromAssistantMessage(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    const p = part as { type?: string; text?: unknown } | null;
    if (p && p.type === "text" && typeof p.text === "string") out += p.text;
  }
  return out;
}

/** 流错误事件 → 可读失败原因（同 prompt-optimize：优先 provider 的 errorMessage） */
function describeStreamError(err: unknown): string {
  const o = err as { errorMessage?: unknown; message?: unknown } | null | undefined;
  const raw =
    typeof o?.errorMessage === "string"
      ? o.errorMessage
      : typeof o?.message === "string"
        ? o.message
        : typeof err === "string"
          ? err
          : "";
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return "模型返回错误";
  return `模型返回错误：${text.length > 200 ? `${text.slice(0, 200)}…` : text}`;
}

/** 提交信息生成结果：失败带原因（前端错误条用），成功带清洗后的信息 */
export type CommitMessageOutcome =
  | { ok: true; text: string }
  | { ok: false; error: string };

/** 提交信息生成入参：diff 必填（渲染层聚合），branch/log 用于对齐风格 */
export type CommitMessageInput = {
  diff: string;
  branch?: string;
  recentLog?: string;
};

/**
 * diff → 提交信息（one-shot → 清洗）。清洗规则：
 * - 剥掉模型偶尔自作主张包的代码围栏与常见前缀（"提交信息：" 等）；
 * - 压掉行尾空白与连续空行。
 */
export async function generateCommitMessage(
  streamSimple: StreamSimpleFn,
  model: Model<Api>,
  input: CommitMessageInput,
  options?: { signal?: AbortSignal },
): Promise<CommitMessageOutcome> {
  const diff = input.diff.trim();
  if (!diff) return { ok: false, error: "没有可生成的改动" };
  if (diff.length > COMMIT_DIFF_MAX_CHARS) {
    return { ok: false, error: `diff 过长（超过 ${COMMIT_DIFF_MAX_CHARS} 字）` };
  }
  const context = commitMessageContext(input);
  let text = "";
  let stopReason: string | undefined;
  let finalMessageText = "";
  let release: (() => void) | undefined;
  try {
    // 用户点击生成提交信息：high 优先；槽位罩住整条流，finally 释放。
    release = await acquireModelRequestSlot(options?.signal, { priority: "high" });
    for await (const event of streamSimple(model, context, {
      signal: options?.signal,
    })) {
      if (options?.signal?.aborted) return { ok: false, error: "已取消" };
      const ev = event as {
        type?: string;
        delta?: string;
        error?: unknown;
        reason?: string;
        message?: unknown;
      };
      if (ev.type === "text_delta") {
        text += String(ev.delta ?? "");
      } else if (ev.type === "done") {
        stopReason = typeof ev.reason === "string" ? ev.reason : undefined;
        finalMessageText = textFromAssistantMessage(ev.message);
      } else if (ev.type === "error") {
        logErr("commit message stream error:", ev.error);
        return { ok: false, error: describeStreamError(ev.error) };
      }
    }
  } catch (err) {
    if (options?.signal?.aborted) return { ok: false, error: "已取消" };
    logErr("commit message failed:", err);
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    release?.();
  }
  let output = (text || finalMessageText).trim();
  if (!output) {
    return {
      ok: false,
      error: stopReason
        ? `模型没有输出（stop=${stopReason}）`
        : "模型没有输出",
    };
  }
  output = output
    .replace(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/u, "$1")
    .replace(/^(?:提交信息|commit\s*message)\s*[:：]\s*/iu, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  if (!output) return { ok: false, error: "模型没有输出有效提交信息" };
  if (output.length > COMMIT_MSG_MAX_OUTPUT) {
    return { ok: false, error: "生成的提交信息过长，请重试" };
  }
  return { ok: true, text: output };
}
