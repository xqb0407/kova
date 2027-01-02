"use client";

// 轮次折叠（Codex 风格）：一轮 = 用户发消息 → 本次 loop 结束。轮结束后，
// 中间步骤（工具调用、思考、过程性正文）收起成一行工作摘要，保留用户气泡与
// 最终回答——收起的是过程不是结论，长会话里被砍掉的是 DOM 的大头（工具行 +
// 过程 markdown），草稿仍能从头读到尾（见 thread.tsx 的接线）。
//
// 摘要行同时是折叠开关：默认收起，点开回到完整消息流；展开状态再点收起。
// 用户手动开合是显式覆盖，自动策略（非最新轮收起）不再翻回去。

import { MessagePrimitive, useAuiState } from "@assistant-ui/react";
import { ChevronDownIcon } from "lucide-react";
import type { FC, ReactNode } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  createTurnFoldMemory,
  TurnFoldMemoryProvider,
} from "@/lib/panels/fold-expansion-memory";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { useT } from "@/lib/i18n";
import { AssistantMessage, AssistantWorkingIndicator } from "./assistant-message";
import {
  LiveCompactionBanner,
  useLiveCompactionOnLastMessage,
} from "./compaction-banner";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import {
  hasProcessContent,
  isGoalVerificationOnlyMessage,
  isModelChangeOnlyMessage,
  messageIndexById,
  packTurnSlot,
  packTurnSummary,
  packTurnTimingScope,
  parseTurnSlot,
  parseTurnSummary,
  resolveTurnSlotPresentation,
  type TurnSlotInfo,
} from "@/lib/panels/message-turns";
import {
  expandTurn,
  markTurnDefaultExpanded,
  clearTurnDefaultExpanded,
  getTurnTiming,
  noteTurnEnd,
  noteTurnStart,
  resolveObservedTurnTimingWrite,
  restartTurnTiming,
  scopedTurnKey,
  setTurnCollapsed,
  useTurnCollapsed,
  useTurnDurationMs,
} from "@/lib/panels/turn-collapse";
import { cn } from "@/lib/utils";
import { OdometerText } from "@/components/ui/odometer-number";
import { FOLD_ANIMATION_MS, FOLD_EASE } from "@/lib/motion/fold";
import { LiveElapsed, formatDuration } from "./turn-parts";

/**
 * 聊天视口（与 viewport-scroll-manager / message-window 同一选择器）。
 */
const VIEWPORT_SELECTOR = '[data-slot="aui_thread-viewport"]';

/**
 * 轮内「过程」区：Base UI Collapsible 的高度关键帧 + 同款缓动 + 动画期间钉住
 * 视口滚动，收起后面板整体卸载，DOM 收益与之前「直接不渲染」一致。
 *
 * 内层 fade 关掉（fade={false}）：与思考块同口径。opacity/transform/filter
 * 关键帧会把整块过程内容临时提升为合成层，Windows 分数 DPR + 宽列半像素原点
 * 下，层建立/销毁会让里面的工具块文字重栅格化，观感是展开时约 1px 的轻抖
 * （2026-12 复现；打开右侧面板把列宽降到 max-width 以下时消失）。
 *
 * 间距数学（消息组是 gap-y-6 的 flex 列）：root 用 -mt-6 抵消自己那一段
 * 间隙，内层 pt-6 计入动画高度。于是收起时净贡献 0（回答紧跟在摘要行下方
 * 24px，与不加包裹时完全一致），展开时行与过程之间视觉仍是 24px——两端都
 * 不跳；若把 padding 放 root 上，收起后会多出 24px 空档。
 */
const TurnProcess: FC<{
  collapsed: boolean;
  /** 轮次作用域键（折叠记忆按它隔离到本轮） */
  scopeKey: string;
  /** 入场（展开态）动画：流式期间关掉——面板此时是首次挂载且 collapsed 恒
   *  false，`data-open` 的入场关键帧会在挂载那一帧把面板从 0 高度拉出来，
   *  每轮开头都白抖一下。收起动画（轮末那一次）不受影响。 */
  animateOpen?: boolean;
  children: ReactNode;
}> = ({ collapsed, scopeKey, animateOpen = true, children }) => {
  // 内层折叠展开状态按本轮记忆：外层收起卸载内部组件后重新展开时，之前点开过的
  // 思考/工具组/工具行仍保持展开，不再「一闪变回默认收起」。
  const foldMemory = useMemo(() => createTurnFoldMemory(scopeKey), [scopeKey]);
  return (
    <Collapsible
      open={!collapsed}
      className="-mt-6"
      style={{ ["--animation-duration" as string]: `${FOLD_ANIMATION_MS}ms` }}
    >
      <CollapsibleContent
        fade={false}
        animateHeight={animateOpen}
        className="group/collapsible-content"
      >
        <div
          data-slot="aui_turn-process"
          className={cn(
            // overflow-hidden：挡掉消息尾部操作栏槽位（h-7.5 -mb-7.5）向下溢出的
            // 30px——Base UI 用面板 scrollHeight 当动画目标高度，不裁的话高度会
            // 量多一截，动画收尾时再跳回去。过程消息本来就没有操作栏（轮中不挂），
            // 裁剪不会切掉任何可见内容。
            "overflow-hidden pt-2",
            FOLD_EASE,
            "motion-reduce:animate-none",
            // 变量隔断：折叠高度只供面板的高度动画消费，继承到大型过程子树会在
            // 测量更新时让无关后代重算样式（折叠面板的通用做法）。
            "[--collapsible-panel-height:initial]",
            // 内层只做淡入淡出：slide/blur 会把文字整体压下再弹回、由糊变清，
            // 观感是「内容往下动了一下」（2026-12-23 用户报，检查点卡同口径）
          )}
        >
          <TurnFoldMemoryProvider value={foldMemory}>
            {children}
          </TurnFoldMemoryProvider>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
};

/**
 * 自动压缩状态行的「面板外」兜底挂载点：过程面板收起时面板内的挂载点整块
 * 卸载（keepMounted 默认 false），状态行跟着消失——压缩要跑几十秒，静默
 * 看起来就是卡死。间距与 TurnProcess 同款（-mt-6 抵消消息组 gap-y-6，
 * 内层 pt-2 给 8px 视觉距离），宽度与消息列对齐。
 */
const LiveCompactionOutsideFold: FC = () => (
  <div className="mx-auto w-full max-w-(--thread-max-width) -mt-6 px-2 pt-2">
    <LiveCompactionBanner />
  </div>
);

/**
 * 运行指示器的「面板外」兜底挂载点：运行中收起过程面板，会把「正在推演
 * 逻辑…」的点阵指示器连同过程整块收走（它本是过程面末尾的顶层叶子），
 * 界面看着像卡住——与压缩态状态行同法，收起时钉在面板外同一列；展开时
 * 照旧待在过程内容末尾，两处不同时存在（收起后面板整块卸载）。只有直播
 * 中的那条消息（status running）过闸：其余消息/压缩空窗期都不画，交给
 * 各自的状态行，不叠影。
 */
const LiveWorkingOutsideFold: FC = () => {
  // 与 GroupedParts 的 indicator="no-text" 同口径：只有运行中、且消息 parts 为空
  // 或末尾不是 text/reasoning 时才出这行——否则末尾正文已在流式里，展开态也
  // 不画它，兜底跟着不画。
  const active = useAuiState((s) => {
    if (s.message.status?.type !== "running") return false;
    const last = s.message.parts[s.message.parts.length - 1];
    return (
      last === undefined || (last.type !== "text" && last.type !== "reasoning")
    );
  });
  if (!active) return null;
  return (
    <div className="mx-auto w-full max-w-(--thread-max-width) -mt-6 px-2 pt-2">
      <AssistantWorkingIndicator />
    </div>
  );
};

/**
 * 消息槽（Codex 风格的三种呈现）：
 *  - 轮首：用户气泡照常，底下跟工作摘要行（本轮过程已收起时）
 *  - 轮末：最终回答照常渲染（折叠时也保留）
 *  - 轮中：折叠时不渲染（过程性消息整体不挂载）
 * 工具成图与思考/工具行同属过程面：折叠态整条卸载（长轮里的截图很重，收起
 * 后不该继续解码），展开即按原位显示。
 * 压缩分隔线一律归过程区（轮中/轮末同理，见 dividerOnly 分支）：收起态不在
 * 外部露线，展开后各条仍在它发生时的那条消息位置上
 * 编辑中的消息强制展开（thread.tsx 已把该条换成 EditComposer，这里把整轮
 * 放开，避免出现「编辑器孤零零挂在收起的过程里」）。
 */
export const TurnSlot: FC<{
  messageId: string;
  isEditing: boolean;
  children: ReactNode;
}> = ({ messageId, isEditing, children }) => {
  const packed = useAuiState((s) => packTurnSlot(s.thread.messages, messageId));
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  // 线程级运行中：轮内消息状态位有空窗（压缩期间没有消息在流），末轮的
  // 纯分隔线消息靠它判定「还在跑」——与 TurnWorkSummary 的 running 同款
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  const slot = useMemo(() => parseTurnSlot(packed), [packed]);
  const scopedKey = slot ? scopedTurnKey(threadId, slot.turnKey) : "";
  // 本条消息里有没有过程零件（工具/思考/分隔线等）：没有就不套过程面板。
  // 自动压缩进行中算「有过程」：状态行归过程面（见 compaction-banner 的
  // LiveCompactionBanner），纯文本回答这一轮没有过程零件，漏掉它横幅就无处
  // 可挂——只能退回答案面，露在折叠面板之外
  const liveCompaction = useLiveCompactionOnLastMessage();
  const hasProcess =
    useAuiState((s) => hasProcessContent(s.message.content)) || liveCompaction;
  // 轮内还在跑（末轮的空窗靠线程级 isRunning 兜住）：过程面强制展开，与
  // forced 分支同口径——跑的过程中过程内容必须看得见
  const streamingTurn = slot
    ? slot.turnRunning || (slot.isLastTurn && threadRunning)
    : false;
  // 默认收起（对齐 dsh-message-fold / Codex）：收的是"已经结束的中间步骤"，
  // 不是正在跑的那一步——跑的过程中旧步骤收起成一行，当前这条照常实时渲染
  // （见下方的拆分条件：流式中的轮末走 split 但过程面强制展开，正在跑的工具
  // 行看得见）。
  // 用户的显式开合优先，自动策略不翻回去。
  const collapsed = useTurnCollapsed(scopedKey, false);
  // 分支顺序是行为的一部分（锁在 resolveTurnSlotPresentation 的单测里）
  const presentation = slot
    ? resolveTurnSlotPresentation(slot, { isEditing, threadRunning })
    : null;
  // 模型切换/目标验收分隔线是轮间事件，不走过程折叠：收起态也必须看得见
  // （解释这一轮为什么换了模型、缓存为何重建；验收结果是否通过/下一步）。
  // 压缩线仍按过程记录收进折叠区。
  const alwaysVisible = useAuiState((s) => {
    const idx = messageIndexById(s.thread.messages, messageId);
    const message = idx >= 0 ? s.thread.messages[idx] : undefined;
    return message
      ? isModelChangeOnlyMessage(message) ||
          isGoalVerificationOnlyMessage(message)
      : false;
  });
  // 同轮相邻 assistant 块：前一条也是 assistant 时说明这是过程续块。它不吃
  // 消息组的 24px 间距——整条渲染（编辑态等）没有 TurnProcess 的 -mt-6 抵消，
  // 工具行与紧随的思考块之间会空出 24px（2026-12 实测反馈）。
  // 用户气泡后的首条回复前一条是 user，保持正常间距。
  const followsAssistant = useAuiState((s) => {
    const idx = messageIndexById(s.thread.messages, messageId);
    return idx > 0 && s.thread.messages[idx - 1]?.role === "assistant";
  });

  useEffect(() => {
    if (isEditing && scopedKey) expandTurn(scopedKey);
  }, [isEditing, scopedKey]);

  // 呈现面切换（full → split）会在一次提交里换掉答案面的节点：内容在阅读位置
  // 上方变矮一截。轮末已经不再走这条切换（流式期间就是 split，见下），剩下的
  // 是编辑态：编辑中整条渲染、退出编辑切回两面，同样会把内容顶走。聊天视口
  // 关掉了原生 scroll anchoring（globals.css），贴底时浏览器会把 scrollTop 夹
  // 到新上限、底部天然不动；但在上面读历史时没人补偿，正在读的文字会被整段
  // 推下去——观感就是"塌一下再贴回"。这里按内容高度差补一次 scrollTop。
  // 切换前的读数只能在提交前取：等 layout effect 跑起来，DOM 已经是新面了。
  const prevPresentationRef = useRef(presentation);
  const preSwitchViewportRef = useRef<{ top: number; height: number } | null>(
    null,
  );
  if (prevPresentationRef.current !== presentation) {
    const viewport =
      typeof document === "undefined"
        ? null
        : document.querySelector<HTMLElement>(VIEWPORT_SELECTOR);
    preSwitchViewportRef.current = viewport
      ? { top: viewport.scrollTop, height: viewport.scrollHeight }
      : null;
  }
  useLayoutEffect(() => {
    const prev = prevPresentationRef.current;
    if (prev === presentation) return;
    prevPresentationRef.current = presentation;
    const before = preSwitchViewportRef.current;
    preSwitchViewportRef.current = null;
    if (!before || prev !== "full" || presentation !== "split") return;
    const viewport = document.querySelector<HTMLElement>(VIEWPORT_SELECTOR);
    if (!viewport) return;
    const height = viewport.scrollHeight;
    const delta = height - before.height;
    // 只处理收缩；贴底那次的夹取由浏览器兜底，重复补偿会多退一截
    if (delta > -4) return;
    const maxTop = height - viewport.clientHeight;
    if (before.top >= maxTop - 1) return;
    viewport.scrollTop = Math.max(0, Math.min(maxTop, before.top + delta));
  }, [presentation]);

  if (!slot || !presentation) return <>{children}</>;
  if (presentation === "summary") {
    return (
      <>
        {children}
        {/* 一行一轮、常驻：任务一开始（用户发出消息）就有——运行中是「工作中 +
            计时」，结束变「已工作 X」；展开/收起后都在，能再点回去 */}
        <TurnWorkSummary slot={slot} scopedKey={scopedKey} collapsed={collapsed} />
      </>
    );
  }
  // 非最新轮、或「被手动中断」的轮末：拆成「过程（可收起）」+「回答正文（始终
  // 可见）」。最后一条消息里夹带的工具调用/思考归过程面，收起后不再漏在外面；
  // process 面与 answer 面在两种状态下位置都不变（只是面板开合），开合平滑、
  // 正文不会重挂。中断轮不参与"最新轮保持展开"（流已结束，可安全拆分）。
  // 流式中的轮末同样是这两面（过程面强制展开）：轮结束时只换面板开合，答案面
  // 原地不动——不重解析 markdown、不重建操作栏/产物卡，长回答在轮末不再
  // 「塌一下 + 重解析」。正文与工具的交错由切分保持：流式中关掉兜底（见
  // collectProcessTexts 注释），过程叙述始终留在过程面、排在工具行之前。
  // isAnswerTail：空闲/手动压缩在轮末留下一列独立的分隔线消息，轮末身份归
  // 分隔线，但答案面同样要拆出来——否则答案成了轮中消息，收起后连带消失
  // dividerOnly：纯分隔线消息没有答案面，不进拆分（空 answer 面会多留一个
  // 空节点），整条归过程区——收起隐藏，展开回它自己的位置
  if (presentation === "split") {
    return (
      <>
        {/* 没有过程零件的轮（纯文本回答）不套空面板：面板内层带 8px 内边距，
            收起后随内容消失，会让最常见的一问一答在轮末白抖一下。答案面在
            两个分支里都是同一个子位置，hasProcess 翻转不会让它重挂。 */}
        {hasProcess && (
          <TurnProcess
            collapsed={collapsed}
            scopeKey={scopedKey}
            animateOpen={!streamingTurn}
          >
            <AssistantMessage variant="process" />
          </TurnProcess>
        )}
        {/* 面板收着时状态行挂进面板等于看不见（面板整块卸载）：兜底挂在面板外
            的同一列里，位置就在过程区与答案正文之间 */}
        {collapsed && liveCompaction ? <LiveCompactionOutsideFold /> : null}
        {/* 只在有过程面时兜底：没有过程零件的轮（纯文本回答/首 token 前空消息）
            答案面自己会画 indicator（answerSideIndicator），再兜底就是两个
            「连接中...」叠在一起 */}
        {collapsed && hasProcess ? <LiveWorkingOutsideFold /> : null}
        <AssistantMessage variant="answer" />
      </>
    );
  }
  // 整条渲染：编辑中 / 并入续段轮首 / 压缩进行中的纯分隔线消息。后者此刻
  // 就是最新一条，横幅（正在压缩上下文… → 已压缩）是这一段唯一的进度反馈，
  // 静默几十秒的摘要生成没有提示会像卡死；判定同 TurnWorkSummary（轮内流
  // 状态为空窗，末轮要看线程级 isRunning）
  if (presentation === "full") {
    // 过程续块压掉消息组间距；pt-2 与 TurnProcess 内层同款，块间视觉距离
    // 稳定在 8px（而不是 24px）。首条回复不加，保留用户气泡后的呼吸感；
    // 轮首 user 消息（含并入续段）也保持正常间距。
    return followsAssistant && !slot.isTurnStart ? (
      <div className="-mt-6 pt-2">{children}</div>
    ) : (
      <>{children}</>
    );
  }
  // 模型切换/目标验收分隔线：轮间事件，收起态与流式态都常显（不走过程折叠）
  if (alwaysVisible) return <>{children}</>;
  // 正在进行的轮：过程默认展开，但跟随用户的折叠开关——收起后过程块整块卸载，
  // 只剩状态行的「工作中 N 秒」。
  // 合并成一条消息的时代，「正在跑的那一步可见」天然成立——轮末整条渲染，而一轮
  // 只有那一条消息。投影侧按 part 数切块后，一轮会有多条过程消息，不放开的话除
  // 末块外都会被默认收起（收起即整块卸载），跑的过程中只剩最后一块可见。
  // TurnProcess 根节点的 -mt-6 抵消消息组的 gap-y-6，所以块与块之间不多出间距。
  if (presentation === "forced") {
    return (
      <>
        {collapsed && liveCompaction ? <LiveCompactionOutsideFold /> : null}
        {collapsed ? <LiveWorkingOutsideFold /> : null}
        <TurnProcess collapsed={collapsed} scopeKey={scopedKey}>{children}</TurnProcess>
      </>
    );
  }
  // 轮中过程 / 压缩分隔线：包进可动画的过程区（收起时整块卸载）
  return (
    <>
      {collapsed && liveCompaction ? <LiveCompactionOutsideFold /> : null}
      {collapsed ? <LiveWorkingOutsideFold /> : null}
      <TurnProcess collapsed={collapsed} scopeKey={scopedKey}>{children}</TurnProcess>
    </>
  );
};

/** 一行工作摘要：耗时 · 工具 · 文件，兼作收起/展开开关 */

const TurnWorkSummary: FC<{
  slot: TurnSlotInfo;
  scopedKey: string;
  collapsed: boolean;
}> = ({ slot, scopedKey, collapsed }) => {
  const t = useT();
  // 高度动画结束前吞掉后续点击：连续开合会让过程面板与滚动锁各叠一套
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  // 自动收起（轮结束）也占住同一个窗口，避免用户刚好在那一刻点击叠加动画
  const prevCollapsed = useRef(collapsed);
  useLayoutEffect(() => {
    if (prevCollapsed.current === collapsed) return;
    prevCollapsed.current = collapsed;
    allowToggle.mark();
  }, [collapsed, allowToggle]);
  const packed = useAuiState((s) =>
    packTurnSummary(s.thread.messages, slot.turnKey),
  );
  const summary = useMemo(() => parseTurnSummary(packed), [packed]);
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  // 并入（steer）续段共用链首轮键的耗时台账：任务完成时间跨并入段累计，
  // 不再从「已并入当前回复」那一刻重新计时（用户实测反馈）。
  const timingScopedKey = useMemo(
    () => scopedTurnKey(threadId, summary.timingKey || slot.turnKey),
    [threadId, summary.timingKey, slot.turnKey],
  );
  // 耗时只看**本轮自己**是否还在流：threadRunning 是线程级标志，下一轮一开始
  // 它就为 true，拿它判会把所有历史轮的耗时一起判成"进行中"→ undefined，
  // 行面文案从「已工作 X」集体退回「本轮过程」（实测：发新消息后上一轮的
  // 大折叠时间变成本轮过程）。slot.turnRunning 只描述本轮。
  const durationMs = useTurnDurationMs(
    timingScopedKey,
    summary.timingEnd,
    slot.turnRunning,
    summary.timingStart,
  );

  // 「还在进行」看轮内流状态 + 线程状态（见 TurnSlot 的注释：线程级标志有空窗）
  const running = slot.turnRunning || (slot.isLastTurn && threadRunning);
  const ledgerTiming = getTurnTiming(timingScopedKey);
  const startedAt = ledgerTiming?.start;

  // 行面文案：中断/停止轮显示状态而不是耗时（workStatus.interrupted 口径）——
  // 「已工作 5 分」读起来像正常收尾，实际停在了半路。本轮 answerTail 带
  // data-stopped（用户手动停止 / 直播 abort）→「已停止」；消息里没有该 part 时
  // 用 sidecar turn_timing.interrupted 兜底；其余显示耗时，算不出耗时（旧转录、
  // 台账缺打点）时整行撤掉。
  // 不再有「已被新消息中断」：这类轮（continuedBySteer）的轮首走 full 渲染，
  // 且 answerTail=-1 没有可折叠过程，TurnWorkSummary 根本不会挂到它上面。
  const interrupted = slot.interrupted || ledgerTiming?.interrupted === true;
  // 并入续段的中间段：同一任务还没收尾，不显示「工作完成，用时」（累计值由
  // 链尾段承担）；只保留过程计数行/折叠开关，避免两行重复显示同一个总时长。
  const steerIntermediate = summary.followedBySteer;
  const label = steerIntermediate
    ? t("chat.turnSummary.processFallback")
    : interrupted
      ? t("chat.turnSummary.stopped")
      : durationMs === undefined
        ? null
        : t("chat.turnSummary.workedFor", { time: formatDuration(durationMs) });

  // 算不出工时时这一行会整行撤掉（见下方 early return），而它是这一轮唯一的
  // 展开开关：折叠默认收起、面板整块卸载，没有开关就等于把过程藏死。这类轮
  // 改成「默认展开」而不是写用户覆盖——覆盖是永久的，开关又不在了，用户再也
  // 撤不掉。
  // 判据用 label === null（这一行是否真的不存在），不能再用 durationMs ===
  // undefined：中断/停止轮即使算不出耗时也有状态行可点，按耗时缺失默认展开
  // 会平白把过程摊开。
  // 只在整条线程空闲后做：线程级 isRunning 有空窗（排队准备段、上一轮中止的
  // 收尾），空窗里「没有状态行 + 已结束」会同时成立，提前展开等于替这一轮
  // 留下了不该有的展开态。
  useEffect(() => {
    if (threadRunning || running) return;
    // 状态行在场（有耗时或中断文案）就有开关，撤销「没开关」时的临时展开
    if (label !== null) {
      clearTurnDefaultExpanded(scopedKey);
      return;
    }
    if (!summary.hasProcess) return;
    markTurnDefaultExpanded(scopedKey);
  }, [threadRunning, running, label, summary.hasProcess, scopedKey]);
  // 状态行（成熟聊天端的 AssistantHistoryStatus 口径）：文字在上、一条 1px 贯穿
  // 细线在下。线本身两种状态都有（运行中 / 结束），区别只在运行中的那条原本
  // 还带一道 2s 循环的扫光——扫光已去掉，只留静态线：线负责分隔轮次，
  // 「在跑」由行首的转圈图标和「工作中 N 秒」表达。
  // 运行中可折叠：与「已工作」那行同一个开关，收起后过程面整块卸载，只留这一
  // 行读秒（2026-12-23 反馈：折叠要能折到底）。真有过程零件才给开关，首 token
  // 前没有可收的东西，按钮会变成「点了没反应」的假开关。
  // 首 token 前只有「连接中」：这行也不占位，避免两个 loading 叠在一起；内容
  // 一出现摘要行再出现，计时台账也在内容出现时才打点。
  if (running && !summary.hasContent) return null;
  if (running) {
    const runningBody = (
      <>
        <span className="tabular-nums">
          {steerIntermediate ? (
            t("chat.turnSummary.processFallback")
          ) : (
            <LiveElapsed running startedAt={startedAt} />
          )}
        </span>
        {summary.hasProcess ? (
          <ChevronDownIcon
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-(--animation-duration) motion-reduce:transition-none",
              FOLD_EASE,
              collapsed ? "-rotate-90" : "rotate-0",
            )}
            aria-hidden
          />
        ) : null}
      </>
    );
    return (
      <div
        data-slot="aui_turn-summary"
        // 与「已工作 N 秒」那条摘要行同款：无分隔线、无额外下距，只有文字行
        // 本身的 py-0.5。状态差异由读秒文案表达，不为「在跑」再叠一条线和
        // 一段 padding——多出来的间距会和组内 gap 叠加成一条空缝
        className="relative mx-auto -mt-3 w-full max-w-(--thread-max-width) px-2"
        style={{ ["--animation-duration" as string]: `${FOLD_ANIMATION_MS}ms` }}
      >
        {summary.hasProcess ? (
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => {
              if (!allowToggle()) return;
              setTurnCollapsed(scopedKey, !collapsed);
            }}
            className={cn(
              "text-muted-foreground hover:text-foreground group/turn-summary flex w-fit cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-sm transition-colors",
              "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
            )}
          >
            {runningBody}
          </button>
        ) : (
          <div className="text-muted-foreground flex w-fit cursor-default items-center gap-1.5 rounded-md py-0.5 text-sm">
            {runningBody}
          </div>
        )}
      </div>
    );
  }

  // 已结束的轮只在「真有过程可展开」时占位——纯聊天轮（无思考、无工具）
  // 过程面是空的，耗时再准也留不下内容，那就整行撤掉，而不是留一个点开
  // 空白的开关等用户刷新页面
  if (!summary.hasProcess) return null;
  // 中断/停止轮有状态文案可显示，不依赖耗时；正常轮才算不出工时撤行
  if (label === null) return null;

  return (
    <div
      data-slot="aui_turn-summary"
      className="relative mx-auto -mt-3 w-full max-w-(--thread-max-width)"
      // 动画时长变量落在行容器上：chevron 的 transition 与过程区高度动画同拍
      style={{ ["--animation-duration" as string]: `${FOLD_ANIMATION_MS}ms` }}
    >
      <div className="px-2">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => {
            if (!allowToggle()) return;
            setTurnCollapsed(scopedKey, !collapsed);
          }}
          className={cn(
            "text-muted-foreground hover:text-foreground group/turn-summary flex w-fit cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-sm transition-colors",
            "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
          )}
        >
          {/* 耗时里的数字走里程表：运行中的读秒与收尾后的「已工作」同一套滚动 */}
          <span className="tabular-nums">
            <OdometerText text={label} />
          </span>
          {/* 收起时右指、展开时下指：与过程区的高度动画同一时长/缓动（reasoning 同款） */}
          <ChevronDownIcon
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-(--animation-duration) motion-reduce:transition-none",
              FOLD_EASE,
              collapsed ? "-rotate-90" : "rotate-0",
            )}
            aria-hidden
          />
        </button>
      </div>
    </div>
  );
};

/**
 * 直播耗时打点：末轮出现时记开始、不再"进行中"时补记结束。
 * 为什么要自己记结束：框架的流式计时在取消/中断路径不 finalize（manual stop 后
 * metadata.timing 缺失），只靠它会让停止的轮显示成「本轮过程」。
 * 历史装载的时间戳在 loadPiHistory 里播种，优先于这里的观测值。
 */
export const TurnTimingRecorder: FC = () => {
  // 打包成原始值：耗时作用域键（并入续段=链首轮键）+ 是否"还在进行"（轮内有
  // 消息在流，或最新轮且线程在跑）+ 链上实质内容条数。条数是判定"真的重跑"的
  // 基线：排队项接棒（含「立即发送」）时线程会被下一轮 agent_start 拉回
  // running，而末轮还是上一条——但内容条数没涨，不能据此重开计时（见
  // resolveObservedTurnTimingWrite）。只数非纯 data 的 assistant 消息：压缩/
  // 模型切换分隔线会在轮末追加，不算重跑。
  // 并入（steer）续段沿用链首键：键不变化 → 不会在并入时 noteTurnEnd 旧键、
  // 新键从零开始，完成时间因此跨并入段累计。
  const lastTurnInfo = useAuiState((s) =>
    packTurnTimingScope(s.thread.messages, s.thread.isRunning),
  );
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const prevRef = useRef({ key: "", contentCount: 0 });
  useEffect(() => {
    const [key, liveFlag = "0", countText = "0"] = lastTurnInfo.split("|");
    if (!key) return;
    const contentCount = Number(countText) || 0;
    const scoped = scopedTurnKey(threadId, key);
    // 换轮了：上一轮若还在进行中就被换下（steer / 排队项插入），给它补记结束
    if (prevRef.current.key && prevRef.current.key !== key) {
      noteTurnEnd(
        scopedTurnKey(threadId, prevRef.current.key),
        Date.now(),
        prevRef.current.contentCount,
      );
    }
    prevRef.current = { key, contentCount };
    const action = resolveObservedTurnTimingWrite(
      getTurnTiming(scoped),
      liveFlag === "1",
      contentCount,
    );
    if (action === "end") {
      noteTurnEnd(scoped, Date.now(), contentCount);
    } else if (contentCount > 0) {
      // 计时从 AI 首条实质内容起算：连接中阶段不 start，内容出现才开表
      if (action === "start") noteTurnStart(scoped, Date.now());
      else if (action === "restart") restartTurnTiming(scoped, Date.now());
    }
  }, [lastTurnInfo, threadId]);
  return null;
};
