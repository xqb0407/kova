"use client";

import {
  memo,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type FC,
  type PropsWithChildren,
} from "react";
import { ChevronDownIcon } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import { FOLD_ANIMATION_MS, FOLD_EASE } from "@/lib/motion/fold";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { useTurnFoldMemory } from "@/lib/panels/fold-expansion-memory";
import { GroupArrivalContext, type GroupArrivalState } from "./group-arrival";


const toolGroupVariants = cva("aui-tool-group-root group/tool-group w-full", {
  variants: {
    variant: {
      outline: "rounded-lg border py-3",
      ghost: "",
      /**
       * 无组头形态（组里暂时只有思考、还没有工具调用）：只提供一个稳定的
       * 容器，不画引导线/缩进/限高。存在的意义是让「思考 → 首个工具」那一拍
       * 只换根节点属性、不重挂整棵子树——此前这一段直接渲染 children，工具一
       * 到就整块换成 ghost 组，思考块重挂、行整体跳一下（2026-12 实测闪烁）。
       */
      bare: "",
      muted: "border-muted-foreground/30 bg-muted/30 rounded-lg border py-3",
    },
  },
  defaultVariants: { variant: "outline" },
});

export type ToolGroupRootProps = Omit<
  React.ComponentProps<typeof Collapsible>,
  "open" | "onOpenChange"
> &
  VariantProps<typeof toolGroupVariants> & {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    defaultOpen?: boolean;
    /**
     * 组内还有调用在跑：`true` 期间自动展开，结束自动收回 `defaultOpen`。
     * 语义对齐 ReasoningRoot 的 streaming——过程进行时把组摊开让人看见，
     * 完成后收起；第一次手动开合一旦发生就永久接管，不再自动跟随。
     */
    streaming?: boolean;
    /**
     * 组里的内容还在长（运行中）：展开时开在末尾并跟随新行。
     * 限高后就地滚动时，新行全落在折叠线以下——列表看起来「不动」。
     * 已结束的组是历史记录，开在开头从头读。
     */
    live?: boolean;
    /** 可选稳定 id：在轮次折叠作用域内用于跨外层卸载记忆本组的展开状态 */
    foldKey?: string;
  };

function ToolGroupRoot({
  className,
  variant,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  defaultOpen = false,
  streaming,
  live,
  foldKey,
  children,
  ...props
}: ToolGroupRootProps) {
  const collapsibleRef = useRef<HTMLDivElement>(null);
  // defaultOpen 只取挂载时那一份：之后流式起落不再改变静止态
  const initialOpenRef = useRef(defaultOpen);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const foldMemory = useTurnFoldMemory();
  const memoryKey = foldKey ? `toolgroup:${foldKey}` : "";
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);

  const isControlled = controlledOpen !== undefined;
  // 挂载即流式（组随第二条终端调用出现）时先落一帧收起再翻 open：Base UI 对
  // "挂载时就是开着"的面板会抑制高度动画（shouldPreventMountAnimation），直接就位
  // 是一帧内的硬跳（消息瞬间拉高）；晚一帧（layout effect，绘制前完成）才走
  // 0→内容高度的高度动画，与收起方向对称
  const [autoArmed, setAutoArmed] = useState(streaming !== true);
  useLayoutEffect(() => {
    if (streaming === true && !autoArmed) setAutoArmed(true);
  }, [streaming, autoArmed]);
  const remembered =
    foldMemory && memoryKey && streaming !== true
      ? foldMemory.read(memoryKey)
      : undefined;
  const isOpen = isControlled
    ? controlledOpen
    : streaming === true
      ? autoArmed || (remembered ?? initialOpenRef.current)
      : (userOpen ?? remembered ?? initialOpenRef.current);

  const prevStreamingRef = useRef(streaming);
  useLayoutEffect(() => {
    if (prevStreamingRef.current === streaming) return;
    prevStreamingRef.current = streaming;
    // 流式收尾的自动收起也有高度动画，滚动由折叠滚动协调器统一处理；只有
    // 静止态本就是收起（没默认展开、用户没碰过）时展开态才会变化，其余过渡不需要锁
    if (!isControlled && userOpen === null && !initialOpenRef.current) {
      // 自动收尾也占住节流窗口：用户在动画期间点开合不该再叠一段
      allowToggle.mark();
    }
  }, [streaming, isControlled, userOpen, allowToggle]);

  // 组内新步骤的入场动画门控（见 group-arrival.ts）：挂载/展开当次提交里的
  // 行不播 blur-in（整组展开直接就位），提交后复位，后续新追加的行才播。
  const arrivalGateRef = useRef<GroupArrivalState>({
    live: live === true,
    suppress: true,
  });
  const prevOpenRef = useRef(isOpen);
  if (isOpen !== prevOpenRef.current) {
    prevOpenRef.current = isOpen;
    arrivalGateRef.current.suppress = isOpen;
  }
  if (!isOpen) arrivalGateRef.current.suppress = true;
  arrivalGateRef.current.live = live === true;
  useLayoutEffect(() => {
    // 提交后复位：子行已在这次渲染里决定完了；之后父组件因 children 变化
    // 重渲时新挂载的行读到 suppress=false，才播入场动画
    arrivalGateRef.current.suppress = !isOpen;
  }, [isOpen, live]);

  const handleOpenChange = useCallback(
    (open: boolean) => {
      // 高度动画期间吞掉后续开合：两套 scroll 补偿叠加会上下抖
      if (!allowToggle()) return;
      if (!isControlled) {
        setUserOpen(open);
      }
      if (foldMemory && memoryKey) foldMemory.write(memoryKey, open);
      controlledOnOpenChange?.(open);
    },
    [allowToggle, isControlled, controlledOnOpenChange, foldMemory, memoryKey],
  );

  return (
    <Collapsible
      ref={collapsibleRef}
      data-slot="tool-group-root"
      data-variant={variant ?? "outline"}
      // 「这组还在长吗」用 DOM 属性传给内容层：内容层不依赖 React 上下文
      // （它也可能被渲染在 agent 面板里，那儿没有 assistant-ui 运行时）。
      data-live={live ? "true" : "false"}
      open={isOpen}
      onOpenChange={handleOpenChange}
      className={cn(
        toolGroupVariants({ variant }),
        // my-1 已去掉：消息正文的 part 间距统一由 assistant-message-content 的
        // gap 承担（2026-12-14 收紧到 gap-1），折叠组再自带上下 4px 外距会和它
        // 叠加，工作块组头与正文之间就多出一截对不齐的空隙。
        "group/tool-group-root",
        className,
      )}
      style={
        {
          "--animation-duration": `${FOLD_ANIMATION_MS}ms`,
        } as React.CSSProperties
      }
      {...props}
    >
      <GroupArrivalContext.Provider value={arrivalGateRef}>
        {children}
      </GroupArrivalContext.Provider>
    </Collapsible>
  );
}

function ToolGroupTrigger({
  count,
  label: labelOverride,
  icon,
  active = false,
  className,
  ...props
}: React.ComponentProps<typeof CollapsibleTrigger> & {
  count?: number;
  /** 分组标题覆写（中文类别标签等）；缺省为 "N tool calls" */
  label?: React.ReactNode;
  /** 类别图标（与组内单行工具图标同形）；运行中保持原位，由标签扫光表达 */
  icon?: React.ReactNode;
  active?: boolean;
}) {
  const label =
    labelOverride ?? `${count ?? 0} tool ${count === 1 ? "call" : "calls"}`;

  return (
    <CollapsibleTrigger
      data-slot="tool-group-trigger"
      className={cn(
        "aui-tool-group-trigger group/trigger flex origin-left items-center gap-2 text-sm transition-[color,scale] ",
        "group-data-[variant=ghost]/tool-group-root:text-muted-foreground group-data-[variant=ghost]/tool-group-root:hover:text-foreground group-data-[variant=ghost]/tool-group-root:py-1.5",
        "group-data-[variant=outline]/tool-group-root:w-full group-data-[variant=outline]/tool-group-root:px-4",
        "group-data-[variant=muted]/tool-group-root:w-full group-data-[variant=muted]/tool-group-root:px-4",
        className,
      )}
      {...props}
    >
      {icon}
      <span
        data-slot="tool-group-trigger-label"
        className={cn(
          // ghost（消息内分组）与「思考」触发行完全同款：14px / 常规字重 /
          // 表格数字；outline/muted 保留加粗
          "aui-tool-group-trigger-label-wrapper inline-block text-start text-sm leading-none tabular-nums",
          "group-data-[variant=ghost]/tool-group-root:font-normal",
          "group-data-[variant=outline]/tool-group-root:font-medium",
          "group-data-[variant=muted]/tool-group-root:font-medium",
          "group-data-[variant=outline]/tool-group-root:grow",
          "group-data-[variant=muted]/tool-group-root:grow",
          // 运行中组头扫光：active 之前只被接收、没有落到视觉上（注释承诺
          // 「由标签扫光表达」但类名一直缺失）。减弱动效/高对比行为同 .shimmer
          active && "shimmer",
        )}
      >
        {label}
      </span>
      <ChevronDownIcon
        data-slot="tool-group-trigger-chevron"
        className={cn(
          "aui-tool-group-trigger-chevron size-3 shrink-0",
          `transition-[transform,opacity] duration-(--animation-duration) ${FOLD_EASE} motion-reduce:transition-none`,
          "-rotate-90",
          // 同 thinking/tool 行：悬浮整组、键盘聚焦或已展开才显示箭头
          "opacity-0 group-hover/tool-group-root:opacity-100 group-focus-visible/trigger:opacity-100",
          "group-data-open/trigger:opacity-100",
          "group-data-open/trigger:rotate-0",
          "group-data-panel-open/trigger:rotate-0",
        )}
      />
    </CollapsibleTrigger>
  );
}

function ToolGroupContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CollapsibleContent>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);

  // 限高后就地滚动 ⇒ 直播时新行落在折叠线以下，列表看起来「不动」。
  // 跟尾：贴底时把滚动容器拉到底；用户往上翻过（离开底部）就放手，
  // 不把他正在读的那一段拽走。
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const rows = rowsRef.current;
    if (!scroller || !rows) return;

    // 「这组还在长吗」走 DOM 属性而不是 React 上下文：内容层也可能被渲染在
    // agent 面板里（那儿没有 assistant-ui 运行时，用 useAui 会炸）。
    const isLive = () => scroller.closest('[data-live="true"]') !== null;
    const scrollToEnd = () => {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
    };

    let following = true;
    const onScroll = () => {
      following =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 4;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });

    // 内容层是随面板展开才挂载的（Base UI 收起时卸载内容），所以「挂载」
    // 就是「展开」这一拍：运行中的组开在末尾；已结束的组天然从开头
    // （新建的滚动容器 scrollTop=0），从头读。
    if (isLive()) scrollToEnd();

    // 新行追加用 MutationObserver 判定（只有「真多了行」才拉底）：
    // ResizeObserver 在面板展开那一刻也会触发，那时拉底等于「一展开就跳到
    // 末尾」；只看追加就没有这个副作用。
    let frame = 0;
    const stick = () => {
      frame = 0;
      if (!following) return;
      scrollToEnd();
    };
    const observer = new MutationObserver((records) => {
      if (!records.some((record) => record.addedNodes.length > 0)) return;
      if (!isLive()) return;
      if (frame) return;
      // 布局还没更新：等一帧再拉底，否则 scrollTop 用的是旧高度
      frame = requestAnimationFrame(stick);
    });
    observer.observe(rows, { childList: true });

    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      scroller.removeEventListener("scroll", onScroll);
    };
  }, []);

  return (
    <CollapsibleContent
      // 不跑内层 fade：opacity/transform/filter 关键帧会把工具块内容临时提升为
      // 合成层，Windows 分数 DPR + 宽列半像素原点下展开时文字会重栅格化
      // （约 1px 轻抖）。思考块已按同口径关掉，这里保持一致。
      fade={false}
      data-slot="tool-group-content"
      className={cn(
        "aui-tool-group-content relative overflow-hidden text-sm outline-none",
        `group/collapsible-content ${FOLD_EASE} motion-reduce:animate-none`,
                        "[--tw-duration:var(--animation-duration)]",
        className,
      )}
      {...props}
    >
      <div
        ref={scrollRef}
        // data-inner-scroll：标出「自己就是滚动容器」的层。两处消费它：
        //  · 视口滚动管理器：区分「滚轮被这层吃掉（视口没动）」与「滚轮滚的是
        //    视口」——前者不该被当成用户去读历史（否则整轮交权，正在流的回复
        //    不再跟随）。
        //  · 折叠滚动协调器：找「最近滚动祖先」时跳过它——锁要落在真正被读的
        //    容器（聊天视口）上，落在内层列表会让视口的钉位/让位整段失效。
        data-inner-scroll=""
        className={cn(
          // ghost（消息内分组，唯一在用）：限高 + 就地滚动。一轮动辄十几条
          // 思考/命令，不限高的话展开后正文被顶到很远、视口也拉不到头。
          // 上限跟视口走（min(60dvh, 28rem)）：窗口矮时少露几行，宽时多露。
          // overflow-x-hidden：CSS 规定 overflow-y 非 visible 时 overflow-x
          // 会从 visible 变成 auto（可能多出一条横向滚动条）；行内文本本来
          // 就 truncate 截断，这里只是把那条多余的横条掐掉。
          // 不加 overscroll-contain：滚到内层尽头后继续滚要能串到聊天视口，
          // 否则用户「读完这段继续往下」的动作会被内层吞掉。
          "group-data-[variant=ghost]/tool-group-root:max-h-[min(60dvh,28rem)] group-data-[variant=ghost]/tool-group-root:overflow-y-auto group-data-[variant=ghost]/tool-group-root:overflow-x-hidden",
          // 恒预留滚动条槽位：跨过 max-h 时滚动条出现/消失不再改变行内容宽
          // （Windows 经典滚动条占 6px，会整块横移）。思考正文/工具输出同口径。
          "[scrollbar-gutter:stable]",
          // 左侧引导线画在滚动容器上（不是行容器上）：线要一直贯穿可见的
          // 那一段，行容器比容器高，线跟着内容滚走后下半段会缺一截。
          "group-data-[variant=ghost]/tool-group-root:border-border/60 group-data-[variant=ghost]/tool-group-root:border-s",
          // 引导线往里挂一档（ms-2 = 8px）：对齐组头 16px 图标（size-4）的
          // 中心；此前 ms-1 偏左 4px，竖线没挂在图标正下方。挂进去后离开消息
          // 列左缘，不会读成消息面板的分隔线，展开的内容也整块缩进到组头之
          // 下——和文件树里的层级引导线同构。用 ms-*（逻辑方向）而不是
          // ml-*：线本身是 border-s（逻辑起始边），RTL 下要跟着翻。
          "group-data-[variant=ghost]/tool-group-root:ms-2",
        )}
      >
        <div
          ref={rowsRef}
          className={cn(
            "flex flex-col",
            // ghost（消息内分组，唯一在用）：缩进，行内容与触发器文字错位分层
            // （ps-3 让行内容退到引导线后）。组内行距 gap-1 与消息正文的 part
            // 间距对齐——组内外必须是同一个值，否则折叠组一开合节奏就跳。
            "group-data-[variant=ghost]/tool-group-root:gap-1 group-data-[variant=ghost]/tool-group-root:ps-3 group-data-[variant=ghost]/tool-group-root:py-0.5",
            // bare（还没有组头的思考段）：没有缩进/引导线，行距仍与消息正文
            // 的 part 间距一致，免得思考块与后到的工具行贴在一起
            "group-data-[variant=bare]/tool-group-root:gap-1",
            "group-data-[variant=outline]/tool-group-root:mt-3 group-data-[variant=outline]/tool-group-root:border-t group-data-[variant=outline]/tool-group-root:px-4 group-data-[variant=outline]/tool-group-root:pt-3",
            "group-data-[variant=muted]/tool-group-root:mt-3 group-data-[variant=muted]/tool-group-root:border-t group-data-[variant=muted]/tool-group-root:px-4 group-data-[variant=muted]/tool-group-root:pt-3",
            // 子行不再逐条做入场动画（fade + slide + blur + 40/80/120/160ms 错峰）：
            // 工作块动辄十几行，逐行波浪从上往下刷一遍（2026-12-14 反馈「一个个
            // 高亮往下、不自然」），且 blur-in 给每行各建一层滤镜。展开本身已有
            // 高度动画，行内容直接就位。
          )}
        >
          {children}
        </div>
      </div>
    </CollapsibleContent>
  );
}

type ToolGroupComponent = FC<
  PropsWithChildren<{ startIndex: number; endIndex: number }>
> & {
  Root: typeof ToolGroupRoot;
  Trigger: typeof ToolGroupTrigger;
  Content: typeof ToolGroupContent;
};

const ToolGroupImpl: FC<
  PropsWithChildren<{ startIndex: number; endIndex: number }>
> = ({ children, startIndex, endIndex }) => {
  const toolCount = endIndex - startIndex + 1;

  return (
    <ToolGroupRoot>
      <ToolGroupTrigger count={toolCount} />
      <ToolGroupContent>{children}</ToolGroupContent>
    </ToolGroupRoot>
  );
};

/**
 * @deprecated This wrapper targets the legacy `components.ToolGroup` prop
 * on `<MessagePrimitive.Parts>`. Use `<MessagePrimitive.GroupedParts>` with
 * a `groupBy` returning `"group-tool"` and compose `ToolGroupRoot` /
 * `ToolGroupTrigger` / `ToolGroupContent` directly. See `thread.tsx`.
 */
const ToolGroup = memo(ToolGroupImpl) as unknown as ToolGroupComponent;

ToolGroup.displayName = "ToolGroup";
ToolGroup.Root = ToolGroupRoot;
ToolGroup.Trigger = ToolGroupTrigger;
ToolGroup.Content = ToolGroupContent;

export {
  ToolGroup,
  ToolGroupRoot,
  ToolGroupTrigger,
  ToolGroupContent,
  toolGroupVariants,
};
