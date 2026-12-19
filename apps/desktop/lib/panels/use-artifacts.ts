"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useAuiState, type ThreadMessage } from "@assistant-ui/react";
import {
  checkpointDeliverableCandidates,
  collectTurnArtifactCandidates,
  finalizeArtifactCandidates,
  mergeArtifactCandidates,
  turnEditsToArtifactCandidates,
  turnFilesToArtifactCandidates,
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
import { useTurnFiles } from "@/lib/pi/pi-turn-files";
import { useTurnEdits } from "@/lib/pi/pi-edits";
import { getLiveTurnId } from "@/lib/pi/pi-runtime/pi-client-base";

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
 * 最近一轮的产物（面板「产物」标签页与快速查看浮层的数据源）：
 * **不跨轮累计**——只取当前线程最后一轮的产物（与消息尾部产物卡同源同口径），
 * 最新一轮没写文件就是空（空态提示），不会把上一轮的文件带下来。
 *
 * 主数据源是条目所有权层（按最新一轮的 turnId 查 `checkpoint_status`）；
 * 消息流推导降级保留（取最后一轮的 parts）。正文引用 + mtime 启发式已移除
 * （误报根源，见 artifacts.ts 头注释）；bash/脚本/MCP 产物只留在检查点卡的
 * 「未归属」段，不进入这里。
 */
export function useThreadArtifacts(
  messages: readonly ThreadMessage[],
  cwd: string | null,
): { artifacts: MessageArtifact[]; settled: boolean } {
  const subagentVersion = useSubagentArtifactVersion();
  const threadId = useMainSessionId();
  const checkpoints = useRunCheckpoints(threadId ?? undefined);
  // 查询代次：最后一条条目的键（新条目/续段覆盖都变化），驱动活轮缓存的过期重取
  const refreshKey = useMemo(() => {
    const last = checkpoints[checkpoints.length - 1];
    return last ? checkpointEntryKey(last) : "";
  }, [checkpoints]);

  // 流式期间 messages 每个 token 换新身份；产物页签不需要逐 token 重扫全线程，
  // 用进入运行前的快照，run 结束后再整体重算一次。
  const running = useAuiState((s) => s.thread.isRunning);
  const scanMessagesRef = useRef(messages);
  useEffect(() => {
    if (!running) scanMessagesRef.current = messages;
  }, [messages, running]);
  const scanMessages = running ? scanMessagesRef.current : messages;

  // 最新一轮：轮索引的最后一段（纯分隔线/无 assistant 内容的尾轮不在其中时，
  // 取到的 parts 为空 → 候选为空 → 页签空态，与「不累计」口径一致）
  const lastTurn = useMemo(() => {
    const index = getTurnIndex(scanMessages);
    const turn = index.turns[index.turns.length - 1];
    if (!turn) return null;
    const anchorUserIndex =
      scanMessages[turn.start]?.role === "user" ? turn.start : -1;
    const anchorUserId =
      anchorUserIndex >= 0
        ? String(scanMessages[anchorUserIndex]?.id ?? "")
        : "";
    return { key: turn.key, anchorUserIndex, anchorUserId };
  }, [scanMessages]);

  // 最新一轮命中的检查点条目（按锚定 user 消息 id / 下标匹配，与产物卡同口径）
  const checkpointEntry = useMemo(() => {
    if (!lastTurn) return null;
    for (let index = checkpoints.length - 1; index >= 0; index -= 1) {
      const entry = checkpoints[index]!;
      if (lastTurn.anchorUserId && entry.anchorMessageId) {
        if (entry.anchorMessageId === lastTurn.anchorUserId) return entry;
        continue;
      }
      if (entry.anchorIndex === lastTurn.anchorUserIndex) return entry;
    }
    return null;
  }, [checkpoints, lastTurn]);

  // 最新一轮的 turnId：检查点条目（v2 且有归属内容）优先；条目缺失时回退
  // 活跃轮 turnId（最近一次 prompt requestId）
  const entryTurnId =
    checkpointEntry?.version === 2 &&
    typeof checkpointEntry.turnId === "string" &&
    checkpointEntry.turnId.length > 0 &&
    (checkpointEntry.paths?.length ?? 0) > 0
      ? checkpointEntry.turnId
      : null;
  // 活跃轮回退只给非运行态：流式期间 scanMessages 是进入运行前的快照（lastTurn
  // 是上一轮），而 getLiveTurnId 已是新跑那一轮的 requestId——不门控会把新轮的
  // 所有权清单和上一轮的候选混在一个列表里
  const turnId = entryTurnId ?? (running ? null : getLiveTurnId(threadId));

  const { byTurn, settled: editsSettled } = useTurnEdits(
    threadId,
    cwd,
    turnId ? [turnId] : [],
    refreshKey,
  );

  const lastTurnParts = useMemo(
    () =>
      lastTurn && cwd ? getTurnParts(scanMessages, lastTurn.key) : [],
    [scanMessages, cwd, lastTurn],
  );

  const legacyCandidates = useMemo(() => {
    if (!cwd || lastTurnParts.length === 0) return [];
    const subagentPaths = new Map<string, string[]>();
    for (const part of lastTurnParts) {
      if (part.type !== "tool-call" || part.toolName !== "Task") continue;
      const paths = getSubagentArtifactPaths(part.toolCallId);
      if (paths.length > 0) subagentPaths.set(part.toolCallId, paths);
    }
    return collectTurnArtifactCandidates({
      parts: lastTurnParts,
      cwd,
      subagentPaths,
    });
  }, [lastTurnParts, cwd, subagentVersion]);

  // 最新一轮 write/edit 的 toolCallId 指数（同路径取最后一次成功调用）
  const toolCallIdByAbsPath = useMemo(
    () => (cwd ? writeEditToolCallIdsByPath(lastTurnParts, cwd) : new Map<string, string>()),
    [lastTurnParts, cwd],
  );

  // 检查点条目里「未归属」的交付物（git 仓库内脚本/插件直接写盘的 PDF 等）
  const checkpointDeliverables = useMemo(() => {
    const paths = checkpointEntry?.unattributedPaths;
    if (!paths || paths.length === 0) return [];
    const base = checkpointEntry?.cwd || cwd;
    if (!base) return [];
    return checkpointDeliverableCandidates({
      unattributedPaths: paths,
      cwd: base,
      orderBase: 0,
    });
  }, [checkpointEntry, cwd]);

  // 非 git 工作区轮文件增量（data-turnFiles）：脚本/插件写盘的交付物兜底；
  // 同锚点优先（跨刷新可配对），其次按最新一轮 turnId（检查点条目 / 活跃轮）
  const turnFilesMap = useTurnFiles(threadId ?? undefined);
  const turnFileEntry = useMemo(() => {
    if (turnFilesMap.size === 0 || !lastTurn) return undefined;
    if (lastTurn.anchorUserId) {
      for (const entry of turnFilesMap.values()) {
        if (entry.anchorMessageId === lastTurn.anchorUserId) return entry;
      }
    }
    return turnId ? turnFilesMap.get(turnId) : undefined;
  }, [turnFilesMap, lastTurn, turnId]);
  const turnFileDeliverables = useMemo(() => {
    const paths = turnFileEntry?.paths;
    if (!paths || paths.length === 0 || !cwd) return [];
    return turnFilesToArtifactCandidates({
      paths,
      cwd,
      orderBase: 0,
    });
  }, [turnFileEntry, cwd]);

  const waiting = turnId !== null && !editsSettled;
  const candidates = useMemo(() => {
    if (!cwd || waiting) return [];
    const turnEdits = turnId ? byTurn.get(turnId) : undefined;
    const external = [...checkpointDeliverables, ...turnFileDeliverables];
    if (turnId && editsSettled && turnEdits && turnEdits.length > 0) {
      const ownership = turnEditsToArtifactCandidates({
        edits: turnEdits,
        cwd,
        orderBase: 0,
        toolCallIdByAbsPath,
        limit: 60,
      });
      // 所有权清单漏掉的交付物（如纯子代理写入）用消息流候选补位；
      // 清单里的源码/配置改动已被过滤，只剩交付物
      if (ownership.length > 0) {
        return mergeArtifactCandidates(
          [...ownership, ...external, ...legacyCandidates],
          60,
        );
      }
    }
    if (external.length > 0) {
      return mergeArtifactCandidates([...external, ...legacyCandidates], 60);
    }
    return mergeArtifactCandidates(legacyCandidates, 60);
  }, [
    cwd,
    waiting,
    turnId,
    byTurn,
    editsSettled,
    legacyCandidates,
    toolCallIdByAbsPath,
    checkpointDeliverables,
    turnFileDeliverables,
  ]);

  const resolved = useResolvedArtifacts(candidates, cwd, { visibleLimit: 60 });
  return waiting ? { artifacts: [], settled: false } : resolved;
}
