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
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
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
            右侧 chevron 打开列表/管理/添加；不占文字宽度。没有命令时**不出
            组合按钮**——一枚加号配一条分隔线会被读成「新建 + 菜单」，和旁边
            的 ghost 图标按钮也不是一个形态；此时退化成单枚加号图标按钮，
            菜单入口不变。有命令时才出组合，与「打开方式」同构（ButtonGroup
            + outline 按钮）：底色、圆角、接缝都由同一套组件产出 */}
        {primary ? (
          <ButtonGroup orientation="horizontal" className="h-8 shrink-0">
            <Button
              type="button"
              data-slot="terminal-command-run"
              variant="outline"
              size="icon"
              aria-label={`${t("chat.terminalAction.actionsLabel")}: ${primary.name}`}
              title={primary.name}
              onClick={() => run(primary)}
              className="h-8 w-auto px-2.5"
            >
              <TerminalActionIcon icon={primary.icon} className="size-4" />
            </Button>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  data-slot="terminal-command-menu"
                  variant="outline"
                  size="icon"
                  aria-label={t("chat.terminalAction.actionsLabel")}
                  title={t("chat.terminalAction.actionsLabel")}
                  className="h-8 w-6 px-0"
                />
              }
            >
              <ChevronDownIcon className="text-muted-foreground size-3.5" />
            </DropdownMenuTrigger>
          </ButtonGroup>
        ) : (
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                data-slot="terminal-command-empty"
                aria-label={t("chat.terminalAction.add")}
                title={t("chat.terminalAction.add")}
                className="hover:bg-foreground/6! inline-flex size-8 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              />
            }
          >
            <PlusIcon className="size-4 shrink-0" />
          </DropdownMenuTrigger>
        )}
        <DropdownMenuContent
          align="end"
          side="bottom"
          sideOffset={6}
          className="max-h-[min(70vh,20rem)] min-w-56 overflow-y-auto"
        >
          {/* 空态不出占位行：没有命令时菜单里只剩「管理 / 添加」两项，
              一条说明文字反而把本来两步的入口撑成三段；有命令时列表在上、
              分隔线只在这时出现（空态顶部不该有一条悬空细线） */}
          {actions.map((action) => (
            <DropdownMenuItem
              key={action.id}
              onClick={() => run(action)}
              title={action.command}
            >
              <TerminalActionIcon icon={action.icon} className="size-4" />
              <span className="min-w-0 flex-1 truncate">{action.name}</span>
            </DropdownMenuItem>
          ))}
          {actions.length > 0 ? <DropdownMenuSeparator /> : null}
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
