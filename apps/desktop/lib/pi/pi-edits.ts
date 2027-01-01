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
type DiffRes = Extract<PiResponse, { type: "checkpoint_diff" }>;

export type TurnEdit = StatusRes["files"][number];

export type TurnEditMap = Map<string, TurnEdit>;

/** 本轮编辑归属查询结果：edits = 逐文件所有权；shared = 与同工作区其它会话
 *  并发过（共享影子快照不可归因，卡片只展示本会话编辑的文件且禁用整轮撤销） */
export type TurnEditStatus = {
  edits: TurnEditMap;
  shared: boolean;
  /** true = shared=true 是查询失败 fail-closed 兜底出来的，不是真实并发（多段聚合时忽略此 shared 标记） */
  queryFailed?: boolean;
};

const EMPTY_MAP: TurnEditMap = new Map();

/** 检查点记录的查找键：主根按 rel（与影子仓库 diff 行同键），附加根按 root+NUL+rel */
export function turnEditKey(root: string | undefined, rel: string): string {
  return root ? `${root}\u0000${rel}` : rel;
}

/** 从检查点条目提取应查询的全部 turnId（含多段续跑 turnIds，去重）。
 *  有归属内容（paths 非空或已显式记录 turnIds）才查所有权层，纯讨论轮不白跑 RPC。 */
export function checkpointOwnershipTurnIds(
  cp:
    | {
        version?: 2;
        turnId?: string | null;
        turnIds?: string[];
        paths?: string[];
      }
    | null
    | undefined,
): string[] {
  if (!cp || cp.version !== 2) return [];
  if ((cp.paths?.length ?? 0) === 0 && (cp.turnIds?.length ?? 0) === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...(cp.turnIds ?? []), cp.turnId]) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 把 useTurnEdits 返回的按 turnId 分桶结果合并成一份列表（按 root+rel 去重，后段优先） */
export function flattenTurnEdits(
  byTurn: ReadonlyMap<string, readonly TurnEdit[]>,
  turnIds: readonly string[],
): TurnEdit[] {
  const merged = new Map<string, TurnEdit>();
  for (const id of turnIds) {
    for (const edit of byTurn.get(id) ?? []) {
      merged.set(turnEditKey(edit.root, edit.rel), edit);
    }
  }
  return [...merged.values()];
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
function normalizeTurnIdArgs(
  turnId: string | null | undefined,
  turnIds?: readonly (string | null | undefined)[],
): string[] {
  const list = [...(turnIds ?? []), turnId];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of list) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export async function fetchTurnEditStatus(
  sessionId: string,
  cwd: string,
  turnId: string | null | undefined,
  /** settle 尾检起点：sidecar 用它把「settle 期间结束」的租约也算并发 */
  sinceMs?: number,
  /** 同渲染轮多段续跑的全部 turnId：结果按 (root, rel) 合并，避免后段漏掉前段编辑 */
  turnIds?: readonly (string | null | undefined)[],
): Promise<TurnEditStatus> {
  const ids = normalizeTurnIdArgs(turnId, turnIds);
  if (!sessionId || !cwd || ids.length === 0) {
    return { edits: EMPTY_MAP, shared: false };
  }
  // 逐段独立容错：多段里某一段超时/失败不能把已成功段的归属证据一起清零
  // （旧实现 Promise.all 一个 reject 就进 catch 返回空表 + shared=true）。
  const settled = await Promise.all(
    ids.map((id) =>
      piRequest<StatusRes>({
        type: "checkpoint_status",
        sessionId,
        cwd,
        turnId: id,
        ...(sinceMs !== undefined ? { sinceMs } : {}),
      }).then(
        (res) => ({ ok: true as const, res }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
    ),
  );
  const map: TurnEditMap = new Map();
  let shared = false;
  let failed = 0;
  let firstErr: unknown;
  for (const item of settled) {
    if (!item.ok) {
      failed += 1;
      firstErr ??= item.err;
      continue;
    }
    if (item.res.shared === true) shared = true;
    const list = Array.isArray(item.res.files) ? item.res.files : [];
    for (const f of list) {
      // 同一路径多段出现：保留后段 after 语义（undoable 以最新记录为准）
      map.set(turnEditKey(f.root, f.rel), f);
    }
  }
  if (failed > 0) {
    // 全部段都失败（含单段场景）：保持 fail closed（按 shared 处理，不清空别人的 diff）。
    // 只有部分段失败：保留成功段的证据，shared 不因单段查询抖动而翻转。
    const allFailed = failed === ids.length;
    console.warn(
      allFailed
        ? "[checkpoint] turn status query failed; failing closed (shared)"
        : "[checkpoint] partial turn status query failed; keeping succeeded segments",
      String(firstErr),
    );
    if (allFailed) return { edits: EMPTY_MAP, shared: true, queryFailed: true };
  }
  return { edits: map, shared };
}

export async function fetchTurnEdits(
  sessionId: string,
  cwd: string,
  turnId: string | null | undefined,
  turnIds?: readonly (string | null | undefined)[],
): Promise<TurnEditMap> {
  return (await fetchTurnEditStatus(sessionId, cwd, turnId, undefined, turnIds)).edits;
}

export type UndoTurnEditResult = {
  ok: boolean;
  error?: string;
  /** true = 多段回滚中已有靠后的段执行成功，但更早段被拒——磁盘已部分回退，
   *  调用方必须刷新本地状态，不能按「什么都没变」处理。 */
  partial?: boolean;
};

export async function undoTurnEdit(
  sessionId: string,
  cwd: string,
  turnId: string,
  rel: string,
  root?: string,
  turnIds?: readonly (string | null | undefined)[],
): Promise<UndoTurnEditResult> {
  const ids = normalizeTurnIdArgs(turnId, turnIds);
  if (ids.length === 0) return { ok: false, error: "no-checkpoint" };
  // 单段直接一次回滚。多段（同渲染轮 goal 续跑等）从新到旧逐段回滚：
  // 段 k 把文件退回 after_{k-1}（磁盘仍停在该段 after），再往前退一段，
  // 最终回到本轮首次编辑前的基线。兼容只认单 turnId 的 sidecar。
  let undoneAny = false;
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    try {
      const res = await piRequest<UndoneRes>(
        {
          type: "checkpoint_undo",
          sessionId,
          cwd,
          turnId: ids[i]!,
          rel,
          ...(root ? { root } : {}),
        },
        15000,
      );
      if (res.ok === true) {
        undoneAny = true;
        continue;
      }
      const code = typeof res.error === "string" ? res.error : undefined;
      // 该段没有碰过这个文件：跳过继续往前找更早的边界
      if (code === "no-boundary" || code === "no-checkpoint") continue;
      // skipped / snapshot-lost / symlink：段基线本身不可恢复，无法验证更早段写入前的中间态，
      // 立即停下（比盲目继续覆盖更安全）。若已退过靠后的段，如实标记 partial。
      return {
        ok: false,
        ...(code ? { error: code } : {}),
        ...(undoneAny ? { partial: true } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ...(undoneAny ? { partial: true } : {}),
      };
    }
  }
  return undoneAny ? { ok: true } : { ok: false, error: "no-boundary" };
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

/** 单文件的本轮 diff（该轮基线与磁盘现值原文对）。用于非 git 工作目录的「审查」：
 *  协议层 checkpoint_diff 直接读所有权层的 before/after 字节快照，零 git 依赖。
 *  多段续跑从新到旧逐段查，取第一个有记录的段。 */
export type TurnEditDiff = {
  original: string;
  current: string;
  binary: boolean;
  tooLarge: boolean;
  exact: boolean;
};

export async function fetchTurnEditDiff(
  sessionId: string,
  cwd: string,
  turnId: string | null | undefined,
  rel: string,
  root?: string,
  turnIds?: readonly (string | null | undefined)[],
): Promise<TurnEditDiff | null> {
  const ids = normalizeTurnIdArgs(turnId, turnIds);
  for (const id of ids) {
    try {
      const res = await piRequest<DiffRes>(
        {
          type: "checkpoint_diff",
          sessionId,
          cwd,
          turnId: id,
          rel,
          ...(root ? { root } : {}),
        },
        15000,
      );
      if (typeof res.original === "string" && typeof res.current === "string") {
        return {
          original: res.original,
          current: res.current,
          binary: res.binary === true,
          tooLarge: res.tooLarge === true,
          exact: res.exact !== false,
        };
      }
    } catch {
      /* 该段失败：继续查更早的段 */
    }
  }
  return null;
}
