"use client";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode,
} from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { ChevronDownIcon, RepeatIcon, WrenchIcon } from "lucide-react";
import { MarkdownText } from "@/components/assistant-ui/elements/markdown-text";
import {
  ReasoningContent,
  ReasoningRoot,
  ReasoningText,
  ReasoningTrigger,
} from "@/components/assistant-ui/elements/reasoning.aui";
import { SUBAGENT_TOOL_META } from "@/lib/subagent/tool-meta";
import {
  ScrollingText,
  ToolRow,
} from "@/components/assistant-ui/elements/tool-row.aui";
import {
  toolCallIdForDelegation,
  type SubagentBlock,
  type SubagentRunState,
} from "@/lib/subagent/subagent-runs";
import {
  ToolGroupContent,
  ToolGroupRoot,
  ToolGroupTrigger,
} from "@/components/assistant-ui/elements/tool-group.aui";
import {
  buildSubagentTranscript,
  groupSubagentContent,
  groupSubagentSegments,
  type SubagentContentUnit,
  type SubagentToolBlock,
  type SubagentTranscriptMessage,
  type SubagentTranscriptSegment,
} from "@/lib/subagent/subagent-transcript";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { OdometerText } from "@/components/ui/odometer-number";
import { startFoldScroll } from "../fold-scroll-coordinator";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import { useT } from "@/lib/i18n";
import { useMessageStreamSettings } from "@/lib/pi/message-stream-settings";
import { setTurnCollapsed, useTurnCollapsed } from "@/lib/panels/turn-collapse";
import { cn } from "@/lib/utils";
import { FOLD_ANIMATION_MS, FOLD_EASE } from "@/lib/motion/fold";
import {
  LiveElapsed,
  TurnRule,
  formatDuration,
} from "@/components/agent-thread/turn-parts";

/**
 * 子智能体面板的「对话列表」视图：把 delegate 的活动流按会话列表的观感重排。
 * 视觉对齐主会话——派活说明走 user 气泡（右对齐、bg-muted 圆角块），
 * 子智能体的每轮输出与末条报告走 assistant 样式（左对齐、无气泡底、
 * Markdown + 工具行 + 可折叠思考）。数据分段在 subagent-transcript（纯函数）。
 *
 * 大折叠对齐主会话：一次委派 = 一轮对话，轮内过程（各 turn 的思考/工具/
 * 过程正文）收起成一行「已工作 X」摘要，报告作为答始终可见；运行中默认
 * 展开、结束后默认收起，用户手动开合长期接管。状态复用
 * lib/panels/turn-collapse（按 delegationId + 段号隔离）。
 */

type TextishBlock = Extract<SubagentBlock, { id: string }>;

/**
 * 思考块：直接复用主会话的 Reasoning 原语（assistant-message 的 group-reasoning
 * 同款接线），观感与行为逐一对齐——流式期间展开且底部吸附预览（max-h 滚动 +
 * 渐隐）、思考结束自动收拢、收尾后的手动开合长期接管、展开动画与滚动锁定同套。
 * streaming 用 block.done 折算：活动流未收到该块的结束事件即在思考中。
 */
const ThinkingBlockView: FC<{ block: TextishBlock }> = ({ block }) => {
  const streaming = !block.done;
  return (
    <ReasoningRoot variant="ghost" streaming={streaming}>
      <ReasoningTrigger active={streaming} />
      <ReasoningContent aria-busy={streaming}>
        <ReasoningText text={block.text} />
      </ReasoningContent>
    </ReasoningRoot>
  );
};

const ToolBlockView: FC<{
  block: Extract<SubagentBlock, { toolCallId: string }>;
}> = ({ block }) => {
  const meta = SUBAGENT_TOOL_META[block.toolName];
  const Icon = meta?.icon ?? WrenchIcon;
  return (
    <ToolRow
      label={meta?.label ?? block.toolName}
      icon={<Icon className="size-4 shrink-0" />}
      primary={block.argsSummary || undefined}
      mono
      secondary={block.done ? block.resultSummary : undefined}
      running={!block.done}
      failed={!!block.failed}
    />
  );
};

/** 连续工具调用的折叠组（对齐主会话的 ghost 组）：组头是类别名 + 计数，
 *  展开看逐条工具行；单元素不成组，直接平铺那一行 */
const ToolGroupView: FC<{ tools: SubagentToolBlock[] }> = ({ tools }) => {
  // 同类工具用它的类别名/图标；混合则回退通用扳手 + 纯计数
  const names = new Set(tools.map((t) => t.toolName));
  const single = names.size === 1 ? tools[0]!.toolName : undefined;
  const meta = single ? SUBAGENT_TOOL_META[single] : undefined;
  const Icon = meta?.icon ?? WrenchIcon;
  const label = single
    ? `${meta?.label ?? single} · ${tools.length}`
    : `${tools.length} 个工具调用`;
  const running = tools.some((t) => !t.done);
  return (
    <ToolGroupRoot variant="ghost" live={running}>
      <ToolGroupTrigger
        count={tools.length}
        label={label}
        icon={<Icon className="size-4 shrink-0" />}
        active={running}
      />
      <ToolGroupContent>
        {tools.map((t) => (
          <ToolBlockView key={t.toolCallId} block={t} />
        ))}
      </ToolGroupContent>
    </ToolGroupRoot>
  );
};

/** 段内块渲染（turn/message 块已被 transcript 吸收为段边界/user 气泡，tool 块走分组单元） */
const BlockView: FC<{ block: SubagentBlock }> = ({ block }) => {
  switch (block.kind) {
    case "thinking":
      return <ThinkingBlockView block={block} />;
    case "text":
      // 空正文块（模型只发 start/end 或纯空白）：不渲染，别在过程流里留空隙
      if (!block.text.trim()) return null;
      return (
        <div className="text-sm leading-relaxed">
          <MarkdownText text={block.text} />
        </div>
      );
    case "retry":
      // provider 自动重试行：琥珀色（与主会话重试 chip / loop 视图重试行同调），
      // 带第几次、退避时长与错误码，错误原文进 title
      return (
        <div
          className="text-amber-600 dark:text-amber-400 mt-1 inline-flex min-w-0 items-center gap-1.5 text-xs"
          title={block.message ?? block.code}
        >
          <RepeatIcon className="size-3 shrink-0" />
          <span className="shrink-0">
            provider 重试（{block.attempt}/{block.maxRetries}），
            等 {fmtRetryDelay(block.delayMs)}
          </span>
          <span className="truncate opacity-70">{block.code}</span>
        </div>
      );
    default:
      return null;
  }
};

const unitKey = (u: SubagentContentUnit, i: number): string =>
  u.kind === "tools"
    ? `tools-${u.tools[0]?.toolCallId ?? i}`
    : blockKey(u.block, i);

const ContentUnitView: FC<{ unit: SubagentContentUnit }> = ({ unit }) => {
  if (unit.kind === "block") return <BlockView block={unit.block} />;
  if (unit.tools.length === 1) return <ToolBlockView block={unit.tools[0]!} />;
  return <ToolGroupView tools={unit.tools} />;
};

const blockKey = (b: SubagentBlock, i: number): string =>
  b.kind === "tool"
    ? b.toolCallId
    : b.kind === "turn"
      ? `turn-${i}`
      : b.kind === "message"
        ? `message-${b.at}`
        : b.kind === "retry"
          ? `retry-${b.at}`
          : `${b.kind}-${b.id}`;

/** 重试退避时长的读数（面板行内用；与 loop-view fmtMs 同口径的紧凑版） */
const fmtRetryDelay = (ms: number): string =>
  ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)}s` : `${Math.round(ms)}ms`;

/** 消息时间戳：HH:MM（本地时区，等宽数字对齐） */
const clock = (ms: number | undefined): string | undefined => {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined;
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 气泡长内容折叠：超 144px 折叠 + 圆形展开钮 + 底部渐隐（与主会话用户气泡
 *  同款观感；那份是 user-message 私有件，这里就地镜像，避免把面板拖进
 *  CodeMirror 等重依赖） */
const BUBBLE_COLLAPSED_HEIGHT = 144;
const CollapsibleBubbleContent: FC<{ children: ReactNode }> = ({
  children,
}) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const [isLong, setIsLong] = useState(false);
  // 高度 transition 不是共享 Collapsible，开合前直接登记折叠滚动协调器。
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);

  useEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const measure = () => {
      const height = element.scrollHeight;
      setContentHeight(height);
      setIsLong(height > BUBBLE_COLLAPSED_HEIGHT);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [children]);

  const collapsed = isLong && !expanded;
  const visibleHeight = collapsed
    ? BUBBLE_COLLAPSED_HEIGHT
    : isLong
      ? contentHeight
      : "auto";

  return (
    <div className="relative">
      {/* 与主会话同款：渐隐贴裁剪区，圆钮跨气泡下沿；留白带避开正文 */}
      <div className="relative">
        <div
          ref={contentRef}
          className={`overflow-hidden transition-[height] ${FOLD_EASE} motion-reduce:transition-none`}
          style={{
            height: visibleHeight,
            transitionDuration: `${FOLD_ANIMATION_MS}ms`,
          }}
        >
          {children}
        </div>
        {collapsed ? (
          <div
            aria-hidden="true"
            className="from-muted via-muted/90 pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-linear-to-t to-transparent"
          />
        ) : null}
      </div>
      {isLong ? (
        <>
          <div aria-hidden="true" className="h-5" />
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? "折叠消息" : "展开消息"}
            onClick={() => {
              if (!allowToggle()) return;
              startFoldScroll(
                contentRef.current,
                FOLD_ANIMATION_MS,
                "子智能体气泡",
              );
              setExpanded((v) => !v);
            }}
            className="border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground absolute bottom-0 left-1/2 z-10 flex size-8 -translate-x-1/2 translate-y-1/2 items-center justify-center rounded-full border shadow-sm transition-colors"
          >
            <ChevronDownIcon
              className={`size-4 transition-transform ${FOLD_EASE} ${expanded ? "rotate-180" : ""}`}
              style={{ transitionDuration: `${FOLD_ANIMATION_MS}ms` }}
            />
          </button>
        </>
      ) : null}
    </div>
  );
};

/* ----------------------------- 派活说明（user 消息） ----------------------------- */

type TaskToolPart = { toolCallId?: unknown; args?: unknown; result?: unknown };

function readTaskArg(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const task = (args as { task?: unknown }).task;
  return typeof task === "string" && task.trim() ? task : undefined;
}

function resultAnnouncesDelegation(result: unknown, shortId: string): boolean {
  const text =
    typeof result === "string"
      ? result
      : result && typeof result === "object"
        ? JSON.stringify(result)
        : "";
  return text.includes(`Delegation ${shortId} started`);
}

/**
 * 派活说明的来源：主会话里那条 Task 工具调用的 args.task。
 * 优先按 binding 的 toolCallId 精确命中（实时委派即刻可得），
 * 否则回退按结果文本里的 "Delegation <8位> started" 认领（刷新/历史重建）。
 * 两者都取不到返回 undefined，由 user 气泡兜底占位。
 *
 * 只订阅消息条数这个原始值，正文/结果通过 `aui.thread.getState()` 现读：
 * 库侧的 `s.thread.messages` 数组按读取可能重建引用，直接作为 useAuiState
 * 切片会在「子智能体活动流（另一份 store）触发的渲染」里让 getSnapshot
 * 每读每变，叠成 Maximum update depth exceeded（2026-12-09 面板卡死）。
 */
function useSubagentTaskBrief(
  delegationId: string | undefined,
): string | undefined {
  const aui = useAui();
  const messageCount = useAuiState((s) => s.thread.messages.length);
  return useMemo(() => {
    if (!delegationId) return undefined;
    const messages = aui.thread.getState().messages;
    const boundCallId = toolCallIdForDelegation(delegationId);
    const shortId = delegationId.slice(0, 8);
    let fallback: string | undefined;
    for (const message of messages) {
      for (const part of message.content) {
        if (part.type !== "tool-call" || part.toolName !== "Task") continue;
        const p = part as TaskToolPart;
        const task = readTaskArg(p.args);
        if (!task) continue;
        if (boundCallId && p.toolCallId === boundCallId) return task;
        if (!fallback && resultAnnouncesDelegation(p.result, shortId))
          fallback = task;
      }
    }
    return fallback;
    // messageCount 只是"消息集合变了"的订阅信号；正文内容经 getState 现读
  }, [aui, delegationId, messageCount]);
}

/* --------------------------------- 消息渲染 --------------------------------- */

const UserMessageView: FC<{
  message: SubagentTranscriptMessage;
  description?: string;
}> = ({ message, description }) => {
  const time = clock(message.at);
  return (
    <div className="flex flex-col items-end gap-1">
      {description ? (
        <span className="text-muted-foreground max-w-[85%] truncate text-xs sm:max-w-[75%]">
          {description}
        </span>
      ) : null}
      <div className="bg-muted text-foreground max-w-[85%] rounded-xl rounded-br-sm px-4 py-2 text-sm wrap-break-word sm:max-w-[75%]">
        <CollapsibleBubbleContent>
          {message.text ? (
            <MarkdownText text={message.text} />
          ) : (
            <span className="text-muted-foreground">
              （未能取得任务说明）
            </span>
          )}
        </CollapsibleBubbleContent>
      </div>
      {time ? (
        <span className="text-muted-foreground text-xs tabular-nums">
          {time}
        </span>
      ) : null}
    </div>
  );
};

/** AI 消息：不给逐条时间戳（顶部 header 已有总用时，逐条顶到右边很碎），
 *  仅在报告段上方留一个「报告」小标 */
const AssistantMessageView: FC<{
  message: SubagentTranscriptMessage;
  /** 消息流「显示思考过程」关闭：只保留本段第一条思考 */
  hideExtraThinking?: boolean;
  firstThinkingId?: string | null;
}> = ({ message, hideExtraThinking = false, firstThinkingId = null }) => {
  const units =
    message.report || !hideExtraThinking
      ? groupSubagentContent(message.blocks ?? [])
      : groupSubagentContent(message.blocks ?? []).filter(
          (u) =>
            !(
              u.kind === "block" &&
              u.block.kind === "thinking" &&
              u.block.id !== firstThinkingId
            ),
        );
  return (
    <div className="flex flex-col gap-2">
      {message.report ? (
        <div className="border-t border-border/60 pt-3">
          <span className="text-muted-foreground text-xs font-medium block mb-2">
            报告
          </span>
          <div className="text-foreground text-sm leading-relaxed break-words">
            <MarkdownText text={message.text ?? ""} />
          </div>
        </div>
      ) : (
        <div className="flex flex-col ">
          {units.map((u, i) => (
            <ContentUnitView key={unitKey(u, i)} unit={u} />
          ))}
        </div>
      )}
    </div>
  );
};

/* ------------------------------- 大折叠（轮摘要） ------------------------------- */

/** 段内工具数与显式轮数（摘要行的悬停提示用） */
function segmentStats(assistants: readonly SubagentTranscriptMessage[]): {
  tools: number;
  turns: number;
} {
  let tools = 0;
  let turns = 0;
  for (const message of assistants) {
    if (message.turn !== undefined) turns += 1;
    for (const block of message.blocks ?? []) {
      if (block.kind === "tool") tools += 1;
    }
  }
  return { tools, turns };
}

/** 块的可用时间点：text/thinking 取收尾（未收尾取起始），其余取 at */
function blockTime(block: SubagentBlock): number | undefined {
  switch (block.kind) {
    case "text":
    case "thinking":
      return block.endedAt ?? block.startedAt;
    case "tool":
    case "retry":
    case "turn":
      return block.at;
    default:
      return undefined;
  }
}

/** 段的起止：首块出现 → 末块结束（报告消息的 at = completedAt 一并计入）。
 *  与主会话同口径：正文首块才起表，派发后的排队/连接等待不计入耗时。 */
function segmentSpan(segment: SubagentTranscriptSegment): {
  start?: number;
  end?: number;
} {
  const times: number[] = [];
  for (const message of segment.assistants) {
    for (const block of message.blocks ?? []) {
      const at = blockTime(block);
      if (at !== undefined) times.push(at);
    }
    if (typeof message.at === "number") times.push(message.at);
  }
  if (times.length > 0) {
    return { start: Math.min(...times), end: Math.max(...times) };
  }
  return typeof segment.user.at === "number"
    ? { start: segment.user.at, end: segment.user.at }
    : {};
}

/** 摘要行：与主会话 TurnWorkSummary 同款——耗时 + chevron，兼作开合开关 */
const SegmentSummary: FC<{
  collapsed: boolean;
  running: boolean;
  startedAt?: number;
  elapsedMs?: number;
  tools: number;
  turns: number;
  onToggle: () => void;
}> = ({ collapsed, running, startedAt, elapsedMs, tools, turns, onToggle }) => {
  const t = useT();
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  // 自动收起（段运行结束）也占住同一个窗口，避免与手动点击叠加
  const prevCollapsed = useRef(collapsed);
  useLayoutEffect(() => {
    if (prevCollapsed.current === collapsed) return;
    prevCollapsed.current = collapsed;
    allowToggle.mark();
  }, [collapsed, allowToggle]);
  const label =
    elapsedMs !== undefined
      ? t("chat.turnSummary.workedFor", { time: formatDuration(elapsedMs) })
      : t("chat.turnSummary.processFallback");
  const details: string[] = [];
  if (tools > 0)
    details.push(t("chat.turnSummary.toolsCount", { count: tools }));
  if (turns > 0) details.push(`${turns} 轮`);
  const title = [
    collapsed
      ? t("chat.turnSummary.expandTitle")
      : t("chat.turnSummary.collapseTitle"),
    ...details,
  ].join(t("chat.turnSummary.titleJoin"));
  return (
    <div
      data-slot="aui_subagent-turn-summary"
      className="relative mt-3 pb-3"
      // 动画时长变量落在行容器上：chevron 与过程区高度动画同拍
      style={{ ["--animation-duration" as string]: `${FOLD_ANIMATION_MS}ms` }}
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        title={title}
        onClick={() => {
          if (!allowToggle()) return;
          onToggle();
        }}
        className={cn(
          "text-muted-foreground hover:text-foreground group/turn-summary flex w-fit cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-sm transition-colors",
          "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
        )}
      >
        {running ? (
          <LiveElapsed running startedAt={startedAt} />
        ) : (
          <span className="tabular-nums">
            <OdometerText text={label} />
          </span>
        )}
        <ChevronDownIcon
          className={cn(
            "size-3.5 shrink-0 transition-transform duration-(--animation-duration) motion-reduce:transition-none",
            FOLD_EASE,
            collapsed ? "-rotate-90" : "rotate-0",
          )}
          aria-hidden
        />
      </button>
      {/* 与主会话同款的分隔线：线保留，扫光动画已去掉。 */}
      <TurnRule running={running} />
    </div>
  );
};

/** 过程区：与主会话 TurnProcess 同款的高度动画 + 动画期间钉住滚动 */
const SegmentProcess: FC<{ collapsed: boolean; children: ReactNode }> = ({
  collapsed,
  children,
}) => {
  return (
    <Collapsible
      open={!collapsed}
      style={{ ["--animation-duration" as string]: `${FOLD_ANIMATION_MS}ms` }}
    >
      <CollapsibleContent
        className={cn(
          "group/collapsible-content overflow-hidden outline-none",
          FOLD_EASE,
          "motion-reduce:animate-none",
          "data-closed:animate-collapsible-up",
          "data-open:animate-collapsible-down",
          "data-closed:fill-mode-forwards",
          "data-closed:pointer-events-none",
          "[--tw-duration:var(--animation-duration)]",
        )}
      >
        <div className="flex flex-col gap-2 pt-1">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
};

/**
 * 一段对话：user 气泡 → 摘要行 → 过程（可收起）→ 报告（答，始终可见）。
 * 运行中的段默认展开，结束默认收起；开合状态按 delegationId + 段号隔离，
 * 与主会话的 turn-collapse 同一套语义（用户手动开关长期接管）。
 */
const SegmentView: FC<{
  segment: SubagentTranscriptSegment;
  index: number;
  active: boolean;
  delegationId: string;
  description?: string;
}> = ({ segment, index, active, delegationId, description }) => {
  const key = `subagent:${delegationId}:${index}`;
  const processMessages = segment.assistants.filter((m) => !m.report);
  const report = segment.assistants.find((m) => m.report);
  const hasProcess = processMessages.some((m) => (m.blocks?.length ?? 0) > 0);
  const collapsed = useTurnCollapsed(key, active);
  const showReasoning = useMessageStreamSettings().showReasoning;
  const hideExtraThinking = !showReasoning;
  // 与主会话同口径：关闭「显示思考过程」时本段只保留第一条思考，其余隐藏
  const firstThinkingId = useMemo(() => {
    if (!hideExtraThinking) return null;
    for (const message of processMessages) {
      for (const block of message.blocks ?? []) {
        if (block.kind === "thinking") return block.id;
      }
    }
    return null;
  }, [hideExtraThinking, processMessages]);
  const stats = useMemo(() => segmentStats(processMessages), [processMessages]);
  const span = useMemo(() => segmentSpan(segment), [segment]);
  const elapsedMs =
    !active && span.start !== undefined && span.end !== undefined
      ? Math.max(0, span.end - span.start)
      : undefined;

  return (
    <div className="flex flex-col">
      <UserMessageView
        message={segment.user}
        // 派活说明上标 agent 描述；后续追问是对话气泡，不再重复
        description={segment.user.followUp ? undefined : description}
      />
      {hasProcess ? (
        <>
          <SegmentSummary
            collapsed={collapsed}
            running={active}
            startedAt={span.start}
            elapsedMs={elapsedMs}
            tools={stats.tools}
            turns={stats.turns}
            onToggle={() => setTurnCollapsed(key, !collapsed)}
          />
          <SegmentProcess collapsed={collapsed}>
            {processMessages.map((message, i) => (
              <AssistantMessageView
                key={`a-${index}-${i}`}
                message={message}
                hideExtraThinking={hideExtraThinking}
                firstThinkingId={firstThinkingId}
              />
            ))}
          </SegmentProcess>
        </>
      ) : null}
      {report ? (
        // 报告是「答」：不进折叠；留一档间距，避免摘要行底部分隔线与报告
        // 自己的顶部分隔线贴在一条线上
        <div className="mt-2">
          <AssistantMessageView message={report} />
        </div>
      ) : null}
    </div>
  );
};

/** 面板对话列表：派活说明（user）+ 各轮输出与报告（assistant） */
export const SubagentConversation: FC<{ run: SubagentRunState }> = ({
  run,
}) => {
  const brief = useSubagentTaskBrief(run.delegationId);
  const messages = useMemo(
    () => buildSubagentTranscript(run, brief),
    [run, brief],
  );
  const segments = useMemo(() => groupSubagentSegments(messages), [messages]);
  const waiting = run.status === "running" && run.blocks.length === 0;

  return (
    <ScrollingText className="flex-1">
      {/* 最大宽度对齐主对话；段与段之间留用户气泡级间距，段内过程由
          摘要行的大折叠收敛，不再按「每条 turn 一条消息」堆空白 */}
      <div className="mx-auto flex w-full max-w-[var(--thread-max-width,52.5rem)] flex-col px-3 py-3">
        {segments.map((segment, i) => (
          <div key={`seg-${i}`} className={i === 0 ? "" : "mt-8"}>
            <SegmentView
              segment={segment}
              index={i}
              active={run.status === "running" && i === segments.length - 1}
              delegationId={run.delegationId}
              description={run.description}
            />
          </div>
        ))}
        {waiting ? (
          <p className="text-muted-foreground py-4 text-center text-xs">
            子智能体已启动，等待活动流…
          </p>
        ) : null}
      </div>
    </ScrollingText>
  );
};
