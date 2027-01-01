"use client";

import { MarkdownText } from "@/components/assistant-ui/elements/markdown-text";
import { ImagePartCard } from "@/components/assistant-ui/elements/image-data";
import { DotMatrix } from "@/components/ui/dot-matrix";
import { TypingDots } from "@/components/ui/typing-dots";
import { MessageTiming } from "@/components/assistant-ui/elements/message-timing.aui";
import { ToolFallback } from "@/components/assistant-ui/elements/tool-fallback.aui";
import { QuestionToolRow } from "./question-tool-row";
import { PlanExitToolRow } from "./plan-exit-tool-row";
import {
  resolveToolUI,
  ToolGroupCategoryProvider,
} from "@/components/assistant-ui/elements/tool-row.aui";
import {
  ToolCallMetaProvider,
  toolCallMetaFromPart,
} from "@/components/assistant-ui/elements/tool-call-meta";
import {
  ToolGroupContent,
  ToolGroupRoot,
  ToolGroupTrigger,
} from "@/components/assistant-ui/elements/tool-group.aui";
import { TaskDelegationGroup } from "@/components/assistant-ui/elements/task-delegation-card.aui";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import { OdometerNumber } from "@/components/ui/odometer-number";
import {
  Reasoning,
  ReasoningContent,
  ReasoningRoot,
  ReasoningText,
  ReasoningTrigger,
  resolveReasoningStreamingSummary,
} from "@/components/assistant-ui/elements/reasoning.aui";
import {
  AuiIf,
  type AssistantState,
  MessagePrimitive,
  ActionBarPrimitive,
  ErrorPrimitive,
  useAuiState,
  ActionBarMorePrimitive,
  type GroupByContext,
  type PartState,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import { useRetryState } from "./retry-marker";
import { StoppedMarker, isStoppedMessageState } from "./stopped-marker";
import {
  TruncationStoppedMarker,
  isTruncationStoppedMessageState,
} from "./truncation-marker";
import {
  collectProcessTexts,
  getFirstReasoningMessageIdInTurn,
  getTurnParts,
  hasProcessContent,
  isTurnEndMessage,
  packTurnSlot,
  parseTurnSlot,
} from "@/lib/panels/message-turns";
import { scopedTurnKey, useTurnEndAt } from "@/lib/panels/turn-collapse";
import { delegationBridgePartIndices } from "@/lib/subagent/delegation-grouping";
import {
  parseDelegationIdFromResult,
  toolResultText,
} from "@/lib/subagent/subagent-runs";
import { t, useT } from "@/lib/i18n";
import { usePiThreadState } from "@/lib/pi/pi-runtime";
import { useModelGateState } from "@/lib/pi/pi-model-gate-state";
import { liveCompactionBannerData } from "@/lib/pi/pi-live-compaction";
import { useMessageStreamSettings } from "@/lib/pi/message-stream-settings";
import { MessageTimestamp } from "./message-timestamp";
import { LiveCompactionBanner } from "./compaction-banner";
import { MessagePreviewCards } from "./preview-cards";
import { TurnShotCard } from "./turn-shot-card";
import { MessageSources } from "./message-sources";
import { MessageCheckpoint } from "./checkpoint-card";
import { AgentReviewSummary } from "./agent-review-summary";
import { MessageSelectToggle } from "./share/message-select-toggle";
import { cn } from "@/lib/utils";
import type { PiImagePartData } from "@/lib/pi/pi-bridge";
import { enterShareMode } from "@/lib/share/share-store";
import {
  BrainIcon,
  CheckIcon,
  CircleDashedIcon,
  Code2Icon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  GitBranchIcon,
  GlobeIcon,
  MoreHorizontalIcon,
  NotebookPenIcon,
  PencilLineIcon,
  PlugIcon,
  RefreshCwIcon,
  SearchIcon,
  Share2Icon,
  SparklesIcon,
  SquareTerminalIcon,
} from "lucide-react";
import type { FC, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { randomLoadingPhrase } from "@/lib/panels/loading";
import { requestOpenSession } from "@/lib/pi/open-session";
import { useWorkspace } from "@/lib/workspace/workspace-store";
import { saveNoteFromText } from "@/lib/workspace/library-save-note";
import {
  forkPiSession,
  piSessionCwdMap,
  piSessionIdForThread,
  piSessionProjectMap,
} from "@/lib/pi/pi-thread-adapter";
import { toast } from "@/components/ui/toast";
import {
  HIDDEN_TOOL_NAMES,
  packWorkSummary,
  workSectionHasVisibleContent,
  type WorkSummary,
} from "@/lib/panels/work-summary";

/**
 * GroupedParts 的 groupBy 签名。单独成类型是为了把分组函数提成 useMemo：
 * 库侧（MessageGroupedParts）把 groupBy 的**函数身份**放进组树的 useMemo 依赖
 * （`groupBy[GROUPBY_MEMO_KEY] ?? groupBy`），内联箭头每帧换新身份 ⇒ 每次重渲
 * 都重建整棵树（O(parts) 分配）。身份稳定后，非流式重渲直接复用上一棵树。
 */
type PartGroupBy = (
  part: PartState,
  context: GroupByContext,
) => readonly `group-${string}`[] | null;

/**
 * 一段连续的「思考 + 工具调用」折叠成一个工作块；正文一到就断段（正文的分组
 * 路径是空数组），下一段重新起块。生成图（group-images）是独立画廊，同样
 * 自成一段。
 *
 * 为什么合并：此前一段里是「1 个思考折叠 + 每个类别 1 个工具折叠组」，一段
 * 内 read/edit/bash 交替七八次就有七八个折叠根——每个都是独立的 Collapsible
 * （状态、两个 layout effect、滚动锁）+ 独立的 store 订阅，流式期间逐 token
 * 重复付出；库侧 renderGroupNode 还会对每个组节点各跑一次 getGroupSummary
 * 全扫。合并后每段只有一个折叠根、一次扫描。
 *
 * 静止态收起（Panel 的 keepMounted 默认 false，块内的行是真正卸载的）；运行中
 * 也默认收起——不随流式自动摊开，块头保持扫光表示还在跑，要看过程自己点开。
 * 只有一条工具、且没有思考的段不套折叠壳——点开只为看一行的收益为零。
 */
/** 工作块组头图标：取块内最「重」的类别（改文件 > 跑命令 > 查阅 > 浏览 > …），
 *  与 Codex 折叠行一致，一眼看出这一块主要在做什么。 */
function workSummaryIcon(summary: WorkSummary): ReactNode {
  if (summary.modify > 0) return <PencilLineIcon className="size-4 shrink-0" />;
  if (summary.terminal > 0)
    return <SquareTerminalIcon className="size-4 shrink-0" />;
  if (summary.inspect > 0) return <SearchIcon className="size-4 shrink-0" />;
  if (summary.browser > 0) return <GlobeIcon className="size-4 shrink-0" />;
  if (summary.mcp > 0) return <PlugIcon className="size-4 shrink-0" />;
  if (summary.code > 0) return <Code2Icon className="size-4 shrink-0" />;
  if (summary.skill > 0) return <SparklesIcon className="size-4 shrink-0" />;
  if (summary.opened > 0) return <FileTextIcon className="size-4 shrink-0" />;
  if (summary.thoughts > 0) return <BrainIcon className="size-4 shrink-0" />;
  return <PlugIcon className="size-4 shrink-0" />;
}

const WorkSection: FC<{
  /** packWorkSummary 的产物（父层算好，块内不再订阅 store） */
  summary: WorkSummary;
  /** 这一组还在长（是流式消息里的最后一组）：组头扫光 + 进行时文案 */
  active: boolean;
  /** 折叠记忆稳定 id（消息 id + 组首 part 下标），跨外层折叠卸载恢复组展开态 */
  foldKey?: string;
  children: ReactNode;
}> = ({ summary, active, foldKey, children }) => {
  const {
    inspect,
    terminal,
    code,
    modify,
    browser,
    mcp,
    skill,
    opened,
    other,
    thoughts,
  } = summary;
  const total =
    inspect + terminal + code + modify + browser + mcp + skill + opened + other;
  // useT 放在所有提前 return 之前：平铺/折叠两条渲染路径的 hooks 数量必须一致
  const t = useT();
  // 空判据用「实际会渲染的行数」而不是组头类别和：委派（Task/TaskWait/…）
  // 不计入组头，但它的工具行必须上屏；只看类别和会把纯委派块整块吞掉。
  if (!workSectionHasVisibleContent(summary)) return null;
  // 纯思考段（还没有工具调用）：不出组头——内层 group-reasoning 自己就是折叠行，
  // 再套一层壳会变成「要点两次、两层标题都叫思考」。
  // 但**容器仍是这一组的根节点**，只换成无组头的 bare 形态：工具一到只是加上
  // 组头与缩进，思考子树原地复用。此前这一段直接渲染 children，第一个工具落盘
  // 时整块换成 ghost 组——子树重挂、行整体跳一下（2026-12 实测闪烁）。
  const hasHeader = total > 0;
  // 单个工具调用同样收进折叠组（对齐 Codex 的「已运行命令」单行摘要）：
  // 不再直接铺开整条命令/路径，点开才看明细。
  // 组头 = 一行类别汇总（「查阅 4 项，执行 3 命令」→ 收尾后「已查阅 4 项…」）：
  // 文案随 closed 双态切换（summaryGroup completed 口径），只列
  // 真正发生过的类别，顺序固定，语言切换经 useT 即时生效。
  // 计数走里程表数字：每多一次思考/工具调用，组头的读数就顺方向滚一格——
  // 运行中每秒都在变的就是这几个数字，硬切看不出「又走了一步」。
  // 模板切段：t 只替换传入的参数，缺参占位原样保留，所以传空对象拿到的就是
  // 「思考 {count} 次」原文，再按占位符切成「前文 + 数字 + 后文」。
  const done = !active;
  const keyFor = (base: string) => (done ? `${base}Done` : base);
  const segments: ReactNode[] = [];
  const pushCount = (key: string, count: number) => {
    const templateKey = keyFor(key);
    const parts = t(templateKey, {}).split("{count}");
    segments.push(
      <span key={key}>
        {/* 模板必须恰好有一个 {count} 才切得开；切开不了（译者漏写或写重）就退回
            已插值的普通文本——宁可没有滚动，也不能把读数弄丢或漏出字面占位符 */}
        {parts.length === 2 ? (
          <>
            {parts[0]}
            <OdometerNumber value={count} />
            {parts[1]}
          </>
        ) : (
          t(templateKey, { count })
        )}
      </span>,
    );
  };
  // 思考也计数：块里「思考完成 · 持续 N 秒」占的行不算少，组头只报工具类别时
  // 读者看不出这一块里想了多少次（2026-12 反馈）。排在类别之前——思考是每一步
  // 的起手动作，从左往右读正好是实际发生的顺序。
  if (thoughts) pushCount("chat.toolGroup.workThink", thoughts);
  if (inspect) pushCount("chat.toolGroup.workInspect", inspect);
  if (terminal) pushCount("chat.toolGroup.workTerminal", terminal);
  if (code) pushCount("chat.toolGroup.workCode", code);
  if (modify) pushCount("chat.toolGroup.workModify", modify);
  if (browser) pushCount("chat.toolGroup.workBrowser", browser);
  if (mcp) pushCount("chat.toolGroup.workMcp", mcp);
  if (skill) pushCount("chat.toolGroup.workSkill", skill);
  if (opened) pushCount("chat.toolGroup.workOpen", opened);
  if (other) pushCount("chat.toolGroup.workOther", other);
  const label = segments.flatMap((segment, index) =>
    index === 0 ? [segment] : [t("chat.toolGroup.workJoin"), segment],
  );
  return (
    <ToolGroupRoot
      variant={hasHeader ? "ghost" : "bare"}
      // live：组还在长 ⇒ 展开开在末尾并跟随新行（限高后就地滚动，不跟尾
      // 的话新行全落在折叠线以下，列表看起来不动）。
      live={active}
      // 无组头阶段默认展开：壳里只有思考行，显隐由内层思考折叠自己决定；
      // 组头出现后沿用这个展开态（defaultOpen 只取挂载时那一份），
      // 于是「思考 → 首个工具」这一拍新到的工具行直接可见，不再整块收起来
      defaultOpen={!hasHeader}
      foldKey={foldKey}
      // 不传 streaming：已有组头的组在任务运行期间也默认收起，不随流式自动
      // 摊开（块头的 active 扫光仍表达「还在跑」）；要跟过程就自己点开，
      // 展开后新到的行照常实时追加。
      // 块内行距收紧：思考与工具交替出现时，每行 py-1.5（行高 32px）再叠
      // gap-2，行距到 40px，一段十来个步骤看起来就是一片割裂的留白。
      // 只压「触发行」的内边距（py-1.5 → py-1）与内容 gap（2 → 1），行高
      // 32→28 + 间距 4 = 32px 一行；选择器只打工具行的直接子按钮，不碰展开
      // 内容里的卡片按钮。工具行根节点另挂了 `.aui-tool-row` 类名作锚点：按
      // data-slot 属性写的任意值选择器进不了 CSS——Tailwind 会把属性值里的
      // 下划线当成空格，PostCSS 解析直接失败（注释里也不要写那种写法，扫描器
      // 同样会拾取）。
      className="[&_[data-slot=reasoning-trigger]]:py-1 [&_.aui-tool-row>div>button]:py-1 [&_.aui-tool-row-meta]:hidden"
    >
      {hasHeader && (
        <ToolGroupTrigger
          count={total}
          active={active}
          label={label}
          icon={workSummaryIcon(summary)}
        />
      )}
      <ToolGroupContent>
        {/* 整块全是浏览器工具时，组头已经说了「已浏览 N 次」：把类别喂给行，
            行标签就不再逐条重复「浏览器 ·」前缀（useToolGroupCategory）。
            混合块没有类别可喂，行自己带前缀。 */}
        {total > 0 && browser === total ? (
          <ToolGroupCategoryProvider value="browser">
            {children}
          </ToolGroupCategoryProvider>
        ) : (
          children
        )}
      </ToolGroupContent>
    </ToolGroupRoot>
  );
};

/**
 * §8 错误归因：transport 把 sidecar error chunk 的结构化归因（分类器换算
 * 的 {code, source, retryable, statusCode?}）转成 data-errorAttribution part
 * 落在本条消息上（error chunk 的未知字段可能被 AI SDK 处理时丢弃，part 桥
 * 与 data-retry 同款）。可重试错误（网络/限流/5xx）在错误卡上给「重试」——
 * Reload = 重发末条用户消息，与操作栏重载同源。
 */
function isRetryableErrorState(s: AssistantState): boolean {
  const parts = s.message.content;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p.type === "data" && p.name === "errorAttribution") {
      return (p.data as { retryable?: boolean } | undefined)?.retryable === true;
    }
  }
  return false;
}

const MessageError: FC = () => {
  const retryable = useAuiState(isRetryableErrorState);
  const t = useT();
  return (
    <MessagePrimitive.Error>
      <ErrorPrimitive.Root className="aui-message-error-root border-destructive bg-destructive/10 text-destructive dark:bg-destructive/5 mt-2 rounded-md  p-2 text-sm dark:text-red-200">
        <div className="flex items-center justify-between gap-2">
          <ErrorPrimitive.Message className="aui-message-error-message line-clamp-2 min-w-0" />
          {retryable && (
            <ActionBarPrimitive.Reload asChild>
              <button
                type="button"
                className="hover:bg-destructive/15 inline-flex shrink-0 items-center gap-1 rounded-md border border-destructive/40 px-1.5 py-0.5 text-xs transition-colors"
              >
                <RefreshCwIcon size="1em" />
                {t("chat.message.retry")}
              </button>
            </ActionBarPrimitive.Reload>
          )}
        </div>
      </ErrorPrimitive.Root>
    </MessagePrimitive.Error>
  );
};

/**
 * data-errorAttribution 占位卡（sidecar transcript.ts / pi-transport 同名 part）。
 * 崩溃轮次里助手消息可能一个内容块都没有——只有错误。此时若 part 无人渲染，
 * 消息实体仍在但输出为空 div，折叠面也展不出东西，用户看到的就是「消息丢了」。
 * 这里给它一块常显的红色卡：正文、source 归因、retryable 时的重试出口。
 * 复刻 MessageError 的配色与按钮，但**不套** MessagePrimitive.Error ——
 * 那条只在框架拿到 error chunk 时才存在，崩溃轮常常没有。
 */
const TurnErrorCard: FC<{ data: unknown }> = ({ data }) => {
  const t = useT();
  const p = (data ?? {}) as { message?: unknown; source?: unknown; retryable?: unknown };
  const message =
    typeof p.message === "string" && p.message
      ? p.message
      : t("chat.message.turnInterrupted");
  const source = typeof p.source === "string" ? p.source : "runtime";
  const retryable = p.retryable === true;
  return (
    <div
      data-slot="aui-turn-error"
      className="border-destructive bg-destructive/10 text-destructive dark:bg-destructive/5 mt-2 rounded-md border p-2 text-sm dark:text-red-200"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="line-clamp-2 min-w-0" title={message}>
          {message}
        </span>
        {retryable && (
          <ActionBarPrimitive.Reload asChild>
            <button
              type="button"
              className="hover:bg-destructive/15 inline-flex shrink-0 items-center gap-1 rounded-md border border-destructive/40 px-1.5 py-0.5 text-xs transition-colors"
            >
              <RefreshCwIcon size="1em" />
              {t("chat.message.retry")}
            </button>
          </ActionBarPrimitive.Reload>
        )}
      </div>
      <div className="text-destructive mt-1 text-xs dark:text-red-200">
        {t("chat.message.errorSource", { source })}
      </div>
    </div>
  );
};

/** 「连接中」升级为「等待回复 Ns...」的静默阈值：内容为空超过它就开始显示
 *  已等待秒数。深度思考端点常见 20s~数分钟的无增量思考期，恒定的
 *  「连接中」观感就是会话假死（harness 侧 provider-stream: first-delta /
 *  provider-stream: done 打点即为此而来）。对账口径：同一尝试内两侧秒数
 *  可直接比；重试会让两侧各自从头计时，超阈值文案只反映「本次尝试」的静默。
 *  文案刻意不下「思考中」的结论：客户端在首个增量前看不到模型在做什么，
 *  静默既可能是深度思考，也可能是流卡住/排队，能观测到的只有「还没有回复」。 */
export const SILENT_WAIT_AFTER_SECONDS = 10;

/** 内容为空已持续的秒数：active 期间每秒跳一格，转 false 归零。消息级
 *  （AssistantWorkingIndicator）与线程级（ThreadWorkingIndicator）占位行
 *  共用同一口径——两边的 active 都必须把「重试 / 自动压缩顶替」算进去，
 *  否则退避时间会被记成模型静默期。取 performance.now() 差值（单调钟），
 *  系统时间被 NTP 回拨时计数不会倒退。 */
export function useSilentSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!active) {
      setSeconds(0);
      return;
    }
    const startedAt = performance.now();
    const timer = window.setInterval(() => {
      setSeconds(Math.floor((performance.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return seconds;
}

/**
 * 等待行（连接中）：发送后回复尚未落地时的统一外观。
 *
 * 高度固定 30px（h-7.5），与思考触发行（py-1.5 + 16px 图标 + chevron 的
 * mt-0.5）等高。这一行在首 token 前会被替换两次——线程级占位（还没有
 * 回复消息）→ 消息级占位（消息已建、内容为空）→ 思考触发行。三者必须
 * 同高、同左边界（都在 max-width 内缩进 8px），否则每次替换都会让下面的
 * 内容上下跳一下（发送后「连接中 → 思考」的跳动即此）。
 * 线程级占位与消息级占位共用本组件，连点阵状态和文案都一致，替换时
 * 视觉上是原地切换而不是「一闪而过换了一行」。
 * `note`：静默等待计时文案（「等待回复 Ns...」），缺省仍为「连接中」。
 */
export const WaitingRow: FC<{ note?: string }> = ({ note }) => {
  const t = useT();
  return (
    <span
      data-slot="aui_waiting-row"
      className="text-muted-foreground inline-flex h-7.5 items-center gap-2 align-middle"
    >
      <TypingDots className="text-muted-foreground" />
      <span className="text-muted-foreground text-sm">
        {note ?? t("chat.message.connecting")}
      </span>
    </span>
  );
};

export const AssistantWorkingIndicator: FC = () => {
  const isEmpty = useAuiState((s) => s.message.content.length === 0);
  const t = useT();
  const compaction = usePiThreadState((s) => s.compaction);
  const threadId = usePiThreadState((s) => s.threadId);
  const modelGate = useModelGateState(threadId);
  const compacting = liveCompactionBannerData(compaction) !== null;
  const retrying = useRetryState() !== null;
  // 计时的 active 必须与「这一行是否真的在显示」同口径：重试（RetryMarker
  // 顶替）与自动压缩（LiveCompactionBanner 顶替）期间本行不渲染，计时也要
  // 归零，否则退避/压缩耗时会被累进「思考中 Ns」，与线程级占位对不上。
  const waiting = isEmpty && !retrying && !compacting;
  // 随机加载文案：挂载时定一条、每 5 秒换一条。绝不能在 render 里现摇——
  // 父组件 AssistantMessage 未 memo，工具进度/排队数变化都会让它重渲染，
  // 现摇会让这行文案每帧跳字，扫光扫到一半换字观感更糊。
  const [phrase, setPhrase] = useState(randomLoadingPhrase);
  useEffect(() => {
    // 句柄叫 timer：与外层翻译函数 t 区分（ WaitingRow 同款写法）
    const timer = setInterval(() => setPhrase(randomLoadingPhrase()), 5000);
    return () => clearInterval(timer);
  }, []);
  // 静默计时只认「内容为空且没有被重试/压缩占位顶替」的等待期
  const silentSeconds = useSilentSeconds(waiting);
  // 重试进行中时不显示（RetryMarker 顶替这条状态行，参照示例 base.tsx）
  if (retrying) return null;
  // 自动压缩进行中让位：状态由 LiveCompactionBanner 承担（同线程级
  // ThreadWorkingIndicator 的口径），避免「连接中...」压在「正在压缩上下文…」上面
  if (compacting) return null;
  // 内容为空走等待行（与线程级占位同款，见 WaitingRow 注释）；空超过阈值
  // 升级成「等待回复 Ns...」，把假死观感变成可读的等待进度
  if (isEmpty) {
    const queueNote = modelGate?.queued
      ? modelGate.position !== null && modelGate.position !== undefined
        ? t("chat.message.waitingModelSlot", { position: modelGate.position })
        : t("chat.message.waitingModelSlotUnknown")
      : undefined;
    return (
      <WaitingRow
        note={
          queueNote ??
          (silentSeconds >= SILENT_WAIT_AFTER_SECONDS
            ? t("chat.message.waitingReply", { seconds: silentSeconds })
            : undefined)
        }
      />
    );
  }
  return (
    <span
      data-slot="aui_assistant-message-indicator"
      className="text-muted-foreground inline-flex h-7.5 items-center gap-2 align-middle"
    >
      {/* 已有内容但模型/工具间隙：加载态点阵 */}
      <DotMatrix state="loading" aria-hidden />
      <span className="text-muted-foreground text-sm">{phrase}</span>
    </span>
  );
};

/**
 * 消息的三种渲染面（折叠用）：
 *  - full（默认）：整条消息——直播、最新轮、展开态都是这一面
 *  - answer：只要「回答」——最后一次动手（工具调用 / 思考）之后的正文（外加
 *    错误占位、产物卡、检查点、停止标记、操作栏）；更早步骤的过程叙述、工具行、
 *    工具成图与压缩/模型切换分隔线都归过程面，不在这里渲染
 *  - process：只要「过程」——工具组/思考/data/成图加上更早步骤的过程叙述
 *    （收起后外面只剩最终回答的由来），不带操作栏，也不带
 *    assistant-message-content 槽位（否则会污染刻度条的预览取值）
 * 折叠轮把轮末消息拆成 process（收进过程面板）+ answer（可见）：投影把一整轮
 * 合并成一条消息，消息里夹着每一步的叙述正文——切分要按「最后一次动手」划界
 * （见 collectProcessTexts），否则收起后摊出的是整轮的过程叙述而不是最终回答。
 * 工具成图归过程面：收起即随过程整块卸载（长轮里的截图很重，折叠态不该解码）。
 */
export type AssistantMessageVariant = "full" | "answer" | "process";

/**
 * 并发成图画廊的组成员宽松形状：画廊按 GroupedParts 的 indices 回查
 * message.parts 成员。联合类型逐字段窄化代价高，这里只碰
 * generate_image / data-image 两类成员实际用到的字段。
 */
type StripMember = {
  type: string;
  toolName?: string;
  toolCallId?: string;
  result?: unknown;
  data?: PiImagePartData;
  status?: { type?: string };
};

/** 画廊列数：一排最多 5 张，再多则均分两行（6→3+3、7→4+3、9→5+4） */
const imageStripCols = (count: number): number => {
  const rows = Math.ceil(count / 5);
  return rows > 1 ? Math.ceil(count / rows) : count;
};

/**
 * 空的已终止回复：投影/历史里只有 status=cancelled（或仅 data-stopped
 * 标记），没有任何可见 part。此时消息体是空 div，只剩操作栏；补一条
 * 「回复已被你终止」提示，避免用户看到空白。
 */
function isEmptyCancelledMessageState(s: AssistantState): boolean {
  const status = s.message.status;
  const cancelled =
    status?.type === "incomplete" && status.reason === "cancelled";
  const hasStoppedPart = s.message.content.some(
    (part) =>
      part.type === "data" &&
      (part as { name?: string }).name === "stopped",
  );
  if (!cancelled && !hasStoppedPart) return false;

  return s.message.content.every((part) => {
    if (part.type === "text") return !part.text.trim();
    if (part.type === "data") {
      const name = (part as { name?: string }).name;
      return name === "stopped" || name === "truncation-stopped";
    }
    return false;
  });
}

/**
 * 本轮生图大图：`generate_image` 产出的图片直接铺在正文下方（answer 面），
 * 与过程折叠解耦——折叠了工具组也照样看得见图。每张图只在这里出现一次：
 * 过程面与工具行展开区都不再重复渲染。
 */
export const TurnGeneratedImages: FC = () => {
  const parts = useAuiState((s) => {
    if (s.message.role !== "assistant") return null;
    const slot = parseTurnSlot(
      packTurnSlot(s.thread.messages, String(s.message.id)),
    );
    if (!slot || !slot.isTurnEnd) return null;
    return getTurnParts(s.thread.messages, slot.turnKey);
  });
  const images = useMemo(() => {
    if (!parts) return [];
    const out: PiImagePartData[] = [];
    for (const part of parts) {
      if (part.type !== "data") continue;
      if ((part as { name?: string }).name !== "image") continue;
      const data = (part as { data?: PiImagePartData }).data;
      if (!data || data.toolName !== "generate_image") continue;
      out.push(data);
    }
    return out;
  }, [parts]);
  if (images.length === 0) return null;
  const cols = imageStripCols(images.length);
  return (
    <div
      data-slot="aui_turn-generated-images"
      className="mt-2 grid gap-2"
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
    >
      {images.map((data, index) => (
        <ImagePartCard key={`${data.toolCallId ?? "img"}-${index}`} data={data} compact />
      ))}
    </div>
  );
};

export const AssistantMessage: FC<{ variant?: AssistantMessageVariant }> = ({
  variant = "full",
}) => {
  const t = useT();
  // 「已停止」消息（data-stopped part 存在，直播/历史重建同构）：分隔线渲染
  // 在操作栏之下（ActionBar 外面），part 本身不就地渲染
  const stopped = useAuiState(isStoppedMessageState);
  // 中止时一个内容块都没产出：消息体是空的，补一条黄色提示（见下）
  const emptyStopped = useAuiState(isEmptyCancelledMessageState);
  // abort 的兜底信号：直播里 data-stopped part 偶发落不进消息（空回复实测
  // 就没落上），status=incomplete/cancelled 与它同语义，作半截回复的兜底
  const cancelled = useAuiState(
    (s) =>
      s.message.status?.type === "incomplete" &&
      s.message.status.reason === "cancelled",
  );
  // 「连续输出截断，任务已中止」（data-truncation-stopped part，同款机制）：
  // 自动续跑预算烧到头的截断回复，任务实际停在半路而非正常完成
  const truncationStopped = useAuiState(isTruncationStoppedMessageState);
  // 操作栏槽位：footer 那 30px 是给悬浮操作栏（复制/重试/更多）预留的高度，
  // 但它只在「本轮收尾且已停止流式」的消息上真的画得出来（见 AssistantActionBar
  // 的 return null 分支）。此前每条消息都占着：投影按 part 数切块后一轮有好几条
  // 消息，中间切块与还在流式的末条都白白空出一格——长任务里就是「上下两行之间
  // 空一大截」，压缩横幅下方也多出一段（2026-12 实测反馈）。
  // 判据必须与 AssistantActionBar 同源：分隔线（内容全是 data part、不含错误
  // 占位）不画、还在流式不画、非本轮收尾不画。
  const actionBarSlot = useAuiState(
    (s) =>
      !(
        s.message.content.length > 0 &&
        s.message.content.every(
          (p) => p.type === "data" && p.name !== "errorAttribution",
        )
      ) &&
      s.message.status?.type !== "running" &&
      isTurnEndMessage(s.thread.messages, String(s.message.id)),
  );
  const onlyAnswer = variant === "answer";
  const onlyProcess = variant === "process";
  // 尾部分隔线只在答案副本渲染：轮末拆分把同一条消息渲染成 process + answer
  // 两份，process 副本在折叠态本来就不可见，展开后却会和 answer 副本各画一条
  // 「已停止/已截断」。answer（或 full）面画一次即可。
  const showEmptyStopped = emptyStopped && !onlyProcess;
  const showStoppedMarker =
    !onlyProcess && (stopped || cancelled) && !showEmptyStopped;
  const showTruncationMarker = truncationStopped && !onlyProcess;
  // 成图画廊按组 indices 回查成员 part：与 GroupedParts 同源取 parts
  // （content 的增强态，带 status/result/data）
  const msgParts = useAuiState((s) => s.message.parts);
  // 连续 Task 之间夹着的 reasoning / 空白正文并进同一个委派组；groupBy 的
  // 函数身份必须保持稳定（见 PartGroupBy 注释），所以用 ref 读最新集合。
  const delegationBridgeParts = useMemo(() => {
    const set = new WeakSet<object>();
    for (const index of delegationBridgePartIndices(msgParts)) {
      const part = msgParts[index];
      if (part) set.add(part);
    }
    return set;
  }, [msgParts]);
  const delegationBridgeRef = useRef(delegationBridgeParts);
  delegationBridgeRef.current = delegationBridgeParts;
  // 思考计时的跨挂载身份：消息 id + 组内首个 part 下标。轮结束切渲染面时
  // ReasoningRoot 会重挂，timingKey 让耗时从模块级台账读回。
  const messageId = useAuiState((s) => String(s.message.id));
  // 消息流显示设置：关闭「显示思考过程」时每轮只保留第一条 reasoning。
  // 必须按整轮定位第一条所在消息（一轮可能被切块成多条 assistant 消息），
  // 其余 reasoning 不渲染、不计数，也不作为工作块分组边界。
  const showReasoning = useMessageStreamSettings().showReasoning;
  const hideReasoning = !showReasoning && !onlyAnswer;
  const firstReasoningMessageId = useAuiState((s) =>
    hideReasoning
      ? getFirstReasoningMessageIdInTurn(s.thread.messages, messageId)
      : null,
  );
  const firstReasoningPart = useMemo(
    () =>
      hideReasoning
        ? (msgParts.find((part) => part.type === "reasoning") ?? null)
        : null,
    [hideReasoning, msgParts],
  );
  // 没有轮次槽位（罕见兜底）时按当前消息当第一持有者，至少保留第一条思考
  const firstReasoningOwnerId = firstReasoningMessageId ?? messageId;
  const hiddenReasoningPart = useCallback(
    (part: { type?: string }): boolean =>
      hideReasoning &&
      part.type === "reasoning" &&
      (firstReasoningOwnerId !== messageId || part !== firstReasoningPart),
    [hideReasoning, firstReasoningOwnerId, messageId, firstReasoningPart],
  );
  // 本消息是否还在流式（思考块"是否还在进行"要用它，见 group-reasoning）
  const selfRunning = useAuiState((s) => s.message.status?.type === "running");
  // 工作块组头的「进行中」判定（groupRunning 口径）：整轮还在跑
  // 且本消息就是本轮末条（跳过分隔线后到 user 之前没有别的正文）。组内工具
  // 暂时全部结束 ≠ 组闭合——轮还在跑时组头要继续显示进行态，否则「已查阅 N 项」
  // 的完成文案会在两步工具的间隙里闪现。
  const groupRunning = useAuiState((s) =>
    selfRunning && isTurnEndMessage(s.thread.messages, String(s.message.id)),
  );
  // 折叠面切分（full 面不过滤）：更早步骤的过程叙述归过程面，答案面只留
  // 最后一次动手之后的正文。见 collectProcessTexts 的注释。
  // 流式中关掉兜底：轮末从流式第一帧起就有 process/answer 两面（答案面排在
  // 过程面之后），兜底会把最后一段叙述判成回答、让它从工具行上方跳到下方。
  const processTexts = useMemo(
    () =>
      variant === "full"
        ? null
        : collectProcessTexts(msgParts, { fallback: !selfRunning }),
    [variant, msgParts, selfRunning],
  );
  // groupBy 的函数身份要稳定（见 PartGroupBy 注释），用 ref 读最新集合：
  // 过程面里被跳过的答案面正文不能把前后两段工作拆成两个折叠组。
  const processTextsRef = useRef(processTexts);
  processTextsRef.current = processTexts;
  // 本条消息有没有过程零件（工具/思考/分隔线）：轮末拆分时答案面要靠它决定
  // 运行指示器归谁——过程面在场就由过程面画（工具行下方），过程面不在
  // （纯连接阶段 parts 还是空的、纯文本回答）时答案面是唯一挂着的面。
  const hasProcessParts = useMemo(
    () => hasProcessContent(msgParts),
    [msgParts],
  );
  // 本轮生图调用的 toolCallId 集合：配对到的 data-image 由正文下方的
  // TurnGeneratedImages 画（answer 面，不受过程折叠影响），过程面不再渲染。
  const generateImageCallIds = useMemo(() => {
    const ids = new Set<string>();
    for (const p of msgParts) {
      if (
        p.type === "tool-call" &&
        p.toolName === "generate_image" &&
        p.toolCallId
      )
        ids.add(p.toolCallId);
    }
    return ids;
  }, [msgParts]);
  // 分组函数提成稳定身份：库侧把它的身份作为组树 useMemo 的依赖，内联箭头
  // 每帧换新 ⇒ 每次重渲都要重建整棵分组树（见 PartGroupBy 注释）。
  // 思考与工具走同一个 `group-work`：相邻的一段过程只出一个折叠块，正文的
  // 路径是空数组，一到正文就断段（见 WorkSection 注释）。
  const groupBy = useMemo<PartGroupBy>(
    () => (part) => {
      // 并发成图画廊：未配对到 generate_image 调用的 data-image part 仍走
      // group-images，成图 ≥2 张时平铺成排。
      // 成图与工具行同属过程面：收起即随过程整块卸载；answer 面不分组
      // （非正文 part 在那一面直接不渲染，分组容器会留下空标题）。
      // read 读到的图例外：「已读取 xxx」工具行就是入口（详情走产物面板的
      // 点击预览），过程面再摊一张大图纯属重复——给它空路径，由 case "data"
      // 画空。generate_image 产出的图同样不在这层画：交给工具行展开区。
      if (
        !onlyAnswer &&
        part.type === "data" &&
        (part as { name?: string }).name === "image"
      ) {
        const d = (part as { data?: Partial<PiImagePartData> }).data;
        if (d?.toolName === "read") return [];
        const callId = (d as { toolCallId?: string | null } | null)?.toolCallId;
        // 生图统一由 answer 面正文下方的 TurnGeneratedImages 画一次：
        // 过程面收起后图就看不见了，这里绝不再摊一份
        if (callId && generateImageCallIds.has(callId)) return [];
        return ["group-images"];
      }
      // generate_image 的调用行不单独成组：它属于过程，跟着思考/其它工具一起
      // 收进 group-work（否则会在消息里独立挂一行，与下方过程折叠并排出现）。
      // answer 面不分组：非正文 part 直接不渲染，分组容器会留下空标题
      if (onlyAnswer) return [];
      // 夹在连续 Task 之间的思考/空白正文：并进委派组，别让「思考完成」
      // 把每个 Task 拆成单子节点；空白正文本身不渲染，只是不能断组。
      if (delegationBridgeRef.current.has(part)) {
        if (part.type === "reasoning") {
          return hiddenReasoningPart(part)
            ? ["group-work", "group-delegations"]
            : ["group-work", "group-delegations", "group-reasoning"];
        }
        return ["group-work", "group-delegations"];
      }
      // 工具间隙的空白正文（provider 常在 toolCall 前塞 "\n\n"）不算断段：
      // 它渲染不出任何东西，却会把一段过程劈成两个工作块。给它同一个路径，
      // 与两侧的思考/工具并进同一组；渲染侧对空白正文直接跳过（见 case text
      // 前的早退），组内不会多出空行。
      if (part.type === "text" && !(part.text ?? "").trim()) return ["group-work"];
      // 过程面里被跳过不画的答案面正文（见 collectProcessTexts）：它在答案面
      // 才渲染，过程面里不可见，同样不能把前后两段工作拆成两个折叠组——
      // 否则画面上会出现两个紧挨着的组头，中间却什么都没有。
      if (
        onlyProcess &&
        part.type === "text" &&
        processTextsRef.current &&
        !processTextsRef.current.has(part)
      ) {
        return ["group-work"];
      }
      // 思考：仍然是内层可折叠组（ReasoningRoot 的展开/收起/流式预览都不变），
      // 只是父路径并进 group-work——外层工作块收起时它整块不挂载。
      // 关闭「显示思考过程」后的隐藏思考仍留在 group-work 里、但不建
      // group-reasoning 子组：既不拆前后工具分组，也不会渲染出空组头。
      if (part.type === "reasoning")
        return hiddenReasoningPart(part)
          ? ["group-work"]
          : ["group-work", "group-reasoning"];
      // Task 委派单独再分一层：同一条消息里连续派出的多个子智能体收进一个
      // 可折叠组，避免三张 Task 行把过程区撑满；组头保留数量与运行态。
      if (part.type === "tool-call" && part.toolName === "Task")
        return ["group-work", "group-delegations"];
      // 剩下的工具（含 generate_image）都归工作块
      if (part.type === "tool-call") return ["group-work"];
      return [];
    },
    [onlyAnswer, onlyProcess, hiddenReasoningPart, generateImageCallIds],
  );

  const content = (
    <div
      data-slot={
        // process 面刻意不占 assistant-message-content：刻度条的锚点与悬停预览
        // 都按这个槽位取，过程面是不完整内容，占了会把预览取空
        onlyProcess
          ? "aui_assistant-process-content"
          : "aui_assistant-message-content"
      }
      // gap-1 是消息正文**唯一**的 part 间距来源：工具行 / 思考 / 工具组
      // 各自不再带 my-*、工具组内容不再带 gap-*，否则同一个屏里会同时存在
      // 「文字→工具行」和「工具行→工具行」两套距离（实测 33px vs 55px），
      // 节奏全乱。改节奏只改这里一处。（2026-12-14：gap-2 → gap-1，
      // 过程叙述与工具行交替的整段被拉开得太散，用户要更紧的节奏。）
      className={cn(
        "flex flex-col gap-1 px-2 leading-relaxed wrap-break-word",
        // 过程叙述与最终回答同色（前景色）：灰色叙述观感偏淡（用户反馈
        // 恢复之前的颜色）；工具行/思考行自己带次要色类，不靠这里继承
        "text-foreground",
      )}
    >
      {/* 重试状态行：只渲染一次，attempt 原地更新（data part 本身就地不渲染） */}
      <MessagePrimitive.GroupedParts groupBy={groupBy}>
        {({ part, children }) => {
          // 轮末拆分时的归属：正文归 answer 面；工具成图（data-image）与工具组
          // 同属过程面——收起即随过程整块卸载（长轮里的截图很重，折叠态不该
          // 解码）。错误占位（data-errorAttribution）仍归 answer 面——它是崩溃轮
          // 唯一的内容，归过程面就等于收起后彻底看不见，正是「消息丢了」的观感；
          // 过程面跳过这类，避免展开态出现两份
          const dataName =
            part.type === "data" ? (part as { name?: string }).name : undefined;
          // 压缩分隔线归过程面（不在此列）：它属于「这一轮被压过」的过程记录，
          // 收起态一律不露在外部，展开后在它发生的位置可见（轮末那条同理，
          // 纯分隔线消息不走轮末拆分，见 turn-summary.tsx 的 dividerOnly 分支）
          const onAnswerSide =
            part.type === "text" || dataName === "errorAttribution";
          // 过程叙述（更早步骤里的正文）：归过程面——收起后外层只剩最终回答，
          // 叙述随工具行/思考一起收进过程区。只有正文与错误占位参与 answer 面
          // 的归属判断（见上）
          const foldedText =
            processTexts !== null && part.type === "text" && processTexts.has(part);
          // 显式返回空 fragment：`return null` 会落到 DefaultPartFallback，
          // 把注册的数据 UI（compaction 横幅 / 工具成图）又渲染回来——两个面
          // 就各出现一份。这里要的是「这一面确实不画」
          if (onlyProcess && onAnswerSide && !foldedText) return <></>;
          // answer 面只保留回答正文与错误占位；工具/思考/成图/其他 data 归过程面。
          // 例外是运行指示器（GroupedParts 注入的合成 part，点阵 + 文案）：它
          // 要落在「消息可见的末尾」那一面——有过程零件时归过程面（工具行下方，
          // 与流式里的活动位置一致），没有过程零件时归答案面。纯连接阶段一条
          // part 都还没有，过程面根本不挂，不放行就等于整轮开头什么都不动
          // （2026-12 实测：轮末拆分后「连接中」的点阵消失）。
          const answerSideIndicator =
            part.type === "indicator" && onlyAnswer && !hasProcessParts;
          if (
            onlyAnswer &&
            !answerSideIndicator &&
            (!onAnswerSide || foldedText)
          )
            return <></>;
          // 空白正文（工具间隙的 "\n\n"）不画：它归在 group-work 里只为不断段，
          // 本身渲染不出内容，留着只会在块内多一行空行 / 多一个 flex 间距。
          if (part.type === "text" && !(part.text ?? "").trim()) return <></>;
          switch (part.type) {
              case "group-work": {
                // 隐藏的思考不参与组头计数与运行态（setting 关时它们只是
                // 保持分组连续性的占位节点）
                const visibleIndices = part.indices.filter((i) => {
                  const member = msgParts[i];
                  return !member || !hiddenReasoningPart(member);
                });
                // 运行态只属于「正在跑的那一组」：一轮的 assistant 步骤全合并在
                // 同一条消息里，groupRunning 对整条消息都成立；直接透传会让本轮
                // 所有历史工作块组头一起扫光、文案一起退回进行时。
                // 判据用「这组是不是本条消息的最后一组」，而不是「组内还有没有
                // running 成员」：两步之间（上一个工具跑完、下一个还没落盘，或刚
                // 切到一段思考）成员全部结束，按成员判会让组头在「查阅 3 项」↔
                // 「已查阅 3 项」之间来回翻、扫光也反复从头扫——观感就是每走一步
                // 闪一下（2026-12 实测反馈）。最后一组的位置在两步之间不变。
                // 位置仍取 part.indices（含被隐藏的思考）：组有没有长到消息末尾
                // 与可见性无关，用 visibleIndices 算会在「隐藏思考垫底」时误判收尾。
                const tail =
                  part.indices[part.indices.length - 1] === msgParts.length - 1;
                return (
                  <WorkSection
                    summary={packWorkSummary(msgParts, visibleIndices)}
                    active={groupRunning && tail}
                    foldKey={`${messageId}:${part.indices[0] ?? 0}`}
                  >
                    {children}
                  </WorkSection>
                );
              }
              case "group-delegations": {
                const toolCallIds: string[] = [];
                const failedToolCallIds: string[] = [];
                for (const index of part.indices) {
                  const member = msgParts[index];
                  if (
                    member?.type !== "tool-call" ||
                    member.toolName !== "Task" ||
                    !member.toolCallId
                  )
                    continue;
                  toolCallIds.push(member.toolCallId);
                  // 启动失败没有 run：显式错误/中断/完成后仍解析不到
                  // delegationId 的 Task 交给组头，组会自动展开而不是把错误藏住。
                  if (
                    member.isError === true ||
                    member.status?.type === "incomplete" ||
                    (member.status?.type === "complete" &&
                      !parseDelegationIdFromResult(toolResultText(member.result)))
                  ) {
                    failedToolCallIds.push(member.toolCallId);
                  }
                }
                return (
                  <TaskDelegationGroup
                    toolCallIds={toolCallIds}
                    failedToolCallIds={failedToolCallIds}
                  >
                    {children}
                  </TaskDelegationGroup>
                );
              }
              case "group-reasoning": {
                // 思考是否还在进行：三个信号取合取，任一说"已结束"就收拢——
                //  1) 组状态：思考 part 还在跑（库按"是否消息最后一个 part"折算）；
                //  2) 结构：思考组之后是否已有新内容落地（新 part 一出现即思考结束）；
                //  3) 本消息是否还在流式（回合收尾/中止时也要收回）。
                // 只信组状态不够：折算链上任一环不新鲜（状态数组、分组聚合），块就会
                // 一直挂着不折叠——2026-10 实测反馈「思考完了没折起来」即此形。
                const running = part.status.type === "running";
                const lastIndex = part.indices[part.indices.length - 1] ?? -1;
                const trailing = lastIndex === msgParts.length - 1;
                const streaming = running && trailing && selfRunning;
                // 折叠态流式预览 + 展开正文，都取自一次拼接：
                //  - preview：最后一段有内容的 reasoning 的**最后一行非空文本**，
                //    行头不加省略号——整行滚动本身就表达了「后面还有」；
                //  - fullText：整组思考拼接。按纯文本展示（ReasoningText）：
                //    思考稿可能极长且流式追加，走 MarkdownText 意味着每个 chunk
                //    都重跑 remark/rehype + 高亮队列（成熟聊天端的既有性能教训）；
                //    思考是给模型看的草稿，不含需要 markdown 语义的结构，
                //    纯文本保留换行足够。展开/收尾后 trigger 不渲染 preview。
                let streamingSummary:
                  | { key: string; text: string }
                  | undefined;
                let fullText = "";
                for (let i = 0; i < part.indices.length; i++) {
                  const p = msgParts[part.indices[i]!];
                  if (p?.type !== "reasoning") continue;
                  fullText += (fullText ? "\n\n" : "") + (p.text ?? "");
                  if (streaming) {
                    // 取最后一段有内容的 reasoning：组内若有多个块，预览
                    // 跟着最新块走（此前遇到第一个非空块就停，和注释口径不符）。
                    // key 带上段序号：行首偏移只在同一段内唯一，跨段同偏移
                    // 不能误判成「同一行加字」。
                    const summary = resolveReasoningStreamingSummary(p.text ?? "");
                    if (summary) {
                      streamingSummary = {
                        key: `${i}:${summary.key}`,
                        text: summary.text,
                      };
                    }
                  }
                }
                return (
                  // 不传 streaming：思考流式期间也保持收起（此前 streaming 会强制
                  // 展开），只在标签上留扫光表示还在想；要跟最新内容自己点开，
                  // 展开后新 token 照常追加
                  <ReasoningRoot
                    variant="ghost"
                    timingActive={streaming}
                    timingKey={`${messageId}:${part.indices[0] ?? -1}`}
                  >
                    <ReasoningTrigger
                      active={streaming}
                      preview={streaming ? streamingSummary?.text : undefined}
                      previewKey={streaming ? streamingSummary?.key : undefined}
                    />
                    <ReasoningContent aria-busy={streaming}>
                      {/* bordered：展开态套 bash 工具行同款边框容器，滚动时按
                          位置做上下渐隐（scroll fade）。 */}
                      <ReasoningText text={fullText} bordered />
                    </ReasoningContent>
                  </ReasoningRoot>
                );
              }
              case "group-images": {
                const members = part.indices
                  .map((i) => msgParts[i] as unknown as StripMember | undefined)
                  .filter((m): m is StripMember => m != null);
                const imgMembers = members.filter((m) => m.type === "data");
                // 生成中的占位行（并发/批量调用的对等面）：结果未回即生成中。
                // "生成前后都能并排"：图没出来时多个占位卡也平铺成排
                const runningOf = (m: StripMember) =>
                  m.type === "tool-call" &&
                  m.result === undefined &&
                  m.status?.type !== "incomplete";
                const runningCount = members.filter(runningOf).length;
                // 单张不成廊且没有两三个占位可对：原样平铺（图卡直接可见；
                // 生成它的调用行已并进上面的过程折叠）
                if (imgMembers.length < 2 && runningCount < 2)
                  return <>{children}</>;
                // 配对不能靠相邻：直播里 tool part 按发起顺序占位、图按完成顺序
                // 追加，并发时交错（[行A,行B,图A,图B]）；结果行 ↔ 成图按
                // PiImagePartData.toolCallId 认亲
                const imgCallIds = new Set<string>();
                for (const m of members) {
                  if (m.type === "data" && m.data?.toolCallId)
                    imgCallIds.add(m.data.toolCallId);
                }
                // 成功行收进瓦片（不渲染题注：图片自解释）；婉拒/失败行独立成行
                // 竖排；生成中占位横排成组
                const extraRows: ReactNode[] = [];
                const runningRows: ReactNode[] = [];
                const cells: { key: number; data: PiImagePartData }[] = [];
                members.forEach((m, j) => {
                  if (m.type === "data" && m.data) {
                    cells.push({ key: j, data: m.data });
                  } else if (m.type === "tool-call" && !onlyAnswer) {
                    const Row = resolveToolUI(m.toolName ?? "");
                    if (!Row) return;
                    const node = (
                      <Row
                        key={m.toolCallId ?? String(j)}
                        {...(msgParts[part.indices[j]] as ToolCallMessagePartProps)}
                      />
                    );
                    const paired =
                      !!m.toolCallId && imgCallIds.has(m.toolCallId);
                    if (runningOf(m)) runningRows.push(node);
                    // 成功成对行的题注已进瓦片，不再独立成行；
                    // 但单瓦片（批量刚回一半）时保留行，别丢展开入口
                    else if (!paired || imgMembers.length < 2)
                      extraRows.push(node);
                  }
                });
                return (
                  <>
                    {extraRows}
                    {runningRows.length > 0 && (
                      <div
                        data-slot="aui_image-strip-running"
                        className="my-1.5 flex flex-wrap items-start gap-2"
                      >
                        {runningRows}
                      </div>
                    )}
                    {cells.length > 0 && (
                      <div
                        data-slot="aui_image-strip"
                        className="my-1.5 grid gap-2"
                        style={{
                          gridTemplateColumns: `repeat(${imageStripCols(cells.length)}, minmax(0, 1fr))`,
                        }}
                      >
                        {cells.map((c) => (
                          <div key={c.key} className="min-w-0">
                            {/* 不渲染题注（“已生成图片 <模型>（尺寸，体积）”）——
                                那是给模型看的元信息，图片自解释；也不挂原生
                                title（提示统一走自家浮层） */}
                            <ImagePartCard data={c.data} compact />
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                );
              }
              case "text":
                return <MarkdownText />;
              case "reasoning":
                // 隐藏的后续思考以 leaf 形态留在 group-work 内（见 groupBy）
                if (hiddenReasoningPart(part)) return <></>;
                // 兜底：思考正常走 group-reasoning（内层折叠），这里只在分组
                // 失效时直接渲染正文
                return <Reasoning {...part} />;
              case "tool-call": {
                // TodoWrite/TodoRead 不渲染；Question 已答以折叠条目留痕（提问中归 composer 卡片）；
                // plan_exit 结束后同样留痕：批准 / 拒绝理由 / 未填理由停止
                if (part.toolName === "Question") return <QuestionToolRow {...part} />;
                if (part.toolName === "plan_exit") return <PlanExitToolRow {...part} />;
                if (HIDDEN_TOOL_NAMES.has(part.toolName)) return null;
                // 内置四类工具走扁平行（点开面板）；其余保留注册 UI / 回退卡
                const Row = resolveToolUI(part.toolName);
                const rendered = Row ? (
                  <Row {...part} />
                ) : (
                  part.toolUI ?? <ToolFallback {...part} />
                );
                return (
                  <ToolCallMetaProvider value={toolCallMetaFromPart(part)}>
                    {rendered}
                  </ToolCallMetaProvider>
                );
              }
              case "indicator":
                return <AssistantWorkingIndicator />;
              case "data":
                // 崩溃轮的错误占位必须常显：它就是那条消息唯一的内容
                if ((part as { name?: string }).name === "errorAttribution")
                  return <TurnErrorCard data={(part as { data?: unknown }).data} />;
                // read 读到的图不在过程面画（groupBy 已给它空路径）：工具行
                // 是入口，别经 dataRendererUI 再把 ImagePartCard 摊出来。
                if ((part as { name?: string }).name === "image") {
                  const d = (part as { data?: Partial<PiImagePartData> }).data;
                  if (d?.toolName === "read") return <></>;
                  // 配对到本轮 generate_image 调用的图：由工具行的展开区渲染，
                  // 这里别再把图单独摊一份
                  const callId = (d as { toolCallId?: string | null } | null)
                    ?.toolCallId;
                  if (callId && generateImageCallIds.has(callId)) return <></>;
                }
                return part.dataRendererUI;
              default:
                return null;
            }
          }}
        </MessagePrimitive.GroupedParts>
        {/* 自动压缩进行中的状态行：只在过程面（含整条渲染的 full）挂载——压缩
            记录属于这一轮的过程，答案面在折叠面板之外，挂在那儿会露在线外、
            缩进也与工具行错开。内容流自己带 px-2 与 gap-1，这里不再补间距，
            状态行与相邻工具行同一套节奏。纯文本回答（没有过程零件）那条路径
            由 TurnSlot 把过程面一并挂出来，见 turn-summary 的 hasProcess */}
        {!onlyAnswer && <LiveCompactionBanner />}
        {/* 中止且没有任何可见内容：补一条与「已停止」同语义的黄色提示，
            否则消息体是空 div，只剩操作栏 */}
        {showEmptyStopped && (
          <Marker
            data-slot="aui-empty-stopped"
            className="text-xs text-amber-600 dark:text-amber-400"
          >
            <MarkerIcon>
              <CircleDashedIcon className="size-3.5" />
            </MarkerIcon>
            <MarkerContent>{t("chat.message.turnStopped")}</MarkerContent>
          </Marker>
        )}
        {/* 来源条/产物卡/检查点/错误/重试只归 answer 面（过程面重复渲染会出两套卡片） */}
        {!onlyProcess && (
          <>
            {/* 来源条：本轮 WebSearch/WebFetch 引用的 favicon 堆叠（贴正文，卡片区之前） */}
            <MessageSources />
            {/* 正文下方的生图大图：answer 面渲染，过程折叠后依然可见 */}
            <TurnGeneratedImages />
            {/* 交付物预览卡：正文引用/指令点名的交付文件与本机网页地址（预览卡在前） */}
            <MessagePreviewCards />
            {/* 文件变更摘要卡：本轮归属文件清单、审查与撤销入口 */}
            <MessageCheckpoint />
            {/* 轮尾截图卡：本轮驱动过浏览器的最终状态定格 */}
            <TurnShotCard />
            {/* 本轮 Agent 评论汇总卡（checkpoint 式）：详情仍在代码行内联 */}
            <AgentReviewSummary />
            <MessageError />
          </>
        )}
      </div>
  );

  // 过程面：不带消息根（避免同一消息出现两个 data-message-id / 重复注册
  // 顶锚点），也不带操作栏——它就是折叠轮里那块被收起的内容
  if (onlyProcess) {
    return (
      <div className="aui-assistant-message-root mx-auto flex w-full max-w-(--thread-max-width) flex-col px-2 pl-0">
        {content}
      </div>
    );
  }

  return (
    <MessagePrimitive.Root
      data-slot="aui_edit-composer-wrapper"
      className="aui-assistant-message-root group/assistant-message mx-auto flex w-full max-w-(--thread-max-width) flex-col px-2 pl-0 relative"
    >
      <MessageSelectToggle />
      {content}

      {actionBarSlot && (
        <div
          data-slot="aui_assistant-message-footer"
          // 操作栏绝对定位在 footer 内，footer 必须占住真实高度：此前用
          // h-7.5 -mb-7.5 把它折进下一条消息前的 24px 间隙，但操作栏按钮高
          // 32px、位置又下探到 40px 开外，下一条 user 气泡会直接贴上来甚至
          // 重叠（尤其是常显的最新轮，或 hover 上一条消息时）。保留 footer
          // 高度后，下一条消息从 footer 之后 24px 开始，气泡与操作栏/时间戳
          // 留出稳定间距；带停止/截断标记的消息仍排在其下方。
          // 只有真的画操作栏时才占这一格（判据见 actionBarSlot）：流式中的
          // 最新轮、切块中间件都不占，轮结束那一刻 footer 与操作栏一起出现。
          className="relative ml-2 min-h-7.5 overflow-visible"
        >
          <div className="absolute inset-x-0 top-0 flex h-7.5 items-center pt-1.5  my-4 mt-2">
            <AssistantActionBar />
          </div>
        </div>
      )}
      {showStoppedMarker && (
        <div className="ml-2">
          <StoppedMarker />
        </div>
      )}
      {showTruncationMarker && (
        <div className="ml-2">
          <TruncationStoppedMarker />
        </div>
      )}
    </MessagePrimitive.Root>
  );
};

/** 「···」菜单项共用的样式（导出/分叉同款） */
const MORE_ITEM_CLASS =
  "aui-action-bar-more-item hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm outline-none select-none";

/** 「分享此条」：以当前消息为唯一选中项进入分享选择模式 */
const ShareMessageItem: FC = () => {
  const t = useT();
  const messageId = useAuiState((s) => s.message.id);
  if (!messageId) return null;
  return (
    <ActionBarMorePrimitive.Item
      className={MORE_ITEM_CLASS}
      onClick={() => enterShareMode([messageId])}
    >
      <Share2Icon size="1em" className="size-4" />
      {t("chat.message.shareMessage")}
    </ActionBarMorePrimitive.Item>
  );
};

/** 「存为笔记」：把本轮回答写进资料库（按来源项目分文件夹，带 frontmatter） */
const SaveNoteItem: FC = () => {
  const text = useAuiState((s) =>
    s.message.content
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("\n")
      .trim(),
  );
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const cwd = useWorkspace();
  const [saving, setSaving] = useState(false);
  // useT 必须在提前 return 之前调用：语言切换时菜单项文案要跟着变
  const t = useT();
  if (!text) return null;
  const save = () => {
    // 点击时再查 map：会话摘要可能在组件首次渲染之后才到达，闭包里烘死
    // 的 cwd/project 会漏掉新会话
    const sessionId = threadId ? piSessionIdForThread(threadId) : undefined;
    const noteCwd =
      (sessionId ? piSessionCwdMap.get(sessionId) : undefined) ?? cwd;
    const noteProjectCwd = sessionId
      ? piSessionProjectMap.get(sessionId)
      : undefined;
    setSaving(true);
    void saveNoteFromText({
      text,
      cwd: noteCwd,
      projectCwd: noteProjectCwd,
      sessionId,
    }).finally(() => setSaving(false));
  };
  return (
    <ActionBarMorePrimitive.Item
      className={MORE_ITEM_CLASS}
      disabled={saving}
      onClick={() => {
        if (!saving) save();
      }}
    >
      <NotebookPenIcon size="1em" className="size-4" />
      {t("chat.message.saveAsNote")}
    </ActionBarMorePrimitive.Item>
  );
};

/**
 * 「分叉会话」（··· 更多操作菜单）：以本条消息为锚点把会话一分为二——新
 * 会话包含到这条消息为止的历史（同回合的工具收尾行由 sidecar 延展带上），
 * 下方的后续轮次不带入。锚点取投影稳定 id `pi-msg:<seq>`：未落盘的乐观
 * 消息（下标回退/乐观前缀 id）无从定位转录行，未绑定 sidecar 会话的本地
 * 草稿同理，两种情况都不显示入口。
 */
const ForkSessionItem: FC = () => {
  const t = useT();
  const messageId = useAuiState((s) => s.message.id);
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const [forking, setForking] = useState(false);
  const remoteId = threadId ? piSessionIdForThread(threadId) : undefined;
  const anchorSeq = /^pi-msg:(\d+)$/.exec(messageId ?? "")?.[1];
  if (!remoteId || !anchorSeq) return null;
  const fork = async () => {
    if (forking) return;
    setForking(true);
    try {
      const newId = await forkPiSession(remoteId, {
        upToSeq: Number(anchorSeq),
      });
      // 走 open-session 总线：base 壳统一 reload 列表后切到新会话
      requestOpenSession(newId);
    } catch (err) {
      toast.add({
        title: t("chat.message.forkFailed"),
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setForking(false);
    }
  };
  return (
    <ActionBarMorePrimitive.Item
      className={MORE_ITEM_CLASS}
      disabled={forking}
      onClick={() => void fork()}
    >
      <GitBranchIcon size="1em" className="size-4" />
      {t("chat.message.forkSession")}
    </ActionBarMorePrimitive.Item>
  );
};

const AssistantActionBar: FC = () => {
  const t = useT();
  // 纯分隔线消息（如历史重建的压缩分隔线）：不展示复制/重载等操作。
  // 错误占位（errorAttribution）虽是 data part，但渲染成实质内容卡——崩溃轮
  // 的消息本体可能只有它，操作栏（重试出口）必须照常出
  // 与 AssistantMessage 的 actionBarSlot 同一判据（那里的 footer 槽位跟着
  // 这里画不画走，两处改一处就会多出／少掉一格空白）
  const dividerOnly = useAuiState(
    (s) =>
      s.message.content.length > 0 &&
      s.message.content.every(
        (p) => p.type === "data" && p.name !== "errorAttribution",
      ),
  );
  // 只隐藏「本条消息还在流式输出」的操作栏；其他 turn 在跑不影响已完成
  // 消息的 ActionBar（排队/并行场景下每条已结束的对话都是独立可操作的）
  const selfRunning = useAuiState((s) => s.message.status?.type === "running");
  // 一轮回复会被拆成多条 assistant 消息（每次工具调用后继续生成都是新的
  // 一条），autohide 只认「线程最后一条」——中间消息 hover 时仍各自冒出
  // 操作栏。这里收紧为：仅「本轮收尾」的消息（跳过尾部压缩/模型切换分隔线
  // 之后，到下一条 user 之前没有别的正文）才挂操作栏，一轮只有一个。
  // 定位走缓存索引（O(1) 查表）：选择器在流式期间每次 store 通知都会对每条
  // 消息重跑，全量 findIndex 在长会话里是 O(消息数²)/chunk 的隐形热点
  const isTurnEnd = useAuiState((s) =>
    isTurnEndMessage(s.thread.messages, String(s.message.id)),
  );
  // 最新一轮的答案常显：assistant-ui 的 autohide 只认字面最后一条，尾部有
  // 压缩/模型切换分隔线时答案不是最后一条，沿用 not-last 会退化成悬停才出。
  // 更早的轮保持 not-last（悬停显示，一轮只有一个操作栏的既有口径）。
  const isLastTurn = useAuiState((s) => {
    const slot = parseTurnSlot(
      packTurnSlot(s.thread.messages, String(s.message.id)),
    );
    return slot?.isLastTurn ?? false;
  });
  if (dividerOnly || selfRunning || !isTurnEnd) return null;
  return (
    <ActionBarPrimitive.Root
      autohide={isLastTurn ? "never" : "not-last"}
      className="aui-assistant-action-bar-root text-muted-foreground animate-in fade-in col-start-3 row-start-2 -ml-1 my-4 flex gap-1 duration-200"
    >
      <ActionBarPrimitive.Copy asChild>
        <TooltipIconButton tooltip={t("chat.message.copy")}>
          <AuiIf condition={(s) => s.message.isCopied}>
            <CheckIcon
              size="1em"
              className="animate-in zoom-in-50 fade-in duration-200 ease-out"
            />
          </AuiIf>
          <AuiIf condition={(s) => !s.message.isCopied}>
            <CopyIcon
              size="1em"
              className=" animate-in zoom-in-75 fade-in duration-150"
            />
          </AuiIf>
        </TooltipIconButton>
      </ActionBarPrimitive.Copy>
      <ActionBarPrimitive.Reload asChild>
        <TooltipIconButton tooltip={t("chat.message.reload")}>
          <RefreshCwIcon size="1em" />
        </TooltipIconButton>
      </ActionBarPrimitive.Reload>
      <ActionBarMorePrimitive.Root>
        <ActionBarMorePrimitive.Trigger asChild>
          <TooltipIconButton
            tooltip={t("chat.message.moreActions")}
            className="data-[state=open]:bg-accent"
          >
            <MoreHorizontalIcon size="1em" />
          </TooltipIconButton>
        </ActionBarMorePrimitive.Trigger>
        <ActionBarMorePrimitive.Content
          side="bottom"
          align="start"
          sideOffset={6}
          className="aui-action-bar-more-content bg-popover text-popover-foreground data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:animate-out data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[8rem] overflow-hidden rounded-xl border p-1.5"
        >
          <SaveNoteItem />
          <ForkSessionItem />
          <ShareMessageItem />
          <ActionBarPrimitive.ExportMarkdown asChild>
            <ActionBarMorePrimitive.Item className={MORE_ITEM_CLASS}>
              <DownloadIcon size="1em" className="size-4" />
              {t("chat.message.exportMarkdown")}
            </ActionBarMorePrimitive.Item>
          </ActionBarPrimitive.ExportMarkdown>
        </ActionBarMorePrimitive.Content>
      </ActionBarMorePrimitive.Root>
      {/* 收尾时刻挂在操作栏行尾：旧轮操作栏本来就是 hover 才挂载，时间跟着
          一起出现；最新轮操作栏常显，时间单独由消息悬浮淡入 */}
      <AssistantFinishedAt />
      {/* <MessageTiming /> */}
    </ActionBarPrimitive.Root>
  );
};

/**
 * 回答收尾时刻：跟在操作栏按钮后面，随消息悬浮淡入（不占常驻视觉）。
 * 时刻取本轮台账的 end：新会话来自 sidecar 权威 turn_timing 行，直播轮由
 * TurnTimingRecorder 收尾补记；没有 turn_timing 的旧转录只能拿轮内最后一条
 * 转录行兜底（assistant 时间戳打在生成开始时），与真实收尾可能差几十秒。
 * 缺失就不显示，不拿当前时刻充数。
 *
 * 台账键在组件内部按需算：只有轮末消息的操作栏会挂它，轮中消息/过程面
 * 不重复跑 packTurnSlot。
 */
const AssistantFinishedAt: FC = () => {
  const scopedKey = useAuiState((s) => {
    const slot = parseTurnSlot(
      packTurnSlot(s.thread.messages, String(s.message.id)),
    );
    return slot ? scopedTurnKey(s.threads.mainThreadId, slot.turnKey) : "";
  });
  const endAt = useTurnEndAt(scopedKey);
  if (!endAt) return null;
  return (
    <MessageTimestamp
      at={endAt}
      variant="assistant"
      className="ml-2 self-center opacity-0 transition-opacity duration-150 group-hover/assistant-message:opacity-100 group-focus-within/assistant-message:opacity-100 motion-reduce:transition-none"
    />
  );
};
