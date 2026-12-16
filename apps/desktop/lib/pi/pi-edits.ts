"use client";

/**
 * 编辑检查点的桌面侧门面（条目所有权层，sidecar checkpoint/store.ts）。
 * 卡片展开时按 (sessionId, cwd, turnId) 拉本轮「结构化编辑所有权」清单，
 * 与影子仓库 diff 的行按 rel 匹配：只有 undoable 的文件才挂单文件回滚按钮。
 *
 * turnId = 触发本轮的 prompt requestId（pi-client-base 的 sessionTurn 台账）；
 * 老会话/恢复桥里缺 turnId 的条目返回空 Map——卡片自然退化为现状（只有整轮撤销），
 * 一切失败静默降级，绝不把检查点故障传染到对话。
 */
import { useEffect, useMemo, useState } from "react";
import { piRequest, type PiResponse } from "./pi-bridge";

/** 应答类型 = pi-bridge 判别联合里登记的两个 checkpoint 变体（单一事实源） */
type StatusRes = Extract<PiResponse, { type: "checkpoint_status" }>;
type UndoneRes = Extract<PiResponse, { type: "checkpoint_undone" }>;

export type TurnEdit = StatusRes["files"][number];

export type TurnEditMap = Map<string, TurnEdit>;

/** 本轮编辑归属查询结果：edits = 逐文件所有权；shared = 与同工作区其它会话
 *  并发过（共享影子快照不可归因，卡片只展示本会话编辑的文件且禁用整轮撤销） */
export type TurnEditStatus = { edits: TurnEditMap; shared: boolean };

const EMPTY_MAP: TurnEditMap = new Map();

/** 检查点记录的查找键：主根按 rel（与影子仓库 diff 行同键），附加根按 root+NUL+rel */
export function turnEditKey(root: string | undefined, rel: string): string {
  return root ? `${root}\u0000${rel}` : rel;
}

/** 该编辑是否落在会话主根（cwd）。旧 sidecar 没有 primary 字段时按 root 回退。 */
export function isPrimaryTurnEdit(edit: TurnEdit, cwd: string): boolean {
  if (edit.primary === true) return true;
  if (edit.primary === false) return false;
  return !edit.root || edit.root === cwd;
}

/**
 * 拉本轮编辑归属 + 共享判定。查询失败按 shared 处理：宁可少出一张卡，
 * 也不把同工作区其它会话的改动当成自己的（sidecar 不可达时 editsSummary
 * 同样失败，卡片自然不出现）。
 */
export async function fetchTurnEditStatus(
  sessionId: string,
  cwd: string,
  turnId: string | null | undefined,
  /** settle 尾检起点：sidecar 用它把「settle 期间结束」的租约也算并发 */
  sinceMs?: number,
): Promise<TurnEditStatus> {
  if (!sessionId || !cwd || !turnId) return { edits: EMPTY_MAP, shared: false };
  try {
    // 超时不传：checkpoint_status 未登记慢命令，预算就是通道地板 15s；
    // 显式写 8s 只会被抬到预算并每次打一条 WARN（见 pi-channel.ts）
    const res = await piRequest<StatusRes>({
      type: "checkpoint_status",
      sessionId,
      cwd,
      turnId,
      ...(sinceMs !== undefined ? { sinceMs } : {}),
    });
    const list = Array.isArray(res.files) ? res.files : [];
    const map: TurnEditMap = new Map();
    for (const f of list) map.set(turnEditKey(f.root, f.rel), f);
    return { edits: map, shared: res.shared === true };
  } catch (err) {
    // 查询失败按共享处理（见函数注释）；留痕便于排查"卡去哪了"
    console.warn(
      "[checkpoint] turn status query failed; failing closed (shared)",
      String(err),
    );
    return { edits: EMPTY_MAP, shared: true };
  }
}

export async function fetchTurnEdits(
  sessionId: string,
  cwd: string,
  turnId: string | null | undefined,
): Promise<TurnEditMap> {
  return (await fetchTurnEditStatus(sessionId, cwd, turnId)).edits;
}

export async function undoTurnEdit(
  sessionId: string,
  cwd: string,
  turnId: string,
  rel: string,
  root?: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await piRequest<UndoneRes>(
      {
        type: "checkpoint_undo",
        sessionId,
        cwd,
        turnId,
        rel,
        ...(root ? { root } : {}),
      },
      15000,
    );
    return {
      ok: res.ok === true,
      error: typeof res.error === "string" ? res.error : undefined,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** sidecar 拒绝码 → 用户可读文案（store.ts opUndo 的 error 枚举） */
export function turnEditUndoError(code: string | undefined): string {
  switch (code) {
    case "changed-after":
      return "该文件在编辑后又被手动或其它途径改动过，为避免误伤已拒绝单文件回滚。";
    case "no-boundary":
      return "缺少编辑前基线（改动来源不明），只能走整轮撤销。";
    case "skipped":
      return "文件过大未录快照，只能走整轮撤销。";
    case "symlink":
      return "路径含符号链接，已拒绝写回。";
    case "snapshot-lost":
      return "基线快照已丢失（检查点被清理？），只能走整轮撤销。";
    case "no-checkpoint":
      return "本会话没有检查点记录。";
    default:
      return `回滚失败：${code ?? "未知错误"}`;
  }
}

/* ---------------------- 所有权清单的 React 绑定（产物卡/页签数据源） ---------------------- */

/** 模块级去重缓存：同 (session, cwd, turnId, 代次) 的并发查询共享一个 Promise。
 *  查询失败不缓存（fetchTurnEditStatus 内部吞错返回空集，这里按结果区分），
 *  下次挂载还能重试。代次（refreshKey）来自消费方的检查点条目键：活轮在轮中途
 *  首查的结果会随后续写入过期，settle 落条目/续段覆盖时代次变化 → 强制重取。
 *  上限 200 条，超出淘汰最旧（Map 保序），防长会话场景无限增长。 */
const turnEditsCache = new Map<string, Promise<TurnEdit[]>>();
const TURN_EDITS_CACHE_LIMIT = 200;

function turnEditsCacheKey(
  sessionId: string,
  cwd: string,
  turnId: string,
  refreshKey: string,
): string {
  return `${sessionId}\u0000${cwd}\u0000${turnId}\u0000${refreshKey}`;
}

async function loadTurnEdits(
  sessionId: string,
  cwd: string,
  turnId: string,
  refreshKey: string,
): Promise<TurnEdit[]> {
  const key = turnEditsCacheKey(sessionId, cwd, turnId, refreshKey);
  const hit = turnEditsCache.get(key);
  if (hit) return hit;
  const promise = (async () => {
    try {
      const status = await fetchTurnEditStatus(sessionId, cwd, turnId);
      return [...status.edits.values()];
    } catch {
      return [];
    }
  })();
  turnEditsCache.set(key, promise);
  while (turnEditsCache.size > TURN_EDITS_CACHE_LIMIT) {
    const oldest = turnEditsCache.keys().next().value;
    if (oldest === undefined || oldest === key) break;
    turnEditsCache.delete(oldest);
  }
  void promise.then((list) => {
    // 空清单不长期缓存：可能是瞬时失败，也可能路径随后被写入（在途轮），
    // 保留短周期重试能力
    if (list.length === 0) turnEditsCache.delete(key);
  });
  return promise;
}

/**
 * 拉一组轮次的所有权清单（产物卡/产物页签的主数据源）。
 * settled=false 期间消费方按「还没数据」处理——渲染端与 stat 收口的既有约定
 * 一致：先不渲染，避免先闪一批再被替换。查询失败/空清单都算 settled（值为
 * 空数组），调用方据此回落消息流推导。
 */
export function useTurnEdits(
  sessionId: string | null | undefined,
  cwd: string | null,
  turnIds: readonly (string | null | undefined)[],
  /** 查询代次：settle 落条目/续段覆盖时变化，驱动活轮中途缓存的过期重取 */
  refreshKey = "",
): { byTurn: Map<string, TurnEdit[]>; settled: boolean } {
  // 内容 key：turnIds 数组身份每次渲染都换（ledger 是外部 store），只认内容
  const turnIdsKey = useMemo(
    () =>
      turnIds
        .filter((id): id is string => typeof id === "string" && id.length > 0)
        .join("\u0001"),
    [turnIds],
  );
  // state key 必须含 sessionId+cwd：消费方（产物卡）挂载时 cwd 常为 null
  // （usePanelCwd 异步解析），先把查询当空 settle；cwd 到位后 key 变化，
  // effect 重跑并换 state——只按 turnIds 判 bailout 会把新结果吞掉
  const key = `${sessionId ?? ""}\u0000${cwd ?? ""}\u0000${turnIdsKey}\u0000${refreshKey}`;
  const [state, setState] = useState<{
    key: string;
    byTurn: Map<string, TurnEdit[]>;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const ids = turnIdsKey ? turnIdsKey.split("\u0001") : [];
    if (!sessionId || !cwd || ids.length === 0) {
      setState({ key, byTurn: new Map() });
      return;
    }
    void Promise.all(ids.map((id) => loadTurnEdits(sessionId, cwd, id, refreshKey))).then(
      (lists) => {
        if (cancelled) return;
        const byTurn = new Map<string, TurnEdit[]>();
        ids.forEach((id, index) => byTurn.set(id, lists[index] ?? []));
        // 同 key 重入（结果一致）时保持旧引用 bailout，避免消费方逐帧重渲
        setState((previous) =>
          previous?.key === key ? previous : { key, byTurn },
        );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId, cwd, key, turnIdsKey, refreshKey]);
  if (!state || state.key !== key) return { byTurn: new Map(), settled: false };
  return { byTurn: state.byTurn, settled: true };
}
