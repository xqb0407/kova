"use client";

/**
 * 派发来源提示：本会话由另一个会话（跨会话调度）创建时，在消息列表顶部、
 * 首条用户气泡上方的同一列显示「由会话 X 派发 · 完成后结果会回到该会话」，
 * 与「已并入当前回复」的提示位置/排版一致（用户要求的「队列注入」位置）。
 *
 * 数据源是 thread 快照 metadata 的 spawnedBySessionId；它来自索引行的
 * kind=delegated，不写进转录（模型上下文看不到这条提示），所以刷新/重启后
 * 由快照重新渲染，不会重复、也不会污染历史。
 */
import type { FC } from "react";
import { CornerDownRightIcon } from "lucide-react";
import { useT } from "@/lib/i18n";
import { requestOpenSession } from "@/lib/pi/open-session";
import { usePiSession } from "@/lib/pi/pi-runtime/runtime/hooks";
import { useThreadTitle } from "@/lib/pi/pi-thread-titles";

export const DelegationSourceNote: FC = () => {
  const t = useT();
  const session = usePiSession();
  const spawnedBy = session?.spawnedBySessionId;
  const parentTitle = useThreadTitle(spawnedBy);
  if (!spawnedBy) return null;
  const label = parentTitle || `${spawnedBy.slice(0, 8)}…`;
  return (
    <div className="fade-in animate-in mx-auto grid w-full max-w-(--thread-max-width) grid-cols-[minmax(72px,1fr)_auto] px-2">
      <div
        data-slot="aui_delegation-source-note"
        className="col-start-2 mb-1 flex min-w-0 items-center gap-1.5 pl-0.5"
      >
        <CornerDownRightIcon className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
        <span className="text-muted-foreground/70 min-w-0 truncate text-xs leading-none" title={label}>
          {t("chat.composer.delegatedFrom", { source: label })}
        </span>
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer text-xs leading-none underline decoration-1 underline-offset-2"
          onClick={() => requestOpenSession(spawnedBy)}
        >
          {t("chat.composer.delegatedViewSource")}
        </button>
      </div>
    </div>
  );
};
