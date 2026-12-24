"use client";

import { useEffect, useRef, type FC } from "react";
import { usePanelActivity } from "@/lib/panels/panel-activity";
import { useThreadAttachments } from "@/lib/attachments/thread-attachments";
import { ArtifactsTab } from "./artifacts-tab";
import { ReferencesSection } from "./references-section";
import { AttachmentsSection } from "./attachments-section";
import { CompactionSection, useThreadCompactionSummaries } from "./compaction-section";

/**
 * "活动"标签:产出与资料汇总——产物(最近一轮的交付文件,可随时重开)/
 * 引用资料(WebSearch/WebFetch 汇总)/ 引用文件(用户上传的附件)/
 * 压缩摘要(上下文压缩的 summary 汇总)。
 *
 * 过程类分区已移除(对齐 Codex:过程内联在消息流的轮次摘要里):计划在
 * 消息流的 todo 胶囊、文件变更在审查标签(真实 git diff)、终端输出在
 * 消息流的命令步骤里——这里不再做第二份汇总。
 *
 * 数据全部派生自 runtime 消息(usePanelActivity)+ 附件 store,
 * 实时流与历史重建同形,无 sidecar 改动。
 * focus(标签定位):消息来源条点击唤起——编码 "citations" / "citations@<nonce>"
 * (滚到引用区;nonce 每次点击换新值,重复点击也重跑 reveal)或
 * "cite:<url>" / "cite@<nonce>:<url>"(该条引用高亮居中)。
 */
export const ActivityView: FC<{ focus?: string }> = ({ focus = "" }) => {
  const activity = usePanelActivity();
  const attachments = useThreadAttachments();
  const compactions = useThreadCompactionSummaries();
  const feedRef = useRef<HTMLDivElement>(null);

  const citeRevealKey =
    focus === "citations" || focus.startsWith("citations@") ? focus : undefined;
  const citeMatch = /^cite(?:@\d+)?:(.+)$/.exec(focus);
  const citeUrl = citeMatch ? citeMatch[1] : undefined;

  // 引用增量时贴底跟随(同聊天区习惯)
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 120)
      el.scrollTop = el.scrollHeight;
  }, [activity.citations.length]);

  return (
    <div
      ref={feedRef}
      className="min-h-0 h-full overflow-y-auto overscroll-contain"
    >
      <div className="flex flex-col gap-3 p-3">
        <ArtifactsTab embedded />
        {activity.citations.length > 0 ? (
          <ReferencesSection
            items={activity.citations}
            scrollRoot={feedRef}
            focusUrl={citeUrl}
            revealKey={citeRevealKey}
          />
        ) : null}
        {attachments.length > 0 ? (
          <AttachmentsSection scrollRoot={feedRef} />
        ) : null}
        {compactions.length > 0 ? (
          <CompactionSection scrollRoot={feedRef} />
        ) : null}
      </div>
    </div>
  );
};
