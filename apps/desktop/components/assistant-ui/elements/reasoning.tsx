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
import { isResizing, onResizeSettled } from "@/lib/ui/resize-session";

export const ANIMATION_DURATION = 200;

const ReasoningPreviewContext = createContext(false);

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
  onAnimationStart,
  children,
  ...props
}: ReasoningRootProps) {
  const initialOpenRef = useRef(defaultOpen);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);

  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled
    ? controlledOpen
    : (userOpen ?? (streaming || initialOpenRef.current));
  const isPreview = streaming === true && isOpen;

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
      onAnimationStart?.();
    }
  }, [streaming, isControlled, userOpen, onAnimationStart]);

  const handleOpenChange = useCallback(
    (open: boolean) => {
      onAnimationStart?.();
      if (!isControlled) {
        setUserOpen(open);
      }
      controlledOnOpenChange?.(open);
    },
    [onAnimationStart, isControlled, controlledOnOpenChange],
  );

  return (
    <Collapsible
      data-slot="reasoning-root"
      data-variant={variant}
      open={isOpen}
      onOpenChange={handleOpenChange}
      className={cn(
        "group/reasoning-root",
        reasoningVariants({ variant, className }),
      )}
      style={
        {
          "--animation-duration": `${ANIMATION_DURATION}ms`,
        } as React.CSSProperties
      }
      {...props}
    >
      <ReasoningPreviewContext.Provider value={isPreview}>
        {children}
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
const FADE_MASK_TOP =
  "linear-gradient(to bottom, transparent 0, #000 2rem)";
const FADE_MASK_BOTH =
  "linear-gradient(to bottom, transparent 0, #000 2rem, #000 calc(100% - 2rem), transparent 100%)";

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
        "transition-[transform,opacity] duration-(--animation-duration) ease-drawer motion-reduce:transition-none",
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

function ReasoningTrigger({
  active,
  duration,
  className,
  ...props
}: React.ComponentProps<typeof CollapsibleTrigger> & {
  active?: boolean;
  duration?: number;
}) {
  const durationText = duration ? ` (${duration}s)` : "";

  return (
    <CollapsibleTrigger
      data-slot="reasoning-trigger"
      className={cn(
        "aui-reasoning-trigger group/trigger text-muted-foreground hover:text-foreground flex max-w-[75%] origin-left items-center gap-2 py-1.5 text-sm transition-[color,scale] ",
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
          "aui-reasoning-trigger-label-wrapper inline-block leading-none tabular-nums",
          // 流式思考期间标签扫光（active 此前只接收未使用，视觉上没有进行态）
          active && "shimmer",
        )}
      >
      思考{durationText}
      </span>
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
  const maskImage = isPreview ? FADE_MASK_BOTH : FADE_MASK_TOP;

  return (
    <CollapsibleContent
      data-slot="reasoning-content"
      className={cn(
        "aui-reasoning-content text-muted-foreground relative overflow-hidden text-sm outline-none",
        "group/collapsible-content ease-drawer motion-reduce:animate-none",
        "data-closed:animate-collapsible-up",
        "data-open:animate-collapsible-down",
        "data-closed:fill-mode-forwards",
        "data-closed:pointer-events-none",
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

function ReasoningText({
  className,
  children,
  ...props
}: React.ComponentProps<"div">) {
  const isPreview = useContext(ReasoningPreviewContext);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isPreview) return;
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

    pin();
    scrollEl.addEventListener("scroll", onScroll);
    const observer = new ResizeObserver(pin);
    observer.observe(contentEl);
    const offSettled = onResizeSettled(pin);
    return () => {
      scrollEl.removeEventListener("scroll", onScroll);
      observer.disconnect();
      offSettled();
    };
  }, [isPreview]);

  return (
    <div
      ref={scrollRef}
      data-slot="reasoning-text"
      className={cn(
        "aui-reasoning-text relative z-0 max-h-64 overflow-y-auto  pt-2 pb-2 leading-relaxed text-pretty",
        "transform-gpu transition-[transform,opacity] ease-drawer",
        "motion-reduce:animate-none",
        "group-data-open/collapsible-content:animate-in",
        "group-data-closed/collapsible-content:animate-out",
        "group-data-open/collapsible-content:fade-in-0",
        "group-data-closed/collapsible-content:fade-out-0",
        "group-data-open/collapsible-content:slide-in-from-top-4",
        "group-data-closed/collapsible-content:slide-out-to-top-4",
        "group-data-open/collapsible-content:blur-in-[2px]",
        "group-data-closed/collapsible-content:blur-out-[2px]",
        "group-data-open/collapsible-content:animation-duration-(--animation-duration)",
        "group-data-closed/collapsible-content:animation-duration-(--animation-duration)",
        className,
      )}
      {...props}
    >
      <div ref={contentRef} className="aui-reasoning-text-content space-y-4">
        {children}
      </div>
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
