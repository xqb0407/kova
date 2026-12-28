"use client";

import { type FC, useEffect, useMemo, useState } from "react";
import { useAuiState } from "@assistant-ui/react";
import { GlobeIcon, ZoomInIcon } from "lucide-react";
import { ImageQuickLook } from "@/components/assistant-ui/elements/image-quick-look";
import { focusPanelTab } from "@/lib/panels/panel-tabs";
import {
  packTurnSlot,
  parseTurnSlot,
  turnAnchorUserId,
} from "@/lib/panels/message-turns";
import { useRunCheckpoints } from "@/lib/pi/pi-checkpoints";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import { loadTurnShotImage, useTurnShots } from "@/lib/pi/pi-turn-shots";
import { formatTurnShotUrl } from "@/lib/ui/turn-shot-url";
import { getLiveTurnId } from "@/lib/pi/pi-runtime/pi-client-base";
import { usePanelCwd } from "@/lib/workspace/use-panel-cwd";

/**
 * 浏览器轮尾截图卡：本轮驱动过内置浏览器的已结算轮，轮末对激活标签补拍的
 * 「最终状态」图（对齐参考实现 browser_turn_end——轮内工具行里显示的图是过程
 * 产物，这张卡定格的是轮结束时页面的样子）。
 *
 * 与产物卡同机制：轮末/answer tail 挂载 + 检查点条目锚定轮次，挂在产物卡之前
 * （视觉顺序：来源条 → 轮尾截图 → 产物卡 → 检查点卡——先看结果，再看交付物与
 * 文件清单）。台账无条目（非浏览器轮 / 截图失败 / 老 sidecar）不渲染；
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
  const [previewOpen, setPreviewOpen] = useState(false);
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
    focusPanelTab("browser", {
      url: shot.url,
      title: formatTurnShotUrl(shot.url) || shot.url,
    });
    window.dispatchEvent(new Event("agent-panel:open"));
  };
  return (
    /* 卡就是图：不加标题条（标题与地址条都在重复图本身的信息，地址条又是
       点图之外的第二条同义入口）。预览取消息列宽的一半，图区固定 16:9 横向
       矩形；点图看大图，点角标去右侧浏览器面板看真实页面。 */
    <div
      data-slot="aui_turn-shot-card"
      className="bg-card border-border/60 group relative w-1/2 min-w-[220px] max-w-[560px] overflow-hidden rounded-xl border"
    >
      {dataUrl ? (
        <>
          {/* 点图看大图：与工具产图、附件共用 image-quick-look.tsx。
              图区固定 16:9 横向矩形：整张按 contain 缩进框内（竖长源图两侧留白，
              不裁内容）；要看整页原尺寸点图进大图预览。 */}
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            className="group/shot relative block aspect-video w-full cursor-zoom-in overflow-hidden"
            title="点击查看大图"
            aria-label="查看大图"
          >
            <img
              src={dataUrl}
              alt="本轮浏览器最终状态"
              className="block h-full w-full object-contain"
            />
            <span className="absolute right-1.5 bottom-1.5 inline-flex items-center gap-1 rounded-md bg-black/55 px-1.5 py-0.5 font-mono text-2xs text-white opacity-0 transition-opacity group-hover/shot:opacity-100">
              <ZoomInIcon className="size-3" />
              放大
            </span>
          </button>
          {/* 页面本体在右侧浏览器面板：单独一个角标，不与「放大」混在一起 */}
          {shot.url ? (
            <button
              type="button"
              onClick={openInBrowser}
              className="absolute bottom-1.5 left-1.5 rounded-md bg-black/55 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
              title="在浏览器面板中打开"
              aria-label={`在浏览器面板中打开 ${shot.url}`}
            >
              <GlobeIcon className="size-3.5" />
            </button>
          ) : null}
          <ImageQuickLook
            open={previewOpen}
            onOpenChange={setPreviewOpen}
            src={dataUrl}
            alt="本轮浏览器最终状态"
            downloadName={shot.ref.split("/").pop()}
          />
        </>
      ) : (
        <div className="bg-muted/30 h-40 w-full animate-pulse" />
      )}
    </div>
  );
};
