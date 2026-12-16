/**
 * 代码行评论（code_comment）：模型对具体代码行留一条结构化评论。
 *
 * 这是**评论通道**，不是审查机制本身——审查、分析与结论归模型正文，评论只负责
 * 把一条说明锚到具体行。工具名刻意不带 "review"：名字会进提示词，带 review 会让
 * 模型把普通审查请求也路由到这个通道，拿它替代正文结论。
 *
 * 成熟项目的行级评论通常是结构化对象（file/line/severity/body），而不是
 * 让模型在正文里写私有标记、前端再解析。这里走 Kova 的工具通道——schema 校验、
 * tool-call 随消息持久化、UI 从参数直接渲染，不扫描正文，也不会把内部 token
 * 带进复制/分享。
 *
 * 只读：不写文件、不触网、不需要审批。工具只做参数校验与路径归一，评论本体
 * 由前端代码行内联卡片 + 每轮评论汇总卡消费。
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { displayPath } from "./open-file-tool";

export const CODE_COMMENT_TOOL = "code_comment";

/** 与 tools.ts textResult 同形（AgentToolResult.details 必填） */
const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
});

function positiveInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return undefined;
  return Math.trunc(parsed);
}

function severity(value: unknown): number | undefined {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  const truncated = Math.trunc(parsed);
  return truncated >= 0 && truncated <= 3 ? truncated : undefined;
}

export function buildCodeCommentTool(cwd: string): AgentTool {
  return {
    name: CODE_COMMENT_TOOL,
    label: "Code Comment",
    description:
      "Leave one comment anchored to specific lines in a file. " +
      "Use it only when the user asked for comments or annotations on code lines. " +
      "It is a comment channel, not the review itself: the analysis and the conclusions " +
      "belong in your reply; for a plain review request, report the findings in your reply " +
      "instead of calling this tool. " +
      "Never add explanatory comments to the source file or modify it to satisfy a comment request. " +
      "The user sees the comment inline on the lines and in a per-turn summary, with a severity " +
      "badge and a jump-to-line action. " +
      "Call it once per comment; skip it when there is nothing to annotate. " +
      "Read-only: it never modifies files and needs no approval. " +
      "The path may be workspace-relative (preferred) or absolute.",
    parameters: obj({
      file: str({
        description:
          "Workspace-relative (preferred) or absolute path of the file the comment refers to",
      }),
      title: str({
        description: "Short label for the comment, e.g. \"Off-by-one in loop bound\"",
      }),
      body: str({
        description: "One-paragraph comment: what to look at and why it matters",
      }),
      startLine: opt(num({ description: "1-based start line (optional)" })),
      endLine: opt(num({ description: "1-based end line (optional; defaults to startLine)" })),
      severity: opt(
        num({
          description:
            "0 = must fix, 1 = high, 2 = medium, 3 = low (optional; omit when unsure)",
        }),
      ),
    }),
    execute: async (_id, params) => {
      const p = params as {
        file?: unknown;
        title?: unknown;
        body?: unknown;
        startLine?: unknown;
        endLine?: unknown;
        severity?: unknown;
      };
      const rawFile = String(p.file ?? "").trim();
      const title = String(p.title ?? "").trim();
      const body = String(p.body ?? "").trim();
      if (!rawFile) return textResult("code_comment：缺少 file 参数");
      if (!title) return textResult("code_comment：缺少 title 参数");
      if (!body) return textResult("code_comment：缺少 body 参数");

      const abs = path.isAbsolute(rawFile) ? rawFile : path.resolve(cwd, rawFile);
      // 远程项目/已删除文件的路径在本地不存在：finding 仍要能记录（点击由
      // 前端按 workspace 路由），只拦“明确是目录”的错误目标。
      const existsLocally = existsSync(abs);
      if (existsLocally && statSync(abs).isDirectory()) {
        return textResult(`code_comment：${rawFile} 是目录，不是文件`);
      }

      const startLine = positiveInteger(p.startLine);
      const parsedEnd = positiveInteger(p.endLine);
      const endLine =
        startLine !== undefined && parsedEnd !== undefined
          ? Math.max(startLine, parsedEnd)
          : startLine;
      const shown = displayPath(cwd, rawFile);
      const range =
        startLine === undefined
          ? ""
          : endLine !== undefined && endLine !== startLine
            ? `:${startLine}-${endLine}`
            : `:${startLine}`;
      const sev = severity(p.severity);
      return textResult(
        `已记录代码评论 ${shown}${range}${sev !== undefined ? `（P${sev}）` : ""}：${title}` +
          (existsLocally ? "" : "（本地未找到该文件；远程/已删除文件仍记录）"),
      );
    },
  };
}
