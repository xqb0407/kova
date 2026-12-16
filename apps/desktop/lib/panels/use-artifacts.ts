"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useAuiState, type ThreadMessage } from "@assistant-ui/react";
import {
  collectTurnArtifactCandidates,
  finalizeArtifactCandidates,
  mergeArtifactCandidates,
  turnEditsToArtifactCandidates,
  writeEditToolCallIdsByPath,
  type ArtifactCandidate,
  type MessageArtifact,
} from "@/lib/panels/artifacts";
import { statArtifactPaths } from "@/lib/panels/artifact-stats";
import { getTurnIndex, getTurnParts } from "@/lib/panels/message-turns";
import {
  getSubagentArtifactPaths,
  useSubagentArtifactVersion,
} from "@/lib/subagent/subagent-runs";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import { checkpointEntryKey, useRunCheckpoints } from "@/lib/pi/pi-checkpoints";
import { useTurnEdits } from "@/lib/pi/pi-edits";

/**
 * 候选 → Host stat → 最终列表。
 * stat 前不渲染（避免卡片先闪一批再被替换）；没有 Host stat 的环境
 * （Web 模式）由 finalize 走“不校验、只保留 write/edit/子代理”的降级。
 */
export function useResolvedArtifacts(
  candidates: readonly ArtifactCandidate[],
  cwd: string | null,
  options: { visibleLimit?: number } = {},
): { artifacts: MessageArtifact[]; settled: boolean } {
  const visibleLimit = options.visibleLimit;
  const key = useMemo(
    () =>
      JSON.stringify(
        candidates.map((candidate) => [
          candidate.absPath,
          candidate.source,
          candidate.order.toFixed(3),
        ]),
      ),
    [candidates],
  );
  const [state, setState] = useState<{
    key: string;
    signature: string;
    artifacts: MessageArtifact[];
  } | null>(null);
  // 候选数组的**身份**在父组件每次渲染都会换（依赖链上游是流式消息），effect
  // 若把它放进依赖，就会与 tap store 的 forceStoreRerender 泵叠成嵌套更新
  //（Maximum update depth，2026-10-27 主区崩溃）。effect 只认内容 key：
  // 身份变化不重跑；key 变化 = 内容真变了，此时 ref 里的就是最新候选。
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  useEffect(() => {
    let cancelled = false;
    const candidates = candidatesRef.current;
    const publish = (artifacts: MessageArtifact[]) => {
      // 其他轮流式时 messages 数组换身份会让已完成轮重跑本 effect；最终列表
      // 没变化时用相同 state 引用 bailout，避免每个 token 重渲一次产物卡。
      const signature = JSON.stringify(
        artifacts.map((artifact) => [
          artifact.absPath,
          artifact.source,
          artifact.size,
          artifact.openMode,
          artifact.added,
          artifact.removed,
          artifact.exact,
        ]),
      );
      setState((previous) =>
        previous?.key === key && previous?.signature === signature
          ? previous
          : { key, signature, artifacts },
      );
    };
    if (!cwd || candidates.length === 0) {
      publish([]);
      return;
    }
    void statArtifactPaths(
      cwd,
      candidates.map((candidate) => candidate.absPath),
    ).then(
      (stats) => {
        if (cancelled) return;
        publish(
          finalizeArtifactCandidates(candidates, stats, {
            ...(visibleLimit !== undefined ? { visibleLimit } : {}),
          }),
        );
      },
      () => {
        if (!cancelled) publish([]);
      },
    );
    return () => {
      cancelled = true;
    };
    // candidates 走 ref（见上）：key 已编码全部内容，身份变化不重跑是有意为之
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, key, visibleLimit]);

  if (!state || state.key !== key) return { artifacts: [], settled: false };
  return { artifacts: state.artifacts, settled: true };
}

/**
 * 会话级产物（面板「产物」标签页的数据源）：
 *
 * 主数据源是条目所有权层——逐 v2 检查点条目拉 `checkpoint_status` 清单
 * （write/edit 的真实前后快照归属，含子代理写入），行级统计随候选携带；
 * 消息流推导降级保留：没有 v2 条目的老会话整段走旧路径，混合历史里
 * 消息流候选只补所有权清单漏掉的路径（同路径所有权优先，order 抬高）。
 *
 * 正文引用 + mtime 启发式已移除（误报根源，见 artifacts.ts 头注释）；
 * bash/脚本/MCP 产物只留在检查点卡的「未归属」段，不进入这里。
 *
 * 消费方以 files 引用做 useMemo，派生廉价。
 */
export function useThreadArtifacts(
  messages: readonly ThreadMessage[],
  cwd: string | null,
): { artifacts: MessageArtifact[]; settled: boolean } {
  const subagentVersion = useSubagentArtifactVersion();
  const threadId = useMainSessionId();
  const checkpoints = useRunCheckpoints(threadId ?? undefined);
  // 有归属内容的 v2 条目（时间序）：paths 为空的条目（纯讨论轮）不触发查询
  const turnIds = useMemo(
    () =>
      checkpoints
        .filter(
          (entry) =>
            entry.version === 2 &&
            typeof entry.turnId === "string" &&
            entry.turnId.length > 0 &&
            (entry.paths?.length ?? 0) > 0,
        )
        .map((entry) => entry.turnId!),
    [checkpoints],
  );
  // 查询代次：最后一条条目的键（新条目/续段覆盖都变化），驱动活轮缓存的过期重取
  const refreshKey = useMemo(() => {
    const last = checkpoints[checkpoints.length - 1];
    return last ? checkpointEntryKey(last) : "";
  }, [checkpoints]);
  const { byTurn, settled: editsSettled } = useTurnEdits(
    threadId,
    cwd,
    turnIds,
    refreshKey,
  );

  // 流式期间 messages 每个 token 换新身份；产物页签不需要逐 token 重扫全线程，
  // 用进入运行前的快照，run 结束后再整体重算一次。
  const running = useAuiState((s) => s.thread.isRunning);
  const scanMessagesRef = useRef(messages);
  useEffect(() => {
    if (!running) scanMessagesRef.current = messages;
  }, [messages, running]);
  const scanMessages = running ? scanMessagesRef.current : messages;

  const legacyCandidates = useMemo(() => {
    if (!cwd) return [];
    const index = getTurnIndex(scanMessages);
    const all: ArtifactCandidate[] = [];
    index.turns.forEach((turn, turnIndex) => {
      const parts = getTurnParts(scanMessages, turn.key);
      if (!parts.length) return;
      const subagentPaths = new Map<string, string[]>();
      for (const part of parts) {
        if (part.type !== "tool-call" || part.toolName !== "Task") continue;
        const paths = getSubagentArtifactPaths(part.toolCallId);
        if (paths.length > 0) subagentPaths.set(part.toolCallId, paths);
      }
      const list = collectTurnArtifactCandidates({ parts, cwd, subagentPaths });
      // 跨轮序放大器：同路径被后轮重写时，合并必须取后轮的 toolCallId/排序
      // （所有权候选的轮序由 orderBase 编码，这里与它同规）
      for (const candidate of list) {
        all.push({
          ...candidate,
          order: turnIndex * 1_000_000 + candidate.order,
        });
      }
    });
    return all;
  }, [scanMessages, cwd, subagentVersion]);

  // 全线程 write/edit 指数：同路径取最后一次成功调用（页签行展示「当前版本」，
  // 文件面板 write 快照降级据此定位）
  const toolCallIdByAbsPath = useMemo(() => {
    const merged = new Map<string, string>();
    if (!cwd) return merged;
    for (const message of scanMessages) {
      for (const [absPath, id] of writeEditToolCallIdsByPath(
        message.content,
        cwd,
      )) {
        merged.set(absPath, id);
      }
    }
    return merged;
  }, [scanMessages, cwd]);

  const waiting = turnIds.length > 0 && !editsSettled;
  const candidates = useMemo(() => {
    if (!cwd || waiting) return [];
    if (turnIds.length === 0) return mergeArtifactCandidates(legacyCandidates, 60);
    // 最新轮优先：ledger 按时间序追加，序号越大越新
    const ownership = turnIds.flatMap((turnId, index) =>
      turnEditsToArtifactCandidates({
        edits: byTurn.get(turnId) ?? [],
        cwd,
        orderBase: (index + 1) * 1_000_000,
        toolCallIdByAbsPath,
        limit: 60,
      }),
    );
    // 混合历史（部分轮次没有 v2 条目）：消息流候选补位；同路径所有权 order
    // 更大必然胜出，统计与 toolCallId 不因合并丢失
    return mergeArtifactCandidates([...ownership, ...legacyCandidates], 60);
  }, [cwd, waiting, turnIds, byTurn, legacyCandidates, toolCallIdByAbsPath]);

  const resolved = useResolvedArtifacts(candidates, cwd, { visibleLimit: 60 });
  return waiting ? { artifacts: [], settled: false } : resolved;
}
