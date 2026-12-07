/**
 * 桌面桥 · 编辑器/应用（打开方式）。
 * 主进程只返回已安装的 id/name/kind；可执行路径与启动命令不离开主进程。
 */
import { invoke } from "./core";

export type EditorKind = "editor" | "terminal";

export interface EditorApp {
  id: string;
  name: string;
  kind: EditorKind;
  /** 主进程运行时提取的 32px PNG data URL；缺失时渲染层用通用图标 */
  iconDataUrl?: string;
}

/** 已安装编辑器列表（每次调用都会重新探测安装状态） */
export async function listEditors(): Promise<EditorApp[]> {
  const result = await invoke<{ editors?: EditorApp[] }>("editors_list");
  return Array.isArray(result?.editors) ? result.editors : [];
}

