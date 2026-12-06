"use client";

/**
 * 崩溃恢复提示：会话快照带 `pendingRun` 时，在消息列表顶部显示一条与
 * 派发来源提示同位置的窄条。
 *
 * - auto：内容为「已自动继续」；实际派发由 PiClientBase.maybeAutoResume 完成
 * - manual：显示「继续」按钮，点击发 run_resume
 *
 * user_stop 不会产生 pendingRun，因此这里不会出现；正常退出/工具中断才会。
 */
import { useState, type FC } from "react";
import { RotateCcwIcon } from "lucide-react";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import { piRequest, type PiResponse } from "@/lib/pi/pi-bridge";
import { usePiSession } from "@/lib/pi/pi-runtime/runtime/hooks";

export const RunRecoveryNote: FC = () => {
  const t = useT();
  const session = usePiSession();
  const pending = session?.pendingRun;
  const [busy, setBusy] = useState(false);
  if (!pending) return null;
  const auto = pending.recovery === "auto";
  const label = auto
    ? t("chat.runRecovery.auto")
    : pending.reason === "app_quit"
      ? t("chat.runRecovery.appQuit")
      : pending.reason === "restart_limit"
        ? t("chat.runRecovery.restartLimit")
        : t("chat.runRecovery.manual");

  const onContinue = async () => {
    if (!session || busy) return;
    setBusy(true);
    try {
      const res = await piRequest<Extract<PiResponse, { type: "run_resume" }>>({
        type: "run_resume",
        sessionId: session.id,
        runId: pending.runId,
        source: "manual",
      });
      if (res.result === "started" || res.result === "already_running") return;
      // disabled / not_recoverable / settled / restart_limit：统一提示不可继续；
      // 下一次快照会把 pendingRun 更新/清掉。
      toast.error(t("chat.runRecovery.unavailable"));
    } catch (err) {
      toast.error(
        t("chat.runRecovery.failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-slot="aui_run-recovery-note"
      className="fade-in animate-in flex w-full min-w-0 items-center justify-end gap-1.5 px-2 pb-1"
    >
      <RotateCcwIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
      <span className="text-muted-foreground/70 min-w-0 truncate text-xs leading-none">
        {label}
      </span>
      {!auto && pending.reason !== "restart_limit" && (
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer text-xs leading-none underline decoration-1 underline-offset-2 disabled:cursor-default disabled:opacity-60"
          onClick={onContinue}
          disabled={busy}
        >
          {busy ? t("chat.runRecovery.continuing") : t("chat.runRecovery.continue")}
        </button>
      )}
    </div>
  );
};
