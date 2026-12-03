"use client";

/**
 * 工作区落盘目录名的唯一来源：`项目/<目录名>`（划词笔记、工作区 KB 的父目录、
 * composer 的 preferPrefix 都用它）。独立成叶子模块——knowledge-bases 与
 * library-save-note 互相需要，避免循环导入。
 *
 * 目录名净化规则与 sidecar kb_write 共用 knowledge-core，避免两边对同一个
 * 工作区算出不同的 KB 目录。
 */
import { WORKSPACE_KB_ROOT, workspaceFolderName } from "knowledge-core";

/** 来源项目 → 笔记子目录；无 cwd / 取不到目录名时落收件箱 */
export function projectFolderFor(cwd: string | null | undefined): string {
  const safe = workspaceFolderName(cwd);
  return safe ? `${WORKSPACE_KB_ROOT}/${safe}` : "收件箱";
}
