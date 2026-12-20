"use client";

/**
 * 加载诊断（技能 / MCP 页共用）：非致命的清单解析告警。
 *
 * 工具行里的纯图标按钮 + 数量角标（占位与刷新按钮同级），点开在 Popover
 * 里看明细——告警不该与清单争版面。
 */
import { useState, type FC } from "react";
import { TriangleAlertIcon } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export type DiagnosticsItem = {
  key: string;
  message: string;
  path?: string | null;
};

export const DiagnosticsBanner: FC<{
  label: string;
  /** 悬停提示（如「部分技能文件未通过校验，已跳过」） */
  hint?: string;
  items: DiagnosticsItem[];
  /** MCP 的诊断是原始定位串，用等宽字体 */
  mono?: boolean;
}> = ({ label, hint, items, mono = false }) => {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  const title = hint ? `${label}：${hint}` : label;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={`${title}（${items.length}）`}
            aria-expanded={open}
            title={title}
            className={cn(
              "inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-1.5 transition-colors",
              "text-amber-600 hover:bg-amber-500/10 dark:text-amber-400",
              open && "bg-amber-500/10",
            )}
          >
            <TriangleAlertIcon className="size-4" />
            {/* 计数放在按钮内部：角标悬出按钮盒会被滚动容器上缘裁掉
                （嵌入模式工具行就是滚动容器第一个子项，px-0 py-0 无余量） */}
            <span className="bg-amber-500 dark:bg-amber-500/90 min-w-4 rounded-full px-1 text-center text-3xs leading-4 font-medium text-white">
              {items.length}
            </span>
          </button>
        }
      />
      <PopoverContent align="start" className="w-[min(480px,85vw)] p-2">
        <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto">
          {items.map((item) => (
            <li
              key={item.key}
              className="bg-background/70 border-amber-500/10 flex min-w-0 items-start gap-2 rounded-lg border px-2.5 py-1.5"
            >
              <span className="mt-1.5 size-1 shrink-0 rounded-full bg-amber-500/70" />
              <span className="min-w-0">
                <span
                  className={cn(
                    "block text-ui leading-5 break-all",
                    mono && "font-mono",
                  )}
                >
                  {item.message}
                </span>
                {item.path && (
                  <span className="text-muted-foreground mt-0.5 block font-mono text-3xs leading-4 break-all">
                    {item.path}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
};

