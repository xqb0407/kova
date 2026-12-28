import type { useAui } from "@assistant-ui/react";

/**
 * 仅有划词注释、输入框为空时的发送：assistant-ui 的 `canSend` 只看文本/附件，
 * 注释不在 composer state 里，`aui.composer.send()` 会直接拒绝——走
 * `thread.append` 发一条空正文用户消息，注释块由 ThreadController 在
 * `buildPiSendInput` 里从 store 并入正文。
 */
export function sendAnnotationsOnly(aui: ReturnType<typeof useAui>): void {
  aui.thread.append({ role: "user", content: [] });
}
