"use client";

import dynamic from "next/dynamic";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FC,
  type ReactNode,
} from "react";
import { useAuiState, type ToolCallMessagePartComponent } from "@assistant-ui/react";
import { useSharedSecondTick } from "@/lib/ui/shared-clock";
import { isResizing, onResizeSettled } from "@/lib/ui/resize-session";
import { useTurnFoldMemory } from "@/lib/panels/fold-expansion-memory";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import { FOLD_ANIMATION_MS, FOLD_EASE } from "@/lib/motion/fold";
import { t, useT, type TFunc } from "@/lib/i18n";
import { McpAppDialog } from "./mcp-app-dialog";
import { ImagePartCard } from "./image-data";
import { useGroupArrivalAnimation } from "./group-arrival";
import type { PiImagePartData } from "@/lib/pi/pi-bridge";
import { openMcpAppPanel } from "@/lib/panels/mcp-app-panel";
import type { McpAppLaunch } from "@/lib/mcp/mcp";
import {
  ArchiveIcon,
  BotIcon,
  BookMarkedIcon,
  BookOpenIcon,
  BrainIcon,
  CalendarClockIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  ClipboardCheckIcon,
  ClipboardListIcon,
  Code2Icon,
  Database,
  EyeIcon,
  FileIcon,
  FileSearchCorner,
  FileSearchCornerIcon,
  FileSearchIcon,
  FileTextIcon,
  GitBranchIcon,
  GlobeIcon,
  ImageIcon,
  LoaderCircleIcon,
  LogOutIcon,
  MessagesSquareIcon,
  NotebookPen,
  PaletteIcon,
  PencilLineIcon,
  PlugIcon,
  PuzzleIcon,
  SearchCheckIcon,
  SearchIcon,
  SendIcon,
  SparklesIcon,
  SquareIcon,
  SquareTerminalIcon,
  TargetIcon,
  TextSearchIcon,
  XIcon,
} from "lucide-react";
import { openToolCallPanel } from "@/lib/panels/tool-panel";
import { requestOpenSession } from "@/lib/pi/open-session";
import {
  RunCodeExpanded,
  RunCodeStatusPips,
  useRunCodeElapsed,
  type PtcDetailsView,
} from "./run-code-card";
import { parseRunCodeOutput, stripRunCodeHeader } from "./run-code-output";
import { useCurrentAppMode } from "@/lib/pi/pi-session-app-mode";
import { useIsAskMode } from "@/lib/pi/pi-session-mode";
import { SubagentAvatar } from "@/components/custom-ui/subagent-avatar";
import { useSubagentAvatar } from "@/lib/subagent/subagents";
import { subagentAvatarRunState } from "@/lib/subagent/aora-avatars";
import {
  openSubagentTab,
  parseDelegationIdFromResult,
  subagentElapsedSeconds,
  toolResultText,
  useSubagentRunByToolCall,
} from "@/lib/subagent/subagent-runs";
import { openExternal } from "@/lib/external-link";
import { fileChangeHunks, fileChangeStatsFor } from "@/lib/panels/panel-activity";
import { parseWebSearchResults, type WebSearchItem } from "@/lib/pi/web-search";
import { browserToolLabel, browserToolSummary } from "@/lib/tools/browser-tool-summary";
import {
  splitMcpDirectToolName,
  toolCategory,
  type ToolCategory,
} from "@/lib/tools/tool-category";
import { ImageGeneration } from "@/components/agents/image-generation";
import { OdometerText } from "@/components/ui/odometer-number";
import { PanelFileDiff } from "@/components/code/panel-diff";
import { SiteIcon } from "@/components/custom-ui/site-icon";
import {
  SessionCreateIcon,
  SessionWaitIcon,
} from "@/components/icons/session-control-icons";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import {
  toolCallMetaText,
  toolCallMetaTitle,
  useToolCallMeta,
} from "./tool-call-meta";
import { TeamToolCard } from "./team-card.aui";

/**
 * 消息里的工具调用扁平行（bash/read/edit/write/WebSearch/WebFetch/glob/grep/Submit*）：
 * 整行点击 → 原地展开/收起输出（Collapsible）；终端行运行中自动摊开（实时
 * 输出底部吸附），运行结束自动收回；没有输出可展开时整行即开面板动作。
 * 分组/独立渲染同形。
 * read 是唯一不做展开的：整行/标题都是开面板「文件」标签的链接；AGENTS.md /
 * CLAUDE.md 的 read 另走「读取指令」行（书本图标 + 蓝色文件名），与普通查看区分。
 */

/** 彩色文件图标（material-file-icons ~1.5MB）按需加载，消息列表主 chunk 不背它 */
const FileTypeIcon = dynamic(
  () =>
    import("@/components/agent-thread/agent-panel/file-type-icon").then(
      (m) => m.FileTypeIcon,
    ),
  {
    ssr: false,
    loading: () => <FileIcon className="size-4 shrink-0" />,
  },
);

export function splitPath(path: string): { dir: string; base: string } {
  const norm = path.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { dir: "", base: norm };
  return { dir: norm.slice(0, idx), base: norm.slice(idx + 1) };
}

/** 指令文件按 basename 识别：AGENTS.md / CLAUDE.md（含 .claude/CLAUDE.md、大小写变体） */
const INSTRUCTION_FILE_BASENAMES = new Set(["agents.md", "claude.md"]);

function isInstructionFile(path: string): boolean {
  return INSTRUCTION_FILE_BASENAMES.has(splitPath(path).base.toLowerCase());
}

import { toolFailed } from "@/lib/tools/tool-failed";

function resultText(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  // 错误输出（state=output-error）经 convertMessage 包成 {error: errorText}：
  // 剥出原文展示，避免失败行渲染成 JSON 转储
  if (typeof result === "object" && "error" in result) {
    const err = (result as { error?: unknown }).error;
    if (typeof err === "string") return err;
  }
  return JSON.stringify(result, null, 2);
}

type SandboxInfo = {
  tier?: "workspace";
  backend?: "seatbelt" | "host" | "none";
  network?: "allow" | "deny";
  denied?: "write" | "read" | "network" | "unavailable";
};

/** 工具行沙箱 badge：成功态来自 artifact.sandbox；宿主拒绝时没有 artifact，
 *  由错误文案里的 `sandbox:` 前缀兜底标记。 */
export function SandboxBadge({
  artifact,
  result,
  isError,
}: {
  artifact?: unknown;
  result?: unknown;
  isError?: boolean;
}) {
  const info = (artifact as { sandbox?: SandboxInfo } | undefined)?.sandbox;
  const text = resultText(result);
  const denied =
    info?.denied !== undefined ||
    (isError === true && /\bsandbox:\s/.test(text));
  if (!info && !denied) return null;
  const label = denied
    ? "sandbox denied"
    : info?.backend === "none"
      ? "no OS sandbox"
      : "sandboxed";
  // 纯高亮文本而不是胶囊/底色块：终端行几乎每条都带这个标记，描边、底色和
  // padding 会让它比命令正文（12px）更抢眼；只留三档语义色即可
  const tone = denied
    ? "text-rose-600 dark:text-rose-400"
    : info?.backend === "none"
      ? "text-amber-600 dark:text-amber-400"
      : "text-emerald-600 dark:text-emerald-400";
  return (
    <span
      title={`tier=${info?.tier ?? "workspace"} backend=${info?.backend ?? "none"} network=${info?.network ?? "allow"}`}
      className={cn(
        "inline-flex items-center font-mono text-3xs leading-4",
        tone,
      )}
    >
      {label}
    </span>
  );
}

/**
 * 底部吸附的滚动文本视口（同 ReasoningText 的流式预览逻辑）：
 * 内容增长时自动滚到底；读者往上翻（滚动高度未变时的上移）即解除吸附，
 * 回到底部后重新吸附。
 */
export const ScrollingText: FC<{ className?: string; children: ReactNode }> = ({
  className,
  children,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const contentEl = contentRef.current;
    if (!scrollEl || !contentEl) return;

    let pinned = true;
    let lastScrollTop = scrollEl.scrollTop;
    let lastScrollHeight = scrollEl.scrollHeight;
    const isAtBottom = () =>
      Math.abs(
        scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight,
      ) <= 1 || scrollEl.scrollHeight <= scrollEl.clientHeight;

    const pin = () => {
      // 拖拽调宽期间正文每帧 rewrap：跳过逐帧 scrollHeight/scrollTop 写入，
      // 松手后 resize-settled 补一次
      if (isResizing()) return;
      if (!pinned) return;
      scrollEl.scrollTop = scrollEl.scrollHeight;
    };
    const onScroll = () => {
      if (isAtBottom()) {
        pinned = true;
      } else if (
        scrollEl.scrollTop < lastScrollTop &&
        scrollEl.scrollHeight === lastScrollHeight
      ) {
        pinned = false;
      }
      lastScrollTop = scrollEl.scrollTop;
      lastScrollHeight = scrollEl.scrollHeight;
    };

    pin();
    scrollEl.addEventListener("scroll", onScroll);
    const observer = new ResizeObserver(pin);
    observer.observe(contentEl);
    // 容器自身尺寸变化（展开动画期间视口从 0 长到 max-h）也要重新吸附：
    // 只盯内容的话，动画跑完这一刻视口会停在半途，等下一次内容增长才补上
    observer.observe(scrollEl);
    const offSettled = onResizeSettled(pin);
    return () => {
      scrollEl.removeEventListener("scroll", onScroll);
      observer.disconnect();
      offSettled();
    };
  }, []);

  return (
    <div ref={scrollRef} className={cn("relative overflow-y-auto [scrollbar-gutter:stable]", className)}>
      <div ref={contentRef}>{children}</div>
    </div>
  );
};

export type ToolRowProps = {
  label: ReactNode;
  /** 行首类别图标（与折叠组头同形：写=铅笔、查看/检索=放大镜…） */
  icon?: ReactNode;
  /** 行内状态 badge（沙箱等） */
  badge?: ReactNode;
  /** 文件类型图标：渲染在 label 文字右侧（写/读行「类别图标+文字+文件类型图标」的排布） */
  fileIcon?: ReactNode;
  /** 主文本：文件名或命令 */
  primary?: ReactNode;
  /** 次文本：目录等（灰、truncate） */
  secondary?: ReactNode;
  /** primary 呈可点链接（悬浮出链接态；点击开面板、不触发展开收起） */
  primaryAsLink?: boolean;
  /** primary 的悬浮 title（链接态提示完整目标，如记忆文件的 scope/路径） */
  primaryTitle?: string;
  /** edit/write 行尾 ±统计（绿 +N / 红 −M） */
  stats?: { added: number; removed: number };
  mono?: boolean;
  running?: boolean;
  failed?: boolean;
  /** 行内可展开的输出（空则无展开箭头、整行改为开面板） */
  output?: string;
  /** 工作/问答档默认隐藏输出；启动失败等必须让用户看到原因时置 true */
  showOutputInCompact?: boolean;
  /** 输出出现时默认展开（启动失败原因首屏可见，不用再点一次） */
  defaultOpen?: boolean;
  /** 展开区内容覆写（edit/write 用 @pierre/diffs 视图替掉原始输出文本） */
  expandedContent?: ReactNode;
  /** 工作/问答档（compact）也允许展开：生图这类「产出全在展开区里」的行，
   *  收起来就等于没有结果可看，不能跟着「过程细节进右侧面板」的默认口径走 */
  alwaysExpandable?: boolean;
  /** 展开内容顶部的命令行（终端用：`$ 完整命令`），与输出共用一个框 */
  expandedHeader?: ReactNode;
  /** 打开右侧面板；有输出时是行尾悬浮小按钮，无输出时整行即此动作 */
  onOpenPanel?: () => void;
  /** false = 不显示耗时/token 元信息（如 Task 行已有子智能体自己的计时） */
  showMeta?: boolean;
};

/** 工具行展开/收起的高度动画时长：与全局折叠共享同一常量/缓动 */
export const ToolRow: FC<ToolRowProps> = ({
  label,
  icon,
  badge,
  fileIcon,
  primary,
  secondary,
  primaryAsLink,
  primaryTitle,
  stats,
  mono,
  running,
  failed,
  output,
  showOutputInCompact = false,
  defaultOpen = false,
  expandedContent,
  alwaysExpandable = false,
  expandedHeader,
  onOpenPanel,
  showMeta = true,
}) => {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const foldRef = useRef<HTMLDivElement>(null);
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  // 组内新步骤入场动画（展开重挂载的整组行不播，见 group-arrival.ts）
  const arrive = useGroupArrivalAnimation();
  // 统一由 assistant-message 分发处注入；无 meta 时（独立复用 ToolRow）为 null
  const meta = useToolCallMeta();
  const metaText = toolCallMetaText(meta);
  const metaTitle = toolCallMetaTitle(meta);
  // 行内状态词走 useT：locale 变化要能触发重渲染（模块级 t() 只在调用时取语言，
  // 组件不订阅变化）。
  const t = useT();
  // 两个档位 hook 必须各自无条件调用：写成 `useCurrentAppMode() === "work" || useIsAskMode()`
  // 会让 useIsAskMode 的 hook 数量随档位短路变化，切档（工作 ⇄ 代码/设计）即触发
  // React #310（Rendered more hooks than during the previous render，生产环境直接崩主区）
  const appMode = useCurrentAppMode();
  const askMode = useIsAskMode();
  // 本会话工作模式为「工作」与问答档：过程细节收敛——不渲染行内输出展开/流式预览，
  // 行只剩摘要（保留 ±N 统计与开面板动作）；详情走右侧面板
  const compact = appMode === "work" || askMode;
  const hasOutput = (!compact || showOutputInCompact) && !!output;
  // 运行中的实时视口（终端）：命令行 + 已在流出的输出即时可看，且底部吸附跟最新
  // 一行
  const liveOutput =
    !compact && running === true && (!!expandedHeader || !!output);
  // 可展开 = 运行中有实时视口；或结束后有输出/自定义展开区（edit/write 的差异视图）。
  // alwaysExpandable：compact 档也放行（生图结果整块都在展开区里）
  const canExpand =
    liveOutput ||
    hasOutput ||
    ((alwaysExpandable || !compact) && expandedContent != null);
  // 默认不展开：运行中也不自动摊开，输出视口要用户点了才开（2026-12-13 反馈：
  // 终端跑起来就把行撑开，长任务里整页被输出占满）。运行中可展开、点开即实时
  // 跟随最新一行；开合之后由用户接管，运行状态切换不再改动它。
  // 例外：启动失败的原因（defaultOpen）在输出到达时自动展开，用户手动收起后
  // 不再抢回去。
  const foldMemory = useTurnFoldMemory();
  const memoryKey = meta?.toolCallId ? `toolrow:${meta.toolCallId}` : "";
  // 优先级与 userOpen 完全同构（手动开合一旦写过记忆即长期接管，运行状态不覆盖）：
  // 否则会出现「运行中展开 → 流结束后重开外层反而不展开」的前后不一致。
  const remembered =
    foldMemory && memoryKey ? foldMemory.read(memoryKey) : undefined;
  const open = userOpen ?? remembered ?? (defaultOpen && hasOutput);
  // 展开内容顶部已有 `$ 命令` 时，行上的命令文本收起（终端行展开后只剩「终端」+箭头）
  const hideTexts = open && !!expandedHeader;

  // 文件名（primary）的渲染：链接态/普通态共用一份，文件行会把它和类型图标
  // 一起包进 chip（见 content 里的 chipped 分支）。
  const primaryNode = !hideTexts && primary ? (
    primaryAsLink && onOpenPanel ? (
      // 标题即面板入口：默认观感同普通文本，悬浮出超链接态；
      // 点击截在 span 内（stopPropagation），不触发整行的展开/收起
      <span
        title={primaryTitle}
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          onOpenPanel();
        }}
        className={cn(
          "min-w-0 cursor-pointer truncate decoration-1 underline-offset-2 hover:text-primary hover:underline",
          mono && "font-mono text-xs",
        )}
      >
        {primary}
      </span>
    ) : (
      <span
        title={primaryTitle}
        className={cn("min-w-0 truncate", mono && "font-mono text-xs")}
      >
        {primary}
      </span>
    )
  ) : null;
  // 文件行：类型图标 + 文件名合成一个小 chip，把「做了什么」与「对哪个文件」
  // 在视觉上拆开；其余行保持原来的「图标 + 文字」直排。
  const chipped = fileIcon != null && primaryNode !== null;

  const content = (
    <>
      {icon}
      {/* 运行中标签保持静态：同一轮已有分隔线扫光作为运行信号，
          工具行大量并发时不额外堆动画 */}
      {/* 运行中的这一步带扫光（参考实现：最新一步 shimmer），其余行保持静态 */}
      <span className={cn("shrink-0", running && "shimmer")}>{label}</span>
      {badge ? <span className="shrink-0">{badge}</span> : null}
      {chipped ? (
        // 文件 chip：无描边的 muted 底（参考实现的样式），图标收到 size-3，
        // 行高 h-5 与 20px 文字行同高，不把步骤行撑高
        <span className="bg-muted text-foreground/80 inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-md px-1.5 font-mono text-[11px]">
          <span className="text-muted-foreground inline-flex shrink-0 items-center [&_svg]:size-3">
            {fileIcon}
          </span>
          {primaryNode}
        </span>
      ) : (
        <>
          {fileIcon ? (
            <span className="inline-flex shrink-0 items-center">{fileIcon}</span>
          ) : null}
          {primaryNode}
        </>
      )}
      {/* secondary 只给前缀让出 8rem，其余空间全给次文本：文件行的
          `packages/pi-harness/src/protocol/sessions.ts` 能整条露出，不再露
          二十来个字符就省略；长摘要（技能正文预览）仍被这个上限挡住，挤不掉
          primary——原来的 45% 在宽消息列里会白白空出右半边 */}
      {!hideTexts && secondary ? (
        <span className="min-w-0 max-w-[calc(100%-8rem)] truncate text-xs opacity-60">
          {secondary}
        </span>
      ) : null}
      {!hideTexts && stats ? (
        <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
          {stats.added > 0 ? (
            <span className="text-emerald-600 dark:text-emerald-400">
              +{stats.added}
            </span>
          ) : null}
          {stats.removed > 0 ? (
            <span className="text-rose-500 dark:text-rose-400">
              −{stats.removed}
            </span>
          ) : null}
        </span>
      ) : null}
      {failed ? (
        <span
          aria-hidden
          title={t("chat.toolStatus.failed")}
          className="bg-destructive size-1.5 shrink-0 rounded-full"
        />
      ) : null}
    </>
  );

  // 耗时/用量：独立的行尾列（不放进 content）。展开行有 chevron + 面板按钮、
  // 纯展示行没有，放进 content 时两档行的时间右缘会差一个尾槽位；移到行级
  // 后两档都排在同一个尾槽前，右缘一致。min-w + text-right：没有时间的行
  // 也保留空列，整列对齐（tabular-nums 保证数字宽度稳定）。
  const metaSlot = showMeta ? (
    <span
      title={metaTitle}
      className="aui-tool-row-meta text-muted-foreground min-w-14 shrink-0 text-right font-mono text-xs tabular-nums"
    >
      {metaText}
    </span>
  ) : null;

  // 展开框：顶部可选命令行（$ 完整命令）+ 下方输出；样式对齐运行中的滚动
  // 预览（灰底无边框），输出限高折叠（内部滚动），命令行常驻（超长时自带
  // 「展开命令」内层折叠，见 CommandHeaderBlock）
  const outputBox = (
    <div className="bg-background border rounded-md px-3 py-2 font-mono text-xs leading-relaxed">
      {expandedHeader ? (
        <CommandHeaderBlock>{expandedHeader}</CommandHeaderBlock>
      ) : null}
      {output ? (
        <pre
          className={cn(
            "max-h-40 overflow-auto [scrollbar-gutter:stable] whitespace-pre-wrap",
            expandedHeader && "border-border/40 mt-2 border-t pt-2",
            failed ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {output}
        </pre>
      ) : null}
    </div>
  );

  // 运行中的实时视口：命令行常驻（别被输出滚走——运行中行上不显示命令，这里
  // 是唯一提示；同样限 3 行、超出可单独展开），输出区底部吸附跟最新一行；
  // 结束后换回可自由回看的静态框
  const liveBox =
    expandedHeader || output ? (
      <div className="bg-background border rounded-md px-3 py-2 font-mono text-xs leading-relaxed">
        {expandedHeader ? (
          <CommandHeaderBlock>{expandedHeader}</CommandHeaderBlock>
        ) : null}
        {output ? (
          <ScrollingText
            className={cn(
              "max-h-40 whitespace-pre-wrap",
              expandedHeader && "border-border/40 mt-2 border-t pt-2",
              failed ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {output}
          </ScrollingText>
        ) : null}
      </div>
    ) : null;

  // 展开区内容：运行中走实时视口，结束后是静态输出框（或自定义展开区）
  const expandBody =
    expandedContent ?? (running ? liveBox : hasOutput ? outputBox : null);
  // 有输出/自定义展开内容/运行中流式预览：整行是展开触发器（Collapsible，
  // 默认收起，运行中自动摊开），开面板动作挪到行尾悬浮小按钮。
  // 统一走共享 CollapsibleContent 的高度 transition（过渡期间内部 ResizeObserver
  // 会跟踪懒加载 diff 的高度变化，不再需要旧的 .tool-row-fold 网格分支）。
  if (canExpand)
    return (
      <Collapsible
        ref={foldRef}
        data-slot="aui_tool-row"
        data-arrive={arrive ? "true" : undefined}
        className="aui-tool-row min-w-0 text-sm"
        open={open}
        onOpenChange={(v) => {
          if (!allowToggle()) return;
          setUserOpen(v);
          if (foldMemory && memoryKey) foldMemory.write(memoryKey, v);
        }}
        style={
          {
            "--animation-duration": `${FOLD_ANIMATION_MS}ms`,
          } as CSSProperties
        }
      >
        <div className="group/row flex w-fit max-w-full min-w-0 items-center">
          {/* 触发器样式对齐 reasoning 的 trigger：灰字 hover 变深、无背景色块、按压微缩放 */}
          <CollapsibleTrigger className="group/trigger text-muted-foreground hover:text-foreground flex min-w-0 flex-1 origin-left cursor-pointer items-center gap-2 py-1.5 text-sm transition-[color,scale] ">
            {content}
            {/* alwaysExpandable（生图）常显箭头：行上没有任何结果文本，
                不hover 也要看得出「点开有图」 */}
            <ChevronDownIcon
              className={`mt-0.5 size-4 shrink-0 transition-[transform,opacity] duration-(--animation-duration) ${FOLD_EASE} motion-reduce:transition-none -rotate-90 group-data-open/trigger:rotate-0 group-data-panel-open/trigger:rotate-0 ${
                alwaysExpandable
                  ? "opacity-60 group-hover/row:opacity-100 group-focus-visible/trigger:opacity-100 group-data-open/trigger:opacity-100"
                  : "opacity-0 group-hover/row:opacity-100 group-focus-visible/trigger:opacity-100 group-data-open/trigger:opacity-100"
              }`}
            />
          </CollapsibleTrigger>
          {metaSlot}
        </div>
        <CollapsibleContent
          // 不跑内层 fade：与思考块/工具组同口径。opacity/transform/filter 的
          // 合成层在 Windows 分数 DPR 下会让展开时的输出文字重栅格化（1px 轻抖）。
          fade={false}
          className="relative"
        >
          {expandBody}
        </CollapsibleContent>
      </Collapsible>
    );

  // 无输出无预览（多为运行中）：有面板目标则整行开面板，否则纯展示行；
  // 视觉同款 reasoning trigger。行宽口径（对齐 reasoning 触发行）：w-fit
  // 随内容、max-w-full 顶到消息列，self-start 不被父 flex 拉伸——短命令
  // 不再独占一整行空白；primary 的 truncate 在 max-w-full 内仍有边界可截。
  return (
    <div
      data-slot="aui_tool-row"
      data-arrive={arrive ? "true" : undefined}
      className="aui-tool-row w-fit max-w-full min-w-0 self-start text-sm"
    >
      <div className="group/row flex min-w-0 items-center">
        {onOpenPanel ? (
          <button
            type="button"
            onClick={onOpenPanel}
            className="group/trigger text-muted-foreground hover:text-foreground flex min-w-0 flex-1 origin-left cursor-pointer items-center gap-2 py-1.5 text-sm transition-[color,scale] "
          >
            {content}
            {/* 无三角也占同宽尾槽（size-4 隐形）：与可展开行 content+chevron
                对齐右缘，同组工具行的路径/截断边界一致 */}
            <span aria-hidden className="size-4 shrink-0" />
          </button>
        ) : (
          <span className="text-muted-foreground flex min-w-0 flex-1 items-center gap-2 py-1.5">
            {content}
            <span aria-hidden className="size-4 shrink-0" />
          </span>
        )}
        {metaSlot}
      </div>
    </div>
  );
};

/** 展开框顶部的命令行容器：默认只露 3 行，超出时给「展开命令/收起命令」——
 *  多行 heredoc、拼接的 rg/find 长命令不再把整个框撑高、把输出挤到视口外；
 *  命令这一层折叠与下方输出互相独立（输出自己限高滚动）。
 *  是否超长按高度实测（命令折行数随窗口宽度变，字数阈值不准）：收起态量
 *  scrollHeight 与 clientHeight 的差；展开态两者必然相等、量不出结论，所以
 *  展开后沿用收起时的判定，开关才不会自己消失、收不回去。 */
const CommandHeaderBlock: FC<{ children: ReactNode }> = ({ children }) => {
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  // 命令行的展开/收起同样是折叠，连续点击会反复改行高
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  useLayoutEffect(() => {
    if (open) return;
    const el = ref.current;
    if (!el) return;
    const measure = () => setClipped(el.scrollHeight - el.clientHeight > 1);
    measure();
    // 依赖 children：命令流式增长时高度可能被 clamp 吃掉、容器尺寸不变，
    // 只靠 ResizeObserver 会漏掉"从 3 行涨到 4 行"这一步
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, children]);

  return (
    <>
      <div
        ref={ref}
        className={cn(
          "text-foreground/90 break-all whitespace-pre-wrap",
          !open && "line-clamp-3",
        )}
      >
        {children}
      </div>
      {open || clipped ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            if (!allowToggle()) return;
            setOpen((v) => !v);
          }}
          className="text-muted-foreground hover:text-foreground mt-1 inline-flex cursor-pointer items-center gap-1 font-sans text-3xs transition-colors"
        >
          {open ? "收起命令" : "展开命令"}
          <ChevronDownIcon
            className={cn("size-3 transition-transform", open && "rotate-180")}
          />
        </button>
      ) : null}
    </>
  );
};

/** 终端行的命令行（展开区顶部 / 运行中流式预览共用）：`$` 提示符绿色加粗高亮，
 *  命令正文随所在容器的文本色（展开区 foreground/90、预览 muted-foreground）。 */
const TerminalCommandLine: FC<{ command: string }> = ({ command }) => (
  <>
    <span className="font-bold text-emerald-600 dark:text-emerald-400">$</span>{" "}
    {command}
  </>
);

const BashToolUI: ToolCallMessagePartComponent = ({
  toolCallId,
  args,
  result,
  status,
  isError,
  artifact,
}) => {
  const command =
    typeof (args as { command?: unknown })?.command === "string"
      ? ((args as { command: string }).command)
      : "";
  const lines = command ? command.split("\n") : [];
  const output = resultText(result);
  const running = status?.type === "running";
  const failed = toolFailed(isError, output);
  const t = useT();
  return (
    <ToolRow
      label={
        running
          ? t("chat.toolStatus.terminal.running")
          : failed
            ? t("chat.toolStatus.terminal.failed")
            : t("chat.toolStatus.terminal.done")
      }
      badge={
        <SandboxBadge artifact={artifact} result={result} isError={isError} />
      }
      icon={<SquareTerminalIcon className="size-4 shrink-0" />}
      primary={lines[0]}
      secondary={lines.length > 1 ? `…+${lines.length - 1}` : undefined}
      mono
      running={running}
      failed={failed}
      output={output}
      expandedHeader={
        command ? <TerminalCommandLine command={command} /> : undefined
      }
    />
  );
};

function strArg(args: unknown, key: string): string | null {
  const v = (args as Record<string, unknown> | undefined | null)?.[key];
  return typeof v === "string" ? v : null;
}

/**
 * 行内标签按状态给词：静态类别名（查看/编辑/写入）不表达「此刻在做什么」，
 * 过程列表的行标签换成状态词后，一眼能看出这行是在跑、跑完了还是失败了。
 * 失败态说「X失败」而不是完成态——「已写入完成」写在失败行上是假的。
 */
type RowStateLabels = { running: string; done: string; failed: string };

/**
 * 行内状态词的类别（决定取哪一组词条）：读一行一组，写/改一行一组。
 * 词条与折叠组头同一套动词（终端 Ran / 读 Read / 写 Done）——组头已经 i18n，
 * 行标签还写死中文的话，英文界面就是中英混排。模块级不能调 useT：词条在
 * 渲染时翻译。
 */
type RowStateKind = "read" | "write";

const rowStateLabels = (t: TFunc, kind: RowStateKind): RowStateLabels =>
  kind === "read"
    ? {
        running: t("chat.toolStatus.read.running"),
        done: t("chat.toolStatus.read.done"),
        failed: t("chat.toolStatus.read.failed"),
      }
    : {
        running: t("chat.toolStatus.write.running"),
        done: t("chat.toolStatus.write.done"),
        failed: t("chat.toolStatus.write.failed"),
      };

const fileToolUI =
  (
    toolName: "read" | "edit" | "write",
    kind: RowStateKind,
  ): ToolCallMessagePartComponent =>
  ({ toolCallId, args, result, status, isError, artifact }) => {
    const t = useT();
    const labels = rowStateLabels(t, kind);
    const path = strArg(args, "file_path") ?? "";
    const { dir, base } = splitPath(path);
    const output = resultText(result);
    const failed = toolFailed(isError, output);
    // edit/write 成功后的展开区用 @pierre/diffs 视图，old/new 取自
    // panel-activity 的 fileChangeHunks（与面板审查同一份语义）；批量 edit
    // 按成员分块渲染，统计按块求和。失败保留错误输出文本。read 没有展开态——
    // 点行/点标题直接去面板「文件」标签看。
    // change/stats 按 args 引用 memo：流式期间每个 delta 都换新 args 对象，
    // write 正文又可达 MB 级——不 memo 的话每次渲染都重新抽块、数 ± 行
    // （stats 里还有行级 LCS）。args 稳定（收尾后）时整块跳过。
    const change = useMemo(
      () =>
        toolName === "edit" || toolName === "write"
          ? fileChangeHunks(toolName, args)
          : null,
      [toolName, args],
    );
    const stats = useMemo(
      () => (change ? fileChangeStatsFor(change.hunks) : undefined),
      [change],
    );
    const running = status?.type === "running";
    // 大文件运行中不自动展开 diff：ToolRow 的 autoOpen 会在 running 时挂载
    // PanelFileDiff（懒加载 + worker 高亮 + 整棵 diff DOM），几百 KB 的
    // 块展开就是一次秒级长任务；收尾后再按需展开（用户点开不受限）。
    const HUGEDIFF_AUTO_OPEN_LIMIT = 100_000;
    const hugeDiff =
      running &&
      (change?.hunks.some((hunk) => hunk.newText.length > HUGEDIFF_AUTO_OPEN_LIMIT) ?? false);
    const expandedContent =
      !failed && result && change && !hugeDiff ? (
        <div className="bg-background max-h-96 overflow-auto [scrollbar-gutter:stable] rounded-md p-2 border">
          {change.hunks.map((hunk, index) => (
            <div
              key={index}
              className={index > 0 ? "border-border/40 mt-2 border-t pt-2" : undefined}
            >
              {/* wrap：窄预览框强制换行，避免长行横向滚动时文本穿过透明 sticky 行号列（见 PanelFileDiff 注释） */}
              <PanelFileDiff name={base} oldText={hunk.oldText} newText={hunk.newText} wrap />
            </div>
          ))}
        </div>
      ) : undefined;
    return (
      <ToolRow
        label={running ? labels.running : failed ? labels.failed : labels.done}
        badge={
          <SandboxBadge artifact={artifact} result={result} isError={isError} />
        }
        // 行首类别图标与折叠组头同形：写类=铅笔、查看=放大镜；文件类型图标
        // 挪到「写入/查看」文字右侧。args 中断/取消可能为 {}（历史 jsonl
        // 写盘工具留空参数），无路径时不渲染文件类型图标。
        icon={
          toolName === "read" ? (
            <SearchIcon className="size-4 shrink-0" />
          ) : (
            <PencilLineIcon className="size-4 shrink-0" />
          )
        }
        fileIcon={path ? <FileTypeIcon path={path} /> : undefined}
        primary={base}
        secondary={dir}
        primaryAsLink
        stats={stats}
        running={running}
        failed={failed}
        // read 不传 output ⇒ 永远不可展开，整行/标题都是去面板「文件」标签的链接
        output={toolName === "read" ? undefined : output}
        expandedContent={expandedContent}
        onOpenPanel={
          path
            ? () => openToolCallPanel(toolName, toolCallId, { file_path: path })
            : undefined
        }
      />
    );
  };

/**
 * AGENTS.md / CLAUDE.md：内容由 sidecar 自动注入系统提示词，读它们不是普通源码
 * 勘察——书本图标 + 「读取指令」标签 + 蓝色文件名单独成行，和普通「查看」区分。
 * 点行/标题仍开面板「文件」标签；与 read 一样不做行内展开。
 */
const InstructionReadToolUI: ToolCallMessagePartComponent = ({
  toolCallId,
  args,
  status,
  isError,
}) => {
  const path = strArg(args, "file_path") ?? "";
  const { dir, base } = splitPath(path);
  const t = useT();
  return (
    <ToolRow
      label={t("chat.toolStatus.readInstruction")}
      icon={<BookMarkedIcon className="size-4 shrink-0" />}
      fileIcon={path ? <FileTypeIcon path={path} /> : undefined}
      primary={<span className="font-medium text-blue-400">{base}</span>}
      secondary={dir}
      primaryAsLink
      primaryTitle={t("chat.toolStatus.instructionFile", { path })}
      running={status?.type === "running"}
      failed={isError === true}
      onOpenPanel={
        path
          ? () => openToolCallPanel("read", toolCallId, { file_path: path })
          : undefined
      }
    />
  );
};

const FileReadToolUI = fileToolUI("read", "read");

/** read 分发：指令文件走独立行，其余保持普通「查看」行 */
const ReadToolUI: ToolCallMessagePartComponent = (props) => {
  const path = strArg(props.args, "file_path") ?? "";
  return isInstructionFile(path) ? (
    <InstructionReadToolUI {...props} />
  ) : (
    <FileReadToolUI {...props} />
  );
};

/** WebSearch 失败标记：API 错误以 `WebSearch API error …` 文本返回（不抛异常） */
const WEB_SEARCH_ERR_RE = /^WebSearch API error/;

/**
 * 搜索结果展开区：标题（站点图标 + 外链，悬浮 title 显 href、点击走系统浏览器）
 * + 两行截断的摘要，替代原始文本倾倒；地址不占行，悬浮可见。
 */
const SearchResults: FC<{ items: WebSearchItem[] }> = ({ items }) => (
  <div className="bg-background border flex max-h-96 flex-col gap-3 overflow-auto [scrollbar-gutter:stable] rounded-md px-3 py-2.5">
    {items.map((r, i) => (
      <div key={i} className="min-w-0">
        {r.url ? (
          <a
            href={r.url}
            // 悬浮显示完整链接地址（webview 没有浏览器状态栏，title 是唯一入口）
            title={r.url}
            onClick={(e) => {
              // 桌面 webview 里 target=_blank 点了没反应，统一走系统浏览器
              e.preventDefault();
              openExternal(r.url!);
            }}
            className="text-foreground hover:text-primary flex min-w-0 items-center gap-1.5 text-sm leading-snug underline-offset-2 decoration-1 hover:underline"
          >
            <SiteIcon url={r.url} />
            <span className="line-clamp-1">{r.title}</span>
          </a>
        ) : (
          <div className="text-foreground line-clamp-1 text-sm leading-snug">
            {r.title}
          </div>
        )}
        {r.snippet ? (
          <div className="text-muted-foreground mt-0.5 line-clamp-2 text-xs leading-relaxed">
            {r.snippet}
          </div>
        ) : null}
      </div>
    ))}
  </div>
);

const WebSearchToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
  artifact,
}) => {
  const query = strArg(args, "query") ?? "";
  const output = resultText(result);
  const failed = isError === true || WEB_SEARCH_ERR_RE.test(output);
  // 结果是 sidecar 装配好的固定格式才结构化渲染；解析不出来（纯文本兜底）
  // 维持原始输出框，不硬凑列表
  const items = !failed && output ? parseWebSearchResults(output) : null;
  return (
    <ToolRow
      label="网络搜索"
      badge={
        <SandboxBadge artifact={artifact} result={result} isError={isError} />
      }
      icon={<SearchIcon className="size-4 shrink-0" />}
      primary={query}
      secondary={
        items ? <OdometerText text={`${items.length} 条结果`} /> : undefined
      }
      running={status?.type === "running"}
      failed={failed}
      output={output}
      expandedContent={items ? <SearchResults items={items} /> : undefined}
    />
  );
};

const WebFetchToolUI: ToolCallMessagePartComponent = ({
  toolCallId,
  args,
  result,
  status,
  isError,
  artifact,
}) => {
  const url = strArg(args, "url") ?? "";
  const output = resultText(result);
  return (
    <ToolRow
      label="抓取网页"
      badge={
        <SandboxBadge artifact={artifact} result={result} isError={isError} />
      }
      icon={<GlobeIcon className="size-4 shrink-0" />}
      primary={url}
      mono
      primaryAsLink
      running={status?.type === "running"}
      failed={isError === true}
      output={output}
      onOpenPanel={
        url
          ? () => openToolCallPanel("WebFetch", toolCallId, { url })
          : undefined
      }
    />
  );
};

/** glob/grep：中文标签+检索图标的扁平行，展开仍是原始匹配文本 */
const searchToolUI =
  (label: string, icon: ReactNode): ToolCallMessagePartComponent =>
  ({ args, result, status, isError }) => {
    const pattern = strArg(args, "pattern") ?? "";
    const path = strArg(args, "path");
    const include = strArg(args, "include");
    const output = resultText(result);
    return (
      <ToolRow
        label={label}
        icon={icon}
        primary={pattern}
        secondary={
          [path, include].filter(Boolean).join(" · ") || undefined
        }
        mono
        running={status?.type === "running"}
        failed={isError === true}
        output={output}
      />
    );
  };

/** kb_search：知识检索的紧凑行；展开仍是原始命中文本 */
const KbSearchToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const query = strArg(args, "query") ?? "";
  const scope = strArg(args, "scope");
  return (
    <ToolRow
      label="知识检索"
      icon={<SearchCheckIcon className="size-4 shrink-0" />}
      primary={query}
      secondary={scope && scope !== "all" ? `范围：${scope}` : undefined}
      running={status?.type === "running"}
      failed={isError === true}
      output={resultText(result)}
    />
  );
};

/** kb_read：读取单条知识的紧凑行（路径 + 来源/项目根） */
const KbReadToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const source = strArg(args, "source") ?? "";
  const path = strArg(args, "path") ?? "";
  const root = strArg(args, "root");
  const sourceLabel =
    source === "library"
      ? "资料库"
      : source === "project"
        ? "项目"
        : source === "memory"
          ? "记忆"
          : source;
  const rootLabel = root ? (/[\\/]/.test(root) ? splitPath(root).base : root) : "";
  return (
    <ToolRow
      label="读取资料"
      icon={<BookOpenIcon className="size-4 shrink-0" />}
      primary={path}
      secondary={
        [sourceLabel, rootLabel].filter(Boolean).join(" · ") || undefined
      }
      mono
      running={status?.type === "running"}
      failed={isError === true}
      output={resultText(result)}
    />
  );
};

/** kb_write：写入/追加/覆盖资料库笔记的紧凑行（路径或标题 + 模式） */
const KbWriteToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const mode = strArg(args, "mode") ?? "create";
  const path = strArg(args, "path") ?? "";
  const title = strArg(args, "title") ?? "";
  const label =
    mode === "append" ? "追加笔记" : mode === "overwrite" ? "覆盖笔记" : "写入笔记";
  const modeLabel =
    mode === "append" ? "追加" : mode === "overwrite" ? "覆盖" : "新建";
  return (
    <ToolRow
      label={label}
      icon={<NotebookPen className="size-4 shrink-0" />}
      primary={path || title}
      secondary={modeLabel}
      mono={Boolean(path)}
      running={status?.type === "running"}
      failed={isError === true}
      output={resultText(result)}
    />
  );
};

/** plan_write / 历史 SubmitPlan/SubmitGoal：无展开态，整行/标题都是去面板「文件」标签看计划 Markdown */
const submitToolUI =
  (
    toolName: string,
    label: string,
    icon: ReactNode,
    fallbackTitle = "",
  ): ToolCallMessagePartComponent =>
  ({ toolCallId, args, status }) => {
    const title = strArg(args, "title") || fallbackTitle;
    return (
      <ToolRow
        label={label}
        icon={icon}
        primary={title}
        primaryAsLink
        running={status?.type === "running"}
        onOpenPanel={() =>
          openToolCallPanel(toolName, toolCallId, { title }
          )
        }
      />
    );
  };

/** plan_enter / plan_exit：纯展示行（模式动作，无展开输出）；plan_exit 运行中 = 正挂起等批准 */
const modeSwitchToolUI =
  (label: string, icon: ReactNode, showRationale = false): ToolCallMessagePartComponent =>
  ({ args, status }) => (
    <ToolRow
      label={label}
      icon={icon}
      primary={showRationale ? strArg(args, "rationale") : undefined}
      running={status?.type === "running"}
    />
  );

/** 记忆作用域中文标签（sidecar 侧 scope 取值只有 global/workspace） */
const MEMORY_SCOPE_LABEL: Record<string, string> = {
  global: "全局",
  workspace: "工作区",
};

const scopeLabel = (args: unknown): string => {
  const scope = strArg(args, "scope") ?? "global";
  return MEMORY_SCOPE_LABEL[scope] ?? scope;
};

/** memory_write：展开区展示写入的记忆内容（Markdown），失败时展开看错误输出；
 * 文件名可点 → 面板「文件」标签回放写入快照（悬浮 title 显 scope/文件） */
const MemoryWriteToolUI: ToolCallMessagePartComponent = ({
  toolCallId,
  args,
  result,
  status,
  isError,
}) => {
  const file = strArg(args, "file") || "MEMORY.md";
  const mode = strArg(args, "mode") === "overwrite" ? "覆写" : "追加";
  const content = strArg(args, "content") ?? "";
  const output = resultText(result);
  const failed =
    isError === true || output.startsWith("memory_write failed");
  const scope = scopeLabel(args);
  return (
    <ToolRow
      label="记忆写入"
      icon={<PencilLineIcon className="size-4 shrink-0" />}
      primary={file}
      secondary={[scope, mode].join(" · ")}
      mono
      primaryAsLink
      primaryTitle={`记忆文件 · ${scope} / ${file}`}
      running={status?.type === "running"}
      failed={failed}
      output={failed ? output : undefined}
      expandedContent={
        !failed && content ? (
          <div className="bg-background border max-h-64 overflow-auto [scrollbar-gutter:stable] rounded-md px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
            {content}
          </div>
        ) : undefined
      }
      onOpenPanel={() =>
        openToolCallPanel("memory_write", toolCallId, {
          file: strArg(args, "file") ?? "",
        })
      }
    />
  );
};

/** memory_read：无 file 时是列出全部记忆文件，展开区是文件列表/文件内容原文；
 * 文件名可点 → 面板「文件」标签回放读取结果快照 */
const MemoryReadToolUI: ToolCallMessagePartComponent = ({
  toolCallId,
  args,
  result,
  status,
  isError,
}) => {
  const file = strArg(args, "file");
  const output = resultText(result);
  const scope = scopeLabel(args);
  return (
    <ToolRow
      label="记忆读取"
      icon={<Database className="size-4 shrink-0" />}
      primary={file ?? "文件列表"}
      secondary={scope}
      mono
      primaryAsLink
      primaryTitle={
        file ? `记忆文件 · ${scope} / ${file}` : `记忆文件列表 · ${scope}`
      }
      running={status?.type === "running"}
      failed={isError === true}
      output={output}
      onOpenPanel={() =>
        openToolCallPanel("memory_read", toolCallId, {
          file: strArg(args, "file") ?? "",
        })
      }
    />
  );
};

/** memory_search 命中行解析：sidecar 返回 `scope/rel:line: text` 每行一条 */
const parseMemoryHits = (
  output: string,
): { loc: string; text: string }[] =>
  output
    .split("\n")
    .map((line) => {
      const m = /^(.+?):(\d+): (.*)$/.exec(line);
      return m ? { loc: `${m[1]}:${m[2]}`, text: m[3] } : null;
    })
    .filter((h): h is { loc: string; text: string } => h !== null);

const MemoryHits: FC<{ hits: { loc: string; text: string }[] }> = ({
  hits,
}) => (
  <div className="bg-background border max-h-96 overflow-auto [scrollbar-gutter:stable] rounded-md px-3 py-2.5">
    {hits.map((h, i) => (
      <div key={i} className="min-w-0">
        <div className="text-muted-foreground line-clamp-1 font-mono text-xs">
          {h.loc}
        </div>
        <div className="text-foreground line-clamp-2 text-sm leading-snug">
          {h.text}
        </div>
      </div>
    ))}
  </div>
);

const MemorySearchToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const query = strArg(args, "query") ?? "";
  const output = resultText(result);
  // 只有逐行 `path:line: text` 格式才结构化渲染；「No matches…」等保持原始输出
  const hits = !isError && output ? parseMemoryHits(output) : [];
  const structured = hits.length > 0;
  return (
    <ToolRow
      label="记忆检索"
      icon={<SearchCheckIcon className="size-4 shrink-0" />}
      primary={query}
      secondary={structured ? `${hits.length} 条命中` : undefined}
      mono
      running={status?.type === "running"}
      failed={isError === true}
      output={structured ? undefined : output}
      expandedContent={structured ? <MemoryHits hits={hits} /> : undefined}
    />
  );
};

/** 委派终态中文短标签（行尾状态后缀；running 不显示文字，转圈即状态） */
const DELEGATION_STATUS_LABEL: Record<string, string> = {
  completed: "已完成",
  failed: "失败",
  truncated: "轮次超限",
  aborted: "已中止",
  stopped: "已停止",
  interrupted: "已中断",
};

/** 委派的展示态：live 走 store 条目，历史重建（无绑定 chunk）从结果文本兜底解析短 id */
function useDelegationView(toolCallId: string, result: unknown) {
  const run = useSubagentRunByToolCall(toolCallId);
  const delegationId =
    run?.delegationId ?? parseDelegationIdFromResult(resultText(result));
  return { run, delegationId };
}

/**
 * Task 委派行：「子智能体 Explore · 描述」一行式条目，点击开面板「子智能体」tab
 * 流式看运行过程。Task 工具本身秒回（后台启动），行的运行状态不取工具 part 的
 * status，而是订阅子智能体运行 store（delegationId 绑定/前缀认领见 subagent-runs）。
 * detached（runInBackground）在状态后缀前加「后台」标记，与面板徽标同词。
 */
const TaskToolUI: ToolCallMessagePartComponent = ({
  toolCallId,
  args,
  result,
  status,
}) => {
  const agentName = strArg(args, "agent") ?? "";
  const description = strArg(args, "description") ?? "";
  const avatar = useSubagentAvatar(agentName);
  const { run, delegationId } = useDelegationView(toolCallId, result);
  // 快照查无记录时 status 仍是 defaultState 的 running，不能当成在跑
  const running = run?.status === "running" && !run.expired;
  // 运行中每秒一拍刷新用时（条目结算后自动停）；定时器全应用共享
  useSharedSecondTick(running);
  const elapsed = subagentElapsedSeconds(run);
  const detachedMark = run?.mode === "detached" ? "后台" : undefined;
  // 没有 run/delegationId 时，用工具 part 自己的状态区分「还在启动」和
  // 「已经结束但没起来」。以前两种都显示空白，行看起来像坏了。
  const pendingStart =
    !run && !delegationId && status?.type === "running";
  const notStarted =
    !run &&
    !delegationId &&
    (status?.type === "complete" || status?.type === "incomplete");
  const statusSuffix = run
    ? run.expired
      ? "记录不可用"
      : running
        ? elapsed
          ? `${elapsed}s`
          : undefined
        : [
            detachedMark,
            DELEGATION_STATUS_LABEL[run.status] ?? run.status,
            run.completedAt && run.startedAt
              ? `${Math.max(0, Math.round((run.completedAt - run.startedAt) / 1000))}s`
              : undefined,
          ]
            .filter(Boolean)
            .join(" ")
    : pendingStart
      ? "启动中…"
      : notStarted
        ? "未启动"
        : detachedMark;
  const failed =
    !!run &&
    (run.expired || (run.status !== "running" && run.status !== "completed"));
  // 委派没起来（模型无凭据、未知子智能体、并发超限等）：sidecar 以普通文本
  // 返回原因（isError 不置真），永远不会有 delegationId——此时整行既无面板
  // 入口也无输出可看，点/悬浮都毫无反应，看起来像坏了。把失败原因作为行内
  // 输出展开并标红点，让这行诚实报错；工作/问答档也强制保留这个展开入口。
  const startOutput = toolResultText(result);
  const startFailed = !run && !delegationId && !!startOutput;
  const startMessage = startFailed
    ? startOutput
    : notStarted
      ? "子智能体未启动，未返回错误信息。"
      : undefined;
  return (
    <ToolRow
      label="子智能体"
      icon={
        <SubagentAvatar
          name={agentName || "委派"}
          avatar={avatar}
          fallback="plain"
          // 24px 头像比普通 16px 工具图标宽 8px；抵消这段差额，让「子智能体」
          // 和「思考完成」等类别标签落在同一列。Aora 画面自带 6% 内缩，
          // 再左移 2px，让头像可见左缘和 16px 线框图标对齐。
          className="-mr-2 -translate-x-0.5 size-6 rounded-full"
          iconClassName="size-6"
          characterState={subagentAvatarRunState(run)}
          animated={running}
        />
      }
      // agent 名加高亮底：一眼区分「派给了哪个子智能体」，与灰色描述语拉开层次
      primary={
        <span className="text-blue-400 text-md font-bold ">
          {agentName || "委派"}
        </span>
      }
      mono
      primaryAsLink
      primaryTitle={
        delegationId
          ? `子智能体运行过程 · ${delegationId.slice(0, 8)}`
          : startMessage
            ? "子智能体未启动：点击展开原因"
            : "子智能体"
      }
      secondary={[description, statusSuffix].filter(Boolean).join(" · ") || undefined}
      running={running}
      failed={failed || startFailed || notStarted}
      showMeta={false}
      // 成功启动的行无展开输出：整行即面板入口（委派详情在专属 tab 流式呈现）；
      // 启动失败/未启动的行把原因收进展开框并默认摊开，行尾红点
      output={startMessage}
      showOutputInCompact={!!startMessage}
      defaultOpen={!!startMessage}
      onOpenPanel={
        delegationId
          ? () => openSubagentTab(delegationId, description || agentName)
          : undefined
      }
    />
  );
};

/** 子智能体工具组的非 Task 行（TaskWait / TaskList / TaskStop / SendMessage）：
 *  与 Task 行同族的一行式条目，展开看回执/报告原文。Task 的委派行另开面板，
 *  这里收敛/管理动作没有面板目标，行内展开是唯一出口。 */
const delegationIdsArg = (args: unknown): string[] => {
  const v = (args as { delegationIds?: unknown } | undefined)?.delegationIds;
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
};

/** delegationIds 缺省时 TaskWait/TaskStop 作用于全部运行中的委派 */
const delegationTargets = (args: unknown): string => {
  const ids = delegationIdsArg(args);
  return ids.length ? ids.join(" · ") : "全部";
};

const subagentOpToolUI =
  (
    label: string,
    primaryOf: (args: unknown) => string | undefined = () => undefined,
  ): ToolCallMessagePartComponent =>
  ({ args, result, status, isError }) => {
    const output = resultText(result);
    return (
      <ToolRow
        label={label}
        icon={<BotIcon className="size-4 shrink-0" />}
        primary={primaryOf(args)}
        mono
        running={status?.type === "running"}
        // 报告正文会拼进子代理自己的 bash 输出：不能拿 [exit code:] 判整行失败，
        // 等待超时也不是失败（sidecar 明确说明未完成的委派继续运行）
        failed={isError === true}
        output={output}
        // 这里不再显示工具调用耗时：0ms 没信息量，TaskWait 的 600 多秒又和
        // 各委派自己的计时重复；需要看时长就去子智能体面板。
        showMeta={false}
      />
    );
  };

/** 管理面工具（子智能体/技能/插件/设计主题定义的查增删）：动作只回执文本，
 *  行内展开看结果；name/id 参数决定 primary。 */
const mgmtToolUI =
  (
    label: string,
    icon: ReactNode,
    keys: readonly string[],
  ): ToolCallMessagePartComponent =>
  ({ args, result, status, isError }) => {
    const primary = keys
      .map((k) => strArg(args, k))
      .find((v): v is string => !!v);
    const output = resultText(result);
    return (
      <ToolRow
        label={label}
        icon={icon}
        primary={primary}
        running={status?.type === "running"}
        // 管理面失败以普通文本返回（`错误：…`，isError 不置真），同 SkillToolUI
        failed={isError === true || output.startsWith("错误：")}
        output={output}
      />
    );
  };

/** 会话控制工具的结果投影：create/send 回执与 wait/list/read 的结构不同，
 *  统一按字段读取，解析失败时退回输入参数。 */
type SessionToolResult = {
  sessionId?: string;
  threadId?: string;
  status?: string;
  title?: string;
  /** create / fork / mutation 的状态字段 */
  creation?: string;
  firstInput?: string;
  delivery?: string;
  admission?: string;
  reason?: string;
  finalText?: string;
  sessions?: Array<{ sessionId?: string; title?: string; status?: string }>;
  operations?: Array<{
    sessionId?: string;
    status?: string;
    finalText?: string;
    reason?: string;
  }>;
  messages?: Array<{ role?: string; text?: string }>;
};

function sessionToolResult(result: unknown): SessionToolResult {
  if (result && typeof result === "object") return result as SessionToolResult;
  const text = resultText(result);
  try {
    return JSON.parse(text) as SessionToolResult;
  } catch {
    return {};
  }
}

/** 会话控制结果的字段值 → 中文标签（创建/受理/投递/终态共用一套词汇） */
const SESSION_STATUS_LABEL: Record<string, string> = {
  created: "已创建",
  applied: "已应用",
  accepted: "已受理",
  rejected: "已拒绝",
  start_now: "立即派发",
  queued: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  interrupted: "已中断",
  cancelled: "已取消",
  timed_out: "等待超时",
  needs_attention: "待关注",
  none: "未投递",
  unknown: "未知",
};

const sessionStatusLabel = (value: string | undefined): string =>
  value ? (SESSION_STATUS_LABEL[value] ?? value) : "";

/**
 * 会话控制工具的展开详情：把结果 JSON 翻成「字段 + 值」的可读面板。
 * 返回 null = 形状不认识（如 isError 的错误载荷），调用方继续显示原始输出。
 */
function sessionToolDetails(
  toolName: string,
  parsed: SessionToolResult,
): ReactNode | null {
  const lines: Array<{ label: string; value: ReactNode }> = [];
  const push = (label: string, value: ReactNode) => {
    if (value === undefined || value === null || value === "") return;
    lines.push({ label, value });
  };

  switch (toolName) {
    case "session_create":
      push("创建", sessionStatusLabel(parsed.creation));
      push("首条输入", sessionStatusLabel(parsed.firstInput));
      push("投递", sessionStatusLabel(parsed.delivery));
      break;
    case "session_send":
      push("受理", sessionStatusLabel(parsed.admission));
      push("投递", sessionStatusLabel(parsed.delivery));
      break;
    case "session_fork":
    case "session_interrupt":
    case "session_rename":
    case "session_archive":
      push("状态", sessionStatusLabel(parsed.status));
      break;
    case "session_wait": {
      const operations = parsed.operations ?? [];
      if (operations.length === 0) {
        push("状态", sessionStatusLabel(parsed.status));
      } else {
        push(
          "操作",
          <div className="flex flex-col gap-1.5">
            {operations.map((operation, index) => (
              <div key={`${operation.sessionId ?? index}-${index}`} className="min-w-0">
                <span className="font-mono">
                  {operation.sessionId?.slice(0, 8) ?? "?"}
                </span>
                {operation.status ? (
                  <span className="text-muted-foreground">
                    {" · "}
                    {sessionStatusLabel(operation.status)}
                  </span>
                ) : null}
                {operation.finalText ? (
                  <div className="text-muted-foreground mt-1 max-h-32 overflow-auto [scrollbar-gutter:stable] whitespace-pre-wrap">
                    {operation.finalText}
                  </div>
                ) : null}
              </div>
            ))}
          </div>,
        );
      }
      break;
    }
    case "session_list": {
      const sessions = parsed.sessions ?? [];
      if (sessions.length > 0) {
        push(
          "会话",
          <div className="flex flex-col gap-1">
            {sessions.map((session, index) => (
              <div key={`${session.sessionId ?? index}-${index}`} className="min-w-0">
                {session.title || "未命名"}
                <span className="text-muted-foreground">
                  {" · "}
                  <span className="font-mono">
                    {session.sessionId?.slice(0, 8) ?? "?"}
                  </span>
                  {session.status ? (
                    <>
                      {" · "}
                      {sessionStatusLabel(session.status)}
                    </>
                  ) : null}
                </span>
              </div>
            ))}
          </div>,
        );
      }
      break;
    }
    case "session_read": {
      push("标题", parsed.title);
      const messages = parsed.messages ?? [];
      if (messages.length > 0) {
        push(
          "消息",
          <div className="flex max-h-48 flex-col gap-1 overflow-auto [scrollbar-gutter:stable]">
            {messages.map((message, index) => (
              <div key={index} className="min-w-0 whitespace-pre-wrap">
                <span className="text-muted-foreground">
                  {message.role === "assistant" ? "助手" : "用户"}：
                </span>
                {message.text}
              </div>
            ))}
          </div>,
        );
      }
      break;
    }
    default:
      break;
  }

  if (
    toolName === "session_create" ||
    toolName === "session_send" ||
    toolName === "session_fork" ||
    toolName === "session_interrupt" ||
    toolName === "session_rename" ||
    toolName === "session_archive"
  ) {
    push(
      "会话",
      parsed.sessionId ? (
        <span className="font-mono wrap-break-word">{parsed.sessionId}</span>
      ) : undefined,
    );
  }
  push("原因", parsed.reason);
  if (lines.length === 0) return null;
  return (
    <div className="bg-background border rounded-md px-3 py-2 text-xs leading-relaxed">
      <div className="flex flex-col gap-1">
        {lines.map((line, index) => (
          <div key={index} className="flex min-w-0 gap-2">
            <span className="text-muted-foreground w-14 shrink-0">
              {line.label}
            </span>
            <span className="min-w-0 wrap-break-word">{line.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 会话控制工具：一行显示目标/状态；有 sessionId 时行尾给「打开」按钮，
 *  needs_attention 额外标「待关注」。展开时展示结构化详情，不倾倒结果 JSON。 */
const sessionToolUI =
  (
    toolName: string,
    label: ReactNode,
    icon: ReactNode,
  ): ToolCallMessagePartComponent =>
  ({ args, result, status, isError }) => {
    const parsed = sessionToolResult(result);
    const sessionId =
      parsed.sessionId ??
      parsed.operations?.[0]?.sessionId ??
      strArg(args, "sessionId");
    const needsAttention =
      parsed.operations?.some((operation) => operation.status === "needs_attention") ?? false;
    const short = sessionId ? `${sessionId.slice(0, 8)}…` : undefined;
    const prompt = strArg(args, "prompt");
    const details = sessionToolDetails(toolName, parsed);
    // 等待会话进行中：标签做扫光（对齐「思考」块的运行态提示），结束后恢复静态
    const waitingActive =
      toolName === "session_wait" && status?.type === "running";
    const rowLabel = waitingActive ? (
      <span className="shimmer text-foreground">{label}</span>
    ) : (
      label
    );
    let primary: ReactNode;
    switch (toolName) {
      case "session_create":
        primary = prompt?.slice(0, 60) || "新会话";
        break;
      case "session_fork":
        primary = "从消息分叉";
        break;
      case "session_send":
        primary = prompt?.slice(0, 60) || short;
        break;
      case "session_wait":
        primary =
          parsed.status === "completed"
            ? "已完成"
            : parsed.status === "timed_out"
              ? "等待超时"
              : parsed.status === "cancelled"
                ? "等待已取消"
                : "等待中";
        break;
      case "session_list":
        primary = `${parsed.sessions?.length ?? 0} 个会话`;
        break;
      case "session_read":
        primary = parsed.title || short;
        break;
      case "session_rename":
        primary = strArg(args, "title") ?? undefined;
        break;
      case "session_archive":
        primary = (args as { archived?: boolean } | undefined)?.archived === true ? "归档" : "恢复";
        break;
      default:
        primary = short;
    }
    return (
      <ToolRow
        label={rowLabel}
        icon={icon}
        primary={primary}
        secondary={short}
        primaryTitle={sessionId ?? undefined}
        running={status?.type === "running"}
        failed={isError === true}
        output={details ? undefined : resultText(result)}
        expandedContent={details ?? undefined}
        badge={
          sessionId ? (
            <div className="flex items-center gap-1.5">
              {needsAttention ? (
                <span className="text-2xs text-amber-600 dark:text-amber-400 ">
                  {t("inbox.tabs.attention")}
                </span>
              ) : null}
              {/* ToolRow 把这部分渲染在 CollapsibleTrigger（原生 button）内部：
                  不能再嵌 <button>，沿用 primaryAsLink 的 span + stopPropagation，
                  并把回车/空格当点击，避免键盘用户没有入口 */}
              <span
                role="button"
                tabIndex={0}
                className="text-primary decoration-1 cursor-pointer rounded-sm text-xs font-medium underline-offset-2 transition-colors hover:underline focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none"
                onClick={(event) => {
                  event.stopPropagation();
                  event.preventDefault();
                  requestOpenSession(sessionId);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.stopPropagation();
                  event.preventDefault();
                  requestOpenSession(sessionId);
                }}
              >
                {t("common.action.open")}
              </span>
            </div>
          ) : undefined
        }
      />
    );
  };

/** use_skill：「调用技能 · 名称」行，形态对齐终端——收起态只有名称
 *  （名称后不挂预览文本），整行可点展开看完整回执（Collapsible 输出框，
 *  work 模式与终端一样收敛展开态）；长名悬浮看全；
 *  失败（sidecar 以「错误：」文本返回）行尾红点、展开看错误 */
const SkillToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const name = strArg(args, "name") ?? "";
  const output = resultText(result);
  const failed = isError === true || output.startsWith("错误：");
  return (
    <ToolRow
      label="调用技能"
      icon={<BookOpenIcon className="size-4 shrink-0" />}
      primary={<div className="font-black text-blue-400">
      {name}
      </div>}
      primaryTitle={name}
      mono
      running={status?.type === "running"}
      failed={failed}
      output={output}
      // 技能加载是瞬时动作：行尾挂 0ms/几 ms 耗时没有信息量（同 Task 族）
      showMeta={false}
    />
  );
};

/** "1024x1024"/"1024×1792" → 宽高；"auto"/缺省 → null */
const parseImageSize = (size: string | null): { w: number; h: number } | null => {
  const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec((size ?? "").trim());
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
};

/** 预估出图秒数（占位卡 "Estimated ~Xs" 文案）：1792 级及以上更慢；网关排队时
 *  只是估计，取偏保守的档位即可，超时兜底在服务端（GENERATE_TIMEOUT_MS） */
const imageGenEstimateSeconds = (size: string | null): number => {
  const px = parseImageSize(size);
  if (px && px.w * px.h >= 1_500_000) return 60;
  return 45;
};

/** 工具跑完后等多久再决定要不要显示结果首行：图通常与结果同一批到达，
 *  这个口子足够把它们合到一起，不至于先露出文字再抽走。 */
const IMAGE_LINE_SETTLE_MS = 800;

/**
 * generate_image：生图网关普遍要几十秒，通用行的空转圈等待不好看——运行中
 * 用 ImageGeneration 的 202 占位卡：左对齐定宽瓦片（fluid + 显式宽度，compact
 * 变体是页面展示用的居中样式，消息流里不用），头部「图标 + 生成图片」一行，
 * 瓦片右上角 "Estimated ~Xs" 徽章；状态行与标题重复，showStatus 关掉；
 * animated=false 入场一步到位（消息流里要干脆利落，页面展示才用渐变）。
 * 成图由 data-image part 紧跟卡片之后上屏（投影链路见 docs/image-part-design.md），
 * 结果到达后本行收敛为紧凑结果行。婉拒/失败结果（无图纯文本）同走行，展开看原文。
 */
const GenerateImageToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
  toolCallId,
}) => {
  const size = strArg(args, "size");
  const running = status?.type === "running";
  // 同一轮里是否已经投影出图（image part 自带产图调用的 toolCallId）：
  // 有图就说明成图已上屏，结果首行「已生成图片 <模型>（尺寸，体积）」是给
  // 模型看的元信息，不必再渲染一遍。靠 toolCallId 配对，不猜文案。
  // 必须无条件调用（在 running 分支之前），否则 hook 顺序会变。
  // 取 parts 原数组再 useMemo 过滤：selector 返回新数组每次渲染都不等，会
  // 触发 store 订阅反复重算。
  const messageParts = useAuiState((s) => s.message.parts);
  const imageParts = useMemo<PiImagePartData[]>(() => {
    const out: PiImagePartData[] = [];
    for (const p of messageParts) {
      if (p.type !== "data") continue;
      // 只认 data-image：同一条消息里还有别的 data part，别把形状不匹配的
      // 数据喂给图片卡片
      if ((p as { name?: string }).name !== "image") continue;
      const d = p.data as PiImagePartData | undefined;
      if (
        d &&
        (d as { toolCallId?: string | null }).toolCallId === toolCallId
      )
        out.push(d);
    }
    return out;
  }, [messageParts, toolCallId]);
  const hasImagePart = imageParts.length > 0;
  // 消掉「文字先出现、图后到又把它抽走」的闪烁：工具刚跑完的那一下先不
  // 下结论，等一个很短的口子（图通常与结果同一批到，根本不会露出文字）。
  // 只在「真的跑过（running → 完成）」时启用；历史回放 parts 已全量，
  // 立即可判，不延迟。
  const [settled, setSettled] = useState(true);
  const wasRunning = useRef(false);
  // 用 layout 阶段：useEffect 在绘制之后才跑，那一帧依旧会露出文字。
  useLayoutEffect(() => {
    if (running) {
      wasRunning.current = true;
      return;
    }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    setSettled(false);
    const timer = setTimeout(() => setSettled(true), IMAGE_LINE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [running]);
  if (running) {
    return (
      <ImageGeneration
        status="generating"
        title="生成图片"
        titleIcon={<SparklesIcon className="size-4 shrink-0" />}
        showStatus={false}
        animated={false}
        resolution={`Estimated ~${imageGenEstimateSeconds(size)}s`}
        // 占位统一 4:3 + 统一宽度：不再按请求的 size 取比例（竖图还会收窄到
        // w-40），否则并发生成不同尺寸时，一排占位卡高矮参差不齐。
        // 真图落地后按自己的尺寸渲染，这一次跳变换来占位期的整齐。
        aspectRatio="4 / 3"
        size="fluid"
        tileClassName="border"
        className="my-1.5 w-64"
      />
    );
  }
  const output = resultText(result);
  const failed = toolFailed(isError, output);
  // 部分失败（网关只回了一部分图）也带成功首行，若不一并显示，用户会以为
  // 全成。这里宁可多显示一行，也不能把失败信息藏掉。
  const partialFailure = /失败|仅回/u.test(output);
  // 成图已上屏的普通结果行只留标签；失败/婉拒仍显示首行，否则看不到原因。
  // settled 未落定前也先不显示（消除「文字闪一下」），见上面的计时器。
  const hideResultLine =
    !failed && !partialFailure && (hasImagePart || !settled);
  const showErrorText = failed || partialFailure;
  // 成图收在本行的展开区里：点「生成图片」行即可看图，与过程折叠同进同出；
  // 失败/部分失败仍把原因文本附在图片下方，原因必须看得到。
  // （answer 面正文下方的生图大图已撤——用户要的是「图挂在生图工具下」。）
  const expandedContent = hasImagePart ? (
    <div className="my-1.5 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-start gap-2">
        {imageParts.map((data, index) => (
          <ImagePartCard key={`${data.toolCallId ?? "img"}-${index}`} data={data} />
        ))}
      </div>
      {showErrorText && output ? (
        <pre className="bg-background border max-h-40 overflow-auto [scrollbar-gutter:stable] rounded-md px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-destructive">
          {output}
        </pre>
      ) : null}
    </div>
  ) : undefined;
  return (
    <ToolRow
      label="生成图片"
      icon={<SparklesIcon className="size-4 shrink-0" />}
      primary={hideResultLine ? undefined : output.split("\n")[0] || undefined}
      failed={failed}
      output={hasImagePart ? undefined : output}
      expandedContent={expandedContent}
      // 工作/问答档默认不展开工具行；生图的结果全在展开区，必须放行
      alwaysExpandable={hasImagePart}
    />
  );
};

/** see_image：视觉辅助工具——纯文本模型按 imageId 调视觉模型看图，结果是一段
 *  文本回答（`[vision model answer | …]` 包裹），行内展开看全文；问题作为
 *  primary，imageId 退居次文本。 */
const SeeImageToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const question = strArg(args, "question");
  const imageId = strArg(args, "imageId");
  return (
    <ToolRow
      label="查看图片"
      icon={<EyeIcon className="size-4 shrink-0" />}
      primary={question || imageId || "最近的图片"}
      secondary={question && imageId ? imageId : undefined}
      running={status?.type === "running"}
      failed={isError === true}
      output={resultText(result)}
    />
  );
};

/** screenshot：截取真实屏幕（结果同时带 image part），行本身只回执尺寸/体积 */
const ScreenshotToolUI: ToolCallMessagePartComponent = ({
  result,
  status,
  isError,
}) => {
  const output = resultText(result);
  return (
    <ToolRow
      label="屏幕截图"
      icon={<CameraIcon className="size-4 shrink-0" />}
      running={status?.type === "running"}
      failed={toolFailed(isError, output)}
      output={output}
    />
  );
};

/** echo_image：图片投影链路的验收工具（临时注册），回显一张图片 */
const EchoImageToolUI: ToolCallMessagePartComponent = ({
  result,
  status,
  isError,
}) => (
  <ToolRow
    label="图片回显"
    icon={<ImageIcon className="size-4 shrink-0" />}
    running={status?.type === "running"}
    failed={isError === true}
    output={resultText(result)}
  />
);

/** 其余内置小工具（打开文件/插件面板、设计主题、工作模式建议、目标收尾、
 *  后台任务、外部目录检索）：形态统一为「标签 + 主参数 + 可展开回执」 */
const OpenFileToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const path = strArg(args, "path");
  return (
    <ToolRow
      label="打开文件"
      icon={<FileTextIcon className="size-4 shrink-0" />}
      primary={path || undefined}
      mono
      running={status?.type === "running"}
      failed={isError === true}
      output={resultText(result)}
    />
  );
};

const OpenPluginPanelToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const plugin = strArg(args, "plugin");
  const panel = strArg(args, "panel");
  return (
    <ToolRow
      label="打开插件面板"
      icon={<PuzzleIcon className="size-4 shrink-0" />}
      primary={plugin ? [plugin, panel].filter(Boolean).join(" / ") : undefined}
      secondary={strArg(args, "path") || undefined}
      running={status?.type === "running"}
      failed={isError === true}
      output={resultText(result)}
    />
  );
};

const UseDesignThemeToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => (
  <ToolRow
    label="加载设计主题"
    icon={<PaletteIcon className="size-4 shrink-0" />}
    primary={strArg(args, "name") || "当前主题"}
    running={status?.type === "running"}
    failed={isError === true}
    output={resultText(result)}
  />
);

const AskNeedsWorkToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => (
  <ToolRow
    label="建议切工作模式"
    icon={<SparklesIcon className="size-4 shrink-0" />}
    primary={strArg(args, "reason") || undefined}
    running={status?.type === "running"}
    failed={isError === true}
    output={resultText(result)}
  />
);

const goalToolUI =
  (label: string, key: "summary" | "reason"): ToolCallMessagePartComponent =>
  ({ args, result, status, isError }) => (
    <ToolRow
      label={label}
      icon={<TargetIcon className="size-4 shrink-0" />}
      primary={strArg(args, key) || undefined}
      running={status?.type === "running"}
      failed={isError === true}
      output={resultText(result)}
    />
  );

/** goal_propose_criteria：目标模式的协商出口，提出验收标准清单（确认卡片在
 *  目标条上），消息里留痕——行上给条数，展开看清单/拒绝理由 */
const GoalProposeToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const criteria = (args as { criteria?: unknown } | undefined)?.criteria;
  const count = Array.isArray(criteria) ? criteria.length : 0;
  return (
    <ToolRow
      label="提出验收标准"
      icon={<ClipboardCheckIcon className="size-4 shrink-0" />}
      primary={count ? `${count} 条标准` : undefined}
      running={status?.type === "running"}
      failed={isError === true}
      output={resultText(result)}
    />
  );
};

const bgTaskToolUI =
  (label: string): ToolCallMessagePartComponent =>
  ({ args, result, status, isError }) => {
    const output = resultText(result);
    return (
      <ToolRow
        label={label}
        icon={<SquareTerminalIcon className="size-4 shrink-0" />}
        primary={(strArg(args, "taskId") ?? strArg(args, "id")) || undefined}
        mono
        running={status?.type === "running"}
        failed={toolFailed(isError, output)}
        output={output}
      />
    );
  };

/** scheduler_*：对话里让 agent 创建/管理自动化任务；参数里 name/taskId 取主文本 */
const schedulerToolUI =
  (label: string): ToolCallMessagePartComponent =>
  ({ args, result, status, isError }) => {
    const output = resultText(result);
    return (
      <ToolRow
        label={label}
        icon={<CalendarClockIcon className="size-4 shrink-0" />}
        primary={(strArg(args, "name") ?? strArg(args, "taskId")) || undefined}
        mono
        running={status?.type === "running"}
        failed={toolFailed(isError, output)}
        output={output}
      />
    );
  };

const SearchExternalFilesToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => (
  <ToolRow
    label="外部目录检索"
    icon={<SearchIcon className="size-4 shrink-0" />}
    primary={strArg(args, "pattern") || undefined}
    mono
    running={status?.type === "running"}
    failed={isError === true}
    output={resultText(result)}
  />
);

/** 消息里的工具分组类别：组内浏览器行由组头表达“浏览器”，行标签不再重复 */
const ToolGroupCategoryContext = createContext<ToolCategory | undefined>(undefined);
export const ToolGroupCategoryProvider = ToolGroupCategoryContext.Provider;
export const useToolGroupCategory = () => useContext(ToolGroupCategoryContext);

const BrowserToolUI: ToolCallMessagePartComponent = ({
  toolName,
  args,
  result,
  status,
  isError,
}) => {
  const groupCategory = useToolGroupCategory();
  const action = browserToolLabel(toolName);
  const { primary, secondary } = browserToolSummary(toolName, args);
  const output = resultText(result);
  return (
    <ToolRow
      label={groupCategory === "browser" ? action : `浏览器 · ${action}`}
      icon={<GlobeIcon className="size-4 shrink-0" />}
      primary={primary}
      secondary={secondary}
      mono
      running={status?.type === "running"}
      failed={toolFailed(isError, output)}
      output={output}
    />
  );
};

/** mcp 网关工具的动作 → 行标签。MCP 调用统一经过 `mcp` 工具，历史消息里只
 *  留着 args/result，不依赖当前 MCP 清单——服务器被删除后仍按当初的
 *  server__tool 渲染，不会因为配置消失而变成裸 JSON。 */
const MCP_ACTION_LABEL: Record<string, string> = {
  call: "MCP 调用",
  search: "MCP 搜索",
  describe: "MCP 工具",
  status: "MCP 状态",
};

/** 历史 toolResult 可能只有 argsText（流式/旧投影）；能解析就还原因子，解析
 *  失败按空对象走，primary 再退到 argsText 截断——绝不让渲染依赖当前配置。 */
function mcpArgsRecord(
  args: unknown,
  argsText: string | undefined,
): Record<string, unknown> {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  if (argsText) {
    try {
      const parsed = JSON.parse(argsText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* 半截 JSON：保持空对象 */
    }
  }
  return {};
}

/** 直连 MCP 工具入参的轻量摘要（常见首参优先，其余退回 argsText 截断） */
function mcpDirectArgSummary(
  record: Record<string, unknown>,
  argsText: string | undefined,
): string {
  for (const key of [
    "query",
    "sql",
    "command",
    "path",
    "file_path",
    "filePath",
    "pattern",
    "name",
    "id",
  ]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return argsText ? argsText.slice(0, 120) : "";
}

const McpToolUI: ToolCallMessagePartComponent = ({
  toolCallId,
  args,
  argsText,
  result,
  status,
  isError,
  artifact,
}) => {
  const record = mcpArgsRecord(args, argsText);
  const action = typeof record.action === "string" ? record.action : "";
  const tool = typeof record.tool === "string" ? record.tool : "";
  const query = typeof record.query === "string" ? record.query : "";
  const input = typeof record.args === "string" ? record.args : "";
  const structured = (artifact as { structuredContent?: unknown } | undefined)
    ?.structuredContent;
  let output = resultText(result);
  if (!output && structured !== undefined && structured !== null) {
    try {
      output = JSON.stringify(structured, null, 2);
    } catch {
      output = String(structured);
    }
  }
  const primary =
    action === "status"
      ? ""
      : tool || query || (argsText ? argsText.slice(0, 120) : "");
  const [appOpen, setAppOpen] = useState(false);
  const app = (artifact as { mcpApp?: McpAppLaunch } | undefined)?.mcpApp;
  /** 优先右侧面板；面板线程未登记（极端时序）才回退居中弹窗 */
  const openApp = () => {
    if (!app) return;
    if (!openMcpAppPanel(app, toolCallId)) setAppOpen(true);
  };
  return (
    <>
      <ToolRow
        label={MCP_ACTION_LABEL[action] ?? "MCP 调用"}
        icon={<PlugIcon className="size-4 shrink-0" />}
        badge={<SandboxBadge artifact={artifact} result={result} isError={isError} />}
        primary={primary}
        secondary={action === "call" && input ? input : undefined}
        mono
        running={status?.type === "running"}
        failed={toolFailed(isError, output)}
        output={output}
        {...(app ? { onOpenPanel: openApp } : {})}
      />
      {app && (
        <button
          type="button"
          onClick={openApp}
          className="text-muted-foreground hover:text-foreground hover:bg-muted mt-1 ml-6 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors"
        >
          <PlugIcon className="size-3.5" />
          {t("chat.mcpApp.open")}
        </button>
      )}
      {app && (
        <McpAppDialog app={app} open={appOpen} onOpenChange={setAppOpen} />
      )}
    </>
  );
};

/** 直连 MCP 工具（expose: direct，模型侧名 mcp__<server>__<tool>）：按 MCP
 *  调用行渲染（Plug 图标 + server · tool），不落到 ToolFallback 把模型侧原名
 *  （mcp__ 前缀）当普通工具名暴露给用户。 */
const DirectMcpToolUI: ToolCallMessagePartComponent = ({
  toolName,
  toolCallId,
  args,
  argsText,
  result,
  status,
  isError,
  artifact,
}) => {
  const parsed = splitMcpDirectToolName(toolName);
  const record = mcpArgsRecord(args, argsText);
  const summary = mcpDirectArgSummary(record, argsText);
  const structured = (artifact as { structuredContent?: unknown } | undefined)
    ?.structuredContent;
  let output = resultText(result);
  if (!output && structured !== undefined && structured !== null) {
    try {
      output = JSON.stringify(structured, null, 2);
    } catch {
      output = String(structured);
    }
  }
  const primary = parsed ? `${parsed.server} · ${parsed.tool}` : toolName;
  const [appOpen, setAppOpen] = useState(false);
  const app = (artifact as { mcpApp?: McpAppLaunch } | undefined)?.mcpApp;
  const openApp = () => {
    if (!app) return;
    if (!openMcpAppPanel(app, toolCallId)) setAppOpen(true);
  };
  return (
    <>
      <ToolRow
        label={MCP_ACTION_LABEL.call ?? "MCP 调用"}
        icon={<PlugIcon className="size-4 shrink-0" />}
        badge={<SandboxBadge artifact={artifact} result={result} isError={isError} />}
        primary={primary}
        secondary={summary || undefined}
        mono
        running={status?.type === "running"}
        failed={toolFailed(isError, output)}
        output={output}
        {...(app ? { onOpenPanel: openApp } : {})}
      />
      {app && (
        <button
          type="button"
          onClick={openApp}
          className="text-muted-foreground hover:text-foreground hover:bg-muted mt-1 ml-6 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors"
        >
          <PlugIcon className="size-3.5" />
          {t("chat.mcpApp.open")}
        </button>
      )}
      {app && (
        <McpAppDialog app={app} open={appOpen} onOpenChange={setAppOpen} />
      )}
    </>
  );
};

/**
 * PTC（run_code）活卡片：收起态 = 一行标题（模型给的 description）+ elapsed
 * 心跳 + 状态徽标；展开态 = 脚本高亮预览 / 失败子调用 / 输出头尾。设计对齐
 * MiniMax 的信息层级与 Kova Task 卡的实时性；实现细节在 run-code-card.tsx。
 *
 * Beta 阶段不接右侧面板（compact 档下无开面板入口）——有意为之：活动页的内容模型
 * 是「命令→输出」，塞不下「脚本→N 子调用→返回值」；等写类工具放开时子调用会带
 * write/edit，届时按文件聚合进「审查」标签才是结构性接入。若要提前接，复用活动页：
 * panel-activity.ts 加 run_code 分支（读 artifact.ptc）→ tool-panel.ts 的
 * toolPanelTarget/hasToolPanel 加名 → 这里传 onOpenPanel（参照 edit/write）。
 */
const RunCodeToolUI: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
  artifact,
}) => {
  const code = strArg(args, "code") ?? "";
  // 模型没给 description 时不重复渲染「运行代码」（label 已经占了这一行）
  const description = (strArg(args, "description") ?? "").trim();
  const ptc = (artifact as { ptc?: PtcDetailsView } | undefined)?.ptc;
  const calls = ptc?.calls ?? [];
  const rawOutput = stripRunCodeHeader(resultText(result));
  const { sections, references } = parseRunCodeOutput(rawOutput);
  const running = status?.type === "running";
  const failed = isError === true;
  // 运行中每秒一拍；wallTimeMs 是最近一次 onUpdate 的累计值，跳动即前进
  const elapsed = useRunCodeElapsed(running, ptc?.wallTimeMs);
  return (
    <ToolRow
      label="运行代码"
      icon={<Code2Icon className="size-4 shrink-0" />}
      primary={description || undefined}
      secondary={
        running
          ? (elapsed ?? "运行中")
          : calls.length > 0
            ? `${calls.length} 次子调用`
            : undefined
      }
      badge={<RunCodeStatusPips calls={calls} />}
      running={running}
      failed={failed}
      expandedContent={
        <RunCodeExpanded
          code={code}
          calls={calls}
          sections={sections}
          references={references}
          failed={failed}
        />
      }
    />
  );
};

/** 专属扁平行渲染的工具名 → 组件；其余交给 resolveToolUI（browser_* 前缀兜底，最后才落 ToolFallback） */
export const AGENT_TOOL_UI: Record<string, ToolCallMessagePartComponent> = {
  bash: BashToolUI,
  run_code: RunCodeToolUI,
  team: TeamToolCard,
  Task: TaskToolUI,
  TaskWait: subagentOpToolUI("等待子智能体", delegationTargets),
  TaskList: subagentOpToolUI("子智能体列表"),
  TaskStop: subagentOpToolUI("停止子智能体", delegationTargets),
  SendMessage: subagentOpToolUI(
    "子智能体消息",
    (args) => strArg(args, "delegationId") || undefined,
  ),
  subagents_list: mgmtToolUI("子智能体列表", <BotIcon className="size-4 shrink-0" />, ["name"]),
  subagents_save: mgmtToolUI("保存子智能体", <BotIcon className="size-4 shrink-0" />, ["name"]),
  subagents_delete: mgmtToolUI("删除子智能体", <BotIcon className="size-4 shrink-0" />, ["name"]),
  use_skill: SkillToolUI,
  skills_list: mgmtToolUI("技能列表", <BookOpenIcon className="size-4 shrink-0" />, ["name"]),
  skills_save: mgmtToolUI("保存技能", <BookOpenIcon className="size-4 shrink-0" />, ["name"]),
  skills_delete: mgmtToolUI("删除技能", <BookOpenIcon className="size-4 shrink-0" />, ["name"]),
  mcp: McpToolUI,
  generate_image: GenerateImageToolUI,
  see_image: SeeImageToolUI,
  screenshot: ScreenshotToolUI,
  echo_image: EchoImageToolUI,
  read: ReadToolUI,
  edit: fileToolUI("edit", "write"),
  write: fileToolUI("write", "write"),
  WebSearch: WebSearchToolUI,
  WebFetch: WebFetchToolUI,
  glob: searchToolUI("文件检索", <SearchIcon className="size-4 shrink-0" />),
  grep: searchToolUI("内容检索", <SearchIcon className="size-4 shrink-0" />),
  search_external_files: SearchExternalFilesToolUI,
  memory_write: MemoryWriteToolUI,
  memory_read: MemoryReadToolUI,
  memory_search: MemorySearchToolUI,
  kb_search: KbSearchToolUI,
  kb_read: KbReadToolUI,
  kb_write: KbWriteToolUI,
  open_file: OpenFileToolUI,
  open_plugin_panel: OpenPluginPanelToolUI,
  use_design_theme: UseDesignThemeToolUI,
  ask_needs_work: AskNeedsWorkToolUI,
  goal_propose_criteria: GoalProposeToolUI,
  goal_complete: goalToolUI("完成目标", "summary"),
  goal_blocked: goalToolUI("目标受阻", "reason"),
  task_output: bgTaskToolUI("后台任务输出"),
  taskOutput: bgTaskToolUI("后台任务输出"),
  task_stop: bgTaskToolUI("停止后台任务"),
  scheduler_create: schedulerToolUI("创建自动化任务"),
  scheduler_list: schedulerToolUI("自动化任务列表"),
  scheduler_get: schedulerToolUI("查看自动化任务"),
  scheduler_update: schedulerToolUI("更新自动化任务"),
  scheduler_delete: schedulerToolUI("删除自动化任务"),
  scheduler_run_now: schedulerToolUI("立即运行自动化任务"),
  plugins_list: mgmtToolUI("插件列表", <PuzzleIcon className="size-4 shrink-0" />, ["name", "id"]),
  plugins_install: mgmtToolUI("安装插件", <PuzzleIcon className="size-4 shrink-0" />, ["name", "id", "path"]),
  plugins_scaffold: mgmtToolUI("创建插件", <PuzzleIcon className="size-4 shrink-0" />, ["name", "id"]),
  design_themes_list: mgmtToolUI("设计主题列表", <PaletteIcon className="size-4 shrink-0" />, ["name", "id"]),
  design_theme_save: mgmtToolUI("保存设计主题", <PaletteIcon className="size-4 shrink-0" />, ["name", "id"]),
  design_theme_delete: mgmtToolUI("删除设计主题", <PaletteIcon className="size-4 shrink-0" />, ["name", "id"]),
  theme_get: mgmtToolUI("读取外观主题", <PaletteIcon className="size-4 shrink-0" />, []),
  theme_create: mgmtToolUI("创建外观主题", <PaletteIcon className="size-4 shrink-0" />, ["name"]),
  theme_update: mgmtToolUI("修改外观主题", <PaletteIcon className="size-4 shrink-0" />, ["name"]),
  theme_apply: mgmtToolUI("应用外观主题", <PaletteIcon className="size-4 shrink-0" />, ["name"]),
  theme_delete: mgmtToolUI("删除外观主题", <PaletteIcon className="size-4 shrink-0" />, ["name"]),
  session_list: sessionToolUI("session_list", "会话列表", <MessagesSquareIcon className="size-4 shrink-0" />),
  session_read: sessionToolUI("session_read", "读取会话", <BookOpenIcon className="size-4 shrink-0" />),
  session_create: sessionToolUI("session_create", "新建会话", <SessionCreateIcon className="size-4 shrink-0" />),
  session_send: sessionToolUI("session_send", "发送到会话", <SendIcon className="size-4 shrink-0" />),
  session_wait: sessionToolUI("session_wait", "等待会话", <SessionWaitIcon className="size-4 shrink-0" />),
  session_interrupt: sessionToolUI("session_interrupt", "中断会话", <SquareIcon className="size-4 shrink-0" />),
  session_fork: sessionToolUI("session_fork", "分叉会话", <GitBranchIcon className="size-4 shrink-0" />),
  session_rename: sessionToolUI("session_rename", "重命名会话", <PencilLineIcon className="size-4 shrink-0" />),
  session_archive: sessionToolUI("session_archive", "归档会话", <ArchiveIcon className="size-4 shrink-0" />),
  plan_enter: modeSwitchToolUI("进入计划模式", <ClipboardListIcon className="size-4 shrink-0" />),
  plan_write: submitToolUI(
    "plan_write",
    "写计划",
    <ClipboardCheckIcon className="size-4 shrink-0" />,
    "计划",
  ),
  plan_exit: modeSwitchToolUI("申请批准计划", <LogOutIcon className="size-4 shrink-0" />, true),
  // 历史转录兼容：旧模式工具（已退役，点击仍可在面板里看当时的提案快照）
  SubmitPlan: submitToolUI("SubmitPlan", "计划", <ClipboardListIcon className="size-4 shrink-0" />),
  SubmitGoal: submitToolUI("SubmitGoal", "目标", <TargetIcon className="size-4 shrink-0" />),
};

/** 工具名 → 渲染组件：专属 UI 优先；直连 MCP（mcp__server__tool）与 browser_*
 *  按前缀兜底（新增动作/新 MCP 服务器无需逐个登记） */
export function resolveToolUI(
  toolName: string,
): ToolCallMessagePartComponent | undefined {
  return (
    AGENT_TOOL_UI[toolName] ??
    (splitMcpDirectToolName(toolName)
      ? DirectMcpToolUI
      : toolCategory(toolName) === "browser"
        ? BrowserToolUI
        : undefined)
  );
}
