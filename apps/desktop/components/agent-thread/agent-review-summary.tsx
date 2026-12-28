"use client";

import { useMemo, useState, type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import {
  ChevronDownIcon,
  FileCodeIcon,
  MessageSquareTextIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import {
  FOLD_ANIMATION_MS,
  FOLD_DURATION_STYLE,
  FOLD_EASE,
} from "@/lib/motion/fold";
import { useWorkspace } from "@/lib/workspace/workspace-store";
import { openOrFocusFileTab } from "@/lib/panels/panel-tabs";
import {
  collectReviewFindings,
  normalizeReviewPath,
  type ReviewFinding,
} from "@/lib/composer/review-findings";
import {
  getTurnParts,
  packTurnSlot,
  parseTurnSlot,
  turnHasPendingAction,
} from "@/lib/panels/message-turns";

function pathLeaf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function isAbsolutePath(path: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(path);
}

function severityClass(severity: number | undefined): string {
  if (severity === 0) {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  if (severity === 1) {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  }
  if (severity === 2) {
    return "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300";
  }
  if (severity === 3) {
    return "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300";
  }
  return "border-border bg-background text-muted-foreground";
}

/**
 * 本轮 Agent 评论汇总卡（checkpoint 式）：挂在 assistant 消息体内，按轮
 * 收口「这轮留了几条评论」；详情仍以代码行内联卡片为准，这里只做入口与
 * 逐条定位，不再往右侧面板顶部堆汇总区。
 *
 * 出现时机与产物卡/检查点卡同口径——**整轮落定后**才出：
 * - 轮内还在流式（含线程级 isRunning 空窗）、或挂着待处理的审批/提问时不出。
 *   `code_comment` 的参数在流式期是部分解析，提前挂卡会边跑边长、半截
 *   标题闪变，也会让用户误以为任务已经收尾；
 * - 只在轮末/答案尾挂一次：投影会把一轮切成多条过程消息（MAX_PARTS_PER_OUTPUT），
 *   逐条挂会重复出卡；轮中过程消息收起时也不该埋着结论。
 * - finding 按**整轮** parts 收集：评论调用可能落在任意一条切块消息里，只读
 *   当前消息会漏掉大部分意见。
 *
 * 视觉直接复用检查点卡：`bg-card` + `border-border` + `rounded-xl`，
 * 展开行通栏 hover，字号沿用 `text-ui` / `text-sm`；只把图标换成本轮语义。
 */
export const AgentReviewSummary: FC = () => {
  const t = useT();
  const workspace = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  // gate 回 packTurnSlot 的稳定串（含轮键）：非轮末/答案尾、轮未落定、纯分隔线
  // 消息一律空串。下面据此取整轮 parts。
  const gate = useAuiState((s) => {
    if (s.message.role !== "assistant") return "";
    // 等审批/提问：任务只是暂停，不是结束，结论卡先压住
    if (s.message.status?.type === "requires-action") return "";
    const packed = packTurnSlot(s.thread.messages, String(s.message.id));
    const slot = parseTurnSlot(packed);
    if (!slot || slot.dividerOnly) return "";
    if (!slot.isTurnEnd && !slot.isAnswerTail) return "";
    // 轮内仍在流式（slot.turnRunning 覆盖轮内切块；最新轮叠加线程级状态，
    // 兜住消息状态位为空窗的挤压/排队准备段）
    if (slot.turnRunning || (slot.isLastTurn && s.thread.isRunning)) return "";
    // 审批/提问若落在同轮其它切块，当前消息的 status 看不到；按整轮再扫一次
    if (turnHasPendingAction(s.thread.messages, slot.turnKey)) return "";
    return packed;
  });
  const slot = useMemo(() => (gate ? parseTurnSlot(gate) : null), [gate]);
  const parts = useAuiState((s) =>
    slot ? getTurnParts(s.thread.messages, slot.turnKey) : null,
  );
  const findings = useMemo(
    () =>
      parts
        ? collectReviewFindings([{ content: parts }]).filter(
            (finding) => finding.source === "agent",
          )
        : [],
    [parts],
  );
  if (findings.length === 0) return null;

  const openFinding = (finding: ReviewFinding) => {
    if (!workspace) return;
    const path = normalizeReviewPath(finding.path, workspace);
    if (isAbsolutePath(path)) return;
    openOrFocusFileTab(
      workspace,
      path,
      pathLeaf(path),
      finding.startLine,
    );
    window.dispatchEvent(new Event("agent-panel:open"));
  };

  const title =
    findings.length === 1
      ? t("chat.codeComment.agentCommentOne")
      : t("chat.codeComment.agentCommentMany", { count: findings.length });

  return (
    <div
      data-slot="aui_message-review-summary"
      className="animate-in fade-in-0 duration-200"
      style={FOLD_DURATION_STYLE}
    >
      <div className="bg-card border-border rounded-xl border text-ui">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => {
            if (!allowToggle()) return;
            setExpanded((value) => !value);
          }}
          className={cn(
            "hover:bg-muted/60 active:bg-muted/80 flex w-full cursor-pointer items-center gap-x-2.5 p-2 text-left transition-colors focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none",
            expanded ? "rounded-t-xl rounded-b-none" : "rounded-xl",
          )}
        >
          <ChevronDownIcon
            className={cn(
              "text-muted-foreground size-4 shrink-0 transition-transform duration-(--animation-duration)",
              FOLD_EASE,
              expanded && "rotate-180",
            )}
          />
          <MessageSquareTextIcon className="text-muted-foreground size-4 shrink-0" />
          <span className="text-foreground/90 shrink-0 text-sm font-medium">
            {title}
          </span>
        </button>
        {expanded ? (
          <div className="border-border/60 border-t px-1.5 py-1.5">
            <div className="flex flex-col gap-0.5">
              {findings.map((finding) => {
                const path = normalizeReviewPath(finding.path, workspace);
                const navigable = Boolean(workspace) && !isAbsolutePath(path);
                const lineLabel =
                  finding.startLine === undefined
                    ? null
                    : finding.endLine !== undefined &&
                        finding.endLine !== finding.startLine
                      ? t("chat.codeComment.range", {
                          start: finding.startLine,
                          end: finding.endLine,
                        })
                      : t("chat.codeComment.line", {
                          line: finding.startLine,
                        });
                return (
                  <button
                    key={`${finding.id}:${finding.path}`}
                    type="button"
                    onClick={() => openFinding(finding)}
                    disabled={!navigable}
                    className={cn(
                      "flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors",
                      navigable
                        ? "hover:bg-muted/60 cursor-pointer"
                        : "cursor-default",
                    )}
                  >
                    <FileCodeIcon className="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {finding.severity !== undefined ? (
                          <span
                            className={cn(
                              "shrink-0 rounded border px-1 text-2xs font-medium",
                              severityClass(finding.severity),
                            )}
                          >
                            P{finding.severity}
                          </span>
                        ) : null}
                        <span className="text-foreground/90 truncate text-sm font-medium">
                          {finding.title || pathLeaf(path)}
                        </span>
                        {lineLabel ? (
                          <span className="text-muted-foreground shrink-0 text-xs">
                            {lineLabel}
                          </span>
                        ) : null}
                      </div>
                      <div className="text-muted-foreground truncate">
                        {path}
                      </div>
                      {finding.body ? (
                        <div className="text-foreground/80 mt-0.5 line-clamp-2 text-ui whitespace-pre-wrap">
                          {finding.body}
                        </div>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
};
