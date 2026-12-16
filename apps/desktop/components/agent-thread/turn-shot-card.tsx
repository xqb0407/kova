"use client";

import { type FC, useEffect, useMemo, useState } from "react";
import { useAuiState } from "@assistant-ui/react";
import { GlobeIcon, ImageIcon } from "lucide-react";
import { focusPanelTab } from "@/lib/panels/panel-tabs";
import {
  packTurnSlot,
  parseTurnSlot,
  turnAnchorUserId,
} from "@/lib/panels/message-turns";
import { useRunCheckpoints } from "@/lib/pi/pi-checkpoints";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import { loadTurnShotImage, useTurnShots } from "@/lib/pi/pi-turn-shots";
import { getLiveTurnId } from "@/lib/pi/pi-runtime/pi-client-base";
import { usePanelCwd } from "@/lib/workspace/use-panel-cwd";
import { cn } from "@/lib/utils";

/**
 * 浏览器轮尾截图卡：本轮驱动过内置浏览器的已结算轮，轮末对激活标签补拍的
 * 「最终状态」图（对齐参考实现 browser_turn_end——轮内工具行里显示的图是过程
 * 产物，这张卡定格的是轮结束时页面的样子）。
 *
 * 与产物卡同机制：轮末/answer tail 挂载 + 检查点条目锚定轮次，挂在产物卡之后
 * ——整轮最后一张卡。台账无条目（非浏览器轮 / 截图失败 / 老 sidecar）不渲染；
 * 图片按 ref 经 turn_shot_read 按需取回，字节不进转录。采集失败从不影响轮次，
 * 卡片缺失就是「这一轮没有可展示的最终状态」，不带任何错误语义。
 */
export const TurnShotCard: FC = () => {
  const cwd = usePanelCwd();
  // 门控与 MessageArtifacts 同款：轮末或 answer tail 才看（dividerOnly 除外）；
  // running 轮只认稳定 id 命中的检查点条目
  const gate = useAuiState((s) => {
    if (s.message.role !== "assistant") return "";
    const packed = packTurnSlot(s.thread.messages, String(s.message.id));
    const slot = parseTurnSlot(packed);
    if (!slot || slot.dividerOnly || (!slot.isTurnEnd && !slot.isAnswerTail)) {
      return "";
    }
    // 第二段 = 线程最后一条 assistant 标记：活跃轮 turnId 回退只对它生效
    let isLastAssistant = false;
    const messages = s.thread.messages;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if ((m.role ?? "") === "assistant") {
        isLastAssistant = String(m.id) === String(s.message.id);
        break;
      }
      if ((m.role ?? "") === "user") break;
    }
    return `${packed}\u0001${turnAnchorUserId(s.thread.messages, slot)}\u0001${isLastAssistant ? "1" : "0"}`;
  });
  const { slot, anchorUserId, isLastAssistant } = useMemo(() => {
    const [packed = "", anchorId = "", lastFlag = ""] = gate.split("\u0001");
    return {
      slot: packed ? parseTurnSlot(packed) : null,
      anchorUserId: anchorId,
      isLastAssistant: lastFlag === "1",
    };
  }, [gate]);
  // 会话键归一同产物卡：检查点条目按 sidecar sessionId 记账
  const threadId = useMainSessionId();
  const checkpoints = useRunCheckpoints(threadId ?? undefined);
  const checkpointEntry = useMemo(() => {
    const anchor = slot?.anchorUserIndex ?? -1;
    if (anchor < 0) return null;
    for (let index = checkpoints.length - 1; index >= 0; index -= 1) {
      const entry = checkpoints[index]!;
      if (anchorUserId && entry.anchorMessageId) {
        if (entry.anchorMessageId === anchorUserId) return entry;
        continue;
      }
      if (entry.anchorIndex === anchor) return entry;
    }
    return null;
  }, [checkpoints, slot?.anchorUserIndex, anchorUserId]);
  const shots = useTurnShots(threadId ?? undefined);
  // 配对：检查点条目 turnId 优先；条目缺失时（非 git 工作区、快照链竞态）回退
  // 活跃轮 turnId——只对线程最后一条 assistant 生效（历史轮没有活跃映射）
  const entryTurnId =
    checkpointEntry?.version === 2 && typeof checkpointEntry.turnId === "string"
      ? checkpointEntry.turnId
      : null;
  const pairingTurnId = entryTurnId ?? (isLastAssistant ? getLiveTurnId(threadId) : null);
  const shot = pairingTurnId ? (shots.get(pairingTurnId) ?? undefined) : undefined;
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setDataUrl(null);
    if (!shot) return;
    void loadTurnShotImage(threadId, shot.ref).then((url) => {
      if (!cancelled) setDataUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [shot, threadId]);
  if (!slot || !shot) return null;
  if (
    slot.turnRunning &&
    !(anchorUserId && checkpointEntry?.anchorMessageId === anchorUserId)
  ) {
    return null;
  }
  const openInBrowser = () => {
    if (!shot.url || !cwd) return;
    focusPanelTab("browser", { url: shot.url, title: shot.url });
    window.dispatchEvent(new Event("agent-panel:open"));
  };
  return (
    <div
      data-slot="aui_turn-shot-card"
      className="bg-card border-border/60 overflow-hidden rounded-xl border"
    >
      <div className="text-muted-foreground flex h-9 items-center gap-2 px-2.5">
        <ImageIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate text-xs">浏览器 · 本轮最终状态</span>
        {shot.url ? (
          <button
            type="button"
            onClick={openInBrowser}
            className="hover:bg-muted hover:text-foreground ml-auto flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs transition-colors"
            aria-label="在浏览器中打开"
            title="在浏览器中打开"
          >
            <GlobeIcon className="size-3" />
            <span className="max-w-48 truncate">{shot.url}</span>
          </button>
        ) : null}
      </div>
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className={cn(
          "bg-muted/30 block w-full cursor-zoom-in border-border/60 border-t",
          !dataUrl && "h-16 animate-pulse",
        )}
        aria-label={expanded ? "收起截图" : "展开截图"}
        title={expanded ? "收起截图" : "展开截图"}
      >
        {dataUrl ? (
          <img
            src={dataUrl}
            alt="本轮浏览器最终状态"
            className={cn(
              "w-full object-contain object-top transition-[max-height] duration-200",
              expanded ? "max-h-[560px]" : "max-h-[220px]",
            )}
          />
        ) : null}
      </button>
    </div>
  );
};
