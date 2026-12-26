"use client";

import {
  ComposerAttachments,
  UserMessageAttachments,
} from "@/components/assistant-ui/elements/attachment.aui";
import { QuoteBlock } from "@/components/assistant-ui/elements/quote.aui";
import {
  DirectiveText,
  directiveChipVariants,
} from "@/components/assistant-ui/elements/directive-text.aui";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import {
  AuiIf,
  MessagePrimitive,
  ComposerPrimitive,
  ActionBarPrimitive,
  useAuiState,
  type AssistantState,
} from "@assistant-ui/react";
import { CmComposerInput } from "./cm-composer-input";
import { MessageSelectToggle } from "./share/message-select-toggle";
import { CheckIcon, ChevronDownIcon, PencilIcon, UsersIcon } from "lucide-react";
import { isResizing, onResizeSettled } from "@/lib/ui/resize-session";
import { startFoldScroll } from "./fold-scroll-coordinator";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import { FOLD_ANIMATION_MS, FOLD_EASE } from "@/lib/motion/fold";
import { messageTimeMs } from "@/lib/ui/message-time";
import { useT } from "@/lib/i18n";
import { MessageTimestamp } from "./message-timestamp";
import { useEffect, useRef, useState, type FC, type ReactNode } from "react";
import { splitPromptNotices } from "@/lib/pi/prompt-notices";
import { stripCodeCommentDirectives } from "@/lib/composer/code-comment";
import type { TextMessagePartComponent } from "@assistant-ui/react";
import { codeCommentsFromContent } from "./code-comment-message";
import { UserCodeComments } from "./user-code-comments";
import { UserChatAnnotations } from "./user-chat-annotations";
import { chatAnnotationsFromContent } from "@/lib/composer/chat-annotation";
import { parseTeamPromptChip } from "@/lib/teams/team-message-chip";

/**
 * 「已并入当前回复」消息（data-steeredNote part 存在，仅历史重建路径产生）：
 * 并入（steer）的排队项注入即真实 user 消息落转录，直播侧不渲染气泡（排队条
 * 徽标承载），刷新/翻页后的历史重建按哨兵前缀补本标记 part，由气泡上方渲染
 * 徽标（stopped-marker 同款机制，part 本身不就地渲染）。
 */
function isSteeredNoteState(s: AssistantState): boolean {
  return s.message.content.some(
    (p) => p.type === "data" && p.name === "steeredNote",
  );
}

/** 用户气泡的文本渲染：剥掉 sidecar 给模型看的注记行（见 lib/pi/prompt-notices）
 *  与代码评论芯片（评论改由下方卡片展示） */
const NoticeStrippedText: TextMessagePartComponent = (props) => (
  <DirectiveText
    {...props}
    text={stripCodeCommentDirectives(
      splitPromptNotices(props.text ?? "").text,
    )}
  />
);

/** 气泡下方要告知用户的告警（图片被省略等）；返回字符串，选择器比较稳定 */
const selectOmittedNotices = (s: AssistantState): string =>
  s.message.content
    .filter((p) => p.type === "text")
    .flatMap((p) => splitPromptNotices(p.text).warnings)
    .join("\n");

/** 剥掉注记与评论芯片后的正文；空串 = 这条消息没有可显示的文字（如"只发了一张图"） */
const selectCleanText = (s: AssistantState): string =>
  s.message.content
    .filter((p) => p.type === "text")
    .map((p) => stripCodeCommentDirectives(splitPromptNotices(p.text).text))
    .join("\n")
    .trim();

/** 发送时写入的结构化代码评论（消息下方卡片）；data part 由投影生成 */
const selectCodeComments = (s: AssistantState) =>
  codeCommentsFromContent(s.message.content);

/** 划词注释（原文 + 评论）；data part 由投影从隐藏块还原 */
const selectChatAnnotations = (s: AssistantState) =>
  chatAnnotationsFromContent(s.message.content);

/** 引用块存在 metadata.custom.quote（不占 content），有引用时气泡仍要显示 */
const selectHasQuote = (s: AssistantState): boolean =>
  Boolean(
    (s.message.metadata as { custom?: { quote?: unknown } } | undefined)?.custom
      ?.quote,
  );

const selectRawText = (s: AssistantState): string =>
  s.message.content
    .filter((p) => p.type === "text")
    .map((p) => (p as { text?: string }).text ?? "")
    .join("\n");

/** 团队内部消息（任务书/续派/队友消息）渲染为紧凑芯片，不再露出原始长提示词。 */
const TEAM_CHIP_LABEL_KEY = {
  brief: "chat.team.chip.brief",
  continuation: "chat.team.chip.continuation",
  auto_claim: "chat.team.chip.auto_claim",
  peer: "chat.team.chip.peer",
  message: "chat.team.chip.message",
} as const;

export const UserMessage: FC = () => {
  const t = useT();
  const steered = useAuiState(isSteeredNoteState);
  const omittedNotices = useAuiState(selectOmittedNotices);
  const cleanText = useAuiState(selectCleanText);
  const codeComments = useAuiState(selectCodeComments);
  const annotations = useAuiState(selectChatAnnotations);
  const hasQuote = useAuiState(selectHasQuote);
  const rawText = useAuiState(selectRawText);
  // 后台任务报告的轮次边界（data-taskReport part，投影生成）：不是用户发言，
  // 渲染成分隔线；同时作为 AUI 的轮次锚点，让父轮正文留在上一轮而不是被
  // 收进新轮的「本轮过程」。
  const isTaskReportBoundary = useAuiState((s) =>
    s.message.content.some((p) => p.type === "data" && p.name === "taskReport"),
  );
  // 发送时刻：投影把转录行时间戳带成 createdAt；乐观消息由控制器写入当前时刻。
  // 缺失/非法（旧数据补 0）不显示——宁可空着，不显示 1970 年。
  const sentAtMs = useAuiState((s) => messageTimeMs(s.message.createdAt));
  // 只发图片/附件时，正文被注记剥离后为空——此时不该留一个空气泡
  const showBubble = cleanText.length > 0 || hasQuote || annotations.length > 0;
  if (isTaskReportBoundary) {
    return (
      <div
        data-slot="aui_task-report-divider"
        role="separator"
        className="mx-auto flex w-full max-w-(--thread-max-width) items-center gap-3 px-2 py-1"
      >
        <span aria-hidden className="bg-border/70 h-px flex-1" />
        <span className="text-muted-foreground shrink-0 text-xs">
          后台任务已结束
        </span>
        <span aria-hidden className="bg-border/70 h-px flex-1" />
      </div>
    );
  }
  const teamChip = parseTeamPromptChip(rawText);
  if (teamChip) {
    const meta = teamChip.member ?? teamChip.peerName ?? teamChip.teamId;
    const detail = teamChip.subject ?? teamChip.summary;
    const label = t(TEAM_CHIP_LABEL_KEY[teamChip.kind]);
    return (
      <MessagePrimitive.Root
        data-slot="aui_user-message-root"
        data-role="user"
        className="fade-in slide-in-from-bottom-1 animate-in aui-user-message-root group/user-message relative mx-auto grid w-full max-w-(--thread-max-width) auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] content-start gap-y-2 px-2 duration-150 [&:where(>*)]:col-start-2"
      >
        <MessageSelectToggle />
        <div className="aui-user-message-content-wrapper relative col-start-2 min-w-0 max-w-full">
          <Popover>
            {/* 与普通 user 消息同一套气泡：右对齐、muted 底、圆角收右下角 */}
            <div className="bg-muted text-foreground inline-flex max-w-[min(100%,32rem)] min-w-0 items-center gap-1.5 rounded-xl rounded-br-sm px-3 py-2 wrap-break-word">
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    data-slot="aui_team-prompt-chip"
                    aria-label={label}
                    className="inline-flex shrink-0 items-center gap-1 rounded-xs bg-blue-100 py-0.5 pr-2 pl-1.5 text-ui leading-none font-medium text-blue-700 transition-colors hover:bg-blue-200/80 focus-visible:ring-ring/40 focus-visible:outline-none focus-visible:ring-2 dark:bg-blue-900/50 dark:text-blue-300 dark:hover:bg-blue-900/70"
                  >
                    <UsersIcon aria-hidden className="size-3.5" />
                    {label}
                  </button>
                }
              />
              <span
                className="text-muted-foreground min-w-0 truncate text-ui"
                title={detail}
              >
                {meta}
                {teamChip.taskId ? ` · #${teamChip.taskId}` : ""}
                {detail ? ` · ${detail}` : ""}
              </span>
            </div>
            <PopoverContent
              align="start"
              sideOffset={6}
              className="max-w-[min(28rem,calc(100vw-3rem))] gap-2 p-3"
            >
              <div className="flex min-w-0 items-center gap-1.5 text-2xs">
                <UsersIcon
                  aria-hidden
                  className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400"
                />
                <span className="shrink-0 font-medium">{label}</span>
                <span
                  className="text-muted-foreground min-w-0 truncate font-mono"
                  title={teamChip.teamId}
                >
                  {meta}
                </span>
                {teamChip.taskId ? (
                  <span className="text-muted-foreground shrink-0 font-mono">
                    #{teamChip.taskId}
                  </span>
                ) : null}
              </div>
              {detail ? (
                <p className="text-ui leading-5 font-medium">{detail}</p>
              ) : null}
              {teamChip.kind === "brief" &&
              teamChip.summary &&
              teamChip.subject ? (
                <p className="text-muted-foreground text-2xs">{teamChip.summary}</p>
              ) : null}
              <pre className="border-border/60 bg-muted/50 text-muted-foreground max-h-60 overflow-auto rounded-md border p-2 font-mono text-3xs leading-4 break-words whitespace-pre-wrap">
                {teamChip.fullText}
              </pre>
            </PopoverContent>
          </Popover>
        </div>
      </MessagePrimitive.Root>
    );
  }
  return (
    <MessagePrimitive.Root
      data-slot="aui_user-message-root"
      data-role="user"
      className="fade-in slide-in-from-bottom-1 animate-in aui-user-message-root group/user-message relative mx-auto grid w-full max-w-(--thread-max-width) auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] content-start gap-y-2 px-2 duration-150 [&:where(>*)]:col-start-2"
    >
      <MessageSelectToggle />
      <UserMessageAttachments />
      <UserCodeComments comments={codeComments} />

      <div className="aui-user-message-content-wrapper relative col-start-2 min-w-0 text-[length:var(--chat-font-size)] leading-[length:var(--chat-line-height)]">
        {steered && (
          <div className="mb-1 flex items-center gap-1.5 pl-0.5">
            <CheckIcon className="size-3.5 shrink-0 text-emerald-500" />
            <span className="text-muted-foreground text-xs leading-none">
              {t("chat.message.steeredNote")}
            </span>
          </div>
        )}
        {showBubble && (
          <>
            {/* directiveChipVariants：DirectiveText 渲染的芯片 Badge 默认色与
                bg-muted 气泡几乎同色，需容器显式挂蓝色配色（与 composer 同款） */}
            <div
              className={cn(
                // 大圆角 + 右下角收小 = 会话气泡的「尖」（iMessage 式：指向发送者）
                "aui-user-message-content peer bg-muted text-foreground rounded-xl rounded-br-sm px-4 py-2 wrap-break-word",
                directiveChipVariants,
              )}
            >
              <CollapsibleUserMessageContent>
                {annotations.length > 0 ? (
                  <div
                    className={cn(
                      cleanText.length > 0 || hasQuote ? "mb-2" : undefined,
                    )}
                  >
                    <UserChatAnnotations annotations={annotations} />
                  </div>
                ) : null}
                <MessagePrimitive.Quote>
                  {(quote) => <QuoteBlock {...quote} />}
                </MessagePrimitive.Quote>
                <MessagePrimitive.Parts
                  components={{ Text: NoticeStrippedText }}
                />
              </CollapsibleUserMessageContent>
            </div>
          </>
        )}
        {/* 注记里的"已省略"是必须让用户知道的：图片没发出去。气泡下方一行小字 */}
        {omittedNotices ? (
          <div className="mt-1 flex flex-col gap-0.5 pl-0.5">
            {omittedNotices.split("\n").map((line, i) => (
              <span
                key={`${i}-${line}`}
                className="text-xs leading-snug text-amber-600 dark:text-amber-400"
              >
                {line}
              </span>
            ))}
          </div>
        ) : null}
        {/* 发送时刻：绝对定位贴气泡右下，不占布局高度（短气泡不会被时间文本
            拉宽，左侧悬浮编辑按钮的 top-1/2 也仍对气泡居中）。显示时机与回答
            侧时间戳、左侧编辑按钮一致——悬浮该条消息才淡入；focus-within 兜住
            纯键盘路径（Tab 到编辑按钮时同样可见） */}
        {sentAtMs > 0 ? (
          <div
            data-slot="aui_user-message-time-row"
            className="absolute top-full right-1 mt-1 flex opacity-0 transition-opacity duration-150 group-hover/user-message:opacity-100 group-focus-within/user-message:opacity-100 motion-reduce:transition-none"
          >
            <MessageTimestamp at={sentAtMs} variant="user" />
          </div>
        ) : null}
        {showBubble && (
          <div className="aui-user-action-bar-wrapper absolute top-1/2 left-0 -translate-x-full -translate-y-1/2 pr-2 peer-empty:hidden">
            <UserActionBar />
          </div>
        )}
      </div>
    </MessagePrimitive.Root>
  );
};

const USER_MESSAGE_COLLAPSED_HEIGHT = 144;

const CollapsibleUserMessageContent: FC<{ children: ReactNode }> = ({
  children,
}) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const [isLong, setIsLong] = useState(false);
  // 长消息高度 transition 不是共享 Collapsible，开合前直接把折叠元素交给
  // 折叠滚动协调器登记（折叠块在视口上方守阅读位置、在视口内就地展开）。
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);

  useEffect(() => {
    const element = contentRef.current;
    if (!element) return;

    const measure = () => {
      // 拖拽调宽期间正文每帧 rewrap：逐帧 scrollHeight + setState 会让所有
      // 长消息在拖动中反复重渲染；松手后 resize-settled 补一次终态
      if (isResizing()) return;
      const height = element.scrollHeight;
      setContentHeight(height);
      setIsLong(height > USER_MESSAGE_COLLAPSED_HEIGHT);
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const offSettled = onResizeSettled(measure);
    return () => {
      observer.disconnect();
      offSettled();
    };
  }, [children]);

  const collapsed = isLong && !expanded;
  const visibleHeight = collapsed
    ? USER_MESSAGE_COLLAPSED_HEIGHT
    : isLong
      ? contentHeight
      : "auto";

  return (
    <div className="relative">
      {/* 渐隐只铺在裁剪区上；圆钮仍按原设计跨气泡下沿，只是多留一条与
          上半圆等高的空白带——任何状态下都不会再压住最后一行字 */}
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
        {collapsed && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-muted via-muted/90 to-transparent"
          />
        )}
      </div>
      {isLong && (
        <>
          {/* 圆钮上半圆伸进正文区，留白带高度略大于上半圆（16px），留 4px 余量 */}
          <div aria-hidden="true" className="h-5" />
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? "Collapse message" : "Expand message"}
            onClick={() => {
              if (!allowToggle()) return;
              startFoldScroll(
                contentRef.current,
                FOLD_ANIMATION_MS,
                "长消息",
              );
              setExpanded((value) => !value);
            }}
            className={cn(
              "absolute bottom-0 left-1/2 z-10 flex size-8 -translate-x-1/2 translate-y-1/2 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground",
            )}
          >
            <ChevronDownIcon
              className={cn("size-4 transition-transform", FOLD_EASE, expanded && "rotate-180")}
              style={{ transitionDuration: `${FOLD_ANIMATION_MS}ms` }}
            />
          </button>
        </>
      )}
    </div>
  );
};

const UserActionBar: FC = () => {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="not-last"
      className="aui-user-action-bar-root flex flex-col items-end"
    >
      <ActionBarPrimitive.Edit asChild>
        <TooltipIconButton tooltip="Edit" className="aui-user-action-edit text-muted-foreground size-5">
          <PencilIcon className="size-3.5" />
        </TooltipIconButton>
      </ActionBarPrimitive.Edit>
    </ActionBarPrimitive.Root>
  );
};

export const EditComposer: FC = () => {
  return (
    <MessagePrimitive.Root
      data-slot="aui_edit-composer-wrapper"
      className="mx-auto flex w-full max-w-(--thread-max-width) flex-col px-2"
    >
      <ComposerPrimitive.TriggerPopoverRoot>
        <ComposerPrimitive.Root className="aui-edit-composer-root border-border/60 ml-auto flex w-full max-w-[85%] cursor-text flex-col rounded-(--composer-radius) border bg-(--composer-bg) backdrop-blur-xl">
          {/* 编辑回填的附件芯片（图片缩略图 + 删除）：框架在 beginEdit 时把
              投影 message.attachments 预填进编辑 composer，发送本就随重发携带
              （buildPiSendInput 从 attachments 还原 image parts）——此前不渲染，
              用户既看不到也删不掉，「带图消息没法编辑」的观感即源于此。删掉
              芯片再发送 = 把该图从后续上下文里去掉（转录随截断重写）。 */}
          <ComposerAttachments />
          <CmComposerInput
            autoFocus
            className={`aui-edit-composer-input min-h-14 w-full px-4 pt-3 pb-1 text-foreground text-base outline-none [&_.cm-editor]:bg-transparent [&_.cm-editor]:outline-none [&_.cm-scroller]:overscroll-contain ${directiveChipVariants}`}
          />
          <div className="aui-edit-composer-footer mx-2.5 mb-2.5 flex items-center gap-1.5 self-end">
            <ComposerPrimitive.Cancel asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 rounded-full px-3.5"
              >
                Cancel
              </Button>
            </ComposerPrimitive.Cancel>
            <ComposerPrimitive.Send asChild>
              <Button size="sm" className="h-8 rounded-full px-3.5">
                Update
              </Button>
            </ComposerPrimitive.Send>
          </div>
        </ComposerPrimitive.Root>
      </ComposerPrimitive.TriggerPopoverRoot>
    </MessagePrimitive.Root>
  );
};
