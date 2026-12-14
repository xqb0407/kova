"use client";

import type { FC } from "react";
import {
  closePanelShellPane,
  isShellCapacityFull,
  newTerminalTab,
  resizePanelShellSplit,
  restartPanelShellPane,
  restartShellTab,
  setPanelShellActivePane,
  splitPanelTerminal,
  useShellStore,
} from "@/lib/shell";
import type { PanelTab } from "@/lib/panels/panel-tabs";
import { firstTerminalPane, findTerminalPane } from "@/lib/terminal/layout";
import { ShellViewport } from "./shell-viewport";
import { TerminalPaneView } from "./terminal-pane-view";
import { TerminalPaneToolbar } from "@/components/agent-thread/terminal-pane-toolbar";

/**
 * 真终端面板（VSCode 终端 tab 形态）：一个标签可含多个窗格（左右/上下分屏）。
 * 窗格树与聚焦态挂在 PanelTab 上持久化；生命周期（拉起/回收/进程退出）
 * 在 lib/shell.ts，视图只负责布局与工具栏。
 */
export const ShellTab: FC<{ tab: PanelTab }> = ({ tab }) => {
  // 订阅会话池，容量变化时让分屏/新建按钮及时禁用
  useShellStore();
  const panes = tab.panes;
  const activePaneId = panes
    ? (findTerminalPane(panes, tab.activePaneId)?.id ?? firstTerminalPane(panes).id)
    : null;

  // 理论上 load 已迁移；兜底保持旧单会话视图，避免半坏档直接白屏
  if (!panes || !activePaneId) {
    return (
      <div className="relative flex h-full min-h-0 flex-col">
        <ShellViewport
          sessionId={tab.sessionId}
          onRestart={() => restartShellTab(tab)}
        />
      </div>
    );
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <TerminalPaneView
        panes={panes}
        activePaneId={activePaneId}
        onActivatePane={(paneId) => setPanelShellActivePane(tab.id, paneId)}
        onRestartPane={(paneId) => restartPanelShellPane(tab, paneId)}
        onResizeSplit={(splitId, ratio) =>
          resizePanelShellSplit(tab.id, splitId, ratio)
        }
        className="flex-1"
      />
      {/* 右上角浮层：不占终端高度；与底部坞同一套按钮 */}
      <div className="border-border/50 bg-background/80 pointer-events-none absolute top-1.5 right-2 z-10 flex items-center gap-0.5 rounded-md border p-0.5 backdrop-blur-sm">
        <div className="pointer-events-auto">
          <TerminalPaneToolbar
            canSplit={!isShellCapacityFull()}
            canNew={!isShellCapacityFull()}
            onSplitRight={() => {
              if (!splitPanelTerminal(tab.id, activePaneId, "row")) {
                /* 容量/目标失效由按钮 disabled 与视图兜底，不额外弹窗 */
              }
            }}
            onSplitDown={() => {
              if (!splitPanelTerminal(tab.id, activePaneId, "column")) {
                /* 同上 */
              }
            }}
            onNew={() => newTerminalTab()}
            onClose={() => closePanelShellPane(tab.id, activePaneId)}
          />
        </div>
      </div>
    </div>
  );
};
