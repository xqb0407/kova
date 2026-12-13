"use client";

/**
 * 添加/编辑终端快捷命令的弹窗。
 * 图标统一用 Lucide 命令图标集（与设置页「命令」同一画风），不再混用
 * 工作区的吉祥物 + Bootstrap 两套线稿。
 */
import { useEffect, useState, type FC } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { TerminalActionIconPicker } from "@/components/ui/terminal-action-icon";
import {
  DEFAULT_TERMINAL_ACTION_ICON,
  saveTerminalAction,
  type TerminalAction,
} from "@/lib/terminal/actions";
import { useT } from "@/lib/i18n";

export const TerminalActionDialog: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null = 新建；传快捷命令 = 编辑 */
  action: TerminalAction | null;
}> = ({ open, onOpenChange, action }) => {
  const t = useT();
  const [name, setName] = useState("");
  const [icon, setIcon] = useState(DEFAULT_TERMINAL_ACTION_ICON);
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 打开时回填；不随 action 的异步缓存刷新反复重置，避免编辑途中被覆盖
  useEffect(() => {
    if (!open) return;
    setName(action?.name ?? "");
    setIcon(action?.icon || DEFAULT_TERMINAL_ACTION_ICON);
    setCommand(action?.command ?? "");
    setError(null);
    setBusy(false);
  }, [open, action]);

  const canSave = name.trim().length > 0 && command.trim().length > 0 && !busy;

  const submit = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      await saveTerminalAction({
        ...(action?.id ? { id: action.id } : {}),
        name,
        icon,
        command,
      });
      onOpenChange(false);
    } catch (err) {
      setError(
        t("chat.terminalAction.saveFailed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {action
              ? t("chat.terminalAction.editTitle")
              : t("chat.terminalAction.addTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("chat.terminalAction.description")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4 py-1">
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">
              {t("chat.terminalAction.nameLabel")}
            </span>
            <Input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("chat.terminalAction.namePlaceholder")}
              disabled={busy}
              spellCheck={false}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">
              {t("chat.terminalAction.iconLabel")}
            </span>
            <div className="flex items-center gap-2">
              <TerminalActionIconPicker
                value={icon}
                onChange={setIcon}
                disabled={busy}
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">
              {t("chat.terminalAction.commandLabel")}
            </span>
            <Textarea
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              rows={8}
              placeholder={t("chat.terminalAction.commandPlaceholder")}
              disabled={busy}
              spellCheck={false}
              className="min-h-36 font-mono"
            />
            <span className="text-muted-foreground text-xs leading-5">
              {t("chat.terminalAction.commandHint")}
            </span>
          </div>

          {error ? (
            <p
              role="alert"
              className="text-destructive border-destructive/30 bg-destructive/5 rounded-lg border px-3 py-2 text-sm"
            >
              {error}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            {t("chat.terminalAction.cancel")}
          </Button>
          <Button type="button" disabled={!canSave} onClick={() => void submit()}>
            {busy
              ? t("chat.terminalAction.saving")
              : t("chat.terminalAction.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
