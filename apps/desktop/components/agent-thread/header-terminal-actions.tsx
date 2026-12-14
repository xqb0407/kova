"use client";

/**
 * Header 里的终端快捷 Action 入口：图标 + 第一条 Action 名称 + 下拉。
 * - 列表全局共享（主进程 SQLite），当前会话/工作区不参与过滤；
 * - 点击条目新建底部终端标签并写入命令（不打断已有终端）；
 * - 管理/添加走弹窗，文案与截图一致。
 */
import { useState, type FC } from "react";
import dynamic from "next/dynamic";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  PlusIcon,
  Settings2Icon,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { TerminalActionIcon } from "@/components/ui/terminal-action-icon";
import {
  refreshTerminalActions,
  useTerminalActions,
  type TerminalAction,
} from "@/lib/terminal/actions";
import { runTerminalAction } from "@/lib/terminal/run-action";
import { isDesktop } from "@/lib/desktop-env";
import { useIsAskMode } from "@/lib/pi/pi-session-mode";
import { useT } from "@/lib/i18n";

/** 弹窗较重（内含 158 个 workspace 图标 + 取色网格）：打开时才加载 */
const TerminalActionDialog = dynamic(
  () =>
    import("./terminal-action-dialog").then((m) => ({
      default: m.TerminalActionDialog,
    })),
  { ssr: false },
);
const TerminalActionManagerDialog = dynamic(
  () =>
    import("./terminal-action-manager-dialog").then((m) => ({
      default: m.TerminalActionManagerDialog,
    })),
  { ssr: false },
);

export const HeaderTerminalActions: FC = () => {
  const t = useT();
  const actions = useTerminalActions();
  const ask = useIsAskMode();
  const [managerOpen, setManagerOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<TerminalAction | null>(null);

  // 问答档不碰工程；非桌面端没有 PTY 后端
  if (!isDesktop() || ask) return null;

  const primary = actions[0] ?? null;
  const run = (action: TerminalAction) => {
    const ok = runTerminalAction(action);
    if (!ok) toast.error(t("chat.terminalAction.runFailed"));
  };

  const openAdd = () => {
    setEditing(null);
    setEditorOpen(true);
  };
  const openEdit = (action: TerminalAction) => {
    setManagerOpen(false);
    setEditing(action);
    setEditorOpen(true);
  };

  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) void refreshTerminalActions();
        }}
      >
        {/* 访达式组合按钮：左侧只显示当前命令图标（点击直接执行），
            右侧 chevron 打开列表/管理/添加；不占文字宽度。没有命令时
            左侧显示加号。 */}
        <div className="bg-muted/50 flex h-8 shrink-0 items-center rounded-full">
          <button
            type="button"
            data-slot="terminal-command-run"
            aria-label={
              primary
                ? `${t("chat.terminalAction.actionsLabel")}: ${primary.name}`
                : t("chat.terminalAction.actionsLabel")
            }
            title={primary?.name ?? t("chat.terminalAction.actionsLabel")}
            onClick={() => {
              if (primary) run(primary);
              else openAdd();
            }}
            className="hover:bg-muted flex h-8 items-center justify-center rounded-l-full px-2.5 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          >
            {primary ? (
              <TerminalActionIcon icon={primary.icon} className="size-4" />
            ) : (
              <PlusIcon className="size-4 shrink-0" />
            )}
          </button>
          <span aria-hidden className="bg-border/60 h-4 w-px shrink-0" />
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                data-slot="terminal-command-menu"
                aria-label={t("chat.terminalAction.actionsLabel")}
                title={t("chat.terminalAction.actionsLabel")}
                className="hover:bg-muted flex h-8 w-6 shrink-0 items-center justify-center rounded-r-full transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
              />
            }
          >
            <ChevronDownIcon className="size-3.5 opacity-60" />
          </DropdownMenuTrigger>
        </div>
        <DropdownMenuContent
          align="end"
          side="bottom"
          sideOffset={6}
          className="max-h-[min(70vh,20rem)] min-w-56 overflow-y-auto"
        >
          {actions.length === 0 ? (
            <div className="text-muted-foreground px-2 py-2 text-xs leading-5">
              {t("chat.terminalAction.empty")}
            </div>
          ) : (
            actions.map((action) => (
              <DropdownMenuItem
                key={action.id}
                onClick={() => run(action)}
                title={action.command}
              >
                <TerminalActionIcon icon={action.icon} className="size-4" />
                <span className="min-w-0 flex-1 truncate">{action.name}</span>
              </DropdownMenuItem>
            ))
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setManagerOpen(true)}>
            <Settings2Icon className="text-muted-foreground size-4 shrink-0" />
            <span className="flex-1">{t("chat.terminalAction.managerTitle")}</span>
            <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" />
          </DropdownMenuItem>
          <DropdownMenuItem onClick={openAdd}>
            <PlusIcon className="text-muted-foreground size-4 shrink-0" />
            <span>{t("chat.terminalAction.add")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {editorOpen ? (
        <TerminalActionDialog
          open={editorOpen}
          onOpenChange={setEditorOpen}
          action={editing}
        />
      ) : null}
      {managerOpen ? (
        <TerminalActionManagerDialog
          open={managerOpen}
          onOpenChange={setManagerOpen}
          onAdd={() => {
            setManagerOpen(false);
            openAdd();
          }}
          onEdit={openEdit}
        />
      ) : null}
    </>
  );
};
