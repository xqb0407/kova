import type { useAui } from "@assistant-ui/react";

/** 仅注释发送的车道：跑动中默认排队（followUp），Alt 并入当前轮（steer） */
export type AnnotationSendLane = "followUp" | "steer";

/**
 * 仅有划词注释、输入框为空时的发送：assistant-ui 的 `canSend` 只看文本/附件，
 * 注释不在 composer state 里，`aui.composer.send()` 会直接拒绝——走
 * `thread.append` 发一条空正文用户消息，注释块由 ThreadController 在
 * `buildPiSendInput` 里从 store 并入正文。
 *
 * 运行中的车道：外部 store 会把运行中的 append 默认路由进 steer 车道，
 * `runConfig.custom.streamingBehavior` 显式声明后由 usePiRuntime 的队列适配器
 * 识别（followUp = 排队，steer = 并入当前轮）——此前运行中只允许先打字才能
 * 排队，只挂注释不发。空闲时不需要声明车道（不传即可）。
 */
export function sendAnnotationsOnly(
  aui: ReturnType<typeof useAui>,
  lane?: AnnotationSendLane,
): void {
  aui.thread.append({
    role: "user",
    content: [],
    ...(lane ? { runConfig: { custom: { streamingBehavior: lane } } } : {}),
  });
}
