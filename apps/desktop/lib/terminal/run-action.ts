"use client";

/**
 * 执行一条终端 Action：走底部终端坞，新建标签后把命令写进交互 shell。
 * 不绑定工作区：终端 cwd 沿用 lib/shell 的现有逻辑（有工作区用工作区，
 * 没有则用 shell 默认目录）。
 */
import { newDockTerminal } from "@/lib/terminal/dock";
import type { TerminalAction } from "./actions";

export function runTerminalAction(action: Pick<TerminalAction, "command">): boolean {
  return newDockTerminal({ initialCommand: action.command }) !== null;
}
