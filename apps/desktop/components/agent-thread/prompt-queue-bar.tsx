"use client";

import { useAui, useAuiState } from "@assistant-ui/react";
import {
  usePiController,
  usePiQueue,
  restoreQueueItemsToComposer,
  type PiQueueEntry,
  type SteerDelivery,
} from "@/lib/pi/pi-runtime";
import { previewQueueContent, queueRowPresentation } from "@/lib/pi/queue-preview";
import { isImageMimeOk } from "@/lib/attachments/prompt-attachments";
import {
  isPausedHiddenInternalQueue,
  pausedHiddenInternalLabel,
  mergeQueueRows,
  visibleMoveTargetIndex,
  withoutInternalReportEntries,
  withoutSteerDeliveryIds,
} from "@/lib/pi/queue-rows";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  GripVerticalIcon,
  ImageIcon,
  Loader2Icon,
  MergeIcon,
  MessageSquareTextIcon,
  PaperclipIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  QuoteIcon,
  Trash2Icon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FC,
} from "react";
import {
  DirectiveText,
  directiveChipVariants,
} from "@/components/assistant-ui/elements/directive-text.aui";
import { toast } from "@/components/ui/toast";
import { armPromoteAnchor, clearPromoteAnchor } from "@/lib/ui/promote-anchor";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import {
  FOLD_ANIMATION_MS,
  FOLD_DURATION_STYLE,
  FOLD_EASE,
} from "@/lib/motion/fold";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

// DirectiveText 运行时签名就是 ({ text })（memo 导出被放宽成 TextMessagePartComponent
// 才要求 part），排队条只有纯文本无 part，收窄回真实签名
const QueueDirectiveText = DirectiveText as unknown as FC<{ text: string }>;

/** 队列行拖拽载荷 MIME：与文件树/会话拖拽、附件拖入隔离开 */
const QUEUE_DRAG_MIME = "application/x-kova-queue-item";

/** 注入消息上屏后，「已并入」打勾再停留多久 */
const STEER_CONFIRM_MS = 1000;

/** steer 计时器的情形：只有气泡已上屏才排确认表；其余情况不排表，
 *  等消息上屏、回队或切线程，绝不按固定时长撤 ghost。 */
type SteerTimerKind = "confirm" | "none";

/** 队列行交互集合：行内只发意图，busy 门闩/状态清理都留在父组件。 */
type QueueRowActions = {
  move(id: string, direction: "up" | "down"): void;
  cancel(id: string): void;
  promote(id: string): void;
  steer(item: PiQueueEntry, index: number): void;
  edit(item: PiQueueEntry): void;
  dragStart(item: PiQueueEntry, event: React.DragEvent<HTMLElement>): void;
  dragEnd(): void;
  dragOver(item: PiQueueEntry, event: React.DragEvent<HTMLElement>): void;
  dragLeave(item: PiQueueEntry, event: React.DragEvent<HTMLElement>): void;
  drop(item: PiQueueEntry, event: React.DragEvent<HTMLElement>): void;
};

/** 一条「已并入」确认：按条目存列表，连续并入多条时互不覆盖。 */
type SteerFlash = {
  item: PiQueueEntry;
  /** 原队列下标：条目被 queue_update 摘掉后，ghost 仍插回原位置显示打勾 */
  index: number;
  phase: "injecting" | "done";
  /** 已经看到注入消息上屏（决定打勾何时可以撤） */
  revealed: boolean;
};

/**
 * prompt 排队条（composer 上方）——迁移 4a：数据源 = react-pi state.queue
 * （sidecar queue_update 事件驱动，条目 id = 真实 reqId）。扁平样式：单块
 * 浅色面板 = 可折叠头部（「N 条排队中 ⌄」）+ 纯文本条目行（无卡片边框/
 * 序号，hover 出逐项操作），参考 2026-10-31 用户给的样式稿。
 *
 * 头部操作：
 *  - 折叠/展开（⌄）：只收起条目列表，头部常驻（暂停/清空随时可用）；
 *    视图偏好在会话内保留，不随线程切换重置
 *  - 暂停/继续（v3.1）：冻结/解冻自动派发——当前轮自然跑完，之后不开下一轮；
 *    恢复由 sidecar 原生接力接棒（kickQueueDrain 补工人槽，顺序与队列一致）。
 *    状态随 queue_update/快照回流，暂停中刷新后仍保持
 *  - 清空（垃圾桶）：取消全部排队项，不回填（与单条删除同语义）
 * 条目操作（hover 显示）：
 *  - 拖动排序：行首 Grip 手柄把 drop 转成 sidecar queue_move；上移/下移保留
 *    作为键盘/触屏回退
 *  - 上移/下移（v3.1）：调整派发顺序（sidecar moveEntry，队首/队尾自动隐藏）
 *  - 编辑（v3.1）：从队列移除并把内容（文本+图片）退回输入框，在 composer
 *    里改完重新发送（重发走正常排队车道，排到队尾——位置让位给简单可靠）；
 *    带「询问」引用的条目回填成 composer 的引用预览，而不是裸 `>` 文本
 *  - 并入当前回复（steer）：注入活跃轮，不中止本轮；点击后行内先显示
 *    「并入中」，受理后显示「等待并入」，等对应的 user 气泡出现
 *    在消息流后打勾并收起（ghost 行保证空窗里 bar 不消失）
 *  - 立即发送（promote）：中止当前轮、该项插队马上执行（暂停中隐式恢复）
 *  - 删除（cancel）：取消排队项，不执行不回填（想改内容走编辑）
 *
 * 「询问」引用的队列展示：sidecar 队列项 text 是含 Markdown 引用块的 prompt
 * 原文；行内只出「询问」徽标 + 用户正文，不重复引用原文（parse 见
 * lib/pi/queue-preview）。
 * 排队中的消息不进消息列表（sidecar 调度后才落盘转录）——react-pi 原生满足
 * 「调度前不显示气泡」，无需旧链路的 remove/reveal 信号同步。
 *
 * 刷新接力泵（收敛版）：运行轮重挂由 connect + 快照自愈承担（迁移阶段 3）；
 * 队列非空时订阅保活（见 usePiRuntime），sidecar 串行链派发的下一轮
 * agent_start 原生可见——泵只剩一种场景：sidecar 重启后无链节的孤儿队列
 * （暂停恢复不走泵：sidecar 原生接力补槽派发，链节在场时泵被
 * hasPromptChain 守卫拦住，天然互不干扰）。挂载/快照恢复（队列从空变非空）
 * 与运行态下降沿时探测：线程空闲且队列非空且未暂停 → queue_pop（sidecar
 * 守卫暂停位 + isTurnBusy + hasPromptChain 三保险，链节在时绝不误弹）→
 * 弹出队首按原载荷直发重发（文本+图片附件，绕开 composer 共用车道防幽灵
 * pending）。暂停位变化也进探测键：恢复瞬间若接力槽尚未建起（事件在途），
 * 键不含 paused 的话泵不会重新探测。
 */
export const PromptQueueBar: FC = () => {
  const aui = useAui();
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  // 意图 store 按 pi sessionId 记账（ThreadController 同一口径）；草稿线程
  // 还没有 sessionId 时回退 mainThreadId。
  const sessionId = useMainSessionId();
  // 「立即发送」的接管基线：点击时最后一条**用户**消息的 id。新气泡上屏后
  // 用户 id 必变；assistant 占位同帧出现也不影响（见 lib/ui/promote-anchor）。
  const lastUserId = useAuiState((s) => {
    for (let i = s.thread.messages.length - 1; i >= 0; i -= 1) {
      const message = s.thread.messages[i];
      if (message?.role === "user") return String(message.id);
    }
    return null;
  });
  // 运行态不订阅渲染值：下降沿（泵孤儿队列）在下方订阅控制器逐次观察；
  // 泵内部自己读 aui.thread.getState().isRunning。渲染值会被 React 批处理
  // 合并，本轮收尾与下一轮立即派发同批到达时看不到 false 瞬间。
  const controller = usePiController();
  const { queue, deliveries, cancel, promote, steer, pop, resend, pause, resume, move, clear } =
    usePiQueue();
  const paused = queue.paused;
  const items = queue.followUp;
  // 并入投递等待行：独立于普通队列。同 id 的普通队列行在等待行存在时隐藏，
  // 避免「提交中 + 排队中」出现两份；回队/气泡接管后由控制器移除等待行。
  const deliveryRows = deliveries.filter(
    (delivery) =>
      delivery.phase !== "cancelled" && delivery.phase !== "rejected",
  );
  const deliveryIds = new Set(
    deliveryRows.map((delivery) => delivery.requestId),
  );
  const queueItems = withoutInternalReportEntries(
    withoutSteerDeliveryIds(items, deliveryIds),
  );
  const [busy, setBusy] = useState(false);
  // 折叠态：只收条目列表，头部（暂停/清空）常驻
  const [open, setOpen] = useState(true);
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  // hover 跑马灯：条目文本溢出时，hover 触发横向滚动到末端停住
  //（--queue-marquee-shift = 溢出像素，滚速 22px/s，keyframes 见 styles/animate.css）
  const [marqueeId, setMarqueeId] = useState<string | null>(null);
  const [marqueeShift, setMarqueeShift] = useState(0);
  const [marqueeDuration, setMarqueeDuration] = useState(0);
  // 拖动排序：源行 / 当前悬停的落点行（目标行整圈高亮）
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  /**
   * 并入当前回复的逐条反馈（列表，不是单槽）：连续并入多条时每条都保留
   * 自己的 ghost/打勾，后一条不会覆盖前一条。
   * - injecting：点了并入，正在等 sidecar 注入完成（图片归一化可能 1-2s）；
   * - done：注入已受理，显示等待并入；注入的 user 消息要等本轮落盘/快照才
   *   上屏，期间即使 sidecar 已把队列项摘掉，也用 ghost 行把等待提示留在原位，
   *   直到该条注入的 steeredNote 消息出现，再停留 STEER_CONFIRM_MS。
   */
  const [steerFlashes, setSteerFlashes] = useState<SteerFlash[]>([]);
  const inFlightSteers = useRef(new Set<string>());
  const [deferredIds, setDeferredIds] = useState<string[]>([]);
  useEffect(() => {
    setDeferredIds((ids) => {
      const live = ids.filter((id) => items.some((item) => item.id === id));
      return live.length === ids.length ? ids : live;
    });
  }, [items]);
  const waitingIds = steerFlashes.filter((flash) => !flash.revealed).map((flash) => flash.item.id);
  // 返回原始字符串切片：流式 token 更新不触发队列条重渲。
  const confirmedIds = useAuiState((state) => {
    if (!waitingIds.length) return "";
    const ids = new Set<string>();
    for (const message of state.thread.messages) {
      if (message.role !== "user") continue;
      for (const part of message.content) {
        if (part.type !== "data" || part.name !== "steeredNote") continue;
        const id = (part.data as { requestId?: string } | null)?.requestId;
        if (id && waitingIds.includes(id)) ids.add(id);
      }
    }
    return ids.size ? JSON.stringify([...ids]) : "";
  });
  const steerTimersRef = useRef(new Map<string, number>());
  /** 计时器情形：只有 confirm / none；deadline 只在气泡上屏时排一次 */
  const steerTimerKindsRef = useRef(new Map<string, SteerTimerKind>());
  const clearSteerTimers = useCallback(() => {
    for (const timer of steerTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    steerTimersRef.current.clear();
    steerTimerKindsRef.current.clear();
  }, []);

  /** 排序、清空等整队操作共用门闩；并入请求按条目防重。 */
  const act = async (fn: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    try {
      await fn();
      return true;
    } catch {
      // 无活跃轮可并入等拒绝：条目原位保留，快照下一次广播对齐
      return false;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!confirmedIds) return;
    const ids = new Set<string>(JSON.parse(confirmedIds));
    setSteerFlashes((current) => current.map((flash) =>
      ids.has(flash.item.id) ? { ...flash, revealed: true } : flash,
    ));
  }, [confirmedIds]);

  // 逐条计时：只有气泡已经上屏才排确认表（停留 1s 后撤 ghost）。
  // 条目已摘、气泡未上屏时不排任何计时器：等消息上屏或回队，绝不按固定时长
  // 撤条（宿主轮/子代理收敛跑多久都不影响）。侧车 findUnansweredSteers 会把
  // 未回应的注入回队，此时条目重新出现、ghost 自然让位；条目仍在时真实队列行
  // 已由 mergeQueueRows 渲染，不需要兜底计时。
  useEffect(() => {
    const timers = steerTimersRef.current;
    const kinds = steerTimerKindsRef.current;
    const kindFor = (flash: SteerFlash): SteerTimerKind =>
      flash.revealed ? "confirm" : "none";
    const setTimer = (id: string, kind: SteerTimerKind, delay: number) => {
      const existing = timers.get(id);
      if (existing !== undefined) window.clearTimeout(existing);
      kinds.set(id, kind);
      timers.set(
        id,
        window.setTimeout(() => {
          timers.delete(id);
          kinds.delete(id);
          setSteerFlashes((current) =>
            current.filter((candidate) => candidate.item.id !== id),
          );
        }, delay),
      );
    };
    for (const flash of steerFlashes) {
      if (flash.phase !== "done") continue;
      const kind = kindFor(flash);
      if (kind === "none") {
        // 等待消息上屏/回队：清掉按旧情形残留的计时器，不排新表。
        const existing = timers.get(flash.item.id);
        if (existing !== undefined) {
          window.clearTimeout(existing);
          timers.delete(flash.item.id);
          kinds.delete(flash.item.id);
        }
        continue;
      }
      if (kinds.get(flash.item.id) !== kind) {
        setTimer(flash.item.id, kind, STEER_CONFIRM_MS);
      }
    }
    const flashedIds = new Set(steerFlashes.map((flash) => flash.item.id));
    for (const [id, timer] of [...timers]) {
      if (!flashedIds.has(id)) {
        window.clearTimeout(timer);
        timers.delete(id);
        kinds.delete(id);
      }
    }
  }, [steerFlashes]);
  useEffect(() => () => clearSteerTimers(), [clearSteerTimers]);

  // 条目被并入后如果又被回队（注入未被本轮回应），撤掉打勾恢复队列行。
  // 逐条判定：A 被回队不影响 B 的 ghost。
  const steerGhostSeenRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const liveIds = new Set(items.map((item) => item.id));
    const seen = steerGhostSeenRef.current;
    const requeued: string[] = [];
    for (const flash of steerFlashes) {
      if (!liveIds.has(flash.item.id)) {
        seen.add(flash.item.id);
      } else if (seen.has(flash.item.id)) {
        requeued.push(flash.item.id);
      }
    }
    if (requeued.length === 0) return;
    for (const id of requeued) seen.delete(id);
    setDeferredIds((ids) => [...new Set([...ids, ...requeued])]);
    setSteerFlashes((current) =>
      current.filter((flash) => !requeued.includes(flash.item.id)),
    );
  }, [steerFlashes, items]);

  // 拖动中条目被取消/派发/并入掉：源行与落点高亮一起收掉，别留残影。
  useEffect(() => {
    if (draggingId && !items.some((item) => item.id === draggingId)) {
      setDraggingId(null);
    }
    if (dropId && !items.some((item) => item.id === dropId)) {
      setDropId(null);
    }
  }, [items, draggingId, dropId]);

  // 切会话/线程：并入确认与拖拽状态都属于旧线程，不能带到新线程的队列条。
  // useLayoutEffect：切线程的同一次提交里就清掉，避免旧线程的 ghost/打勾
  // 在新线程闪一帧。
  useLayoutEffect(() => {
    clearSteerTimers();
    setSteerFlashes([]);
    steerGhostSeenRef.current.clear();
    inFlightSteers.current = new Set();
    setDeferredIds([]);
    setDraggingId(null);
    setDropId(null);
    setMarqueeId(null);
  }, [threadId, clearSteerTimers]);

  const handleSteer = async (item: PiQueueEntry, index: number) => {
    const pending = inFlightSteers.current;
    if (busy || index < 0 || pending.has(item.id)) return;
    pending.add(item.id);
    setDeferredIds((ids) => ids.filter((id) => id !== item.id));
    // 同一条目可能「并入→回队→再并入」：旧计时器与旧 kind 一并清掉——
    // 只清 timer 不清 kind 的话，残留的同名 kind 会挡住新 flash 的首次排表
    const staleTimer = steerTimersRef.current.get(item.id);
    if (staleTimer !== undefined) {
      window.clearTimeout(staleTimer);
      steerTimersRef.current.delete(item.id);
      steerTimerKindsRef.current.delete(item.id);
    }
    setMarqueeId(null);
    setDraggingId(null);
    setDropId(null);
    setSteerFlashes((current) => [
      ...current.filter((flash) => flash.item.id !== item.id),
      {
        item,
        index,
        phase: "injecting",
        revealed: false,
      },
    ]);
    try {
      await steer(item.id, item);
    } catch (error) {
      if (pending !== inFlightSteers.current) return;
      setSteerFlashes((current) =>
        current.filter((flash) => flash.item.id !== item.id),
      );
      if (String(error).includes("no active turn to steer into") &&
          controller.getState().queue.followUp.some((entry) => entry.id === item.id)) {
        setDeferredIds((ids) => [...new Set([...ids, item.id])]);
      } else {
        toast.error("未能并入当前回复，请查看排队状态");
      }
      return;
    } finally {
      pending.delete(item.id);
    }
    if (pending !== inFlightSteers.current) return;
    setSteerFlashes((current) =>
      current.map((flash) =>
        flash.item.id === item.id ? { ...flash, phase: "done" } : flash,
      ),
    );
  };

  // 接力泵（见头注）：pumpingRef 防重入（内含 await 链）。queue_pop 的
  // sidecar 三保险让误弹不可能——暂停中/链节仍在/轮在跑时 popped 恒为 null。
  const pumpRef = useRef<() => Promise<void>>(async () => {});
  const pumpingRef = useRef(false);
  pumpRef.current = async () => {
    if (!aui || !threadId || pumpingRef.current) return;
    if (queue.paused) return;
    if (queue.steering.length === 0 && queue.followUp.length === 0) return;
    pumpingRef.current = true;
    try {
      // 在跑轮（含链节盲派发的下一轮）：订阅保活下事件原生可见，无需泵
      if (aui.thread.getState().isRunning) return;
      const popped = await pop();
      if (!popped) return;
      // 直发重发（controller.queueResend）：带原载荷图片附件，且绕开 composer
      // 共用车道——弹出后前端队列条与 sidecar 引擎可能短暂分歧（空快照事件
      // 在途），composer 车道会把重发误判进排队压出 pending 幽灵。撞竞态轮
      // （线程又忙了）时 isQueuedSend 照常接管续排队，语义不变
      await resend(popped);
    } catch (err) {
      // 通道异常：下一次下降沿/队列变化再试；留痕防"泵凭空失效"无从排查
      console.warn("[queue-pump] dispatch failed", String(err));
    } finally {
      pumpingRef.current = false;
    }
  };

  // 队列非空即探测（覆盖挂载/线程切换/快照恢复采纳孤儿队列/队列增长/暂停位
  // 翻转）；全空时 key 归零不触发。泵内部有暂停位与 sidecar 双重守卫，多触发无害
  const queueKey = `${queue.steering.length}:${queue.followUp.length}:${
    queue.followUp[0]?.id ?? ""
  }:${paused ? 1 : 0}`;
  useEffect(() => {
    if (queueKey === "0:0::0") return;
    void pumpRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queueKey]);

  // 运行态下降沿：链节派发由订阅保活原生覆盖；泵兜孤儿队列。不比较渲染值——
  // 本轮收尾与下一轮立即派发会被 React 合并进同一次渲染，组件看不到 false
  // 瞬间；直接订阅控制器通知逐次观察状态提交，边沿不丢。
  // busy 判定与框架 thread.isRunning 同口径（isPiStateBusy）：runStatus 之外
  // 还看压缩/重试——轮前压缩时 runStatus 可能已是 idle 但轮还没真正结束。
  const wasRunningRef = useRef(false);
  useEffect(() => {
    if (!threadId) return;
    return controller.subscribe(() => {
      const s = controller.getState();
      const busy =
        s.runStatus === "running" || s.compaction.active || s.retry.active;
      const was = wasRunningRef.current;
      wasRunningRef.current = busy;
      if (was && !busy) {
        void pumpRef.current();
      }
    });
  }, [controller, threadId]);

  if (!threadId) return null;

  // 进场实测溢出量，超出才起跑马灯（scrollWidth 在 truncate 态也量到完整内容宽）
  const startMarquee =
    (id: string) => (event: React.MouseEvent<HTMLDivElement>) => {
      const viewport = event.currentTarget;
      const inner = viewport.firstElementChild as HTMLElement | null;
      if (!inner) return;
      const dist = inner.scrollWidth - viewport.clientWidth;
      if (dist <= 2) {
        setMarqueeId(null);
        return;
      }
      setMarqueeShift(dist);
      setMarqueeDuration(Math.min(45, Math.max(3, dist / 22)));
      setMarqueeId(id);
    };

  // 「已并入」打勾的 ghost：sidecar 的 queue_update 可能已经把条目摘掉，
  // 但用户需要看见打勾这一下；按各自原下标插回。服务端已下发同 id 的投递
  // 等待行时，等待行接管展示，ghost 让位（避免两行）。
  const rows = mergeQueueRows(
    queueItems,
    steerFlashes.filter((flash) => !deliveryIds.has(flash.item.id)),
  );
  // 只有内部自动续轮报告（不可见队列行）且队列被暂停（如 Stop 后冻结）时，
  // 仍露出一个最小暂停条提供「继续」，否则报告会卡在看不见的队列里。
  const pausedHiddenOnly = isPausedHiddenInternalQueue(
    items,
    paused,
    queueItems.length,
    deliveryRows.length,
  );
  const hasRows =
    rows.length > 0 || deliveryRows.length > 0 || pausedHiddenOnly;
  const activeSteerFlash =
    steerFlashes.length > 0 ? steerFlashes[steerFlashes.length - 1] : null;

  // 队列行的交互集合：行内只发意图，busy 门闩/状态清理都留在父组件。
  const rowActions: QueueRowActions = {
    move: (id, direction) => {
      // queueItems 隐藏了投递等待行；sidecar 的 toIndex 仍按完整 items 定位。
      const toIndex = visibleMoveTargetIndex(items, queueItems, id, direction);
      if (toIndex === undefined) return;
      void act(() => move(id, toIndex));
    },
    cancel: (id) => void act(() => cancel(id)),
    promote: (id) => {
      // 登记「这一条上屏时直接钉到顶部锚点」：框架的顶部锚点要等回复消息出现
      // 才成立，不提前接管就是「气泡先落底部、等首个 token 再平滑拉上去」
      const threadKey = sessionId ?? threadId;
      if (threadKey) armPromoteAnchor(threadKey, lastUserId, id);
      void act(async () => {
        try {
          await promote(id);
        } catch (error) {
          // RPC 失败：这条不会起跑，撤掉意图，别让下一次发送误用；
          // 按 armId 只清本次登记（更新的发送/同基线的并发发送不受影响）
          if (threadKey) {
            clearPromoteAnchor(threadKey, { armId: id });
          }
          throw error;
        }
      });
    },
    steer: (item, index) => void handleSteer(item, index),
    edit: (item) =>
      void act(async () => {
        await cancel(item.id);
        await restoreQueueItemsToComposer(aui, [item]);
      }),
    dragStart: (item, event) => {
      event.stopPropagation();
      event.dataTransfer.setData(QUEUE_DRAG_MIME, item.id);
      event.dataTransfer.effectAllowed = "move";
      const row = event.currentTarget.closest<HTMLElement>("[data-queue-row]");
      if (row) event.dataTransfer.setDragImage(row, 16, 12);
      setDraggingId(item.id);
      setDropId(null);
    },
    dragEnd: () => {
      setDraggingId(null);
      setDropId(null);
    },
    dragOver: (item, event) => {
      if (busy) return;
      if (!Array.from(event.dataTransfer.types).includes(QUEUE_DRAG_MIME))
        return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      setDropId((current) => (current === item.id ? current : item.id));
    },
    dragLeave: (item, event) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null))
        return;
      setDropId((current) => (current === item.id ? null : current));
    },
    drop: (target, event) => {
      if (busy) return;
      const sourceId = event.dataTransfer.getData(QUEUE_DRAG_MIME) || draggingId;
      event.preventDefault();
      event.stopPropagation();
      setDraggingId(null);
      setDropId(null);
      if (!sourceId) return;
      // 目标下标必须落在完整队列上：可见队列隐藏了投递等待行，
      // 直接发可见下标会把消息插到隐藏项的错误一侧。
      const toIndex = items.findIndex((entry) => entry.id === target.id);
      if (toIndex < 0) return;
      void act(() => move(sourceId, toIndex));
    },
  };

  return (
    <div
      className={cn(
        "relative grid transition-[grid-template-rows] duration-(--animation-duration)",
        FOLD_EASE,
      )}
      style={{
        ...FOLD_DURATION_STYLE,
        gridTemplateRows: hasRows ? "1fr" : "0fr",
      }}
      data-slot="aui-prompt-queue-bar"
      aria-hidden={!hasRows}
    >
      {/* 连体灰背板：向下延伸垫到 composer 卡（z-10）的圆角后面——卡片的
          上圆角缺口透出灰色，队列区与输入卡在轮廓上连成一张（样式稿）。
          top 用 calc(100%-8px) 从面板可视底部起算（容器高度含面板 mb-2 的
          外边距盒，top-full 会偏到卡片顶边、把 mb-2 的 8px 缝隙漏在背板
          外面）；高度 = 圆角 + 缝隙 8px + 4px 余量。必须挂在 grid 容器
          （relative）这一层：内层 overflow-hidden 折叠裁剪层会把超出面板
          底部的部分裁掉；空队列不渲染 */}
      {hasRows && (
        <div
          aria-hidden
          className="bg-muted/80 backdrop-blur-md pointer-events-none absolute inset-x-0 top-[calc(100%-8px)] h-[calc(var(--composer-radius)+12px)]"
        />
      )}
      <div className="min-h-0 overflow-hidden">
        <div
          className="bg-muted/80 rounded-t-(--composer-radius) mb-2 px-3.5 pt-1.5 pb-1"
          // ComposerRoot 对非交互区域的 mousedown 会 preventDefault 抢焦点
          // （「点击输入区空白聚焦」），队列条正文因此选不中。这里阻断冒泡，
          // 保留原生选区行为（库文档给后代留的逃生口）；点击图标按钮不受影响
          onMouseDown={(event) => event.stopPropagation()}
        >
          {/* 头部：N 条排队中 ⌄（折叠/展开条目列表）｜ 暂停 · 清空 */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => {
                if (!allowToggle()) return;
                setOpen((value) => !value);
              }}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 -ml-1 flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-sm py-1 text-left text-xs tabular-nums transition-colors focus-visible:ring-2 focus-visible:outline-none"
            >
              <ChevronDownIcon
                className={cn(
                  "size-3 shrink-0 transition-transform duration-(--animation-duration)",
                  FOLD_EASE,
                  !open && "-rotate-90",
                )}
              />
              <span className="truncate" aria-live="polite">
                {queueItems.length > 0
                  ? `${queueItems.length} 条排队中`
                  : pausedHiddenOnly
                    ? pausedHiddenInternalLabel(items)
                    : activeSteerFlash
                    ? activeSteerFlash.phase === "done"
                      ? activeSteerFlash.revealed
                        ? "已并入当前回复"
                        : "已受理，等待并入…"
                      : "并入中…"
                    : deliveryRows.length > 0
                      ? `${deliveryRows.length} 条等待并入`
                      : "0 条排队中"}
                {queueItems.length > 0 && deliveryRows.length > 0 && (
                  <span className="text-muted-foreground">
                    {" "}
                    · {deliveryRows.length} 条等待并入
                  </span>
                )}
                {paused && queueItems.length > 0 && (
                  <span className="text-amber-600 dark:text-amber-400">
                    {" "}
                    · 已暂停
                  </span>
                )}
              </span>
            </button>
            {queueItems.length > 0 || pausedHiddenOnly ? (
              <div className="flex shrink-0 items-center gap-0.5">
                <QueueIconButton
                  label={
                    paused
                      ? "继续排队发送"
                      : "暂停排队发送（当前回复跑完不再派发下一条）"
                  }
                  disabled={busy}
                  onClick={() => void act(() => (paused ? resume() : pause()))}
                >
                  {paused ? (
                    <PlayIcon className="size-3.5" />
                  ) : (
                    <PauseIcon className="size-3.5" />
                  )}
                </QueueIconButton>
                <QueueIconButton
                  label="清空全部排队消息"
                  disabled={busy}
                  className="hover:text-destructive"
                  onClick={() =>
                    void act(async () => {
                      // 整队取消（不回填，与单条删除同语义）；回执载荷弃用
                      await clear();
                    })
                  }
                >
                  <Trash2Icon className="size-3.5" />
                </QueueIconButton>
              </div>
            ) : null}
          </div>
          {/* 条目列表：纯文本行（无卡片边框/序号），hover 出逐项操作；
              折叠走 grid-rows 0fr↔1fr 过渡，与外层容器同款 */}
          <div
            className={cn(
              "grid transition-[grid-template-rows] duration-(--animation-duration)",
              FOLD_EASE,
            )}
            style={{ gridTemplateRows: open ? "1fr" : "0fr" }}
            aria-hidden={!open}
          >
            <div className="min-h-0 overflow-hidden">
              <div className="flex flex-col gap-0.5 py-1">
                {deliveryRows.map((delivery) => {
                  const entry: PiQueueEntry = {
                    id: delivery.requestId,
                    content: delivery.text,
                    ...(delivery.attachments && delivery.attachments.length > 0
                      ? { attachments: delivery.attachments }
                      : {}),
                  };
                  return (
                    <QueueRow
                      key={`delivery:${delivery.requestId}`}
                      item={entry}
                      realIndex={-1}
                      itemCount={0}
                      paused={false}
                      deferred={false}
                      busy={busy}
                      draggingId={null}
                      dropId={null}
                      steerPhase={null}
                      deliveryPhase={delivery.phase}
                      marqueeId={marqueeId}
                      marqueeShift={marqueeShift}
                      marqueeDuration={marqueeDuration}
                      startMarquee={startMarquee}
                      stopMarquee={() => setMarqueeId(null)}
                      actions={rowActions}
                    />
                  );
                })}
                {rows.map(({ item, ghost }) => {
                  const flash = steerFlashes.find((entry) => entry.item.id === item.id);
                  const realIndex = ghost
                    ? -1
                    : queueItems.findIndex((entry) => entry.id === item.id);
                  return (
                    <QueueRow
                      key={item.id}
                      item={item}
                      realIndex={realIndex}
                      itemCount={queueItems.length}
                      paused={paused}
                      deferred={deferredIds.includes(item.id)}
                      busy={busy}
                      draggingId={draggingId}
                      dropId={dropId}
                      steerPhase={flash?.revealed ? "confirmed" : flash?.phase ?? null}
                      marqueeId={marqueeId}
                      marqueeShift={marqueeShift}
                      marqueeDuration={marqueeDuration}
                      startMarquee={startMarquee}
                      stopMarquee={() => setMarqueeId(null)}
                      actions={rowActions}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

/**
 * 队列行（真实行与「已并入」ghost 确认行共用一套渲染）。ghost 行
 * （realIndex = -1）不可拖动、不出操作按钮，只保留内容与并入状态；
 * 所有交互都经 actions 回调到父组件，busy 门闩/拖拽状态也留在父组件。
 */
const QueueRow: FC<{
  item: PiQueueEntry;
  realIndex: number;
  itemCount: number;
  paused: boolean;
  deferred: boolean;
  busy: boolean;
  draggingId: string | null;
  dropId: string | null;
  steerPhase: "injecting" | "done" | "confirmed" | null;
  /** 服务端并入投递阶段（独立于普通队列行）：有值时本行是只读等待行。 */
  deliveryPhase?: SteerDelivery["phase"] | null;
  marqueeId: string | null;
  marqueeShift: number;
  marqueeDuration: number;
  startMarquee: (id: string) => (event: React.MouseEvent<HTMLDivElement>) => void;
  stopMarquee: () => void;
  actions: QueueRowActions;
}> = ({
  item,
  realIndex,
  itemCount,
  paused,
  deferred,
  busy,
  draggingId,
  dropId,
  steerPhase,
  deliveryPhase = null,
  marqueeId,
  marqueeShift,
  marqueeDuration,
  startMarquee,
  stopMarquee,
  actions,
}) => {
  // ghost = 并入成功后临时保留的确认行：不在真实队列里，不可拖动、不参与操作
  const isGhost = realIndex < 0;
  // 内部报告（task / session-report）已由入口 withoutInternalReportEntries 过滤；
  // 走到 QueueRow 的条目都按用户排队消息渲染（哨兵文本不会出现）。
  const showHandle = itemCount > 1;
  const showStatus = deliveryPhase !== null || steerPhase !== null;
  const statusLabel = deliveryPhase
    ? deliveryPhase === "submitting"
      ? "正在提交"
      : deliveryPhase === "accepted"
        ? "已受理，等待并入"
        : deliveryPhase === "recorded"
          ? "等待消息上屏"
          : deliveryPhase === "requeued"
            ? "正在回到队列"
            : "已并入"
    : steerPhase === "confirmed"
      ? "已并入"
      : steerPhase === "done"
        ? "等待并入"
        : "正在提交";
  const isDragging = draggingId === item.id;
  const isDropTarget = dropId === item.id;
  const attachments = item.attachments ?? [];
  // 快照现在同时带图片与文档（见 queueAttachments）：缩略图只认图片，
  // 文档退化成回形针标记；data 可能只是文档 base64，别拿去做 <img>
  const images = attachments.filter((attachment) => isImageMimeOk(attachment.mimeType));
  const fileCount = attachments.length - images.length;
  const thumb = images.find((attachment) => attachment.data);
  const preview = previewQueueContent(item.content);
  // 剥掉 :comment[...] 内部芯片 token（与已发送气泡同一口径），代码评论由评论徽标/摘要展示
  const presentation = queueRowPresentation(preview);
  const expandedLines = presentation.expandedCommentLines;
  const hasExpandedLines = expandedLines.length > 0;
  // 纯引用只出徽标；多条纯评论直接逐行摊开（无需先出 inlineText）；单条纯评论直接显示评论摘要；
  // 纯附件回退成 [图片]/[文件]
  const shownText =
    presentation.body ||
    (preview.quote
      ? ""
      : hasExpandedLines
        ? ""
        : presentation.inlineText
          ? presentation.inlineText
          : images.length > 0
            ? `[图片${images.length > 1 ? ` ×${images.length}` : ""}]`
            : fileCount > 0
              ? `[文件${fileCount > 1 ? ` ×${fileCount}` : ""}]`
              : "");
  return (
    <div
      data-queue-row={isGhost ? undefined : item.id}
      className={cn(
        // 不用负外边距通栏：高亮药丸完整浮在面板内部，两端圆角可见
        //（通栏会被面板边缘吃掉圆角，读不出圆角）
        "group hover:bg-muted-foreground/10 flex gap-2 rounded-lg px-2 py-1 transition-colors",
        hasExpandedLines ? "items-start" : "items-center",
        paused && !isGhost && "opacity-60",
        isDragging && "opacity-40",
        isDropTarget && "ring-1 ring-[var(--drop-line)]",
        isGhost && "bg-muted-foreground/[0.04]",
      )}
      onDragOver={isGhost ? undefined : (event) => actions.dragOver(item, event)}
      onDragLeave={
        isGhost ? undefined : (event) => actions.dragLeave(item, event)
      }
      onDrop={isGhost ? undefined : (event) => actions.drop(item, event)}
    >
      {showHandle ? (
        isGhost ? (
          // ghost 与真实行同宽占位，保证打勾行和队列行缩进一致
          <span className={cn("size-4 shrink-0", hasExpandedLines && "mt-1.5")} aria-hidden />
        ) : (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  draggable={!busy && !showStatus}
                  disabled={busy || showStatus}
                  aria-label="拖动调整排队顺序"
                  onDragStart={(event) => actions.dragStart(item, event)}
                  onDragEnd={() => actions.dragEnd()}
                  className={cn(
                    "text-muted-foreground hover:text-muted-foreground inline-flex size-4 shrink-0 cursor-grab items-center justify-center transition-colors disabled:cursor-not-allowed disabled:opacity-40 active:cursor-grabbing",
                    hasExpandedLines && "mt-1.5",
                  )}
                >
                  <GripVerticalIcon className="size-3.5" />
                </button>
              }
            />
            <TooltipContent side="top">
              <p>拖动调整顺序</p>
            </TooltipContent>
          </Tooltip>
        )
      ) : null}
      {hasExpandedLines ? (
        // 多条纯评论：每条一行直接摊开（图标 + 评论摘要，单行省略），不藏在胶囊后面
        <div
          data-slot="queue-expanded-comments"
          className="flex min-w-0 flex-1 flex-col gap-1 py-0.5"
        >
          {images.length > 0 && (
            <div className="flex items-center gap-1.5">
              {thumb ? (
                <img
                  src={`data:${thumb.mimeType};base64,${thumb.data}`}
                  alt={thumb.name ?? "排队消息附图"}
                  className="border-border/50 size-5 shrink-0 rounded border object-cover"
                />
              ) : (
                <ImageIcon className="text-muted-foreground size-3.5 shrink-0" />
              )}
              {fileCount > 0 ? <PaperclipIcon className="text-muted-foreground size-3.5" /> : null}
            </div>
          )}
          {expandedLines.map((line, i) => (
            <div
              key={line.id || `${line.source}-${i}`}
              className="flex min-w-0 items-center gap-1.5 text-sm text-foreground/85"
              title={line.text}
            >
              <MessageSquareTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{line.text}</span>
            </div>
          ))}
        </div>
      ) : (
        <>
          {images.length > 0 &&
            (thumb ? (
              <img
                src={`data:${thumb.mimeType};base64,${thumb.data}`}
                alt={thumb.name ?? "排队消息附图"}
                className="border-border/50 size-5 shrink-0 rounded border object-cover"
              />
            ) : (
              <ImageIcon className="text-muted-foreground size-3.5 shrink-0" />
            ))}
          {images.length === 0 && fileCount > 0 && (
            <PaperclipIcon
              aria-label="排队消息含文件附件"
              className="text-muted-foreground size-3.5 shrink-0"
            />
          )}
          {preview.quote && <AskQuoteBadge />}
          <QueueCommentBadges presentation={presentation} />
          {shownText ? (
            <div
              className={cn(
                directiveChipVariants,
                // 队列行恒为一行：DirectiveText 的文本段自带 whitespace-pre-wrap，
                // 会覆盖父级 truncate 的 nowrap，大段 HTML/多行文本就把行撑高。
                // 这里对所有 span 收回 nowrap，溢出交给 truncate + 跑马灯。
                "min-w-0 flex-1 overflow-hidden whitespace-nowrap text-sm text-foreground/80 [&_span]:whitespace-nowrap",
              )}
              onMouseEnter={isGhost ? undefined : startMarquee(item.id)}
              onMouseLeave={stopMarquee}
            >
              <div
                className={cn("items-center gap-1", marqueeId === item.id ? "flex w-max" : "truncate")}
                style={
                  marqueeId === item.id
                    ? ({
                        "--queue-marquee-shift": `${marqueeShift}px`,
                        animation: `queue-marquee ${marqueeDuration}s linear forwards`,
                      } as React.CSSProperties)
                    : undefined
                }
              >
                <QueueDirectiveText text={shownText} />
              </div>
            </div>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
        </>
      )}
      {deferred && !showStatus && (
        <span role="status" className={cn("shrink-0 text-xs text-muted-foreground", hasExpandedLines && "mt-1")}>
          {paused ? "等待继续" : "将在本轮结束后发送"}
        </span>
      )}
      {showStatus ? (
        <span
          role="status"
          aria-live="polite"
          className={cn(
            "ml-auto inline-flex shrink-0 items-center gap-1 text-xs",
            hasExpandedLines && "mt-1",
            steerPhase === "confirmed"
              ? "text-emerald-600 dark:text-emerald-400"
              : "text-muted-foreground",
          )}
        >
          {steerPhase === "confirmed" && deliveryPhase === null ? (
            <CheckIcon className="size-3.5" />
          ) : (
            <Loader2Icon className="size-3.5 animate-spin" />
          )}
          {statusLabel}
        </span>
      ) : (
        <div className={cn(
          "pointer-events-none flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
          hasExpandedLines && "mt-0.5",
        )}>
          {realIndex > 0 && (
            <QueueIconButton
              label="上移"
              disabled={busy}
              onClick={() => actions.move(item.id, "up")}
            >
              <ArrowUpIcon className="size-3.5" />
            </QueueIconButton>
          )}
          {realIndex >= 0 && realIndex < itemCount - 1 && (
            <QueueIconButton
              label="下移"
              disabled={busy}
              onClick={() => actions.move(item.id, "down")}
            >
              <ArrowDownIcon className="size-3.5" />
            </QueueIconButton>
          )}
          <QueueIconButton
            label="编辑（退回输入框修改后重新发送）"
            disabled={busy}
            onClick={() => actions.edit(item)}
          >
            <PencilIcon className="size-3.5" />
          </QueueIconButton>
          <QueueIconButton
            label="并入当前回复（不中止本轮）"
            disabled={busy}
            onClick={() => actions.steer(item, realIndex)}
          >
            <MergeIcon className="size-3.5" />
          </QueueIconButton>
          <QueueIconButton
            label="立即发送（中止当前回复）"
            disabled={busy}
            onClick={() => actions.promote(item.id)}
          >
            <ZapIcon className="size-3.5" />
          </QueueIconButton>
          <QueueIconButton
            label="删除"
            disabled={busy}
            className="hover:text-destructive"
            onClick={() => actions.cancel(item.id)}
          >
            <XIcon className="size-3.5" />
          </QueueIconButton>
        </div>
      )}
    </div>
  );
};

/** 「询问」徽标：队列行只提示这是一条带引用的询问，不重复展示引用正文；
 *  真正的引用原文在编辑回填后由 composer 的引用预览呈现。 */
const AskQuoteBadge: FC = () => (
  <span
    aria-label="引用了一段文字进行询问"
    className="bg-background/70 text-muted-foreground ring-border/50 inline-flex h-5 shrink-0 items-center gap-1 rounded-xs px-1.5 text-2xs font-medium ring-1"
  >
    <QuoteIcon className="size-3" />
    询问
  </span>
);

/**
 * 队列行里的评论徽标（划词注释 / 代码评论）：
 * - 正文里 `:comment[...]` 芯片已被剥掉、划词注释本来就只存隐藏块，这里把解析出的
 *   结构化评论显示成紧凑徽标；点击或键盘 Tab 聚焦打开 Popover 看完整原文与评论；
 * - 用 Popover（bg-popover / text-popover-foreground）而不是 Tooltip（bg-foreground 反色底），
 *   避免深浅色下文字与底色对比失真，且多条评论可滚动查看、鼠标可移入选中复制；
 * - 与「询问」徽标同一视觉规格（h-5 小胶囊），不撑高单行队列行。
 */
const QueueCommentBadges: FC<{
  presentation: ReturnType<typeof queueRowPresentation>;
}> = ({ presentation }) => {
  const { annotations, codeItems } = presentation;
  if (annotations.length === 0 && codeItems.length === 0) return null;
  const chipClass =
    "bg-background/70 text-muted-foreground ring-border/50 inline-flex h-5 cursor-pointer items-center gap-1 rounded-xs px-1.5 text-2xs font-medium ring-1 transition-colors hover:text-foreground";
  const detailClass = "w-80 max-w-[calc(100vw-2rem)] max-h-64 overflow-y-auto gap-2 p-2.5 text-xs";

  return (
    <>
      {annotations.length > 0 && (
        <span className="inline-flex shrink-0" onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
          <Popover>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  data-slot="queue-chat-annotations-badge"
                  className={chipClass}
                  aria-label={`${annotations.length} 条注释`}
                >
                  <MessageSquareTextIcon className="size-3 shrink-0" />
                  <span className="shrink-0">
                    {annotations.length === 1 ? "注释" : `${annotations.length} 条注释`}
                  </span>
                </button>
              }
            />
            <PopoverContent side="top" align="start" sideOffset={6} className={detailClass}>
              {annotations.map((a, i) => (
                <div key={a.id} className="flex flex-col gap-1 rounded-md px-1 py-0.5">
                  <p className="text-muted-foreground text-xs leading-snug italic break-words">
                    {i + 1}. {a.text}
                  </p>
                  {a.comment ? (
                    <p className="text-popover-foreground text-xs leading-snug break-words whitespace-pre-wrap">
                      {a.comment}
                    </p>
                  ) : null}
                </div>
              ))}
            </PopoverContent>
          </Popover>
        </span>
      )}
      {codeItems.length > 0 && (
        <span className="inline-flex shrink-0" onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
          <Popover>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  data-slot="queue-code-comments-badge"
                  className={chipClass}
                  aria-label={`${codeItems.length} 条代码评论`}
                >
                  <MessageSquareTextIcon className="size-3 shrink-0" />
                  <span className="shrink-0">
                    {codeItems.length === 1 ? "评论" : `${codeItems.length} 条评论`}
                  </span>
                </button>
              }
            />
            <PopoverContent side="top" align="start" sideOffset={6} className={detailClass}>
              {codeItems.map((c) => (
                <div key={c.id} className="flex flex-col gap-1 rounded-md px-1 py-0.5">
                  <p className="text-muted-foreground truncate text-xs">
                    {c.path}
                  </p>
                  {c.comment ? (
                    <p className="text-popover-foreground text-xs leading-snug break-words whitespace-pre-wrap">
                      {c.comment}
                    </p>
                  ) : null}
                </div>
              ))}
            </PopoverContent>
          </Popover>
        </span>
      )}
    </>
  );
};

const QueueIconButton: FC<{
  label: string;
  disabled?: boolean;
  className?: string;
  onClick: () => void;
  children: React.ReactNode;
}> = ({ label, disabled, className, onClick, children }) => (
  <Tooltip>
    <TooltipTrigger
      render={
        <span tabIndex={disabled ? 0 : -1} className="inline-flex shrink-0">
          <button
            type="button"
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
            className={cn(
              "text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-muted-foreground/10 disabled:cursor-not-allowed disabled:opacity-50",
              className,
            )}
          >
            {children}
          </button>
        </span>
      }
    />
    <TooltipContent side="top">
      <p>{label}</p>
    </TooltipContent>
  </Tooltip>
);
