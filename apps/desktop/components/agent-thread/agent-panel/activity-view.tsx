"use client";

import { useEffect, useRef, type FC } from "react";
import { ActivityIcon } from "lucide-react";
import { usePanelActivity } from "@/lib/panels/panel-activity";
import { FilesSection } from "./files-section";
import { ReferencesSection } from "./references-section";
import { AttachmentsSection } from "./attachments-section";
import { CompactionSection, useThreadCompactionSummaries } from "./compaction-section";
import { useThreadAttachments } from "@/lib/attachments/thread-attachments";

/**
 * "活动"标签:纵向汇总当前线程的 agent 工作——文件变更(edit/write 行级 diff)/
 * 引用资料(WebSearch/WebFetch 汇总)/ 引用文件(用户上传的附件汇总)/
 * 压缩摘要(上下文压缩的 summary 汇总,消息流里只留分隔线 marker)。
 * 计划(todo)与终端两部分已移除:计划在消息流的 todo 胶囊、命令输出在消息
 * 流的命令步骤里,不再做第二份汇总。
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

  const isEmpty =
    activity.files.length === 0 &&
    activity.citations.length === 0 &&
    attachments.length === 0 &&
    compactions.length === 0;

  // 贴底跟脚:活动增量时若用户没上翻,滚动条跟随最新条目(同聊天区习惯)
  const activityCount =
    activity.citations.length +
    activity.files.reduce((s, g) => s + g.entries.length, 0);
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 120)
      el.scrollTop = el.scrollHeight;
  }, [activityCount]);

  return (
    // 滚动容器自身不带内边距，p-3 放进随内容滚动的内层：
    // 容器带 pt 时那 12px 会永远隔在吸顶头与滚动口上沿之间（见 git-view 同款注释）
    <div
      ref={feedRef}
      className="min-h-0 h-full overflow-y-auto overscroll-contain"
    >
      <div className="flex flex-col gap-3 p-3">
        <FilesSection groups={activity.files} scrollRoot={feedRef} />
        <ReferencesSection
          items={activity.citations}
          scrollRoot={feedRef}
          focusUrl={citeUrl}
          revealKey={citeRevealKey}
        />
        <AttachmentsSection scrollRoot={feedRef} />
        <CompactionSection scrollRoot={feedRef} />
        {isEmpty ? (
          <div className="text-muted-foreground flex flex-col items-center gap-2 px-4 py-16 text-center text-xs">
            <ActivityIcon className="size-6" />
            <p>暂无活动</p>
            <p className="text-muted-foreground">
              agent 执行任务后,文件变更、引用资料会汇总到这里
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
};
