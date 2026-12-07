"use client";

import { useState } from "react";
import { AppWindowIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * 编辑器品牌图标：由主进程按 External 同款口径运行时提取（.icns / sips /
 * NSWorkspace / Windows ExtractAssociatedIcon），渲染层只负责渲染 data URL。
 *
 * 不在仓库内置品牌资产：包体积不随编辑器数量增长；也不调用
 * app.getFileIcon（macOS 上曾触发原生断言崩主进程）。提取失败时回退
 * 通用窗口图标，不影响打开方式功能。
 */
export function EditorIcon({
  iconDataUrl,
  className,
}: {
  /** 主进程 editors_list 返回的 32px PNG data URL */
  iconDataUrl?: string;
  className?: string;
}) {
  // 记录失败的具体 src：主按钮切换编辑器后，新 data URL 不会沿用旧图的失败态
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!iconDataUrl || failedSrc === iconDataUrl) {
    return <AppWindowIcon className={className} />;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={iconDataUrl}
      alt=""
      draggable={false}
      onError={() => setFailedSrc(iconDataUrl)}
      className={cn("rounded-[4px] object-contain", className)}
    />
  );
}
