"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { BrainIcon, ChevronDownIcon } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { isResizing, onResizeSettled } from "@/lib/ui/resize-session";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import { FOLD_ANIMATION_MS, FOLD_EASE } from "@/lib/motion/fold";
import { SummaryRollText } from "./summary-roll-text";
import { OdometerText } from "@/components/ui/odometer-number";
import { useTurnFoldMemory } from "@/lib/panels/fold-expansion-memory";
import { useGroupArrivalAnimation } from "./group-arrival";


const ReasoningPreviewContext = createContext(false);

/** 思考耗时上下文：ReasoningRoot 计算供 Trigger 渲染（undefined = 算不出）。 */
const ReasoningDurationContext = createContext<number | undefined>(undefined);

/**
 * 思考计时的跨挂载台账：主聊天在轮结束时会切换渲染面（live full → 分面），
 * ReasoningRoot 会重挂，组件内的 ref/state 留不下来，结束后的
 * 「思考 · 持续 N 秒」就丢了。按 `timingKey`（消息 id + 组内首个 part 下标）
 * 存在模块级 Map 里，重挂时直接读回；上限做 LRU 兜底，避免长会话无限增长。
 */
type ReasoningTiming = { startedAt: number; completedAt?: number };
const MAX_REASONING_TIMINGS = 200;
const reasoningTimings = new Map<string, ReasoningTiming>();

function reasoningTimingFor(key: string): ReasoningTiming {
  const existing = reasoningTimings.get(key);
  if (existing) {
    // LRU 触达：Map 的插入顺序即淘汰顺序
    reasoningTimings.delete(key);
    reasoningTimings.set(key, existing);
    return existing;
  }
  const entry: ReasoningTiming = { startedAt: Date.now() };
  reasoningTimings.set(key, entry);
  while (reasoningTimings.size > MAX_REASONING_TIMINGS) {
    const oldest = reasoningTimings.keys().next().value;
    if (oldest === undefined) break;
    reasoningTimings.delete(oldest);
  }
  return entry;
}

function reasoningDurationSeconds(
  timing: ReasoningTiming,
): number | undefined {
  if (timing.completedAt === undefined) return undefined;
  return Math.max(
    1,
    Math.ceil((timing.completedAt - timing.startedAt) / 1000),
  );
}

const reasoningVariants = cva("aui-reasoning-root w-full", {
  variants: {
    variant: {
      outline: "rounded-lg border px-3 py-2",
      ghost: "",
      muted: "bg-muted/50 rounded-lg px-3 py-2",
    },
  },
  defaultVariants: {
    variant: "outline",
  },
});

export type ReasoningRootProps = Omit<
  React.ComponentProps<typeof Collapsible>,
  "open" | "onOpenChange"
> &
  VariantProps<typeof reasoningVariants> & {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    defaultOpen?: boolean;
    /**
     * Whether the reasoning is currently streaming. While `true` the
     * disclosure is held open with a bottom-pinned live preview; when
     * streaming ends it returns to `defaultOpen` — 收尾优先于流式期间的手动
     * 开合（在「思考结束就收起」这条约定上，手动状态只在收尾之后才算数），
     * 之后的手动开合才长期接管。The live preview keeps following the newest
     * tokens while the disclosure is open during streaming, even after a manual
     * toggle, and pauses while the reader is scrolled up.
     */
    streaming?: boolean;
    /**
     * 独立的计时信号：只决定「思考耗时」何时结算，不参与展开/预览策略。
     * 主聊天为了保持收起不传 `streaming`，但要传它拿到结束后的
     * 「思考 · 持续 N 秒」；缺省跟随 `streaming`（子智能体面板）。
     */
    timingActive?: boolean;
    /**
     * 跨挂载的计时身份（主聊天：消息 id + 组内首个 part 下标）。轮结束时
     * 渲染面会切换、ReasoningRoot 重挂，组件内 ref 会丢；传 key 则从模块级
     * 台账读回已结算的耗时。不传则退回组件内 ref（子智能体面板整块保持挂载）。
     */
    timingKey?: string;
    /** Called right before the disclosure animates, on toggle and on streaming transitions. */
    onAnimationStart?: () => void;
  };

function ReasoningRoot({
  className,
  variant,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  defaultOpen = false,
  streaming,
  timingActive: timingActiveProp,
  timingKey,
  onAnimationStart,
  children,
  ...props
}: ReasoningRootProps) {
  const initialOpenRef = useRef(defaultOpen);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  // 轮次折叠内的展开记忆：外层收起卸载后再次展开时恢复原展开态（跨重挂载生效）
  const foldMemory = useTurnFoldMemory();
  const memoryKey = timingKey ? `reasoning:${timingKey}` : "";
  // 折叠根（面板高度在此动画）：滚动由 fold-scroll-coordinator 按折叠动画统一处理
  const collapsibleRef = useRef<HTMLDivElement>(null);
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  // 组内新步骤入场动画（展开重挂载的整组行不播，见 group-arrival.ts）
  const arrive = useGroupArrivalAnimation();

  const isControlled = controlledOpen !== undefined;
  const remembered =
    foldMemory && memoryKey && streaming !== true
      ? foldMemory.read(memoryKey)
      : undefined;
  const isOpen = isControlled
    ? controlledOpen
    : streaming
      ? true
      : (userOpen ?? remembered ?? initialOpenRef.current);
  const isPreview = streaming === true && isOpen;
  // 计时跟 timingActive 而不是 streaming：主聊天不传 streaming（保持收起），
  // 但传 timingActive 才能拿到结束后的「思考 · 持续 N 秒」。
  const timingActive = timingActiveProp ?? streaming;

  // 思考耗时（对齐成熟聊天端的 ReasoningRoot 口径）：
  //  - 开始：timingActive 首次为 true 时开表（思考组的 part 还没有结束时间戳，
  //    UI 层计时是唯一来源）；
  //  - 结束：按同一个开始时间补算最终值。运行中不在标签里显示逐秒数字（见
  //    ReasoningTrigger 的文案分层），所以这里不做每秒 tick。
  //  - 主聊天会在轮结束切换渲染面、本组件重挂：timingKey 存在模块级台账里，
  //    重挂后从台账读回结算值；没有 key 的子智能体退回组件内 ref。
  const [durationSeconds, setDurationSeconds] = useState<number | undefined>(
    () => {
      if (!timingKey) return undefined;
      const entry = reasoningTimings.get(timingKey);
      return entry ? reasoningDurationSeconds(entry) : undefined;
    },
  );
  const startedAtRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (timingActive) {
      if (!timingKey) {
        if (startedAtRef.current === null) {
          startedAtRef.current = Date.now();
        }
        return;
      }
      const entry = reasoningTimingFor(timingKey);
      if (entry.completedAt !== undefined) {
        // 同一个 key 再次进入流式（重跑 / 重挂）：重新开表
        entry.startedAt = Date.now();
        entry.completedAt = undefined;
      }
      return;
    }
    if (!timingKey) {
      if (startedAtRef.current !== null) {
        setDurationSeconds(
          Math.max(1, Math.ceil((Date.now() - startedAtRef.current) / 1000)),
        );
        startedAtRef.current = null;
      }
      return;
    }
    const entry = reasoningTimings.get(timingKey);
    if (!entry) return;
    if (entry.completedAt === undefined) {
      // 重挂时旧实例没来得及结算：用当下补算（误差只有切面的间隙）
      entry.completedAt = Date.now();
    }
    setDurationSeconds(reasoningDurationSeconds(entry));
  }, [timingActive, timingKey]);

  const prevStreamingRef = useRef(streaming);
  useLayoutEffect(() => {
    if (prevStreamingRef.current === streaming) return;
    prevStreamingRef.current = streaming;
    // 流式收尾：清掉流式期间的手动开合，回落到静止态（defaultOpen）——用户
    // 中途点开看一眼细节，不该让这块永远留在展开态「思考结束就收起」是约定，
    // 收尾之后的手动开合才是最终状态（此前的实现让手动状态永久接管，实测
    // 反馈「思考完了没折起来」就是停在这里）。
    if (!isControlled && streaming === false && userOpen !== null) {
      setUserOpen(null);
    }
    // A streaming transition only animates the panel when the resting state
    // is collapsed; with `defaultOpen` the disclosure stays open across it.
    if (!isControlled && !initialOpenRef.current) {
      // 自动收尾也占住节流窗口：用户在动画期间点开合不该再叠一段
      allowToggle.mark();
      onAnimationStart?.();
    }
  }, [streaming, isControlled, userOpen, onAnimationStart, allowToggle]);

  const handleOpenChange = useCallback(
    (open: boolean) => {
      // 高度动画期间吞掉后续开合：两套 scroll 补偿叠加会上下抖
      if (!allowToggle()) return;
      // 手动开合会通过 useFoldToggleGuard 记下用户意图，折叠滚动协调器据此
      // 把本轮滚动权交还用户（滚回底部自动接管）
      onAnimationStart?.();
      if (!isControlled) {
        setUserOpen(open);
      }
      if (foldMemory && memoryKey) foldMemory.write(memoryKey, open);
      controlledOnOpenChange?.(open);
    },
    [allowToggle, onAnimationStart, isControlled, controlledOnOpenChange, foldMemory, memoryKey],
  );

  return (
    <Collapsible
      ref={collapsibleRef}
      data-slot="reasoning-root"
      data-variant={variant}
      data-arrive={arrive ? "true" : undefined}
      open={isOpen}
      onOpenChange={handleOpenChange}
      className={cn(
        "group/reasoning-root",
        reasoningVariants({ variant, className }),
      )}
      style={
        {
          "--animation-duration": `${FOLD_ANIMATION_MS}ms`,
        } as React.CSSProperties
      }
      {...props}
    >
      <ReasoningPreviewContext.Provider value={isPreview}>
        <ReasoningDurationContext.Provider value={durationSeconds}>
          {children}
        </ReasoningDurationContext.Provider>
      </ReasoningPreviewContext.Provider>
    </Collapsible>
  );
}

/**
 * 思考正文的上下渐隐改用遮罩：以前是在正文上盖一层 `--background` 实色渐变，
 * 实色底只在卡片自身不透明时成立。壁纸/窗口材质下卡片底是「壁纸 + 薄纱」，
 * 覆盖层会显出一块不透明的白条（流式预览时第一行几乎被糊掉）。遮罩让文字
 * 本身淡出，底下无论铺的是什么都会自然透出。
 */
const FADE_MASK_BOTH =
  "linear-gradient(to bottom, transparent 0, #000 2rem, #000 calc(100% - 2rem), transparent 100%)";
/** 全不透明遮罩：不在视觉上淡出任何东西，只为让裁剪表面在展开/收起之间常驻。
 *  mask 从「有」变「无」会销毁裁剪表面、让文字重新栅格化，分数缩放下表现为横向抽动。 */
const FADE_MASK_NONE = "linear-gradient(to bottom, #000 0, #000 100%)";

/**
 * 展开箭头：思考 / 已答提问 / 计划退出共用的唯一实现（三处曾各复制一份长类
 * 名串，改一处漏两处的风险）。收起态默认隐藏，悬浮所属块、键盘聚焦触发行
 * 或已展开时浮现；用 opacity 而不是条件渲染，箭头位置常驻、文字不横向抖动。
 *
 * 前提：必须渲染在 `ReasoningRoot`（`group/reasoning-root`）+ 触发行
 * （`group/trigger`）内部——悬浮显隐依赖这两个组名。若确要在别处复用，
 * 用 className 传 `opacity-100` 覆盖默认隐藏，别复制类名串。
 */
function ReasoningChevron({ className }: { className?: string }) {
  return (
    <ChevronDownIcon
      data-slot="reasoning-trigger-chevron"
      className={cn(
        "aui-reasoning-trigger-chevron mt-0.5 size-4 shrink-0",
        `transition-[transform,opacity] duration-(--animation-duration) ${FOLD_EASE} motion-reduce:transition-none`,
        "-rotate-90 opacity-0",
        "group-hover/reasoning-root:opacity-100 group-focus-visible/trigger:opacity-100",
        "group-data-open/trigger:opacity-100",
        "group-data-open/trigger:rotate-0",
        "group-data-panel-open/trigger:rotate-0",
        className,
      )}
    />
  );
}

/**
 * 流式折叠预览对齐成熟聊天端的 reasoning 实现：
 *  - 摘要取「最后一行非空文本」而不是整段压平——思考稿天然按行组织，最后一行
 *    就是正在写的句子，比“尾部 240 字”更可读；
 *  - 视口每次内容增长都把 scrollLeft 推到末尾，让旧内容向左移、新 token 始终可见；
 *  - 溢出部分纯裁剪（不用两侧 mask）：mask-image 在 Windows 高 DPI 下会让
 *    文字发虚、逐帧重绘时闪（shimmer 从 mask 改 background-clip 的同一教训），
 *    而且遮罩层还要求每次增长都测一次溢出。
 * 纯函数拆出来便于单测。
 */
/**
 * 折叠态流式预览的取行逻辑：去掉末尾空行后，返回**最后一行非空文本**。
 *
 * 这里刻意不做 `replace(/\r\n?/g) + split("\n")`：该函数在流式期间每个
 * chunk 都会被调用一次，整段思考的重扫 + 全量行数组会让长思考退化成
 * O(n²)。改为从尾部用原生 lastIndexOf 找行边界，典型情况只扫当前最后
 * 一行；只有文本尾部真有一串空行时才会多走几行。
 *
 * `key` 取该行在原文里的起始偏移，而不是行号：行号需要从头计数（正是
 * 要避免的全量扫描），而滚动预览只需要「同一行加字时不变、换行时变化」
 * 的稳定身份——行首偏移在行内追加时天然不变，换行后才会跳到新行。
 *
 * 单行超长时只保留最后 MAX_REASONING_SUMMARY_CHARS 个字符：预览是单行、
 * 每次更新都会贴到最右端，前面的内容永远不可见；截尾能把 DOM 文本与
 * trim/回传成本封住（模型偶尔会把整段思考写成一行）。
 */
export const MAX_REASONING_SUMMARY_CHARS = 400;

export function resolveReasoningStreamingSummary(
  streamingText: string,
): { key: string; text: string } | null {
  let end = streamingText.length;
  while (end > 0) {
    const lf = streamingText.lastIndexOf("\n", end - 1);
    const cr = streamingText.lastIndexOf("\r", end - 1);
    const lineStart = Math.max(lf, cr) + 1;
    // 只截最后一段窗口；窗口全是空白时退回整行 trim（行尾超长空白才走到）
    let line = streamingText
      .slice(Math.max(lineStart, end - MAX_REASONING_SUMMARY_CHARS), end)
      .trim();
    if (!line && lineStart < end - MAX_REASONING_SUMMARY_CHARS) {
      line = streamingText.slice(lineStart, end).trim();
    }
    if (line) {
      return {
        key: String(lineStart),
        text:
          line.length > MAX_REASONING_SUMMARY_CHARS
            ? line.slice(-MAX_REASONING_SUMMARY_CHARS)
            : line,
      };
    }
    end = lineStart > 0 ? lineStart - 1 : 0;
  }
  return null;
}

function ReasoningTrigger({
  active,
  duration,
  preview,
  previewKey,
  className,
  ...props
}: React.ComponentProps<typeof CollapsibleTrigger> & {
  active?: boolean;
  duration?: number;
  /** 流式期间、折叠态的思考正文尾巴（最后一行）；展开/收尾后不渲染。 */
  preview?: string;
  /** 预览行的稳定身份（行首偏移）：同一行加字不滚动，换行才滚动。 */
  previewKey?: string;
}) {
  const durationText = duration ? ` (${duration}s)` : "";
  const viewportRef = useRef<HTMLSpanElement>(null);
  // 思考耗时：显式 prop（历史快照）优先，否则取 Root 的本地计时。运行中不
  // 在标签里显示逐秒数字——每秒变化的文字会打断扫光节奏，也让人盯着读秒；
  // 结束后一次性出现「思考完成 · 持续 N 秒」（对齐成熟聊天端的文案分层）。
  const contextDuration = useContext(ReasoningDurationContext);
  const effectiveDuration = duration ?? contextDuration;
  const t = useT();
  // 标签是状态词而不是静态类别名：思考行说「此刻在做什么」——流式中
  // 「正在思考」，结束后「思考完成」。静态的「思考」看不出这段过程是否
  // 还在跑，过程列表里混着工具行时更读不出进度。
  const labelText = active
    ? `${t("chat.message.thinkingLive")}${durationText}`
    : effectiveDuration !== undefined
      ? t("chat.message.thinkingDoneDuration", { seconds: effectiveDuration })
      : t("chat.message.thinkingDone");

  const summaryText = preview ?? "";

  // 贴尾：内容增长后把单行视口推到末尾，让旧内容向左移、最新 token 始终可见。
  // 只在布局阶段写一次（每次提交最多一次），不再逐 token 同步写 scrollLeft、
  // 也不再按溢出状态切 mask——遮罩每次增长都要重新测量溢出，且 mask-image
  // 在 Windows 高 DPI 下会让文字发虚、逐帧重绘时闪。现在溢出部分纯裁剪。
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !summaryText) return;
    const max = viewport.scrollWidth - viewport.clientWidth;
    if (max > 0 && viewport.scrollLeft !== max) viewport.scrollLeft = max;
  }, [summaryText]);

  return (
    <CollapsibleTrigger
      data-slot="reasoning-trigger"
      className={cn(
        "aui-reasoning-trigger group/trigger text-muted-foreground hover:text-foreground flex max-w-[75%] origin-left items-center gap-2 py-1.5 text-sm transition-[color,scale] ",
        // 预览在场时允许铺到消息列宽（max-w-full），宽度仍随内容走；
        // 没有预览时保持原来的紧凑标签宽度。
        preview && "w-fit max-w-full self-start",
        className,
      )}
      {...props}
    >
      <BrainIcon
        data-slot="reasoning-trigger-icon"
        className="aui-reasoning-trigger-icon size-4 shrink-0"
      />
      <span
        data-slot="reasoning-trigger-label"
        className={cn(
          "aui-reasoning-trigger-label-wrapper inline-block shrink-0 leading-none tabular-nums",
          // 流式思考期间标签扫光（active 此前只接收未使用，视觉上没有进行态）
          active && "shimmer",
        )}
      >
      {/* 「思考完成 · 持续 8 秒」的秒数走里程表，与轮次耗时的读秒同一套动效 */}
      <OdometerText text={labelText} />
      </span>
      {active && preview ? (
        <span
          ref={viewportRef}
          aria-hidden
          data-slot="reasoning-trigger-preview"
          // overflow-hidden（而不是 overflow-x-auto）：贴尾靠上面的 layout
          // effect 写 scrollLeft，不需要滚动手势/滚动条；隐藏容器同样能被
          // 程序化滚动，且不会因为悬停手势把预览拽走。
          className="aui-reasoning-trigger-preview group-data-panel-open/trigger:hidden pointer-events-none relative flex min-w-0 flex-1 select-none items-center overflow-hidden text-ui leading-none text-muted-foreground/85 max-h-(--text-ui--line-height)"
        >
          {/* 换行滚动（QueuedSummaryContent 式队列滚动口径）：最后一行变化时
              旧文本上滚出、新文本下滚入，而不是逐 token 硬切闪变。contentKey
              用行首偏移（previewKey）而不是 preview 文本本身——文字增长（同一
              行加字）key 不变、直接就位，换行后 key 跳到新行才滚动。 */}
          <SummaryRollText
            contentKey={previewKey ?? preview}
            text={preview}
            enabled
            className="block w-max whitespace-nowrap"
          />
        </span>
      ) : null}
      <ReasoningChevron />
    </CollapsibleTrigger>
  );
}

function ReasoningContent({
  className,
  children,
  style,
  ...props
}: React.ComponentProps<typeof CollapsibleContent>) {
  const isPreview = useContext(ReasoningPreviewContext);
  // 展开态不再由面板固定裁掉顶部：滚动渐隐交给 ReasoningText 按滚动位置现算
  // （滚到顶就完整显示第一行）。面板的固定遮罩叠在滚动遮罩上会让首行永远发虚，
  // 两套遮罩作用于同一片文字还会重复建立裁剪表面。
  const maskImage = isPreview ? FADE_MASK_BOTH : FADE_MASK_NONE;

  return (
    <CollapsibleContent
      // 思考块不叠内层淡入：opacity 动画会临时把正文提升为合成层，结束后拆层
      // 触发重栅格化，展开瞬间文字会横向抽动 1px（2026-12-23 用户实测）。
      fade={false}
      data-slot="reasoning-content"
      className={cn(
        "aui-reasoning-content text-muted-foreground relative overflow-hidden text-sm outline-none",
        `group/collapsible-content ${FOLD_EASE} motion-reduce:animate-none`,
                        "[--tw-duration:var(--animation-duration)]",
        className,
      )}
      style={{
        ...style,
        WebkitMaskImage: maskImage,
        WebkitMaskRepeat: "no-repeat",
        maskImage,
        maskRepeat: "no-repeat",
      }}
      {...props}
    >
      {children}
    </CollapsibleContent>
  );
}

type ReasoningTextProps = Omit<React.ComponentProps<"div">, "children"> & {
  /** 套一层带边框的容器（对齐 bash 工具行的展开块）。边框在外层、滚动渐隐
   *  在内层：遮罩若加在带框元素上，会把边框两端一起淡掉。 */
  bordered?: boolean;
} &
  (
    | { text: string; children?: undefined }
    | { text?: undefined; children: React.ReactNode }
  );

function ReasoningText({
  text,
  children,
  className,
  style,
  bordered,
  ...props
}: ReasoningTextProps) {
  const isPreview = useContext(ReasoningPreviewContext);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // 上下滚动遮罩按滚动位置实时计算（对齐成熟聊天端 ReasoningContent 的
  // scroll-mask 口径）：没到顶不画上缘渐隐、没到底不画下缘渐隐，内容放得下
  // 就完全不加遮罩。
  const [maskData, setMaskData] = useState<"top" | "bottom" | "both" | "none">(
    "none",
  );

  const updateMask = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const next =
      maxScrollTop <= 1
        ? "none"
        : el.scrollTop <= 1
          ? el.scrollTop < maxScrollTop - 1
            ? "bottom"
            : "none"
          : el.scrollTop >= maxScrollTop - 1
            ? "top"
            : "both";
    setMaskData((previous) => (previous === next ? previous : next));
  }, []);

  // 遮罩测量与预览贴底解耦：主会话的思考块不传 streaming（isPreview=false），
  // 但展开后同样要在首次挂载/内容增长时判断是否溢出；此前 ResizeObserver
  // 只装在 isPreview 分支里，纯文本态要等用户滚动才会出现上下渐隐。
  // 遮罩首测必须在 paint 之前：passive effect 里测的话第一帧没有遮罩、第二帧
  // 才加上——展开瞬间顶部两行文字由实变虚，观感就是「内容动了一下」。
  // （2026-12-23 用户报「展开时内容往左动一下」：mask 的建立会新建一个裁剪/
  // 合成表面，同一帧里文字要重新栅格化，分数 DPR 下表现为 1px 级抽动。）
  useLayoutEffect(() => {
    updateMask();
  }, [updateMask]);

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
    // A pin's own scroll event can arrive after new content grew the scroll
    // height and read as "not at bottom"; only an upward move at unchanged
    // scroll height is user intent.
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
    const sync = () => {
      if (isPreview) pin();
      updateMask();
    };

    if (isPreview) {
      pin();
      scrollEl.addEventListener("scroll", onScroll);
    }

    const observer = new ResizeObserver(sync);
    observer.observe(contentEl);
    observer.observe(scrollEl);
    const offSettled = onResizeSettled(sync);
    return () => {
      if (isPreview) scrollEl.removeEventListener("scroll", onScroll);
      observer.disconnect();
      offSettled();
    };
  }, [isPreview, updateMask]);

  // 纯文本态（text prop）不走预览的贴底跟随：展开态默认收起策略下很少展开，
  // 贴底只在流式预览有意义；上下遮罩仍按内容实测（见上面的 observer）。
  // 遮罩**常驻**（none 时用全不透明渐变），不让它从无到有：给滚动内容加 mask
  // 等于新建一个裁剪/合成表面，分数 DPR 下文字会重新栅格化，表现为展开瞬间
  // 「内容往左微动 1px」（2026-12-23 用户复测仍存在）。常驻后图层从挂载起就在，
  // 后续只改渐变本身，不再出现这一帧的层重建。
  const maskFade =
    maskData === "none"
      ? "#000 0, #000 100%"
      : maskData === "both"
        ? "transparent 0, #000 24px, #000 calc(100% - 24px), transparent 100%"
        : maskData === "top"
          ? "transparent 0, #000 24px"
          : "#000 0, #000 calc(100% - 24px), transparent 100%";
  const maskStyle = {
    WebkitMaskImage: `linear-gradient(to bottom, ${maskFade})`,
    maskImage: `linear-gradient(to bottom, ${maskFade})`,
    WebkitMaskRepeat: "no-repeat",
    maskRepeat: "no-repeat",
    WebkitMaskSize: "100% 100%",
    maskSize: "100% 100%",
  };

  const body = (
    <div
      ref={scrollRef}
      data-slot="reasoning-text"
      // data-inner-scroll：思考正文早就是「限高 + 就地滚动」（max-h-64），
      // 是消息内部的局部滚动区。标记它，视口滚动管理器才认得：在正文里
      // 翻阅不等于「用户去读历史」，不该把整轮滚动权交出去（钉顶也跟着
      // 停，正在流的回复就不跟随了）。没标记前它被当成视口滚动。
      data-inner-scroll=""
      onScroll={updateMask}
      className={cn(
        // [scrollbar-gutter:stable]：展开后正文超过 max-h-64 会出纵向滚动条
        // （全局 ::-webkit-scrollbar 是占位的经典滚动条 6px），不预留槽位时
        // 滚动条一出现正文可用宽度变窄 6px，整段文字会向左重排「动一下」
        "aui-reasoning-text relative z-0 max-h-64 overflow-y-auto [scrollbar-gutter:stable] [--collapsible-panel-height:initial] pt-2 pb-2 leading-relaxed",
        // 套框时横向内边距给到滚动层：正文不贴边框，滚动条落在框内右缘。
        bordered && "px-3",
        // 不挂 transform-gpu：它把正文常驻提升为合成层，Windows 分数 DPR 下
        // 会丢次像素抗锯齿，并在图层建立/销毁那一帧出现 1px 级横向抽动
        // （2026-12-23「展开时内容往左动一下」的候选之一）。原来那串
        // transition-[transform,opacity] 在本元素上没有任何变化值，是死代码。
        "motion-reduce:animate-none",
        // 展开/收起不再给正文跑 fade：opacity 动画会把文字临时提升为合成层，
        // 动画结束图层被拆掉 → 文字重新光栅化 → 分数 DPR 下就是那 1px 的
        // 「往左微动」（2026-12-23 用户复测仍存在，前两处修复都没命中这里）。
        // 展开本身已经一帧到位（面板动画归零），这里不需要再补过渡。
        className,
      )}
      {...props}
      // 滚动渐隐（scroll fade）：按滚动位置在上下边缘做渐隐——没到顶就不画上缘、
      // 没到底就不画下缘，内容放得下就完全不加遮罩（maskData 由 updateMask 实测）。
      // 这条以前漏接了：maskStyle 算出来却没人用，展开后的正文一直是没有渐隐的
      // 硬裁切（2026-12-23 用户要求「像 bash 输出那样带 scrollfade」即此）。
      style={{ ...style, ...maskStyle }}
    >
      {/* 纯文本：思考稿不含需要 markdown 语义的结构（见 assistant-message
          group-reasoning 的注释）；whitespace-pre-wrap 保留换行，避免逐 chunk
          重跑 remark/rehype。children 路径留给结构化内容（Question/PlanExit
          的确认记录）。 */}
      {text !== undefined ? (
        <div
          ref={contentRef}
          className="aui-reasoning-text-content min-w-0 whitespace-pre-wrap break-words"
        >
          {text}
        </div>
      ) : (
        // children 路径（Question/PlanExit）也要挂 contentRef：遮罩 observer
        // 靠它测内容高度，裸渲染会让结构化内容完全跳过上下渐隐；space-y-4
        // 是这些条目原来的间距，保持不动。
        <div
          ref={contentRef}
          className="aui-reasoning-text-content min-w-0 space-y-4"
        >
          {children}
        </div>
      )}
    </div>
  );

  if (!bordered) return body;

  // 边框在外层、滚动渐隐在内层：mask 若落在带框元素上会把边框两端一起淡掉。
  // 内边距给到滚动层（px-3），正文不贴框；滚动条落在框内右缘。
  return (
    <div className="aui-reasoning-text-frame overflow-hidden rounded-md border border-border/60 bg-muted/20">
      {body}
    </div>
  );
}

export {
  ReasoningRoot,
  ReasoningTrigger,
  ReasoningChevron,
  ReasoningContent,
  ReasoningText,
  reasoningVariants,
};
