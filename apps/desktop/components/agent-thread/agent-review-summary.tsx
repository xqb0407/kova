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
import { useWorkspace } from "@/lib/workspace/workspace-store";
import { openOrFocusFileTab } from "@/lib/panels/panel-tabs";
import {
  collectReviewFindings,
  normalizeReviewPath,
  type ReviewFinding,
} from "@/lib/composer/review-findings";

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
 * 本轮 Agent 审查意见汇总卡（checkpoint 式）：和检查点卡一样挂在 assistant
 * 消息体内，按轮收口「这轮留了几条审查意见」；详情仍以代码行内联卡片为准，
 * 这里只做入口与逐条定位，不再往右侧审查面板顶部堆汇总区。
 *
 * 视觉直接复用检查点卡：`bg-muted/40` + `border-border/60` + `rounded-xl`，
 * 展开行通栏 hover，字号沿用 `text-ui` / `text-sm`；只把图标换成本轮语义。
 */
export const AgentReviewSummary: FC = () => {
  const t = useT();
  const workspace = useWorkspace();
  const parts = useAuiState((s) => s.message.parts);
  const [expanded, setExpanded] = useState(false);
  const findings = useMemo(
    () =>
      collectReviewFindings([{ content: parts }]).filter(
        (finding) => finding.source === "agent",
      ),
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
      ? t("chat.codeComment.agentReviewOne")
      : t("chat.codeComment.agentReviewMany", { count: findings.length });

  return (
    <div
      data-slot="aui_message-review-summary"
      className="animate-in fade-in-0 duration-200"
    >
      <div className="bg-muted/40 border-border/60 rounded-xl border text-ui">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className={cn(
            "hover:bg-muted/60 active:bg-muted/80 flex w-full cursor-pointer items-center gap-x-2.5 p-2 text-left transition-colors focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none",
            expanded ? "rounded-t-xl rounded-b-none" : "rounded-xl",
          )}
        >
          <ChevronDownIcon
            className={cn(
              "text-muted-foreground size-4 shrink-0 transition-transform duration-200",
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
