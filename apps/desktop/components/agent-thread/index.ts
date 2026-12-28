"use client";

/**
 * Agent 对话表面的公开入口。
 *
 * 其他页面/其他智能体复用时的推荐组合：
 *
 *   <AssistantRuntimeProvider runtime={pinnedRuntime}>
 *     <PinnedPiAuiBridge auiRef={auiRef} />
 *     <Thread preset="panel" composer={<Composer preset="side-chat" />} />
 *   </AssistantRuntimeProvider>
 *
 * - 主对话外观：`<Thread />`
 *   （默认 main preset：欢迎页/推荐/免责声明/查找/刻度条全开）
 * - 副屏外观：`<Thread preset="panel" />`
 *   （无欢迎页/免责声明/查找；输入区自动用 side-chat preset）
 * - 只改工具行：`<Composer features={{ toolbar: { modelPicker: false } }} />`
 * - 完全自定义输入区：`<Thread composer={<MyAgentComposer />} />`
 */

export { Thread, type ThreadProps } from "./thread";
export { Composer, EditComposer, type ComposerProps } from "./composer";
export {
  MAIN_THREAD_FEATURES,
  PANEL_THREAD_FEATURES,
  resolveThreadFeatures,
  type ThreadFeatures,
  type ThreadPreset,
} from "./thread-features";
export {
  MAIN_COMPOSER_FEATURES,
  SIDE_CHAT_COMPOSER_FEATURES,
  resolveComposerFeatures,
  type ComposerFeatureOverrides,
  type ComposerFeatures,
  type ComposerPreset,
} from "./composer-features";
