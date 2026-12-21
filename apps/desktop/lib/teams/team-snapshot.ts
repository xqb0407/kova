"use client";

/**
 * Agent Teams 桌面投影 store：team_snapshot 的拉取/缓存 + team_changed 订阅。
 *
 * 数据路（与 subagent-runs 同款纪律）：
 * 1. team_snapshot 按需拉（面板挂载/会话切换/收changed 通知）；
 * 2. team_changed 无 id 通知帧（wire-bus 预筛）→ 防抖重拉当前会话的快照。
 * 成员实时状态由快照自带（sidecar 侧对账），前端不再单独订阅子代理活动流。
 */
import { useSyncExternalStore } from "react";
import type { Team } from "pi-protocol";
import { piRequest, type PiResponse } from "@/lib/pi/pi-bridge";
import { getPiChannel } from "@/lib/pi/pi-channel";
import { subscribeWireFrames } from "@/lib/pi/wire-bus";

type TeamState = {
  /** 当前会话的团队快照（null = 无团队/未拉取完成区分靠 loaded） */
  team: Team | null;
  loaded: boolean;
  fetching: boolean;
  /** 拉取失败（sidecar 旧版没有该命令等）：面板显示降级空态 */
  failed: boolean;
};

/** 每成员会话的上下文占用镜像（context_changed 帧；只在轮收尾刷新）。 */
export type TeamMemberUsage = {
  usedTokens: number;
  contextWindow: number;
  /** 缓存命中率 0..1（缺省 null = 无数据） */
  cacheHitRatio: number | null;
  at: number;
};

const states = new Map<string, TeamState>();
const listeners = new Set<() => void>();
const inFlight = new Map<string, Promise<void>>();
let subscribed = false;
/** sessionId → 最近一次 context_changed 镜像（成员卡上下文条的数据源） */
const usageBySession = new Map<string, TeamMemberUsage>();
let usageSnapshotCache: ReadonlyMap<string, TeamMemberUsage> | null = null;
let usageSubscribed = false;

function notify(): void {
  for (const listener of listeners) listener();
}

function stateOf(sessionId: string | undefined): TeamState {
  const key = sessionId ?? "";
  let state = states.get(key);
  if (!state) {
    state = { team: null, loaded: false, fetching: false, failed: false };
    states.set(key, state);
  }
  return state;
}

function setState(sessionId: string | undefined, patch: Partial<TeamState>): void {
  const key = sessionId ?? "";
  states.set(key, { ...stateOf(sessionId), ...patch });
  notify();
}

/** 拉（或刷新）某会话的团队快照。同会话并发请求合并。 */
export async function refreshTeamSnapshot(sessionId: string | undefined): Promise<void> {
  if (!sessionId) return;
  const pending = inFlight.get(sessionId);
  if (pending) return pending;
  const task = (async () => {
    setState(sessionId, { fetching: true });
    try {
      const res = await piRequest<{ type: "team_snapshot"; team: Team | null }>({
        type: "team_snapshot",
        sessionId,
      });
      setState(sessionId, {
        team: res.team,
        loaded: true,
        failed: false,
        fetching: false,
      });
    } catch {
      setState(sessionId, { failed: true, fetching: false, loaded: true });
    } finally {
      inFlight.delete(sessionId);
    }
  })();
  inFlight.set(sessionId, task);
  return task;
}

/** 确保已订阅 team_changed + context_changed（幂等；首次调用安装 wire-bus 传输）。 */
export function ensureTeamSubscription(): void {
  if (!usageSubscribed) {
    usageSubscribed = true;
    try {
      // context_changed 每轮收尾按会话广播：团队成员是完整会话，帧里天然带
      // 它们的 usedTokens/contextWindow——团队面板免轮询拿到每成员占用。
      void subscribeWireFrames<{
        type?: string;
        sessionId?: string;
        usedTokens?: number;
        contextWindow?: number;
        cacheHitRatio?: number | null;
      }>(["context_changed"], (frame) => {
        if (frame?.type !== "context_changed") return;
        if (typeof frame.sessionId !== "string") return;
        if (typeof frame.usedTokens !== "number" || typeof frame.contextWindow !== "number") return;
        usageBySession.set(frame.sessionId, {
          usedTokens: frame.usedTokens,
          contextWindow: frame.contextWindow,
          cacheHitRatio: typeof frame.cacheHitRatio === "number" ? frame.cacheHitRatio : null,
          at: Date.now(),
        });
        usageSnapshotCache = null;
        notify();
      });
    } catch {
      /* 非桌面环境：占用条降级为无数据 */
    }
  }
  if (subscribed) return;
  subscribed = true;
  try {
    void subscribeWireFrames<{ type?: string; sessionId?: string }>(["team_changed"], (frame) => {
      if (frame?.type !== "team_changed") return;
      const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : undefined;
      if (!sessionId) return;
      // WS 通道暂缺该白名单时收不到帧：面板自身的轮询兜底（见 useTeamSnapshot）。
      void refreshTeamSnapshot(sessionId);
    });
  } catch {
    /* 非桌面环境（无 kovaHost）：订阅静默降级，快照靠按需拉取 */
  }
}

export function getTeamSnapshot(sessionId: string | undefined): TeamState {
  return stateOf(sessionId);
}

export function subscribeTeamStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 成员占用镜像（快照按键集缓存保证引用稳定；广播后失效重建）。 */
export function useTeamMemberUsage(
  sessionIds: readonly string[],
): ReadonlyMap<string, TeamMemberUsage> {
  ensureTeamSubscription();
  const key = sessionIds.join("\u0000");
  return useSyncExternalStore(
    subscribeTeamStore,
    () => {
      if (usageSnapshotCache) return usageSnapshotCache;
      const map = new Map<string, TeamMemberUsage>();
      for (const id of sessionIds) {
        const usage = usageBySession.get(id);
        if (usage) map.set(id, usage);
      }
      usageSnapshotCache = map;
      return map;
    },
    () => new Map<string, TeamMemberUsage>(),
  );
}

/** 面板入口 hook：订阅当前会话的团队快照（含首次拉取与 changed 订阅）。 */
export function useTeamSnapshot(sessionId: string | undefined): {
  team: Team | null;
  loaded: boolean;
  failed: boolean;
  fetching: boolean;
  refresh: () => void;
} {
  ensureTeamSubscription();
  const state = useSyncExternalStore(
    subscribeTeamStore,
    () => stateOf(sessionId),
    () => stateOf(sessionId),
  );
  // 挂载/会话切换时补一次拉取；fetching/loaded 防重入。
  if (sessionId && !state.loaded && !state.fetching && !inFlight.has(sessionId)) {
    void refreshTeamSnapshot(sessionId);
  }
  return {
    team: state.team,
    loaded: state.loaded,
    failed: state.failed,
    fetching: state.fetching,
    refresh: () => {
      void refreshTeamSnapshot(sessionId);
    },
  };
}

/** 面板写操作：给成员发消息（urgent 走 steer）。 */
export async function teamMessage(
  sessionId: string,
  member: string,
  text: string,
  urgent = false,
): Promise<void> {
  await piRequest<{
    type: "team_message_result";
    member: string;
    requestId: string;
    delivery: string;
  }>({
    type: "team_message",
    sessionId,
    member,
    text,
    ...(urgent ? { urgent: true } : {}),
  });
}

/** 面板写操作：停止成员当前轮（member 缺省 = 全部运行中成员）。 */
export async function teamStopMember(
  sessionId: string,
  member?: string,
): Promise<string[]> {
  const res = await piRequest<{ type: "team_stop_result"; stopped: string[] }>({
    type: "team_stop",
    sessionId,
    ...(member ? { member } : {}),
  });
  void refreshTeamSnapshot(sessionId);
  return res.stopped;
}

/** 面板动作的统一入口：暂停/继续/重试/验收/合并/结束。
 *  sidecar 用 {ok,error} 业务应答（不是协议 error），这里统一转成异常并刷新快照。 */
async function teamAction<T>(
  sessionId: string,
  type:
    | "team_pause"
    | "team_resume"
    | "team_retry"
    | "team_accept"
    | "team_merge"
    | "team_note_add"
    | "team_done",
  extra: Record<string, unknown> = {},
): Promise<T> {
  const res = await piRequest<{
    type: "team_action_result";
    action: string;
    ok: boolean;
    result?: unknown;
    error?: string;
  }>({ type, sessionId, ...extra });
  void refreshTeamSnapshot(sessionId);
  if (!res.ok) throw new Error(res.error ?? "团队操作失败");
  return res.result as T;
}

export const teamPause = (sessionId: string) =>
  teamAction<{ teamId: string; paused: string[] }>(sessionId, "team_pause");

export const teamResume = (sessionId: string) =>
  teamAction<{ teamId: string; resumed: string[] }>(sessionId, "team_resume");

export const teamRetryMember = (sessionId: string, member: string) =>
  teamAction<{ teamId: string; member: string }>(sessionId, "team_retry", { member });

export const teamAccept = (sessionId: string, member?: string, force = false) =>
  teamAction<{ accepted: Array<{ member: string; commit?: string; hadChanges: boolean }> }>(
    sessionId,
    "team_accept",
    {
      ...(member ? { member } : {}),
      ...(force ? { force: true } : {}),
    },
  );

export const teamNoteAdd = (sessionId: string, text: string) =>
  teamAction<{ teamId: string; note: { id: string; author: string; text: string } }>(
    sessionId,
    "team_note_add",
    { text },
  );

export const teamMerge = (sessionId: string) =>
  teamAction<{ status: string; targetBranch?: string; conflicts?: string[]; error?: string }>(
    sessionId,
    "team_merge",
  );

export const teamDone = (sessionId: string) =>
  teamAction<{ teamId: string; stopped: string[]; summary: string }>(sessionId, "team_done");

/**
 * 空态会话诊断：当前会话是否具备跑团队的前提（绑定项目 → git 仓库）。
 * 查不到摘要（草稿会话）返回 { known: false }——面板回退通用空态文案。
 */
export type TeamSessionDiagnosis = {
  known: boolean;
  /** 会话绑定了项目 */
  hasProject: boolean;
  /** 会话有工作目录 */
  hasCwd: boolean;
};

export async function diagnoseTeamSession(
  sessionId: string,
): Promise<TeamSessionDiagnosis> {
  try {
    const res = await piRequest<Extract<PiResponse, { type: "session_summary" }>>({
      type: "session_summary",
      sessionId,
    });
    const summary = res.summary;
    if (!summary) return { known: false, hasProject: false, hasCwd: false };
    return {
      known: true,
      hasProject: Boolean(summary.projectId),
      hasCwd: Boolean(summary.cwd),
    };
  } catch {
    return { known: false, hasProject: false, hasCwd: false };
  }
}

/** 测试缝：清空缓存与订阅态。 */
export function resetTeamStoreForTest(): void {
  states.clear();
  inFlight.clear();
  usageBySession.clear();
  usageSnapshotCache = null;
  subscribed = false;
  usageSubscribed = false;
}

/** 测试缝：直读占用镜像（hook 的非 React 观察口）。 */
export function getTeamMemberUsageForTest(sessionId: string): TeamMemberUsage | undefined {
  return usageBySession.get(sessionId);
}
