/**
 * 终端快捷 Action 的 IPC 面（渲染层 Header / 管理弹窗用）。
 *
 * 数据落在主进程 state.db（见 terminal-actions-db）；保存/删除后把全量
 * 列表回给调用方，同时广播给其它窗口，保证多窗口看到同一份 Action。
 */
import { emitToWindows, type CmdCtx } from "./ipc";
import { getDb } from "./store";
import {
  deleteTerminalAction,
  listTerminalActions,
  saveTerminalAction,
} from "./terminal-actions-db";

type Register = (
  name: string,
  fn: (args: Record<string, any>, ctx: CmdCtx) => unknown,
) => void;

export function setupTerminalActionCommands(register: Register): void {
  register("terminal_actions_list", () => ({
    actions: listTerminalActions(getDb()),
  }));

  register("terminal_actions_save", (a) => {
    const actions = saveTerminalAction(getDb(), {
      id: typeof a?.id === "string" ? a.id : undefined,
      name: String(a?.name ?? ""),
      icon: typeof a?.icon === "string" ? a.icon : undefined,
      command: String(a?.command ?? ""),
    });
    emitToWindows("terminal-actions-changed", { actions });
    return { actions };
  });

  register("terminal_actions_delete", (a) => {
    const actions = deleteTerminalAction(getDb(), String(a?.id ?? ""));
    emitToWindows("terminal-actions-changed", { actions });
    return { actions };
  });
}
