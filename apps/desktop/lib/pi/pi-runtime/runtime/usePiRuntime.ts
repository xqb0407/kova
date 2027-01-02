// vendored from assistant-ui `@assistant-ui/react-pi@0.0.25` (MIT) —
// https://github.com/assistant-ui/assistant-ui/tree/main/packages/react-pi
// 保留上游文件名与结构以便对照上游 cherry-pick；改动需在此注明：
// vendored path: src/usePiRuntime.ts（runtime/ 子目录对应上游 src/runtime/）

"use client";

import {
  ExportedMessageRepository,
  useAui,
  useAuiState,
  useCloudThreadListAdapter,
  useExternalStoreRuntime,
  useRemoteThreadListRuntime,
} from "@assistant-ui/react";
import type {
  AssistantRuntime,
  ExternalStoreAdapter,
  ExternalThreadQueueAdapter,
  ThreadMessage,
  ThreadMessageLike,
} from "@assistant-ui/react";
import { invokeUserCallback } from "@assistant-ui/core/internal";
import { useReplaySafeEffect } from "./useReplaySafeEffect";
import {
  useEffect,
  useEffectEvent,
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  HISTORY_PAGE_SIZE,
  PiThreadController,
  readSteeringIntent,
  type PiThreadControllerLike,
} from "./ThreadController";
import { createPiThreadState, type PiThreadState } from "./threadState";
import type { PiClient, PiQueueEntry, PiThreadMetadata } from "../types";
import {
  base64ImageFile,
  isImageMimeOk,
  localPathToFileUrl,
} from "@/lib/attachments/prompt-attachments";
import { previewQueueContent } from "@/lib/pi/queue-preview";
import { withoutInternalReportEntries } from "@/lib/pi/queue-rows";
import { hydrateCodeComments } from "@/lib/composer/code-comment-store";
import { addChatAnnotations } from "@/lib/composer/chat-annotation-store";
import {
  responseForToolApproval,
  splitHostUiRequests,
  type PiInterruptAnswer,
} from "./hostUi";
import { piExtras } from "./piExtras";
import type { PiRuntimeExtrasInternal, PiRuntimeOptions } from "./runtimeTypes";
import { PI_SDK, disposeControllers } from "pi-runtime";
import { clearSnapshotImageCache } from "@/lib/pi/snapshot-images";
import { piResumableStorage } from "@/lib/pi/pi-resume-storage";
import { readLastThread, syncClearLastThread } from "@/lib/pi/pi-last-thread";
import {
  isLocalThreadId,
  isSessionNotFoundError,
  markSilentRuntimeAction,
  notifyThreadMissing,
} from "./thread-missing";
// 桌面扩展（迁移 4c/5）：本地线程 id -> pi sessionId 绑定登记。新链路的
// threadListItem.id 在本会话内保持 __LOCALID_ 原值（core reconcileInitializedThread
// 保留原 mapping id），只有刷新后才等于 sessionId——消费侧请求（context_info/
// set_mode/主题胶囊等）全靠这张表把线程 id 换成 sessionId，否则 threadId-only
// 请求会让 sidecar 懒建空白会话（对话失忆）。
import {
  piSessionRegistry,
  piStoreKeyForThread,
  refreshSessionPrefs,
} from "@/lib/pi/pi-thread-adapter";
import { flushDraftAppModeSelectionAsync } from "@/lib/pi/pi-session-app-mode";
import { flushDraftThemeSelection } from "@/lib/design-themes/design-themes";
import { flushDraftModeSelection } from "@/lib/pi/pi-session-mode";
import {
  flushDraftModelSelection,
  getThreadModelSnapshot,
  hasOwnThreadModel,
  hydrateThreadModel,
  hydrateThreadModelFromSnapshot,
} from "@/lib/pi/pi-session-model";
import { flushDraftThinkingSelection } from "@/lib/pi/pi-session-thinking";
import {
  purgeThreadPanelTabs,
  rekeyPanelThread,
} from "@/lib/panels/panel-tabs";
import { rekeyPanelOpenPref } from "@/lib/panels/panel-open-pref";
import { purgeThreadTurns } from "@/lib/panels/turn-collapse";
import { registerPerfProbeSource } from "@/lib/perf-probe";
import { isDesktop } from "@/lib/desktop-env";
import { getWorktreeDraft, setWorktreeDraft, setWorktreeDraftStatus } from "@/lib/workspace/worktree-draft";
import { installRestartReconcile, isPiStateBusy } from "./sidecar-restart-reconcile";

const EMPTY_THREAD_STATE = createPiThreadState("__pending__");
const EMPTY_PROJECTED_MESSAGES: readonly ThreadMessageLike[] = [];
const EMPTY_MESSAGE_REPOSITORY = ExportedMessageRepository.fromArray([]);

// ---------------------------------------------------------------------------
// Controller registry (cached across StrictMode remounts).
// ---------------------------------------------------------------------------

type PiControllerRegistry = {
  /** The client these controllers are bound to (a new client ⇒ a new registry). */
  client: PiClient;
  controllers: Map<string, PiThreadController>;
  /** 最近一次取用/创建时刻（淘汰冷却，见 CONTROLLER_EVICT_GRACE_MS） */
  touchedAt: Map<string, number>;
  readonly disposed: boolean;
  activate(): void;
  dispose(): void;
};

/** 控制器缓存上限：4 份（覆盖常见的 4 个并发会话来回切）。StrictMode 重挂与
 *  快速切回必命中（LRU 顺序保证）；超出上限的**空闲**控制器（无挂载消费者）
 *  被淘汰并 dispose——释放整段转录投影。图片字符串已跨控制器共享（见
 *  snapshot-images），常驻多份的主要成本从图片降回文本/投影；同时控制器
 *  只在主线程取用，旧会话不会被误续命，4 份缓存有界。 */
const MAX_CACHED_CONTROLLERS = 4;

let lastRegistry: PiControllerRegistry | null = null;
/** 已 activate 的 registry 数：全部卸载后释放全局图片 intern 缓存 */
let activeRegistryCount = 0;

const createRegistry = (client: PiClient, opts?: { pinned?: boolean }): PiControllerRegistry => {
  const controllers = new Map<string, PiThreadController>();
  /** 最近一次被取用/创建的时刻（淘汰冷却用，见 getController） */
  const touchedAt = new Map<string, number>();
  let disposed = false;
  let active = false;
  let releaseTimer: ReturnType<typeof setTimeout> | null = null;
  const isMainRegistry = opts?.pinned !== true;
  const registry: PiControllerRegistry = {
    client,
    controllers,
    touchedAt,
    get disposed() {
      return disposed;
    },
    activate() {
      disposed = false;
      if (releaseTimer) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
      if (!active) {
        active = true;
        activeRegistryCount += 1;
      }
      // 延迟清理可能先于重新激活（如 React Activity 隐藏超时后再显示）：
      // 空位时恢复主 registry 引用，避免重启对账/探针永久拿到 null。
      if (isMainRegistry && lastRegistry === null) lastRegistry = registry;
    },
    dispose() {
      disposed = true;
      if (active) {
        active = false;
        activeRegistryCount = Math.max(0, activeRegistryCount - 1);
      }
      disposeControllers(controllers.values());
      // Controllers stay cached so a StrictMode cleanup/remount reuses them;
      // a real unmount drops this whole registry. 延后到下一拍确认没有
      // StrictMode 同步重挂后，再清掉控制器/图片缓存，防止停在 lastRegistry。
      if (releaseTimer) clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => {
        releaseTimer = null;
        if (active) return;
        controllers.clear();
        touchedAt.clear();
        if (lastRegistry === registry) lastRegistry = null;
        if (activeRegistryCount === 0) clearSnapshotImageCache();
      }, 0);
    },
  };
  // 嵌套宿主（usePinnedPiRuntime）的 registry 不抢占 lastRegistry：
  // sidecar 重启对账（installRestartReconcile）永远对准主 runtime 的注册表。
  if (!opts?.pinned) lastRegistry = registry;
  return registry;
};

/** 淘汰冷却：创建后/最近使用后这段时间内绝不淘汰。刚创建的控制器在 effect
 *  订阅之前 hasConsumers() 为 false，同一渲染趟里的后续创建会把它当作"空闲"
 *  误淘——被淘掉的却是当前会话正在挂载的实例，于是每趟渲染都重建：
 *  `[controller]` 挂载 effect 重跑 load() → 发布 loading → 全量通知 → 再渲染，
 *  和 store「每次提交都 notify」的泵叠成同步嵌套自环（Maximum update depth
 *  exceeded，界面完全卡死）。冷却只推迟空闲释放，常态下仍按上限回收。 */
const CONTROLLER_EVICT_GRACE_MS = 15_000;

const getController = (registry: PiControllerRegistry, threadId: string) => {
  const { controllers, touchedAt } = registry;
  const existing = controllers.get(threadId);
  if (existing) {
    // LRU touch：Map 迭代序=插入序，删了再插把它沉到尾（最近使用）
    controllers.delete(threadId);
    controllers.set(threadId, existing);
    touchedAt.set(threadId, Date.now());
    return existing;
  }
  const controller = new PiThreadController(registry.client, threadId);
  touchedAt.set(threadId, Date.now());
  controllers.set(threadId, controller);
  if (controllers.size > MAX_CACHED_CONTROLLERS) {
    const now = Date.now();
    for (const [id, cached] of controllers) {
      if (controllers.size <= MAX_CACHED_CONTROLLERS) break;
      if (id === threadId || cached.isInUse()) continue;
      // 冷却只保护「刚创建、还没订阅上」的控制器（loadState=pending）；已经
      // 加载过的空闲控制器即使刚切走也立即按上限淘汰，否则连续快速切 4 个
      // 会话时冷却期内谁都不淘汰，上限形同虚设。淘汰后切回由快照冷读重建。
      const fresh = now - (touchedAt.get(id) ?? 0) < CONTROLLER_EVICT_GRACE_MS;
      if (fresh && cached.getState().loadState === "pending") continue;
      controllers.delete(id);
      touchedAt.delete(id);
      try {
        cached.dispose();
      } catch (error) {
        console.error("[usePiRuntime] controller dispose failed", error);
      }
      // 会话级台账（轮耗时/折叠覆盖）一并清理：下次打开由快照重新播种
      purgeThreadTurns(id);
    }
  }
  return controller;
};

registerPerfProbeSource("piControllers", () => lastRegistry?.controllers.size ?? 0);

export const NOOP_CONTROLLER: PiThreadControllerLike = {
  getState: () => EMPTY_THREAD_STATE,
  getProjectedMessages: () => EMPTY_PROJECTED_MESSAGES,
  getMessageRepository: () => EMPTY_MESSAGE_REPOSITORY,
  getVersion: () => 0,
  subscribe: () => () => {},
  subscribeMetadata: () => () => {},
  subscribeMessages: () => () => {},
  isLive: () => false,
  connect: () => () => {},
  load: async () => {},
  refresh: async () => {},
  loadOlderHistory: async () => {},
  sendMessage: async () => {},
  // 症状3：reload/edit 桩（无活动线程时静默 no-op，与 4a 队列桩同款语义）
  reloadMessage: async () => {},
  editMessage: async () => {},
  cancel: async () => {},
  clearQueue: async () => ({ steering: [], followUp: [], items: [] }),
  willQueueSend: () => false,
  // 改动（4a）：NOOP 桩补齐逐项操作（无活动线程时静默 no-op）
  queueCancel: async () => {},
  queuePromote: async () => {},
  queueSteer: async () => {},
  queuePop: async () => null,
  queueResend: async () => {},
  // 改动（v3.1）：暂停/恢复/排序桩
  queuePause: async () => {},
  queueResume: async () => {},
  queueMove: async () => {},
  setModel: async () => {},
  setThinkingLevel: async () => {},
  respondToToolApproval: async () => {},
  resumeToolCall: async () => {},
  respondToHostUiRequest: async () => {},
  dispose: () => {},
};

const invokePiErrorCallback = (
  onError: PiRuntimeOptions["onError"],
  error: unknown,
) => {
  void invokeUserCallback("react-pi", "onError", onError, error);
};

const buildExtras = (
  controller: PiThreadControllerLike,
  state: PiThreadState,
): PiRuntimeExtrasInternal => {
  const { freeStanding } = splitHostUiRequests(state.hostUiRequests);
  return piExtras.provide({
    controller,
    state,
    metadata: state.metadata,
    status: state.runStatus === "failed" ? "failed" : state.runStatus,
    readiness: state.readiness,
    contextUsage: state.contextUsage,
    hostUiRequests: freeStanding,
    allHostUiRequests: state.hostUiRequests,
    queue: state.queue,
    steerDeliveries: state.steerDeliveries,
    compaction: state.compaction,
    retry: state.retry,
    lastError: state.lastError,
    cancel: () => controller.cancel(),
    refresh: () => controller.refresh(),
    clearQueue: () => controller.clearQueue(),
    // 改动（4a）：逐项队列操作透出
    queueCancel: (id) => controller.queueCancel(id),
    queuePromote: (id) => controller.queuePromote(id),
    queueSteer: (id, entry) => controller.queueSteer(id, entry),
    queuePop: () => controller.queuePop(),
    queueResend: (entry) => controller.queueResend(entry),
    // 改动（v3.1）：暂停/恢复/排序透出
    queuePause: () => controller.queuePause(),
    queueResume: () => controller.queueResume(),
    queueMove: (id, toIndex) => controller.queueMove(id, toIndex),
    setModel: (input) => controller.setModel(input),
    setThinkingLevel: (level) => controller.setThinkingLevel(level),
    respondToHostUiRequest: (response) =>
      controller.respondToHostUiRequest(response),
    respondToToolApproval: (id, approved) =>
      controller.respondToToolApproval(id, approved),
    resumeToolCall: (toolCallId, payload) =>
      controller.resumeToolCall(toolCallId, payload),
  });
};

export const EMPTY_RUNTIME_EXTRAS = buildExtras(
  NOOP_CONTROLLER,
  EMPTY_THREAD_STATE,
);

// ---------------------------------------------------------------------------
// Per-thread runtime.
// ---------------------------------------------------------------------------

const stateSnapshotOf = (controller: PiThreadControllerLike): PiThreadState =>
  controller.getStateSnapshot?.() ?? controller.getState();

const usePiControllerState = (
  controller: PiThreadControllerLike,
): PiThreadState => {
  const getSnapshot = useCallback(
    () => stateSnapshotOf(controller),
    [controller],
  );
  return useSyncExternalStore(
    useCallback(
      (listener: () => void) => controller.subscribe(listener),
      [controller],
    ),
    getSnapshot,
    getSnapshot,
  );
};

const usePiControllerMessageRepository = (
  controller: PiThreadControllerLike,
): ExportedMessageRepository => {
  const getSnapshot = useCallback(
    () => controller.getMessageRepository(),
    [controller],
  );
  return useSyncExternalStore(
    useCallback(
      (listener: () => void) => controller.subscribeMessages(listener),
      [controller],
    ),
    getSnapshot,
    getSnapshot,
  );
};

export const usePiControllerStateSelector = <T>(
  controller: PiThreadControllerLike,
  selector: (state: PiThreadState) => T,
): T => {
  // `useSyncExternalStore` compares snapshots with `Object.is`, so selecting
  // inside `getSnapshot` is what lets the store observe the selected slice
  // rather than the whole state. Memoizing on the source state keeps repeated
  // reads of one state object referentially stable; re-keying the memo on the
  // selector re-runs a changed closure instead of replaying its last result.
  const getSelection = useMemo(() => {
    let memo: { state: PiThreadState; selection: T } | undefined;
    return () => {
      const state = stateSnapshotOf(controller);
      if (!memo || memo.state !== state)
        memo = { state, selection: selector(state) };
      return memo.selection;
    };
  }, [controller, selector]);

  return useSyncExternalStore(
    useCallback(
      (listener: () => void) => controller.subscribe(listener),
      [controller],
    ),
    getSelection,
    getSelection,
  );
};

/** 「自认为在跑」判据与换代对账共用一份（sidecar-restart-reconcile）：
 *  runStatus 之外还看压缩/重试——它们卡死同样表现为不可交互 */
const isPiStateRunning = isPiStateBusy;

// sidecar 换代对账的实现在 sidecar-restart-reconcile.ts（可测的独立模块）：
// pi_restarted 广播 → 在跑线程快照归位。registry 供给用 getter 而非闭包值，
// 回调触发时读到的总是当前活跃 registry（重挂会整体换新）。
// 只在桌面宿主装订：pi-chunk-batch 是桌面 IPC 专属传输，SSR 与纯浏览器
// （直接开 localhost 调 UI）没有 kovaHost，装订只会抛错并
// 在控制台留一条 "kovaHost missing" 噪音；远程网页端由 WsPiChannel 同效。
if (isDesktop()) installRestartReconcile(() => lastRegistry);

/** 排队内容退回 composer（v3.1 导出）：文本追加进草稿（多条 \n\n 连接，
 *  草稿已有内容时追加不覆盖）、图片还原成附件（纯文本模型按 gate 跳过并
 *  提示一次）、文档按 path/data 还原成文档附件（桌面零拷贝 / 网页内联）；
 *  「询问」引用回填成 composer 的引用预览（不再塞裸 `>` 文本）。
 *  调用方：停止生成（只回填最后一条，见 onCancel）与队列条「编辑」（单条
 *  退回，改完重发）；「删除」是纯删除不走这里。返回成功还原的条目数。 */
export const restoreQueueItemsToComposer = async (
  aui: ReturnType<typeof useAui>,
  items: readonly PiQueueEntry[],
): Promise<number> => {
  if (items.length === 0) return 0;
  // 「询问」引用在 prompt 里是前导 Markdown 引用块：单条回填时还原成
  // composer 的引用预览（挂回原来的样子），正文只回填引用块之后的部分。
  // 多条目调用方目前不存在（停止生成/队列编辑都只传一条），保留旧的整段
  // 文本回填，避免把多个引用压进一个 quote 丢内容。
  const previews = items.map((item) => previewQueueContent(item.content));
  // 队列项带着完整评论块：编辑/停止回填时先 hydrate，重发块才拿得到正文
  for (const preview of previews) {
    if (preview.codeComments.length > 0) {
      hydrateCodeComments(preview.codeComments);
    }
  }
  // 划词注释同理：回填进草稿 store，输入框出现注释胶囊、消息重新高亮，重发
  // 时控制器再从 store 并入隐藏块
  const restoreThreadId = aui.threads.getState().mainThreadId;
  if (restoreThreadId) {
    const annotationKey = piStoreKeyForThread(restoreThreadId);
    for (const preview of previews) {
      if (preview.chatAnnotations.length > 0) {
        addChatAnnotations(annotationKey, preview.chatAnnotations);
      }
    }
  }
  const first = previews[0];
  if (items.length === 1 && first?.quote) {
    const existing = aui.composer.getState().quote;
    // 同段引用重入（重试/双跑）不重复拼接
    const quoteText =
      existing?.text && existing.text !== first.quote
        ? `${existing.text}\n\n${first.quote}`
        : (existing?.text ?? first.quote);
    aui.composer.setQuote({
      text: quoteText,
      messageId: existing?.messageId ?? "",
    });
  }
  const restoreText = [
    first?.text ?? "",
    ...(first?.warnings ?? []),
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
  const texts =
    items.length === 1
      ? [restoreText]
      : items.map((item) => item.content);
  const restoredTexts = texts.filter((text) => text.trim().length > 0);
  if (restoredTexts.length > 0) {
    const restored = restoredTexts.join("\n\n");
    const draft = aui.composer.getState().text;
    aui.composer.setText(draft.trim().length > 0 ? `${draft}\n\n${restored}` : restored);
  }
  let index = 0;
  for (const item of items) {
    for (const attachment of item.attachments ?? []) {
      const mimeType = attachment.mimeType || "application/octet-stream";
      const name = attachment.name;
      if (isImageMimeOk(mimeType)) {
        if (!attachment.data) continue;
        const file = base64ImageFile(
          name,
          mimeType,
          attachment.data,
          index++,
        );
        if (!file) continue;
        await aui.composer.addAttachment(file).catch(() => {});
        continue;
      }
      // 文档：path（桌面端）→ file:// 零拷贝；data（网页端）→ data URL 内联。
      // 与 composer 直选的文档附件同形，发送时 extractPromptAttachments 再还原
      const url = attachment.path
        ? localPathToFileUrl(attachment.path)
        : attachment.data
          ? `data:${mimeType};base64,${attachment.data}`
          : "";
      if (!url) continue;
      await aui.composer
        .addAttachment({
          type: "document",
          name: name ?? "attachment",
          contentType: mimeType,
          content: [
            {
              type: "file",
              data: url,
              mimeType,
              filename: name ?? "attachment",
              sourceType: "url",
            },
          ],
        })
        .catch(() => {});
    }
  }
  return items.length;
};

const usePiThreadStore = (
  controller: PiThreadControllerLike,
  options: PiRuntimeOptions,
  /** 嵌套宿主（usePinnedPiRuntime）传入：AuiProvider 挂载后回填的嵌套客户端。
   *  缺省用调用处上下文的 aui（主 runtime 场景）。 */
  auiOverrideRef?: { current: ReturnType<typeof useAui> | undefined },
): ExternalStoreAdapter<ThreadMessage> => {
  // aui 只经 ref 取用，**不进 useMemo 依赖**：@assistant-ui/tap 的 memo 依赖
  // 比较在 dev 下会对依赖数组做 join()，把 aui 客户端代理塞进依赖会触发
  // "The current scope does not have a toString property"（依赖数组长度变化时
  // 直接红屏）；停收回填是事件回调，读当前值即可，无需依赖参与比较。
  const contextAui = useAui();
  const auiRef = useRef<ReturnType<typeof useAui>>(contextAui);
  auiRef.current = auiOverrideRef?.current ?? contextAui;
  const state = usePiControllerState(controller);
  const messageRepository = usePiControllerMessageRepository(controller);

  const {
    adapters,
    isDisabled,
    isSendDisabled,
    onError,
    suggestions,
    unstable_capabilities,
  } = options;
  // pending（线程 store 挂载后、load() 的 effect 生效前）也按加载中上报：
  // 否则切换会话的空窗里「还没加载」会被消息视图当成「空会话」，先闪一帧
  // 欢迎页（判定见 thread.tsx 的 isNewChatView）。loadState 没有 failed 取值，
  // load() 失败会落回 loaded（带 lastError），不会因此卡成死骨架屏。
  const isLoading = state.loadState !== "loaded";
  const isRunning = isPiStateRunning(state);

  const onLoadError = useEffectEvent((error: unknown) => {
    invokePiErrorCallback(onError, error);
  });

  useEffect(() => {
    if (controller === NOOP_CONTROLLER) return;
    const current = controller.getState();
    if (current.loadState === "loaded" && !controller.loadFailed?.()) {
      // 已加载且事件订阅仍在线：状态由实时事件持续更新，切回不必再拉整份
      // 快照（快照 JSON.parse + 全量重投影是切会话长任务的主要来源）。
      if (controller.isLive?.()) return;
      // 已加载但订阅断过（30s 空闲退订/换代）：旧内容先上屏，空闲时再后台
      // 对账最新快照，避免把切会话首帧堵在几十 MB 的 JSON.parse 上。
      let cancelled = false;
      const refresh = () => {
        if (!cancelled) void controller.load().catch(onLoadError);
      };
      if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
        const id = window.requestIdleCallback(refresh, { timeout: 1500 });
        return () => {
          cancelled = true;
          window.cancelIdleCallback(id);
        };
      }
      const timer = setTimeout(refresh, 50);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }
    void controller.load().catch(onLoadError);
  }, [controller]);

  // A running thread must stream live events even when this client never
  // called `sendMessage` — e.g. the first message of a new thread starts the
  // run server-side inside `createThread`. The supervisor already holds a live
  // record for a running thread, so subscribing attaches to it.
  // 改动（4a）：队列非空时同样保持订阅——空闲断开后，sidecar 串行链在上一轮
  // 收尾时自派发的下一轮 agent_start 对前端不可见（事件路由按订阅分流），
  // 接力泵无从感知；订阅保活让链节派发原生可见，泵只剩孤儿队列一种场景。
  // 改动（2026-10-04，与移动端同款）：改为**活动会话常驻订阅**。原条件
  // （running || 本地队列非空）会在"轮已收尾、本地队列已空"时退订；而队列变化
  // 还有第三处来源——另一端：手机取消/清空排队消息时本端已退订，那条 queue_update
  // 被丢掉，于是队列条永远留着一条已删的幽灵项，点它自己的 × 也无效（清空帧同样
  // 收不到）。订阅只是本地登记监听（sidecar 的 thread_event 本就广播到这条连接），
  // 零流量增量，换来"看着的会话"对另一端改动实时跟随。
  useReplaySafeEffect(() => {
    if (controller === NOOP_CONTROLLER) return;
    // 快照统一由上面的 load() 调度（已加载且在线直接用缓存状态；断过订阅的
    // 空闲后台对账），订阅本身不再额外播种一份快照。
    return controller.connect({ includeSnapshot: false });
  }, [controller]);

  const extras = useMemo<PiRuntimeExtrasInternal>(
    () => buildExtras(controller, state),
    [controller, state],
  );

  // Pi queues natively (`prompt()` steers/follows up mid-run), so the queue
  // adapter forwards every send straight to the controller instead of
  // buffering client-side. Exposing it flips on `capabilities.queue`, which is
  // what lets the composer keep accepting input while a run is streaming
  // (mid-run sends steer by default; `send({ steer: false })` queues a
  // follow-up).
  // 改动（4a）：条目 id 用真实 reqId（state.queue 条目化）；框架面的
  // move/edit/remove 接到逐项操作——move 无锚点进 steer 车道 = 立即发送
  // （中止当前轮并执行该项，语义与 queue_promote 一致），edit = 删旧项重发。
  const queue = useMemo<ExternalThreadQueueAdapter>(
    () => ({
      items: withoutInternalReportEntries(state.queue.followUp).map((entry) => ({
        id: entry.id,
        prompt: entry.content,
        parts: [{ type: "text" as const, text: entry.content }],
      })),
      steerItems: state.queue.steering.map((entry) => ({
        id: entry.id,
        prompt: entry.content,
        parts: [{ type: "text" as const, text: entry.content }],
      })),
      enqueue: (message) => {
        void controller
          .sendMessage(message)
          .catch((error: unknown) => invokePiErrorCallback(onError, error));
      },
      steer: (message) => {
        // 运行中的 append 会被外部 store 默认投进 steer 车道（message.steer
        // 缺省即按 isRunning 选 lane，而 thread.append 的规范化会剥掉 steer
        // 字段）；消息可在 runConfig.custom 显式声明 streamingBehavior——
        // 与 ThreadController 同一解析点，声明 followUp 时按排队派发（空正文
        // 仅划词注释的排队发送走这条），其余保持 steer。
        const intent = readSteeringIntent(message);
        void controller
          .sendMessage(message, {
            streamingBehavior: intent === "followUp" ? "followUp" : "steer",
          })
          .catch((error: unknown) => invokePiErrorCallback(onError, error));
      },
      move: (queueItemId, placement) => {
        if (placement.lane !== "steer") return;
        void controller
          .queuePromote(queueItemId)
          .catch((error: unknown) => invokePiErrorCallback(onError, error));
      },
      edit: (queueItemId, message) => {
        void (async () => {
          await controller.queueCancel(queueItemId);
          await controller.sendMessage(message);
        })().catch((error: unknown) => invokePiErrorCallback(onError, error));
      },
      remove: (queueItemId) => {
        void controller
          .queueCancel(queueItemId)
          .catch((error: unknown) => invokePiErrorCallback(onError, error));
      },
    }),
    [controller, state.queue, onError],
  );

  const store = useMemo<ExternalStoreAdapter<ThreadMessage>>(
    () => ({
      isDisabled,
      isSendDisabled,
      unstable_capabilities,
      suggestions,
      isLoading,
      isRunning,
      messageRepository,
      extras,
      queue,
      ...(adapters ? { adapters } : {}),
      onNew: async (message) => {
        try {
          await controller.sendMessage(message);
        } catch (error) {
          invokePiErrorCallback(onError, error);
          throw error;
        }
      },
      // 症状3：接上 onReload/onEdit 即激活重新生成/编辑按钮（capabilities
      // 由字段存在性推导）；截断+重发在 controller 内完成，运行中由
      // sidecar busy 守卫拒绝并走 onError 呈现。core 对这两个 handler 是
      // 即发即忘（不 await 不 catch），失败必须收敛于此、禁止再抛——
      // 否则成为未处理的 Promise 拒绝直接触发运行时错误遮罩
      onReload: async (parentId) => {
        try {
          await controller.reloadMessage(parentId);
        } catch (error) {
          invokePiErrorCallback(onError, error);
        }
      },
      onEdit: async (message) => {
        try {
          await controller.editMessage(message);
        } catch (error) {
          invokePiErrorCallback(onError, error);
        }
      },
      onCancel: async () => {
        try {
          // 停止语义：只中止当前轮，不取消排队项。
          // sidecar 收尾时把该线程队列置为暂停（pauseReason="stopped"），
          // 排队条保留全部条目；用户点「继续排队发送」再派发。
          await controller.cancel();
        } catch (error) {
          invokePiErrorCallback(onError, error);
          throw error;
        }
      },
      onRespondToToolApproval: async (response) => {
        try {
          const request = controller
            .getState()
            .hostUiRequests.find((r) => r.id === response.approvalId);
          if (!request) {
            throw new Error(
              `No pending host-UI request "${response.approvalId}"`,
            );
          }
          await controller.respondToHostUiRequest(
            responseForToolApproval(request, response),
          );
        } catch (error) {
          invokePiErrorCallback(onError, error);
          throw error;
        }
      },
      onResumeToolCall: ({ toolCallId, payload }) => {
        void controller
          .resumeToolCall(toolCallId, payload as PiInterruptAnswer)
          .catch((error) => invokePiErrorCallback(onError, error));
      },
    }),
    [
      controller,
      extras,
      messageRepository,
      queue,
      adapters,
      isDisabled,
      isLoading,
      isRunning,
      isSendDisabled,
      onError,
      suggestions,
      unstable_capabilities,
    ],
  );

  return store;
};

/** 本地改动（UI 格式回归）：新会话乐观消息与 messageProjection 的
 * projectUserContent 对齐——图片投成 attachments（气泡外附件卡），不再拍进
 * 气泡 content。composer 附件（CompleteAttachment，图片带 image 内容 part →
 * useAttachmentSrc 出缩略图）直接透传；content 里的 image/file part 同样转成
 * 附件形态。 */
const toOptimisticThreadMessage = (
  message: Parameters<ExternalStoreAdapter<ThreadMessageLike>["onNew"]>[0],
  index: number,
): ThreadMessageLike => {
  const id = `pi-new-user:${index}`;
  const parts: Exclude<ThreadMessageLike["content"], string>[number][] = [];
  const attachments: NonNullable<ThreadMessageLike["attachments"]>[number][] = [
    ...(message.attachments ?? []),
  ];
  let imgSeq = 0;
  for (const part of message.content) {
    if (part.type === "image") {
      imgSeq += 1;
      attachments.push({
        id: `${id}-att-${imgSeq}`,
        type: "image",
        name: part.filename ?? `image-${imgSeq}`,
        status: { type: "complete" },
        content: [part],
      });
    } else if (part.type === "file") {
      const isImage = part.mimeType.startsWith("image/");
      imgSeq += 1;
      attachments.push({
        id: `${id}-att-${imgSeq}`,
        type: isImage ? "image" : "document",
        name: part.filename ?? (isImage ? `image-${imgSeq}` : "attachment"),
        contentType: part.mimeType,
        status: { type: "complete" },
        content: [part],
      });
    } else {
      parts.push(part);
    }
  }
  return {
    id,
    role: "user",
    createdAt: new Date(),
    content: parts,
    ...(attachments.length ? { attachments } : {}),
  };
};

const useNewPiThreadStore = (
  registry: PiControllerRegistry,
  options: PiRuntimeOptions,
): ExternalStoreAdapter<ThreadMessage> => {
  const aui = useAui();
  const {
    adapters,
    cloud,
    isDisabled,
    isSendDisabled,
    onError,
    suggestions,
    unstable_capabilities,
  } = options;
  const [optimisticMessages, setOptimisticMessages] = useState<
    readonly ThreadMessageLike[]
  >([]);
  const optimisticMessageIndexRef = useRef(0);
  const optimisticRepository = useMemo(
    () => ExportedMessageRepository.fromArray(optimisticMessages),
    [optimisticMessages],
  );

  const store = useMemo<ExternalStoreAdapter<ThreadMessage>>(
    () => ({
      isDisabled: isDisabled ?? false,
      isSendDisabled,
      unstable_capabilities,
      suggestions,
      isLoading: false,
      isRunning: false,
      messageRepository: optimisticRepository,
      extras: EMPTY_RUNTIME_EXTRAS,
      ...(adapters ? { adapters } : {}),
      onNew: async (message) => {
        try {
          // The core starts thread initialization before dispatching onNew,
          // so adapter.initialize has already created the thread empty;
          // deliver the message to the live thread.
          const { remoteId, externalId } =
            await aui.threadListItem.initialize();
          if (registry.disposed) return;
          const piThreadId = cloud ? externalId : (externalId ?? remoteId);
          if (!piThreadId) {
            throw new Error("This thread has no Pi thread to send to.");
          }
          const target = getController(registry, piThreadId);
          // 排队中的消息不进消息列表（设计文档 §3.3 R1）：目标线程忙时这条会进
          // 队列，唯一呈现是排队条——压乐观气泡会留下"已发送"的幻影，且队列条
          // 上同时挂着它，删队列行也撤不回（气泡不挂在队列条目上）。判定口径
          // 与控制器 sendUserAppend 的 isQueuedSend 同源（controller.willQueueSend）。
          const queued = target.willQueueSend();
          const optimistic = queued
            ? null
            : toOptimisticThreadMessage(message, optimisticMessageIndexRef.current++);
          if (optimistic) {
            setOptimisticMessages((messages) => [...messages, optimistic]);
          }
          const removeOptimisticMessage = () => {
            if (!optimistic) return;
            setOptimisticMessages((messages) =>
              messages.filter((candidate) => candidate !== optimistic),
            );
          };
          await target.sendMessage(message);
          removeOptimisticMessage();
        } catch (error) {
          invokePiErrorCallback(onError, error);
          throw error;
        }
      },
    }),
    [
      aui,
      optimisticRepository,
      registry,
      adapters,
      cloud,
      isDisabled,
      isSendDisabled,
      onError,
      suggestions,
      unstable_capabilities,
    ],
  );

  return store;
};

const useRuntimeHook = (
  registry: PiControllerRegistry,
  options: PiRuntimeOptions,
) => {
  // 切片纪律（卡死修复）：只选 primitive，绝不返回整个对象。
  // s.threadListItem 是派生对象切片，特定时序下每次读取都会换引用；配合 store
  // 「每次提交都 notifySubscribers」的泵，会形成 forceStoreRerender → commit →
  // notify 的同步嵌套自环（Maximum update depth exceeded，界面卡死）。
  // 拆成三个 primitive 切片后语义不变，身份抖动无从传播。
  const isMainThread = useAuiState(
    (state) => state.threads.mainThreadId === state.threadListItem.id,
  );
  const itemExternalId = useAuiState((state) => state.threadListItem.externalId);
  const itemRemoteId = useAuiState((state) => state.threadListItem.remoteId);
  const threadId = options.cloud
    ? itemExternalId
    : (itemExternalId ?? itemRemoteId);

  // No render-local cache on top: `getController` is already an idempotent
  // registry lookup, and a second cache could outlive a recreated registry.
  // 只有主线程才取真控制器：useRemoteThreadListRuntime 会把访问过的每个
  // 会话的 runtimeHook 都常驻宿主里（切走后 isMainThread=false，传给下面
  // 的已经是 NOOP）。此前无条件 getController 会给每个访问过的会话建/续
  // 一个控制器并刷新 LRU 时间，既让控制器数量随访问线性涨，也把淘汰冷却
  // 永久顶满——切几次长会话堆里就挂着几个完整转录投影。
  const controller =
    threadId && isMainThread
      ? getController(registry, threadId)
      : NOOP_CONTROLLER;

  const threadStore = usePiThreadStore(
    isMainThread ? controller : NOOP_CONTROLLER,
    options,
  );
  const newThreadStore = useNewPiThreadStore(registry, options);

  // One runtime whose store CONTENT switches between the new-thread and
  // live-thread branches. Returning two alternating runtime instances breaks
  // the remote-thread-list main binding: it can latch onto the runtime that
  // was current at switch time and miss the other one's later updates.
  return useExternalStoreRuntime<ThreadMessage>(
    threadId ? threadStore : newThreadStore,
  );
};

// ---------------------------------------------------------------------------
// Thread-list metadata mapping.
// ---------------------------------------------------------------------------

const mapThreadMetadata = (metadata: PiThreadMetadata) => ({
  status: metadata.archived ? ("archived" as const) : ("regular" as const),
  remoteId: metadata.id,
  externalId: metadata.id,
  ...(metadata.title !== undefined ? { title: metadata.title } : {}),
  // updatedAt（sidecar session.modified）→ AUI 列表项 lastMessageAt：侧边栏
  // 「距最后一条消息」的时间源。上游映射漏了它，列表时间整体消失（2026-10-01）
  ...(metadata.updatedAt ? { lastMessageAt: new Date(metadata.updatedAt) } : {}),
  custom: {
    status: metadata.status,
    ...(metadata.workspacePath !== undefined
      ? { workspacePath: metadata.workspacePath }
      : {}),
    ...(metadata.sessionFile !== undefined
      ? { sessionFile: metadata.sessionFile }
      : {}),
    ...(metadata.parentSessionPath !== undefined
      ? { parentSessionPath: metadata.parentSessionPath }
      : {}),
  },
});

// ---------------------------------------------------------------------------
// Public hook.
// ---------------------------------------------------------------------------

export const usePiRuntime = (options: PiRuntimeOptions): AssistantRuntime => {
  const { client, cloud } = options;
  const [pinnedRegistry, setPinnedRegistry] = useState(() => ({
    client,
    registry: createRegistry(client),
  }));
  let currentRegistry = pinnedRegistry;
  if (pinnedRegistry.client !== client) {
    currentRegistry = { client, registry: createRegistry(client) };
    setPinnedRegistry(currentRegistry);
  }
  const { registry } = currentRegistry;

  useReplaySafeEffect(() => {
    registry.activate();
    return () => registry.dispose();
  }, [registry]);

  const { workspacePath, includeArchived } = options;
  const createAdapter = () => ({
    list: async () => {
      const threads = await client.listThreads({
        ...(workspacePath !== undefined ? { workspacePath } : {}),
        ...(includeArchived !== undefined ? { includeArchived } : {}),
      });
      return { threads: threads.map(mapThreadMetadata) };
    },
    rename: async (remoteId: string, newTitle: string) => {
      await client.renameThread(remoteId, newTitle);
    },
    archive: async (remoteId: string) => {
      await client.archiveThread?.(remoteId);
    },
    unarchive: async (remoteId: string) => {
      await client.unarchiveThread?.(remoteId);
    },
    delete: async (remoteId: string) => {
      await client.deleteThread?.(remoteId);
      // 面板标签按会话分桶：会话删除即清它的桶（shell 桥回收其终端、
      // 浏览器计数重估）；桶键经 rekey 已是 sessionId，与此处 remoteId 同空间
      purgeThreadPanelTabs(remoteId);
    },
    initialize: async (threadId?: string) => {
      // 界面此刻显示/选择的模型随建会话下发：sidecar 以它为会话初始模型并钉进
      // 偏好列，首轮应答与用户所见一致。此前只靠 sidecar 自己的 lastUsed 缓存
      // 解析——缓存缺失/失效时首轮换成默认模型，界面从「最近使用」瞬间回落默认，
      // 偏好回拉后又跳回来（发送后 A→B→A 的根因）
      const draftModel = threadId ? getThreadModelSnapshot(threadId) : null;
      const worktree = threadId ? getWorktreeDraft(threadId)?.request : undefined;
      if (worktree && threadId) setWorktreeDraftStatus(threadId, "creating");
      const snapshot = await client.createThread({
        ...(worktree ? { worktree } : {}),
        ...(workspacePath !== undefined ? { workspacePath } : {}),
        ...(draftModel
          ? {
              model: {
                provider: draftModel.provider,
                modelId: draftModel.modelId,
              },
            }
          : {}),
      }).catch((error: unknown) => {
        if (worktree && threadId) setWorktreeDraftStatus(threadId, "failed", error instanceof Error ? error.message : String(error));
        throw error;
      });
      const remoteId = snapshot.metadata.id;
      // 桌面扩展：登记本地线程 id -> sessionId 绑定（与旧链路 adapter 的
      // unstable_useAdapters 同职责）。core 在首条消息派发前必跑 initialize，
      // 故发送前绑定已就位；消费侧请求随后都能换出正确 sessionId。
      if (threadId) piSessionRegistry.set(threadId, remoteId);
      // 面板标签桶随绑定从草稿 id 迁到 sessionId 键下：刷新/重启后线程行
      // id 就是 sessionId，桶才接得上（含当前指针）
      if (threadId) rekeyPanelThread(threadId, remoteId);
      // 面板开合的会话分区记录同点迁移：草稿期开的"开着"要跟到 sessionId 键下
      if (threadId) rekeyPanelOpenPref(threadId, remoteId);
      // 会话级选择的补写：草稿期（尚无 sessionId）选的模型/思考档位/工作模式只记在
      // 前端内存，此刻 sessionId 已绑定、会话行已建，定靶落库后首条消息即用该选择应答
      //（三者均 fire-and-forget 语义：内部自吞失败并回退显示）
      if (threadId) {
        // 草稿期显式选择先落库。flush 必须排在快照水合之前：水合会把
        // threadModels 填成会话初始模型，若排在前面，flush 会把「没选过」的
        // 草稿也当成显式选择多发一次 set_model（改写最近使用、追加重切行）
        flushDraftModelSelection(threadId);
        flushDraftThinkingSelection(threadId);
        // 建会话快照已带会话模型（sidecar 把初始模型钉进偏好列时）：紧接在
        // 同一同步块内补进内存，避免从绑定 sessionId 到偏好回拉之间短暂回落
        // 默认模型。草稿显式选择在前一步已落成记忆，这里不会覆盖它。
        const snapshotModel = snapshot.metadata.config;
        if (snapshotModel?.provider && snapshotModel.modelId) {
          hydrateThreadModelFromSnapshot(threadId, {
            provider: snapshotModel.provider,
            modelId: snapshotModel.modelId,
          });
        }
        // 工作模式 + 设计主题 + 会话模式/审批档：**必须 await**。工作模式决定首轮
        // 系统提示词的人群附加段（design/work），主题句随 design 段注入，会话模式
        // 决定首轮改动前问不问——晚一拍就等于首轮按全局默认档执行（选了设计却按
        // 工作答、选「工作区内自动」却直接跑命令，就是这么来的）。三者失败均内部
        // 自吞（保留草稿/本地选中态），不阻断发送
        await flushDraftAppModeSelectionAsync(threadId);
        await flushDraftThemeSelection(threadId);
        await flushDraftModeSelection(threadId);
        // 兜底：快照没带模型（老 sidecar/默认模型起步）而会话偏好列其实有值时，
        // 补一次回拉水合。已有记忆则跳过（flush 成功后会自己回拉）。
        if (!hasOwnThreadModel(threadId)) {
          void refreshSessionPrefs()
            .then(() => {
              if (!hasOwnThreadModel(threadId)) hydrateThreadModel(threadId);
            })
            .catch(() => {});
        }
      }
      if (worktree && threadId) setWorktreeDraft(threadId, null);
      return {
        remoteId,
        externalId: snapshot.metadata.id,
      };
    },
    generateTitle: async () =>
      // Pi has no server-side title summarization; titles come from
      // `session_info_changed`. Satisfy the contract with an empty stream.
      new ReadableStream({
        start(streamController) {
          streamController.close();
        },
      }) as never,
    fetch: async (threadId: string) => {
      try {
        // 这里只需要 metadata 做线程列表/状态映射；尾窗请求避免为了几项
        // 元数据把整份长转录（5MB+）拉回渲染进程解析一遍。
        const snapshot = await client.getThread(threadId, {
          tail: HISTORY_PAGE_SIZE,
          rememberWindow: false,
        });
        return mapThreadMetadata(snapshot.metadata);
      } catch (error) {
        // 陈旧行/过期指针：仍按 not found 抛出（回切逻辑靠文案清指针），
        // 但不让 assistant-ui 的触发器把它当异常糊进控制台，并让列表自愈
        if (!isSessionNotFoundError(error)) throw error;
        // 已删会话的残留登记/回切指针一并作废，避免下次启动再撞一次。
        // 本地草稿 id 不清：它名下的登记可能属于还在跑的真实会话
        if (!isLocalThreadId(threadId)) {
          piResumableStorage.clear(threadId);
          if (readLastThread() === threadId) syncClearLastThread();
        }
        notifyThreadMissing(threadId);
        throw markSilentRuntimeAction(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    },
  });
  const [pinnedAdapter, setPinnedAdapter] = useState(() => ({
    client,
    workspacePath,
    includeArchived,
    adapter: createAdapter(),
  }));
  let currentAdapter = pinnedAdapter;
  if (
    pinnedAdapter.client !== client ||
    pinnedAdapter.workspacePath !== workspacePath ||
    pinnedAdapter.includeArchived !== includeArchived
  ) {
    currentAdapter = {
      client,
      workspacePath,
      includeArchived,
      adapter: createAdapter(),
    };
    setPinnedAdapter(currentAdapter);
  }
  const piAdapter = currentAdapter.adapter;

  const cloudAdapter = useCloudThreadListAdapter({
    cloud,
    sdk: cloud ? PI_SDK : undefined,
    create: async () => {
      const snapshot = await client.createThread({
        ...(options.workspacePath !== undefined
          ? { workspacePath: options.workspacePath }
          : {}),
      });
      return { externalId: snapshot.metadata.id };
    },
    delete: async (threadId) => {
      if (!cloud) return;
      const { external_id } = await cloud.threads.get(threadId);
      if (external_id) await client.deleteThread?.(external_id);
    },
  });

  const adapter = cloud ? cloudAdapter : piAdapter;

  return useRemoteThreadListRuntime({
    runtimeHook: () => {
      // oxlint-disable-next-line react-hooks/rules-of-hooks -- runtimeHook is invoked by useRemoteThreadListRuntime at the correct hook position
      return useRuntimeHook(registry, options);
    },
    adapter,
    allowNesting: true,
    ...(options.initialThreadId !== undefined
      ? { initialThreadId: options.initialThreadId }
      : {}),
    ...(options.threadId !== undefined ? { threadId: options.threadId } : {}),
    ...(options.onThreadIdChange !== undefined
      ? { onThreadIdChange: options.onThreadIdChange }
      : {}),
  });
};

// ---------------------------------------------------------------------------
// 改动（划词辅助会话）：单线程嵌套宿主。
// ---------------------------------------------------------------------------

/**
 * 固定单会话的嵌套 runtime（划词辅助会话 tab 用）。
 *
 * 为什么不走 usePiRuntime：useRemoteThreadListRuntime 检测到嵌套时
 * （allowNesting: true）会直接返回 options.runtimeHook()——一个没有线程列表、
 * 不支持 switchToThread 的 external-store runtime，且嵌套 AUI 里没有
 * threadListItem，useRuntimeHook 解析出的 controller 恒为 NOOP，副屏只能空白。
 *
 * 这里绕开线程列表，直接为 threadId 建 PiThreadController 并暴露单线程
 * external-store runtime；threadList adapter 把 mainThreadId 钉在子会话 id 上，
 * Thread 树里所有按 threads.mainThreadId 取 per-session 状态的消费点
 * （composer/queue/model picker/mode picker…）都解析到子会话。
 */
export type PinnedPiRuntime = {
  runtime: AssistantRuntime;
  /** 嵌套 AuiProvider 挂载后回填的客户端；PinnedPiAuiBridge 负责写入 */
  auiRef: { current: ReturnType<typeof useAui> | undefined };
};

export const usePinnedPiRuntime = (options: PiRuntimeOptions): PinnedPiRuntime => {
  const { client } = options;
  const threadId = options.threadId;
  if (!threadId) {
    throw new Error("usePinnedPiRuntime requires options.threadId");
  }
  const [pinnedRegistry, setPinnedRegistry] = useState(() => ({
    client,
    registry: createRegistry(client, { pinned: true }),
  }));
  let currentRegistry = pinnedRegistry;
  if (pinnedRegistry.client !== client) {
    currentRegistry = { client, registry: createRegistry(client, { pinned: true }) };
    setPinnedRegistry(currentRegistry);
  }
  const { registry } = currentRegistry;

  useReplaySafeEffect(() => {
    registry.activate();
    return () => registry.dispose();
  }, [registry]);

  const controller = getController(registry, threadId);
  const auiRef: PinnedPiRuntime["auiRef"] = useRef(undefined);
  const threadStore = usePiThreadStore(controller, options, auiRef);

  // threadList adapter：单会话列表，mainThreadId 恒为子会话。
  // adapter.threadList 虽标记 deprecated，但 ExternalStoreRuntimeCore 仍以
  // store.adapters?.threadList 装配线程列表（本仓库 core 0.3.27 实测路径）。
  const store = useMemo<ExternalStoreAdapter<ThreadMessage>>(
    () => ({
      ...threadStore,
      adapters: {
        ...(threadStore.adapters ?? {}),
        threadList: {
          threadId,
          threads: [
            {
              id: threadId,
              remoteId: threadId,
              externalId: threadId,
              status: "regular" as const,
            },
          ],
        },
      },
    }),
    [threadStore, threadId],
  );

  const runtime = useExternalStoreRuntime(store);
  return { runtime, auiRef };
};

/** 嵌套宿主的 AUI 客户端回填：渲染在 AssistantRuntimeProvider 内部，
 *  让 store 的事件回调（停止时队列回填等）落到嵌套 composer 而不是主会话。 */
export const PinnedPiAuiBridge = ({
  auiRef,
}: {
  auiRef: { current: ReturnType<typeof useAui> | undefined };
}) => {
  auiRef.current = useAui();
  return null;
};
