"use client";

import { Loader2Icon } from "lucide-react";
import type { FC } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  REWIND_REASON_TEXT,
  type RewindPlan,
  type RewindPlanFile,
} from "@/lib/pi/rewind-plan";

/**
 * 文件撤销预检弹窗：撤销前把本轮改动分成「可安全撤销 / 不能安全撤销 / 已忽略」三类给用户看，
 * 全部可撤销才放行。撤销由调用方执行（逐个走所有权层 checkpoint_undo，自带磁盘哈希二次校验）。
 */

const fileLabel = (file: RewindPlanFile): string =>
  file.root ? `${file.root}/${file.rel}` : file.rel;

const PlanList: FC<{ files: readonly RewindPlanFile[]; tone: "safe" | "unsafe" | "ignored" }> = ({
  files,
  tone,
}) => {
  if (files.length === 0) return null;
  return (
    <div className="grid gap-1">
      {files.map((file) => (
        <div
          key={`${tone}:${file.root ?? ""}/${file.rel}`}
          className="border-border/60 bg-muted/30 flex items-center justify-between gap-3 rounded-md border px-2 py-1.5"
        >
          <span className="text-foreground min-w-0 truncate font-mono text-xs" title={fileLabel(file)}>
            {fileLabel(file)}
          </span>
          <span className="text-muted-foreground shrink-0 text-xs">
            {file.reason
              ? REWIND_REASON_TEXT[file.reason]
              : `${file.operationCount} 次修改`}
          </span>
        </div>
      ))}
    </div>
  );
};

export const FileRewindDialog: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  plan: RewindPlan | null;
  loading: boolean;
  applying: boolean;
  error: string | null;
  /** 会话运行中：确认按钮禁用 */
  applyLocked: boolean;
  onApply: () => void;
}> = ({ open, onOpenChange, plan, loading, applying, error, applyLocked, onApply }) => {
  const safeCount = plan?.safeFiles.length ?? 0;
  const unsafeCount = plan?.unsafeFiles.length ?? 0;
  const ignoredCount = plan?.ignoredFiles.length ?? 0;
  const blocked = !plan?.canApply || applying || loading || applyLocked;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>撤销文件改动</DialogTitle>
          <DialogDescription>
            撤销前会重新检查当前文件内容；如果文件已被其他进程改过，本次不会写入任何文件。
          </DialogDescription>
        </DialogHeader>
        <div className="grid max-h-[50vh] gap-3 overflow-y-auto pr-1">
          {loading ? (
            <div className="text-muted-foreground flex items-center gap-2 text-sm">
              <Loader2Icon className="size-3.5 animate-spin" />
              正在检查可撤销文件…
            </div>
          ) : plan ? (
            <>
              <section className="grid gap-1">
                <h3 className="text-sm font-medium">可安全撤销 {safeCount}</h3>
                <PlanList files={plan.safeFiles} tone="safe" />
              </section>
              <section className="grid gap-1">
                <h3 className="text-sm font-medium">不能安全撤销 {unsafeCount}</h3>
                <PlanList files={plan.unsafeFiles} tone="unsafe" />
              </section>
              {ignoredCount > 0 ? (
                <section className="grid gap-1">
                  <h3 className="text-sm font-medium">已忽略 {ignoredCount}</h3>
                  <PlanList files={plan.ignoredFiles} tone="ignored" />
                </section>
              ) : null}
            </>
          ) : (
            <p className="text-muted-foreground text-sm">暂时没有预检结果。</p>
          )}
          {error ? <p className="text-destructive text-sm">{error}</p> : null}
          {plan && !plan.canApply ? (
            <p className="text-muted-foreground text-sm">
              存在不能安全撤销的文件，未写入任何文件。
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={applying}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            className={cn(applying && "gap-1.5")}
            disabled={blocked}
            onClick={onApply}
          >
            {applying ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
            撤销文件
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
