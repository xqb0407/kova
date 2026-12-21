"use client";

/**
 * 「链路追踪」tab（header「更多」唤起，tab.sessionId 绑定 sidecar 会话）：
 * 两种切法共用同一份 traces 数据——
 * - 瀑布：按真实时序看 span（开始/结束、等待关系），可拖时间轴回放整条链路；
 * - 迭代：一次迭代 = 模型意图 → N 个工具 → 结果回喂。
 *
 * 数据两条来源：
 * - 历史：trace_query 读 traces/<sessionId>.jsonl（完整 run）
 * - 在飞：trace_live_query 只读 traces/<sessionId>.live.jsonl（小文件，可轮询）
 * 按 traceId 去重合并，避免 run 收尾瞬间出现两行。
 *
 * 进程中断的 run 会以 partial + outcome.reason="interrupted" 出现——那是从增量
 * 落盘抢救回来的，只到最后一个闭合的轮（这是 trace 唯一的崩溃兜底）。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import { Loader2Icon, RefreshCwIcon, WaypointsIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { toLoopRuns } from "@/lib/pi/loop-adapter";
import { piRequest, type PiTraceRun } from "@/lib/pi/pi-bridge";
import { piSessionIdForThread } from "@/lib/pi/pi-thread-adapter";
import type { PanelTab } from "@/lib/panels/panel-tabs";
import { LoopExplorer } from "./loop-view";
import { TraceExplorer } from "./trace-view";
import { TabEmpty } from "./tab-empty";

/** 在飞时的轮询间隔：结构事件（轮/模型调用/工具）增量落盘，2s 足够 */
const LIVE_POLL_MS = 2_000;

type ViewMode = "trace" | "iteration";

/** 按 traceId 合并：在飞/中断的记录优先（它们比历史行新） */
function mergeRecords(history: PiTraceRun[], live: PiTraceRun[]): PiTraceRun[] {
  const byId = new Map<string, PiTraceRun>();
  for (const r of history) byId.set(r.traceId ?? r.runId, r);
  for (const r of live) byId.set(r.traceId ?? r.runId, r);
  return [...byId.values()].sort((a, b) => b.startMs - a.startMs);
}

const ViewSwitch: FC<{ mode: ViewMode; onChange: (mode: ViewMode) => void }> = ({
  mode,
  onChange,
}) => (
  <div className="flex shrink-0 items-center gap-0.5 rounded-md border p-0.5">
    {(
      [
        { id: "trace" as const, label: "瀑布" },
        { id: "iteration" as const, label: "迭代" },
      ] satisfies { id: ViewMode; label: string }[]
    ).map(({ id, label }) => (
      <button
        key={id}
        type="button"
        onClick={() => onChange(id)}
        data-active={mode === id}
        aria-pressed={mode === id}
        className={cn(
          "hover:bg-muted rounded px-1.5 py-0.5 text-2xs transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
          mode === id && "bg-selected text-foreground font-medium",
        )}
      >
        {label}
      </button>
    ))}
  </div>
);

export const LoopTab: FC<{ tab: PanelTab }> = ({ tab }) => {
  const mainThreadId = useAuiState((s) => s.threads.mainThreadId);
  const [, bumpBindTick] = useState(0);
  useEffect(() => {
    const sync = () => bumpBindTick((n) => n + 1);
    window.addEventListener("pi:session-bound", sync);
    return () => window.removeEventListener("pi:session-bound", sync);
  }, []);
  // 标签打开时记录的 sidecar 会话优先（侧栏行菜单可定向查看其它会话的轨迹）；
  // 缺省时回落到当前线程绑定的会话（草稿绑定更新后经 pi:session-bound 重算）
  const sessionId =
    tab.sessionId ?? (mainThreadId ? piSessionIdForThread(mainThreadId) : undefined);
  const [mode, setMode] = useState<ViewMode>("trace");
  const [records, setRecords] = useState<PiTraceRun[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [liveFailed, setLiveFailed] = useState(false);
  // 线程是否在跑：决定「在飞」轮询与收尾后的历史重拉。不能用工具在途数——
  // 纯文本轮（没有工具调用）同样会产生 run，拿它当触发条件会漏掉这些 run
  const isRunning = useAuiState((s) => s.thread.isRunning);
  // 上一次拉到的在飞记录（轮询期间由它带着历史一起合并）
  const liveRef = useRef<PiTraceRun[]>([]);
  const historyRef = useRef<PiTraceRun[]>([]);

  const loadHistory = useCallback(async () => {
    if (!sessionId) return;
    setRefreshing(true);
    try {
      const res = await piRequest<{ type: "trace_query"; runs: PiTraceRun[] }>({
        type: "trace_query",
        sessionId,
        limit: 200,
      });
      setHistoryError(null);
      historyRef.current = res.runs;
      setRecords(mergeRecords(historyRef.current, liveRef.current));
    } catch (err) {
      // 保留已有记录；首次失败不再伪装成「没有轨迹」，交给空态显示具体原因
      setHistoryError(err instanceof Error ? err.message : String(err));
      setRecords((prev) => prev ?? []);
    } finally {
      setRefreshing(false);
    }
  }, [sessionId]);

  // 在飞记录：只读小文件；失败时标记实时不可用并停止轮询，不静默吞掉
  const loadLive = useCallback(async (): Promise<boolean> => {
    if (!sessionId) return false;
    try {
      const res = await piRequest<{ type: "trace_live_query"; runs: PiTraceRun[] }>({
        type: "trace_live_query",
        sessionId,
      });
      liveRef.current = res.runs;
      setLiveFailed(false);
      setRecords(mergeRecords(historyRef.current, liveRef.current));
      return true;
    } catch {
      setLiveFailed(true);
      return false;
    }
  }, [sessionId]);

  useEffect(() => {
    liveRef.current = [];
    historyRef.current = [];
    setRecords(null);
    setHistoryError(null);
    setLiveFailed(false);
    void (async () => {
      await loadHistory();
      await loadLive();
    })();
  }, [loadHistory, loadLive]);

  // 有在途活动时按秒轮询在飞文件；空闲时停（不在飞就没有新东西）
  useEffect(() => {
    if (!sessionId || !isRunning) return;
    let stopped = false;
    const timer = setInterval(() => {
      if (stopped) return;
      void loadLive().then((ok) => {
        if (!ok) {
          stopped = true;
          clearInterval(timer);
        }
      });
    }, LIVE_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [sessionId, isRunning, loadLive]);

  // 活动边沿（在跑 → 空闲）：run 刚收尾落盘，重拉一次完整历史
  const prevRunningRef = useRef(isRunning);
  useEffect(() => {
    if (prevRunningRef.current && !isRunning) {
      void (async () => {
        await loadHistory();
        // 收尾后 live 里本 run 的行已被清，刷新一下免得残留
        await loadLive();
      })();
    }
    prevRunningRef.current = isRunning;
  }, [isRunning, loadHistory, loadLive]);

  // 迭代模型只在迭代视图里需要；records 稳定时别跟着工具栏状态反复重算
  const loopRuns = useMemo(
    () => (mode === "iteration" && records ? toLoopRuns(records) : []),
    [mode, records],
  );

  if (!sessionId)
    return <TabEmpty icon={WaypointsIcon} text="当前会话尚未关联运行轨迹" />;
  if (records === null)
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-xs leading-[1.35]">
        <Loader2Icon className="size-3.5 animate-spin" />
        读取轨迹…
      </div>
    );

  const toolbar = (
    <>
      <WaypointsIcon className="text-muted-foreground size-3.5 shrink-0" />
      <ViewSwitch mode={mode} onChange={setMode} />
      <span className="text-muted-foreground hidden text-2xs @[520px]:inline">
        {mode === "trace" ? "按时间查看 span 与回放" : "按迭代查看意图与工具"}
      </span>
      {liveFailed ? (
        <span className="text-muted-foreground text-2xs" title="trace_live_query 失败">
          实时轨迹不可用
        </span>
      ) : null}
      <button
        type="button"
        onClick={() => void loadHistory().then(loadLive)}
        className="hover:bg-muted hover:text-foreground flex size-6 shrink-0 items-center justify-center rounded outline-none focus-visible:ring-1 focus-visible:ring-ring"
        title="重新拉取"
        aria-label="重新拉取轨迹"
      >
        <RefreshCwIcon className={cn("size-3", refreshing && "animate-spin")} />
      </button>
    </>
  );

  const emptyText =
    historyError && records.length === 0
      ? `读取轨迹失败：${historyError}。可点击上方刷新重试`
      : isRunning && liveFailed
        ? "本轮运行中，但实时轨迹读取失败；稍后点击刷新重试"
        : isRunning && records.length === 0
          ? "本轮运行中，轨迹正在生成，稍后会自动刷新"
          : "本会话还没有运行轨迹：跑一轮对话后，每次 agent 运行都会记在这里";

  if (mode === "iteration") {
    return (
      <LoopExplorer
        runs={loopRuns}
        simulateLiveTraceId={loopRuns.find((r) => r.durationMs === null)?.traceId ?? null}
        toolbar={toolbar}
        empty={emptyText}
      />
    );
  }

  return <TraceExplorer records={records} toolbar={toolbar} empty={emptyText} />;
};
