"use client";

import { type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import { PackageIcon } from "lucide-react";
import { usePanelCwd } from "@/lib/workspace/use-panel-cwd";
import {
  PreviewCard,
  useThreadPreviewCards,
} from "@/components/agent-thread/preview-cards";
import { TabEmpty } from "./tab-empty";

/**
 * 「产物」标签页：最近一轮的交付物预览卡（与消息底部预览卡同源同口径：
 * 正文引用/引用指令点名的交付文件 + 本机网页地址；源码与配置不进这里）。
 * 最新一轮没有可打开的交付物就是空态。定位是常驻入口：右侧标签被关掉后，
 * 从这里随时重新打开交付物。
 */
export const ArtifactsTab: FC = () => {
  const messages = useAuiState((s) => s.thread.messages);
  const cwd = usePanelCwd();
  const { cards, settled } = useThreadPreviewCards(messages, cwd);
  if (!settled) return null;
  if (cards.length === 0) {
    return (
      <TabEmpty
        icon={PackageIcon}
        text="最近一轮的交付物会列在这里，随时重新打开"
      />
    );
  }
  return (
    <div className="h-full overflow-y-auto">
      <div className="flex flex-col gap-2 p-3">
        {cards.map((candidate) => (
          <PreviewCard
            key={candidate.absPath ?? `url:${candidate.url ?? candidate.title}`}
            candidate={candidate}
            cwd={cwd ?? ""}
          />
        ))}
      </div>
    </div>
  );
};
