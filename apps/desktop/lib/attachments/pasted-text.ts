"use client";

import { invoke } from "@/desktop-bridge/core";
import { isDesktop } from "@/lib/desktop-env";

/**
 * 超长粘贴文本转附件（对齐 Codex 的行为）：粘贴进来的纯文本超过阈值时不再
 * 塞进输入框，而是落盘到数据目录的附件区（attachment_stage），再以文档附件
 * 芯片的形式挂在 composer 上——输入框里只留芯片，发送后用户气泡上同样是
 * 芯片，点芯片在右侧文件面板看全文。
 *
 * 为什么落盘而不是内联：几万字的正文会撑爆输入框（打字/滚动/每次回写 store
 * 都全量重渲染）与用户气泡；走文档附件通道后正文只留在磁盘，模型侧拿到的是
 * 附件说明行 + 路径，与用户自己拖进来的文档完全同一条链路。
 */

/** 触发阈值（字符数）：Codex 同款量级，普通粘贴（代码片段/短段说明）不被打扰 */
export const PASTED_TEXT_ATTACHMENT_THRESHOLD = 4000;

/** 是否该把这段粘贴文本转成附件（只按长度判；调用方已排除剪贴板文件条目） */
export function isOversizedPastedText(text: string): boolean {
  return text.length > PASTED_TEXT_ATTACHMENT_THRESHOLD;
}

/**
 * 附件名：首行摘要 + 时分秒。名字只用于芯片展示与提示词里的「用户附件」
 * 说明行——落盘文件名由主进程按哈希/时间戳生成，不依赖它。
 */
export function pastedTextName(text: string, at = new Date()): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const summary = Array.from(
    firstLine
      .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, 20)
    .join("")
    .trim();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `${summary || "粘贴的文本"}-${stamp}.txt`;
}

/** Uint8Array → base64（分段 btoa，避免大文本展开调用栈；与 prompt-attachments 同口径） */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export type StagedPastedText = {
  /** 数据目录附件区里的绝对路径（发送时作为文档附件的 path 载荷交给 sidecar） */
  path: string;
  /** 展示名（芯片标题 / 提示词说明行里的文件名） */
  name: string;
  size: number;
};

/**
 * 把粘贴文本写成数据目录下的 .txt 附件，返回落盘路径。
 * 网页端（无本地 FS）或落盘失败返回 null——调用方此时应把原文插回输入框，
 * 不能默默吞掉用户内容。
 */
export async function stagePastedText(
  text: string,
  threadId?: string | null,
): Promise<StagedPastedText | null> {
  if (!isDesktop()) return null;
  const name = pastedTextName(text);
  const bytes = new TextEncoder().encode(text);
  try {
    const res = await invoke<{ path?: string }>("attachment_stage", {
      name,
      dataBase64: bytesToBase64(bytes),
      threadId: threadId ?? null,
    });
    if (!res?.path) return null;
    return { path: res.path, name, size: bytes.length };
  } catch {
    return null;
  }
}
