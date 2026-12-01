// vendored from assistant-ui `@assistant-ui/react-pi@0.0.25` (MIT) —
// https://github.com/assistant-ui/assistant-ui/tree/main/packages/react-pi
// 保留上游文件名与结构以便对照上游 cherry-pick；改动需在此注明：
// vendored path: src/runtimeTypes.ts（runtime/ 子目录对应上游 src/runtime/）
// 改动：AssistantCloud 改从 @assistant-ui/react 导入（0.15.22 转出该类型；assistant-cloud 未 link 进本仓库）

import type {
  AssistantCloud,
  ExternalStoreAdapter,
  ExternalStoreSharedOptions,
  ThreadMessageLike,
} from "@assistant-ui/react";
import type { PiThreadControllerLike } from "./ThreadController";
import type { PiInterruptAnswer } from "./hostUi";
import type { PiThreadState } from "./threadState";
import type {
  PiClearedQueue,
  PiClient,
  PiContextUsage,
  PiHostUiRequest,
  PiHostUiResponse,
  PiQueueEntry,
  PiRuntimeReadiness,
  PiThinkingLevel,
  PiThreadMetadata,
  PiThreadStatus,
  SteerDelivery,
} from "../types";

export type PiRuntimeOptions = ExternalStoreSharedOptions & {
  /** The transport-agnostic Pi client (HTTP/SSE, RPC, IPC). */
  client: PiClient;
  /** Backs the thread list with Assistant Cloud; each cloud thread maps to a Pi thread. */
  cloud?: AssistantCloud | undefined;
  /** Workspace scoping for the thread list. With `cloud`, the list holds every thread of the cloud project and this only places new Pi threads. */
  workspacePath?: string;
  /** Lists archived threads too. Not used with `cloud`, whose list keeps archived threads apart. */
  includeArchived?: boolean;
  /** The thread to open first: a Pi thread id, or with `cloud` a cloud thread id. */
  initialThreadId?: string;
  /** The thread to show: a Pi thread id, or with `cloud` a cloud thread id. */
  threadId?: string;
  /** Notified when the active thread's settled remote ID changes; `undefined` while still optimistic. */
  onThreadIdChange?: ((threadId: string | undefined) => void) | undefined;
  onError?: (error: unknown) => void;
  adapters?: ExternalStoreAdapter<ThreadMessageLike>["adapters"];
};

export interface PiRuntimeExtras {
  state: PiThreadState;
  metadata: PiThreadMetadata;
  status: PiThreadStatus;
  readiness: PiRuntimeReadiness | undefined;
  contextUsage: PiContextUsage | undefined;
  /** Pending side-channel (free-standing) host-UI requests — those not attached
   * to a tool call. Tool-associated requests render as the tool call's
   * approval instead. */
  hostUiRequests: readonly PiHostUiRequest[];
  /** All pending host-UI requests, including tool-associated ones. */
  allHostUiRequests: readonly PiHostUiRequest[];
  queue: PiThreadState["queue"];
  /** 并入投递等待行（独立于普通队列）：已受理、尚未形成气泡的并入项。 */
  steerDeliveries: readonly SteerDelivery[];
  compaction: PiThreadState["compaction"];
  retry: PiThreadState["retry"];
  lastError: string | undefined;
  cancel: () => Promise<void>;
  refresh: () => Promise<void>;
  /** Clear Pi's queued (steering + follow-up) messages; resolves with the
   * cleared items (text + image attachments) so they can be restored into the
   * composer. */
  clearQueue: () => Promise<PiClearedQueue>;
  // 改动（4a）：逐项队列操作（id = 真实 reqId）。
  queueCancel: (id: string) => Promise<void>;
  queuePromote: (id: string) => Promise<void>;
  queueSteer: (id: string, entry?: PiQueueEntry) => Promise<void>;
  // 改动（4a）：弹出队首交由前端重发（接力泵用）；无孤儿队列时为 null。
  queuePop: () => Promise<PiQueueEntry | null>;
  // 改动（v3.1）：暂停/恢复/排序（编辑=队列栏组合 cancel+回填 composer，
  // 不单设 edit 面）。
  queuePause: () => Promise<void>;
  queueResume: () => Promise<void>;
  queueMove: (id: string, toIndex: number) => Promise<void>;
  // 接力泵直发重发：按原载荷（文本+附件）走 sendMessage 汇聚点，绕开
  // composer 共用车道（泵弹出后前后端队列短暂分歧时 composer 车道会把
  // 重发误判进排队，压出 pending 幽灵条目）
  queueResend: (entry: PiQueueEntry) => Promise<void>;
  setModel: (input: { provider: string; modelId: string }) => Promise<void>;
  setThinkingLevel: (level: PiThinkingLevel) => Promise<void>;
  respondToHostUiRequest: (response: PiHostUiResponse) => Promise<void>;
  respondToToolApproval: (id: string, approved: boolean) => Promise<void>;
  resumeToolCall: (
    toolCallId: string,
    payload: PiInterruptAnswer,
  ) => Promise<void>;
}

export type PiRuntimeExtrasInternal = PiRuntimeExtras & {
  controller: PiThreadControllerLike;
};
