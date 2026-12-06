/**
 * 代码审查 finding（code_review_comment）：模型对具体代码行留一条结构化审查意见。
 *
 * 成熟项目的 review finding 通常是结构化对象（file/line/severity/body），而不是
 * 让模型在正文里写私有标记、前端再解析。这里走 Kova 的工具通道——schema 校验、
 * tool-call 随消息持久化、UI 从参数直接渲染，不扫描正文，也不会把内部 token
 * 带进复制/分享。
 *
 * 只读：不写文件、不触网、不需要审批。工具只做参数校验与路径归一，finding 本体
 * 由前端代码行内联卡片 + 每轮审查汇总卡消费。
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { displayPath } from "./open-file-tool";

export const CODE_REVIEW_COMMENT_TOOL = "code_review_comment";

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

export function buildCodeReviewCommentTool(cwd: string): AgentTool {
  return {
    name: CODE_REVIEW_COMMENT_TOOL,
    label: "Code Review Comment",
    description:
      "Record one actionable code-review finding anchored to specific lines in a file. " +
      "Use this when the user asks you to add review comments or annotations to code lines. " +
      "This is a review-annotation channel, NOT a request to edit the source: never add " +
      "explanatory comments to the file or modify it just to satisfy the request. " +
      "The user sees the finding inline on the reviewed lines and in a per-turn review summary, " +
      "with a severity badge and a jump-to-line action. " +
      "Call it once per finding; skip it when there is nothing actionable. " +
      "Read-only: it never modifies files and needs no approval. " +
      "The path may be workspace-relative (preferred) or absolute.",
    parameters: obj({
      file: str({
        description: "Workspace-relative (preferred) or absolute path of the reviewed file",
      }),
      title: str({
        description: "Short actionable title, e.g. \"Off-by-one in loop bound\"",
      }),
      body: str({
        description: "One-paragraph explanation: what is wrong and why it matters",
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
      if (!rawFile) return textResult("code_review_comment：缺少 file 参数");
      if (!title) return textResult("code_review_comment：缺少 title 参数");
      if (!body) return textResult("code_review_comment：缺少 body 参数");

      const abs = path.isAbsolute(rawFile) ? rawFile : path.resolve(cwd, rawFile);
      // 远程项目/已删除文件的路径在本地不存在：finding 仍要能记录（点击由
      // 前端按 workspace 路由），只拦“明确是目录”的错误目标。
      const existsLocally = existsSync(abs);
      if (existsLocally && statSync(abs).isDirectory()) {
        return textResult(`code_review_comment：${rawFile} 是目录，不是文件`);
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
        `已记录代码审查意见 ${shown}${range}${sev !== undefined ? `（P${sev}）` : ""}：${title}` +
          (existsLocally ? "" : "（本地未找到该文件；远程/已删除文件仍记录）"),
      );
    },
  };
}
