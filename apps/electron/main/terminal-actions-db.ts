/**
 * 终端快捷命令的 SQLite 存储（主进程 state.db）。
 *
 * - 全局一份：name / icon / command，不绑定项目或会话；
 * - icon 是桌面端 Lucide 命令图标键（play / squareterminal / code…），
 *   未知值由渲染层回落闪电；
 * - sort_order 只用于列表稳定顺序（新建追加到末尾），暂不提供拖拽排序。
 */
import { randomUUID } from "node:crypto";
import type { Db } from "./db";

export type TerminalActionRecord = {
  id: string;
  name: string;
  icon: string;
  command: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

export type TerminalActionInput = {
  id?: string;
  name: string;
  icon?: string;
  command: string;
};

/** 默认图标：Lucide 命令图标里的 play（与桌面端快捷命令图标库同源） */
export const DEFAULT_TERMINAL_ACTION_ICON = "play";

const NAME_MAX = 80;
const COMMAND_MAX = 20_000;
const ICON_MAX = 128;

/** 命令图标键：字母开头，字母/数字/-/_（与 Lucide 图标 key 口径一致） */
const ICON_RE = /^[a-z][a-z0-9_-]{0,79}$/u;

export function initTerminalActionTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS terminal_actions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      icon TEXT NOT NULL DEFAULT '',
      command TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS terminal_actions_order
      ON terminal_actions(sort_order, created_at);
  `);
}

function normalizeName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw new Error("名称不能为空");
  if (name.length > NAME_MAX) throw new Error("名称过长");
  return name;
}

function normalizeCommand(raw: unknown): string {
  const command = typeof raw === "string" ? raw.replace(/\r\n?/g, "\n") : "";
  if (!command.trim()) throw new Error("命令不能为空");
  if (command.length > COMMAND_MAX) throw new Error("命令过长");
  return command;
}

function normalizeIcon(raw: unknown): string {
  const icon = typeof raw === "string" ? raw.trim() : "";
  if (!icon) return DEFAULT_TERMINAL_ACTION_ICON;
  if (icon.length > ICON_MAX || !ICON_RE.test(icon)) {
    return DEFAULT_TERMINAL_ACTION_ICON;
  }
  return icon;
}

function toRecord(row: Record<string, unknown>): TerminalActionRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    icon: String(row.icon || DEFAULT_TERMINAL_ACTION_ICON),
    command: String(row.command),
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function listTerminalActions(db: Db): TerminalActionRecord[] {
  const rows = db
    .prepare(
      `SELECT id, name, icon, command, sort_order, created_at, updated_at
       FROM terminal_actions
       ORDER BY sort_order ASC, created_at ASC, id ASC`,
    )
    .all() as Record<string, unknown>[];
  return rows.map(toRecord);
}

/**
 * 新建/更新（id 存在即更新，不存在的新 id 按新建处理会报错）。
 * 返回保存后的全量列表，调用方（IPC / 设置弹窗）据此刷新缓存。
 */
export function saveTerminalAction(
  db: Db,
  input: TerminalActionInput,
): TerminalActionRecord[] {
  const name = normalizeName(input.name);
  const command = normalizeCommand(input.command);
  const icon = normalizeIcon(input.icon);
  const now = new Date().toISOString();
  const id = input.id?.trim();

  if (id) {
    const existing = db
      .prepare("SELECT id FROM terminal_actions WHERE id = ?1")
      .get(id);
    if (!existing) throw new Error("快捷命令不存在");
    db.prepare(
      `UPDATE terminal_actions
       SET name = ?1, icon = ?2, command = ?3, updated_at = ?4
       WHERE id = ?5`,
    ).run(name, icon, command, now, id);
  } else {
    const next = db
      .prepare(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM terminal_actions",
      )
      .get() as { next_order?: number } | undefined;
    db.prepare(
      `INSERT INTO terminal_actions
        (id, name, icon, command, sort_order, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
    ).run(
      randomUUID(),
      name,
      icon,
      command,
      Number(next?.next_order ?? 0),
      now,
    );
  }

  return listTerminalActions(db);
}

export function deleteTerminalAction(
  db: Db,
  id: string,
): TerminalActionRecord[] {
  const target = id.trim();
  if (target) db.prepare("DELETE FROM terminal_actions WHERE id = ?1").run(target);
  return listTerminalActions(db);
}
