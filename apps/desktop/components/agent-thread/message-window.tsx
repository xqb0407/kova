"use client";

// 消息列表的窗口挂载（按需补挂）。
//
// 切会话时，框架会在同一次提交里挂载整段历史：200 轮实测点击任务里
// processing ≈ 700ms（[perf] interaction 日志）。这里先把首帧压到「最近
// 若干轮」，更早的历史等用户真的往上读时才一批一批补挂——只增不减，
// 不卸载任何已挂消息，因此滚动、刻度、锚点语义都不变。
//
// 为什么不是「空闲就补到底」：那只是把一次长任务拆成多段，上百轮的会话
// 切进去一两秒后仍然全量挂载，切换后的主线程/内存成本一点没省。改成按需
// 之后，常驻量 ≈ 首屏窗口（最近 8 轮 / 最多 48 条）。
//
// 关键点：
// - 列表改用 unstable_useThreadMessageIds + Unstable_MessageById 按 id 挂载；
// - 窗口按「轮」隐藏（见 message-turns 的 initialHiddenTurns/windowStartIndex），
//   不会把一轮从中间切开（轮首 user 气泡是钉顶/刻度锚点）；
// - 聊天视口是 overflow-anchor:none，向上插入后必须手动补 scrollTop；
// - 补挂触发只认「用户手势 + 已贴近顶部」：切会话时 scrollTop 还是 0（框架
//   尚未把视口摆到锚点位），只看位置会把初始状态误判成「用户要读更早的历史」；
// - 查找栏/深链定位的目标可能还没挂载：经 message-window-store 请求一次性
//   全量挂载后重试（刻度条跳转同样走这条通道）。

import {
  ThreadPrimitive,
  unstable_useThreadMessageIds,
  useAuiState,
} from "@assistant-ui/react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FC,
} from "react";
import {
  auditMessageWindow,
  firstPaintHiddenTurns,
  initialHiddenTurns,
  windowSlice,
} from "@/lib/panels/message-turns";
import { reportFrontendWarning } from "@/lib/frontend-logging";
import {
  consumeRevealAllMessages,
  noteHiddenHistory,
  useRevealAllRequest,
} from "@/lib/panels/message-window-store";
import { AssistantMessage } from "./assistant-message";
import { ManualCompactionTailAfter } from "./compaction-banner";
import { EditComposer } from "./composer";
import { TurnSlot } from "./turn-summary";
import { UserMessage } from "./user-message";
import { suspendViewportScroll } from "./viewport-scroll-manager";
import { usePiController, usePiThreadState } from "@/lib/pi/pi-runtime";
import { useT } from "@/lib/i18n";

const VIEWPORT_SELECTOR = '[data-slot="aui_thread-viewport"]';
/** 滚到这个离顶距离内才继续补挂（用户已经在等更早的历史） */
const BACKFILL_NEAR_TOP_PX = 200;
/** 补挂期间临时挂起滚动管理器：覆盖本批提交 + 滚动补偿，避免同帧对打 */
const BACKFILL_SUSPEND_MS = 120;
/** 有会话在流式时每批减半：流式渲染本身也占主线程，批间要留出交互余地 */
const STREAMING_BATCH = 2;
/** 补挂批量：起步 4 轮，按上一批的提交耗时自适应（见 layout effect）。
 *  固定批量在重内容会话里会失控：422 轮 / 每轮上万字的会话，一次提交 32 轮
 *  = 13 万 px 新内容，实测主线程冻结 4.8s（[卡顿] longtask 日志） */
const BACKFILL_MIN_BATCH = 1;
const BACKFILL_START_BATCH = 4;
const BACKFILL_MAX_BATCH = 8;
/** 一批太重就减半（>80ms 已是一帧预算的十倍），够轻才翻倍 */
const BACKFILL_SLOW_MS = 80;
const BACKFILL_FAST_MS = 25;

/** 单条消息的包装：在 MessageByIdProvider 内读状态，与旧
 *  ThreadPrimitive.Messages 渲染回调的分支一一对应（编辑态优先） */
const MessageLeaf: FC = () => {
  const id = String(useAuiState((s) => s.message.id));
  const role = useAuiState((s) => s.message.role);
  const isEditing = Boolean(useAuiState((s) => s.message.composer.isEditing));
  return (
    <ManualCompactionTailAfter messageId={id}>
      <TurnSlot messageId={id} isEditing={isEditing}>
        {isEditing ? (
          <EditComposer />
        ) : role === "user" ? (
          <UserMessage />
        ) : (
          <AssistantMessage />
        )}
      </TurnSlot>
    </ManualCompactionTailAfter>
  );
};

/** 模块常量：库内 memo 按 components 各字段引用比较，不能在渲染时新建 */
const MESSAGE_COMPONENTS = { Message: MessageLeaf };

/**
 * 挂载点：ThreadPrimitive.Root 内，原 ThreadPrimitive.Messages 的位置。
 * 外层用 key={threadId} 重挂，窗口状态随会话一起重置。
 */
export const MessageWindow: FC = () => {
  const messages = useAuiState((s) => s.thread.messages);
  const ids = unstable_useThreadMessageIds();
  const running = useAuiState((s) => s.thread.isRunning);
  const revealAll = useRevealAllRequest();
  const rootRef = useRef<HTMLDivElement>(null);
  const t = useT();
  const controller = usePiController();
  const historyHasMore = usePiThreadState((s) => s.historyHasMore);
  const historyLoading = usePiThreadState((s) => s.historyLoading);

  // 切会话首帧只挂最近 2 轮（避免一次挂 8 轮 Markdown/工具行卡帧），
  // 常规窗口（最近 INITIAL_VISIBLE_TURNS 轮）由下面的空闲预填逐轮补齐。
  const [hidden, setHidden] = useState(() => firstPaintHiddenTurns(messages));
  /** 首屏常规窗口对应的 hidden 值：空闲预填到这里为止，不擅自继续挂更早历史 */
  const [prefillTarget, setPrefillTarget] = useState(() =>
    initialHiddenTurns(messages),
  );
  const prevMessageCountRef = useRef(messages.length);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  // 刷新恢复时消息可能晚于首帧到达：到齐那次渲染一并修正窗口（渲染期更新，
  // 避免先按全量挂一帧再塌回去）。切会话路径在挂载时消息已就绪，不会走这里。
  const seededRef = useRef(messages.length > 0);
  if (!seededRef.current && messages.length > 0) {
    seededRef.current = true;
    setPrefillTarget(initialHiddenTurns(messages));
    setHidden(firstPaintHiddenTurns(messages));
  }

  const runningRef = useRef(running);
  useEffect(() => {
    runningRef.current = running;
  }, [running]);

  /** 视口元素（滚动补偿与挂起都按它） */
  const viewport = () =>
    rootRef.current?.closest<HTMLElement>(VIEWPORT_SELECTOR) ?? null;

  // 前插前记录内容高度，提交后按增量补 scrollTop。分批补挂时每批都做，
  // 因此用户看到的正文在整个补挂过程中保持原位（补偿按提交时的实时位置，
  // 补挂与用户滚动同时发生也不会把位置拽回去）。
  const growRef = useRef<number | null>(null);
  /** 本批补挂的发起时刻（layout effect 里据此算提交耗时，自适应批量用） */
  const stepAtRef = useRef(0);
  const batchRef = useRef(BACKFILL_START_BATCH);
  const recordGrow = () => {
    const vp = viewport();
    if (vp) growRef.current = vp.scrollHeight;
  };
  useLayoutEffect(() => {
    const height = growRef.current;
    growRef.current = null;
    if (height === null) return;
    const vp = viewport();
    if (!vp) return;
    const delta = vp.scrollHeight - height;
    if (delta > 0) vp.scrollTop += delta;
    // 自适应批量：用「上一次补挂提交」的耗时决定下一批挂几轮。重内容会话
    // （单轮正文上万字）一次挂多了就是主线程长任务，减半比固定批量安全。
    const startedAt = stepAtRef.current;
    if (startedAt === 0) return;
    stepAtRef.current = 0;
    const cost = performance.now() - startedAt;
    if (cost > BACKFILL_SLOW_MS) {
      batchRef.current = Math.max(
        BACKFILL_MIN_BATCH,
        Math.floor(batchRef.current / 2),
      );
    } else if (cost < BACKFILL_FAST_MS) {
      batchRef.current = Math.min(
        BACKFILL_MAX_BATCH,
        batchRef.current + 1,
      );
    }
  }, [hidden, messages.length]);

  // 消息条数变化时更新预填目标；重发截断/手动压缩会缩短历史，在提交后收回
  // 隐藏轮数（只多挂、不藏更多）。不在 render 期 setState/改 ref；先用
  // recordGrow 记录前插前高度，等 hidden 更新后的 layout effect 统一补
  // scrollTop，避免视口跳动。
  useLayoutEffect(() => {
    const previousLength = prevMessageCountRef.current;
    if (messages.length === previousLength) return;
    prevMessageCountRef.current = messages.length;
    const nextTarget = initialHiddenTurns(messages);
    if (nextTarget !== prefillTarget) setPrefillTarget(nextTarget);
    if (messages.length < previousLength && hidden > nextTarget) {
      recordGrow();
      suspendViewportScroll(BACKFILL_SUSPEND_MS);
      setHidden(nextTarget);
    }
  }, [messages.length, hidden, prefillTarget]);

  // 上报「还有未挂载的历史」：刻度条的刻度取自 DOM 锚点，按需补挂后它只管
  // 已挂载那一段；用户点到最上面那枚刻度时再请求全挂（见 thread-preview-rail）。
  // 首屏 2→8 轮预填期间（hidden>0）也要上报：此时只挂了最近 2 轮，点最上面
  // 那枚刻度仍应触发全量挂载并跳到最早轮，而不是被预填补偿锚在中间。
  useEffect(() => {
    noteHiddenHistory(hidden > 0);
  }, [hidden]);
  // 组件卸载（切会话）时把标记收回，避免下一个线程读到上一个线程的残留
  useEffect(() => () => noteHiddenHistory(false), []);

  // 首屏空闲预填：把首帧只挂 2 轮的窗口逐轮补到常规 8 轮窗口。每轮放在
  // requestIdleCallback 里且一次只补 1 轮，布局补偿沿用 recordGrow/scrollTop
  // 增量，既不把切会话首帧拖成长任务，也不在空闲时把整段历史全挂上。
  useEffect(() => {
    const target = prefillTarget;
    if (hidden <= target) return;
    let cancelled = false;
    const run = () => {
      if (cancelled) return;
      recordGrow();
      suspendViewportScroll(BACKFILL_SUSPEND_MS);
      setHidden((current) =>
        current <= target ? current : Math.max(target, current - 1),
      );
    };
    let idleId: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (
      typeof window !== "undefined" &&
      typeof window.requestIdleCallback === "function"
    ) {
      idleId = window.requestIdleCallback(run, { timeout: 120 });
    } else {
      timer = setTimeout(run, 16);
    }
    return () => {
      cancelled = true;
      if (idleId !== undefined) window.cancelIdleCallback(idleId);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [hidden, prefillTarget]);

  // 按需补挂：只有「用户手势 + 已贴近顶部」才继续往更早的历史长。
  // 手势是必需的闸门：切会话那一刻 scrollTop 还是 0（框架还没把视口摆到
  // 锚点位），只看位置会把初始状态当成「用户要读更早的历史」，一进来又补
  // 回全量。滚轮/触摸/拖滚动条/翻页键都算手势；用户已经停在顶部时 wheel
  // 不产生 scroll 事件，所以手势本身也要能触发一批。
  useEffect(() => {
    if (hidden <= 0 && !historyHasMore && !historyLoading) {
      if (revealAll) consumeRevealAllMessages();
      return;
    }
    const vp = viewport();
    if (!vp) return;
    let cancelled = false;
    let frame = 0;
    let armed = false;
    let userIntent = false;
    const nearTop = () => vp.scrollTop <= BACKFILL_NEAR_TOP_PX;
    const step = () => {
      armed = false;
      if (cancelled || !userIntent || !nearTop()) return;
      if (hidden > 0) {
        recordGrow();
        suspendViewportScroll(BACKFILL_SUSPEND_MS);
        const batch = runningRef.current ? STREAMING_BATCH : batchRef.current;
        stepAtRef.current = performance.now();
        setHidden((current) => Math.max(0, current - batch));
        return;
      }
      // 本地已挂载窗口翻到底，服务端还有更早的页：按需拉一页
      if (historyHasMore && !historyLoading) {
        recordGrow();
        suspendViewportScroll(BACKFILL_SUSPEND_MS);
        void controller.loadOlderHistory().catch(() => {});
      }
    };
    // 合帧：滚动事件每拍都来，补挂要落在帧边界，且一帧只排一次
    const arm = () => {
      if (armed) return;
      armed = true;
      frame = requestAnimationFrame(step);
    };
    const onIntent = () => {
      userIntent = true;
      if (nearTop()) arm();
    };
    vp.addEventListener("scroll", onIntent, { passive: true });
    vp.addEventListener("wheel", onIntent, { passive: true });
    vp.addEventListener("touchstart", onIntent, { passive: true });
    vp.addEventListener("pointerdown", onIntent);
    vp.addEventListener("keydown", onIntent);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      vp.removeEventListener("scroll", onIntent);
      vp.removeEventListener("wheel", onIntent);
      vp.removeEventListener("touchstart", onIntent);
      vp.removeEventListener("pointerdown", onIntent);
      vp.removeEventListener("keydown", onIntent);
    };
  }, [hidden, revealAll, historyHasMore, historyLoading, controller]);

  // 查找/深链要定位窗口外的消息：在单个异步循环里把服务端旧页全部拉完，
  // 再一次性全挂（用户主动动作，允许长任务）。不用响应式 effect 链式触发：
  // 分页失败时 historyLoading 回落会重新满足条件，导致失败后无限重试。
  useEffect(() => {
    if (!revealAll) return;
    let cancelled = false;
    const deadline = Date.now() + 30_000;
    void (async () => {
      while (!cancelled && Date.now() < deadline) {
        const state = controller.getState();
        if (!state.historyHasMore) break;
        if (state.historyLoading) {
          // 已有页面在途（按钮/滚动触发）：等它落定后再继续判断，避免叠请求
          await new Promise<void>((resolve) => setTimeout(resolve, 32));
          continue;
        }
        const before = state.olderMessages.length;
        const beforeFirst = (state.messages[0] as { __seq?: number } | undefined)?.__seq;
        recordGrow();
        suspendViewportScroll(BACKFILL_SUSPEND_MS);
        try {
          await controller.loadOlderHistory();
        } catch {
          consumeRevealAllMessages();
          return;
        }
        if (cancelled) return;
        const after = controller.getState();
        const afterFirst = (after.messages[0] as { __seq?: number } | undefined)?.__seq;
        if (
          after.historyHasMore &&
          after.olderMessages.length === before &&
          afterFirst === beforeFirst
        ) {
          // 服务端异常/旧端返回空页但 hasMore 未收敛：止损，避免死循环
          consumeRevealAllMessages();
          return;
        }
      }
      if (cancelled) return;
      if (controller.getState().historyHasMore) {
        // 超时/失败止损：消费请求，避免挡住后续查找/深链再次触发全量揭示
        consumeRevealAllMessages();
        return;
      }
      if (hiddenRef.current > 0) {
        recordGrow();
        suspendViewportScroll(BACKFILL_SUSPEND_MS);
        setHidden(0);
      } else {
        consumeRevealAllMessages();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [revealAll, controller]);

  const { start, visibleIds } = useMemo(
    () => windowSlice(ids, messages, hidden),
    [ids, messages, hidden],
  );

  // 开发构建的完整性断言（生产编译期剔除）：ids 与 messages 必须同源同序，
  // 可见集必须是全量 id 的后缀；DOM 里允许少挂（折叠轮），不允许出现窗口外 id。
  // 只在 id 序列/窗口变化时审计，不随流式 token 每帧全量扫 DOM。
  const latestWindowRef = useRef({ messages, visibleIds });
  useEffect(() => {
    latestWindowRef.current = { messages, visibleIds };
  }, [messages, visibleIds]);
  const auditKeyRef = useRef("");
  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    const { messages: latestMessages, visibleIds: latestVisible } = latestWindowRef.current;
    const issues = auditMessageWindow(ids, latestMessages, hidden);
    const root = rootRef.current;
    if (root) {
      const allowed = new Set(latestVisible);
      for (const el of root.querySelectorAll<HTMLElement>("[data-message-id]")) {
        const id = el.dataset.messageId;
        if (id && !allowed.has(id)) {
          issues.push(`DOM 出现窗口外消息：${id}`);
          break;
        }
      }
    }
    if (issues.length === 0) return;
    const key = issues.join("|");
    if (auditKeyRef.current === key) return;
    auditKeyRef.current = key;
    reportFrontendWarning(
      `[msg-window] ${issues.join("；")}（ids=${ids.length} hidden=${hidden} start=${start}）`,
    );
  }, [ids, hidden, start]);

  // 明细行默认静音：localStorage["debug.msgWindow"] === "1" 才输出
  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    try {
      if (window.localStorage.getItem("debug.msgWindow") !== "1") return;
    } catch {
      return;
    }
    reportFrontendWarning(
      `[msg-window] 挂载 ${visibleIds.length}/${ids.length}，隐藏 ${hidden} 轮`,
    );
  }, [visibleIds.length, ids.length, hidden]);

  const loadEarlier = () => {
    if (historyLoading || !historyHasMore) return;
    recordGrow();
    suspendViewportScroll(BACKFILL_SUSPEND_MS);
    void controller.loadOlderHistory().catch(() => {});
  };

  return (
    <div ref={rootRef} className="contents">
      {hidden === 0 && (historyHasMore || historyLoading) ? (
        <div className="flex justify-center py-2">
          <button
            type="button"
            disabled={historyLoading}
            onClick={loadEarlier}
            className="rounded-full border border-border/60 bg-background/80 px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted disabled:opacity-60"
          >
            {historyLoading
              ? t("chat.thread.loadingEarlier")
              : t("chat.thread.loadEarlier")}
          </button>
        </div>
      ) : null}
      {visibleIds.map((id) => (
        <ThreadPrimitive.Unstable_MessageById
          key={id}
          messageId={id}
          components={MESSAGE_COMPONENTS}
        />
      ))}
    </div>
  );
};
