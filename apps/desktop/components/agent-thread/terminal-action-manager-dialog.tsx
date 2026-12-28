"use client";

/**
 * 「管理 Action」弹窗：列出全局终端 Action，支持编辑/删除/新增。
 * 与添加弹窗共用同一份 store；删除后 store 立即收到全量列表。
 */
import { useEffect, useState, type FC } from "react";
import {
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { TerminalActionIcon } from "@/components/ui/terminal-action-icon";
import {
  deleteTerminalAction,
  refreshTerminalActions,
  useTerminalActions,
  type TerminalAction,
} from "@/lib/terminal/actions";
import { useT } from "@/lib/i18n";

export const TerminalActionManagerDialog: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: () => void;
  onEdit: (action: TerminalAction) => void;
}> = ({ open, onOpenChange, onAdd, onEdit }) => {
  const t = useT();
  const actions = useTerminalActions();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setConfirmId(null);
      setBusyId(null);
      setError(null);
      return;
    }
    // 管理页打开时补一次，避免别的窗口刚改过而本窗缓存落后
    void refreshTerminalActions();
  }, [open]);

  const remove = async (action: TerminalAction) => {
    if (busyId) return;
    setBusyId(action.id);
    setError(null);
    try {
      await deleteTerminalAction(action.id);
      setConfirmId(null);
    } catch (err) {
      setError(
        t("chat.terminalAction.deleteFailed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busyId && onOpenChange(next)}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("chat.terminalAction.managerTitle")}</DialogTitle>
          <DialogDescription>
            {t("chat.terminalAction.managerDescription")}
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <p
            role="alert"
            className="text-destructive border-destructive/30 bg-destructive/5 rounded-lg border px-3 py-2 text-sm"
          >
            {error}
          </p>
        ) : null}

        <div className="max-h-[min(55vh,28rem)] overflow-y-auto">
          {actions.length === 0 ? (
            <div className="text-muted-foreground flex flex-col items-center gap-2 px-6 py-10 text-center">
              <PlusIcon className="size-5 opacity-60" />
              <p className="text-sm">{t("chat.terminalAction.empty")}</p>
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {actions.map((action) => {
                const confirming = confirmId === action.id;
                return (
                  <li
                    key={action.id}
                    className="border-border/50 bg-background flex items-center gap-3 rounded-xl border px-3.5 py-2.5"
                  >
                    <div className="bg-muted/50 text-muted-foreground grid size-9 shrink-0 place-items-center rounded-lg">
                      <TerminalActionIcon icon={action.icon} className="size-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-foreground truncate text-sm font-medium">
                        {action.name}
                      </div>
                      <div className="text-muted-foreground mt-0.5 truncate font-mono text-xs">
                        {action.command}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {confirming ? (
                        <>
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-sm"
                                  disabled={busyId !== null}
                                  onClick={() => setConfirmId(null)}
                                  aria-label={t("chat.terminalAction.cancel")}
                                >
                                  <XIcon />
                                </Button>
                              }
                            />
                            <TooltipContent>
                              <p>{t("chat.terminalAction.cancel")}</p>
                            </TooltipContent>
                          </Tooltip>
                          <Button
                            type="button"
                            variant="destructive"
                            size="xs"
                            disabled={busyId !== null}
                            onClick={() => void remove(action)}
                          >
                            {t("chat.terminalAction.confirmDelete")}
                          </Button>
                        </>
                      ) : (
                        <>
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-sm"
                                  className="text-muted-foreground"
                                  onClick={() => onEdit(action)}
                                  aria-label={t("chat.terminalAction.edit")}
                                >
                                  <PencilIcon />
                                </Button>
                              }
                            />
                            <TooltipContent>
                              <p>{t("chat.terminalAction.edit")}</p>
                            </TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-sm"
                                  className="text-muted-foreground hover:text-destructive"
                                  onClick={() => setConfirmId(action.id)}
                                  aria-label={t("chat.terminalAction.delete")}
                                >
                                  <Trash2Icon />
                                </Button>
                              }
                            />
                            <TooltipContent>
                              <p>{t("chat.terminalAction.delete")}</p>
                            </TooltipContent>
                          </Tooltip>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busyId !== null}
            onClick={onAdd}
          >
            <PlusIcon className="size-3.5" />
            {t("chat.terminalAction.add")}
          </Button>
          <Button
            type="button"
            disabled={busyId !== null}
            onClick={() => onOpenChange(false)}
          >
            {t("chat.terminalAction.done")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
