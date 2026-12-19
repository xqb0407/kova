/**
 * 非 git 工作区的轮文件增量采集（产物卡兜底来源，见 sessions/turn-files.ts）。
 *
 * - agent_start 打基线（只对 UI 轮且本地非 git 目录）：扫描 cwd 目录索引；
 *   同轮续段（goal 续跑等 turnId 相同的新 agent_start）复用首段基线；
 * - agent_end 做终态差集：新增/修改且仍存在的文件 → `data-turnFiles` 旁路帧
 *   （{ turnId, anchorSeq?, paths: 相对路径[] }），渲染端按 turnId/锚点落台账。
 *
 * 纯展示增强：任何失败/超时静默，不阻断轮次结算；git 仓库跳过（检查点 settle
 * 的影子快照 diff 已把未归属交付物带进产物卡）。
 */
import {
  diffWorkspaceIndex,
  isGitWorkspace,
  scanWorkspaceIndex,
  type WorkspaceIndex,
} from "../sessions/turn-files";
import { logErr } from "../log";
import { sendEventChunk } from "./stream";

type Baseline = {
  turnId: string;
  cwd: string;
  /** 基线扫描起点：diff 时用来兜住「扫描与首批写入并发」的竞态 */
  startedAt: number;
  /** null = 跳过（git 仓库 / 非本地 / 扫描失败） */
  scan: Promise<WorkspaceIndex | null>;
};

const baselines = new Map<string, Baseline>();
/** 每会话至多一份基线；会话多时按 LRU 淘汰最旧（删会话另有精确清理） */
const MAX_BASELINES = 128;

export type BeginTurnFileBaselineInput = {
  sessionId: string;
  turnId: string;
  cwd: string;
  /** 远程执行目标会话：文件在远端，本地目录扫描无意义 */
  remote?: boolean;
};

export function beginTurnFileBaseline(input: BeginTurnFileBaselineInput): void {
  const { sessionId, turnId, cwd } = input;
  if (!sessionId || !turnId || !cwd.trim() || input.remote) return;
  const existing = baselines.get(sessionId);
  // 同一渲染轮续段：保留首段基线（否则只统计最后一段）
  if (existing && existing.turnId === turnId) return;
  const startedAt = Date.now();
  const scan = (async (): Promise<WorkspaceIndex | null> => {
    try {
      if (await isGitWorkspace(cwd)) return null;
      return await scanWorkspaceIndex(cwd);
    } catch (error) {
      logErr("turn-files: baseline scan failed (ignored):", error);
      return null;
    }
  })();
  baselines.delete(sessionId);
  baselines.set(sessionId, { turnId, cwd, startedAt, scan });
  while (baselines.size > MAX_BASELINES) {
    const oldest = baselines.keys().next().value;
    if (oldest === undefined || oldest === sessionId) break;
    baselines.delete(oldest);
  }
}

export function clearTurnFileBaseline(sessionId: string): void {
  if (!sessionId) return;
  baselines.delete(sessionId);
}

export type FinishTurnFilesInput = {
  threadId: string;
  sessionId: string;
  turnId: string;
  /** 本轮触发 user 行的转录 seq（run.turnAnchorSeq）；渲染端按 pi-msg:<seq> 锚定 */
  anchorSeq?: number;
};

export async function finishTurnFiles(input: FinishTurnFilesInput): Promise<void> {
  const { threadId, sessionId, turnId, anchorSeq } = input;
  if (!threadId || !sessionId || !turnId) return;
  const baseline = baselines.get(sessionId);
  if (!baseline || baseline.turnId !== turnId) return;
  try {
    const before = await baseline.scan;
    if (!before) return;
    const current = await scanWorkspaceIndex(baseline.cwd);
    if (!current) return;
    const paths = diffWorkspaceIndex(before, current, baseline.startedAt);
    if (paths.length === 0) return;
    sendEventChunk(
      threadId,
      {
        type: "data-turnFiles",
        data: {
          turnId,
          ...(typeof anchorSeq === "number" && Number.isFinite(anchorSeq)
            ? { anchorSeq }
            : {}),
          paths,
        },
      },
      sessionId,
    );
  } catch (error) {
    logErr("turn-files: diff failed (ignored):", error);
  }
}
