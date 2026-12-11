"use client";

// 消息列表的窗口挂载（分帧补挂）。
//
// 切会话时，框架会在同一次提交里挂载整段历史：200 轮实测点击任务里
// processing ≈ 700ms（[perf] interaction 日志）。这里先把首帧压到「最近
// 若干轮」，其余历史在空闲时分批补挂——只增不减，不卸载任何已挂消息，
// 因此滚动、刻度、锚点语义都不变，只是把一次长任务拆成多个短任务。
//
// 关键点：
// - 列表改用 unstable_useThreadMessageIds + Unstable_MessageById 按 id 挂载；
// - 窗口按「轮」隐藏（见 message-turns 的 initialHiddenTurns/windowStartIndex），
//   不会把一轮从中间切开（轮首 user 气泡是钉顶/刻度锚点）；
// - 聊天视口是 overflow-anchor:none，向上插入后必须手动补 scrollTop；
// - 查找栏/深链定位的目标可能还没挂载：经 message-window-store 请求一次性
//   全量挂载后重试。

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
  BACKFILL_TURNS,
  initialHiddenTurns,
  windowSlice,
} from "@/lib/panels/message-turns";
import { reportFrontendWarning } from "@/lib/frontend-logging";
import {
  consumeRevealAllMessages,
  useRevealAllRequest,
} from "@/lib/panels/message-window-store";
import { AssistantMessage } from "./assistant-message";
import { ManualCompactionTailAfter } from "./compaction-banner";
import { EditComposer } from "./composer";
import { TurnSlot } from "./turn-summary";
import { UserMessage } from "./user-message";
import { suspendViewportScroll } from "./viewport-scroll-manager";

const VIEWPORT_SELECTOR = '[data-slot="aui_thread-viewport"]';
/** idle 兜底超时：后台会话在流式时 idle 会被长期饿死，超时保证补挂继续推进 */
const BACKFILL_IDLE_TIMEOUT_MS = 300;
/** 用户最近滚动过的静默窗口：这段内补挂让位，不与阅读抢帧 */
const BACKFILL_SCROLL_IDLE_MS = 250;
/** 滚到这个离顶距离内就继续补挂（用户已经在等更早的历史，让位反而卡住） */
const BACKFILL_NEAR_TOP_PX = 200;
/** 补挂期间临时挂起滚动管理器：覆盖本批提交 + 滚动补偿，避免同帧对打 */
const BACKFILL_SUSPEND_MS = 120;
/** 有会话在流式时每批减半：流式渲染本身也占主线程，批间要留出交互余地 */
const STREAMING_BATCH = Math.max(1, Math.floor(BACKFILL_TURNS / 2));
/** 补挂批次上限：每批按 8→16→32 倍增。空闲回调经常拖到 timeout 才执行，
 *  固定 8 轮一批时 200 轮要 7s+ 才能收敛；倍增后压到 2s 量级，单批挂载量
 *  仍与首屏同量级（≤32 轮） */
const BACKFILL_MAX_BATCH = 32;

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

  const [hidden, setHidden] = useState(() => initialHiddenTurns(messages));
  // 刷新恢复时消息可能晚于首帧到达：到齐那次渲染一并修正窗口（渲染期更新，
  // 避免先按全量挂一帧再塌回去）。切会话路径在挂载时消息已就绪，不会走这里。
  const seededRef = useRef(messages.length > 0);
  if (!seededRef.current && messages.length > 0) {
    seededRef.current = true;
    setHidden(initialHiddenTurns(messages));
  }

  const runningRef = useRef(running);
  useEffect(() => {
    runningRef.current = running;
  }, [running]);

  /** 最近一次滚动时间：补挂批次据此让位（滚动中不插队） */
  const lastScrollAtRef = useRef(0);
  useEffect(() => {
    const vp = rootRef.current?.closest<HTMLElement>(VIEWPORT_SELECTOR) ?? null;
    if (!vp) return;
    const onScroll = () => {
      lastScrollAtRef.current = performance.now();
    };
    vp.addEventListener("scroll", onScroll, { passive: true });
    return () => vp.removeEventListener("scroll", onScroll);
  }, []);

  /** 视口元素（滚动补偿与挂起都按它） */
  const viewport = () =>
    rootRef.current?.closest<HTMLElement>(VIEWPORT_SELECTOR) ?? null;

  // 前插前记录内容高度，提交后按增量补 scrollTop。分批补挂时每批都做，
  // 因此用户看到的正文在整个补挂过程中保持原位（补偿按提交时的实时位置，
  // 补挂与用户滚动同时发生也不会把位置拽回去）。
  const growRef = useRef<number | null>(null);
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
  }, [hidden]);

  // 分帧补挂：每批只减一批轮数（批次逐步倍增），批间重新排队（idle 优先，
  // 超时兜底）。用户正在滚动时直接让位——补挂是后台工作，不能和阅读抢帧。
  const batchRef = useRef(BACKFILL_TURNS);
  useEffect(() => {
    if (hidden <= 0) {
      if (revealAll) consumeRevealAllMessages();
      return;
    }
    let cancelled = false;
    let handle = 0;
    const hasIdle = typeof window.requestIdleCallback === "function";
    const arm = () => {
      if (cancelled) return;
      handle = hasIdle
        ? window.requestIdleCallback(step, {
            timeout: BACKFILL_IDLE_TIMEOUT_MS,
          })
        : window.setTimeout(step, 60);
    };
    const step = () => {
      if (cancelled) return;
      // 最近刚滚过：让位，下一拍再试（连续滚动时补挂自动暂停）。
      // 例外是已经滚到顶部附近——这时用户需要的就是更早的历史，继续补。
      const vp = viewport();
      const nearTop = vp ? vp.scrollTop <= BACKFILL_NEAR_TOP_PX : false;
      if (
        !nearTop &&
        performance.now() - lastScrollAtRef.current <
          BACKFILL_SCROLL_IDLE_MS
      ) {
        arm();
        return;
      }
      recordGrow();
      suspendViewportScroll(BACKFILL_SUSPEND_MS);
      const batch = runningRef.current ? STREAMING_BATCH : batchRef.current;
      batchRef.current = Math.min(BACKFILL_MAX_BATCH, batchRef.current * 2);
      setHidden((current) => Math.max(0, current - batch));
    };
    arm();
    return () => {
      cancelled = true;
      if (hasIdle) window.cancelIdleCallback(handle);
      else window.clearTimeout(handle);
    };
  }, [hidden, revealAll]);

  // 查找/深链要定位窗口外的消息：一次性全挂（用户主动动作，允许长任务）
  useEffect(() => {
    if (!revealAll) return;
    recordGrow();
    setHidden(0);
  }, [revealAll]);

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

  return (
    <div ref={rootRef} className="contents">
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
