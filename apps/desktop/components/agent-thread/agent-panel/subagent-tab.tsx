"use client";

import { useEffect, useState, type FC } from "react";
import { BotIcon, LoaderCircleIcon, SquareIcon } from "lucide-react";
import {
  stopSubagent,
  subagentElapsedSeconds,
  useSubagentRun,
  type SubagentRunState,
} from "@/lib/subagent/subagent-runs";
import { useSubagentAvatar } from "@/lib/subagent/subagents";
import { SubagentAvatar } from "@/components/custom-ui/subagent-avatar";
import { DotMatrix } from "@/components/ui/dot-matrix";
import { toast } from "@/components/ui/toast";
import type { PanelTab } from "@/lib/panels/panel-tabs";
import { SubagentComposer } from "./subagent-composer";
import { SubagentConversation } from "./subagent-conversation";
import { TabEmpty } from "./tab-empty";

/**
 * 子智能体运行过程 tab：Task 委派行唤起的专属视图。
 * 顶部 RunHeader（agent 名/状态/用时/轮次）+ 对话列表（subagent-conversation
 * 按主会话语义把派活说明与插入消息排成 user 气泡、子智能体输出排成 AI 消息）
 * + 底部消息输入行（running=插话、finished=resume 续聊）。
 * 数据全在 lib/subagent-runs store，tab 只做投影。
 */

/** 委派终态中文短标签（与消息行 TaskToolUI 同一套词） */
const STATUS_LABEL: Record<string, string> = {
  completed: "已完成",
  failed: "失败",
  truncated: "轮次超限",
  aborted: "已中止",
  stopped: "已停止",
  interrupted: "已中断",
};

const RunHeader: FC<{ run: SubagentRunState }> = ({ run }) => {
  // 快照查无记录（sidecar 离线/记录被清）时不能装作还在跑：显示不可用，
  // 也不再起每秒计时器（defaultState 的 status 仍是 running）。
  const running = run.status === "running" && !run.expired;
  const avatar = useSubagentAvatar(run.agentName);
  // 运行中每秒一拍刷新用时
  const [, setTick] = useState(0);
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const elapsed = subagentElapsedSeconds(run);
  const statusSuffix = run.expired
    ? "记录不可用"
    : running
      ? `工作中 ${elapsed} 秒`
      : [
          STATUS_LABEL[run.status] ?? run.status,
          run.startedAt && run.completedAt
            ? `${Math.max(0, Math.round((run.completedAt - run.startedAt) / 1000))} 秒`
            : undefined,
        ]
          .filter(Boolean)
          .join(" · ");
  // detached 后台任务：用户 Stop 停不掉它（设计如此），这里的停止按钮是唯一
  // 常规取消入口（走 stop_subagent 协议命令，sidecar 侧幂等）
  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await stopSubagent(run.delegationId);
    } catch {
      // 请求失败（sidecar 不可用/记录已清）：按钮复位并提示，不抛未处理 rejection
      toast.error("停止失败，请重试");
    } finally {
      setStopping(false);
    }
  };
  return (
    <div className="px-4 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <SubagentAvatar
          name={run.agentName || "子智能体"}
          avatar={avatar}
          fallback="plain"
          className="size-4 rounded-full"
          iconClassName="size-4"
        />
        {/* 运行中的名字保持静态：同一轮已有分隔线扫光作为运行信号，
            避免面板里多处文字同时扫动 */}
        <span className="truncate font-mono text-sm">
          {run.agentName || "子智能体"}
        </span>
        {/* 后台任务徽标：标记跨轮存活（用户 Stop 停不掉，要显式取消） */}
        {run.mode === "detached" ? (
          <span className="bg-muted text-muted-foreground shrink-0 rounded px-1 py-0.5 text-[0.625rem] leading-3 font-medium">
            后台
          </span>
        ) : null}
        {/* 运行指示与侧栏会话行同源（DotMatrix loading），不再用转圈图标 */}
        {running ? (
          <DotMatrix
            aria-hidden
            state="loading"
            className="text-muted-foreground size-3.5 shrink-0"
          />
        ) : null}
        <span className="text-muted-foreground ml-auto shrink-0 text-xs">{statusSuffix}</span>
        {/* 停止按钮只在 running 显示：detached 必需，attached 与 TaskStop 等价 */}
        {running ? (
          <button
            type="button"
            onClick={() => void stop()}
            disabled={stopping}
            aria-label="停止子智能体"
            title={stopping ? "正在停止…" : "停止这个子智能体"}
            className="text-muted-foreground hover:text-destructive focus-visible:ring-ring/40 inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
          >
            <SquareIcon className="size-3" />
          </button>
        ) : null}
      </div>
      <p className="text-muted-foreground/70 mt-1 text-xs tabular-nums">
        {run.turns} 轮 · {run.toolCalls} 工具调用
      </p>
    </div>
  );
};

export const SubagentTab: FC<{ tab: PanelTab }> = ({ tab }) => {
  const run = useSubagentRun(tab.delegationId);
  if (!run)
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-xs">
        <LoaderCircleIcon className="size-3.5 animate-spin" />
        载入运行过程…
      </div>
    );
  if (run.expired)
    return (
      <TabEmpty
        icon={BotIcon}
        text="运行记录已过期（sidecar 重启或超出保留上限），最终结果见会话中的任务输出"
      />
    );
  return (
    <div className="flex h-full flex-col">
      <RunHeader run={run} />
      <SubagentConversation run={run} />
      <SubagentComposer run={run} />
    </div>
  );
};
