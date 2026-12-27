"use client";

/**
 * Thread 页面级特性描述符。
 *
 * 不是所有对话页都需要欢迎页、免责声明、会话内查找、刻度条这些「主对话页」
 * 装饰。Thread 用 preset + features 表达差异，消息流与 footer 仍是同一套：
 *
 *   <Thread preset="panel" />
 *   <Thread preset="main" features={{ find: false }} />
 *   <Thread composer={<MyComposer />} />
 */

export type ThreadFeatures = {
  /** 欢迎页 + 推荐区 + 空态墨底 + 新对话落座动画（关掉即等于 hideWelcome） */
  welcome: boolean;
  /** AI 生成内容免责声明 */
  disclaimer: boolean;
  /** 左侧会话刻度条 */
  previewRail: boolean;
  /** Cmd+F 会话内查找 */
  find: boolean;
  /** 划词工具条（引用/保存/复制） */
  selectionToolbar: boolean;
  /** 分享选择模式的全选/生成条 */
  shareBar: boolean;
  /** 全局搜索定位意图消费（深链补锚/高亮） */
  navigateIntent: boolean;
  /** 回底按钮 */
  scrollToBottom: boolean;
  /** 崩溃恢复/重试提示 */
  recovery: boolean;
  /** 轮间隙等待动画 */
  workingIndicator: boolean;
};

export type ThreadPreset = "main" | "panel";

const MAIN_FEATURES: ThreadFeatures = {
  welcome: true,
  disclaimer: true,
  previewRail: true,
  find: true,
  selectionToolbar: true,
  shareBar: true,
  navigateIntent: true,
  scrollToBottom: true,
  recovery: true,
  workingIndicator: true,
};

// 预设是导出的共享对象：冻结防止调用方原地改写全局默认特性。
Object.freeze(MAIN_FEATURES);

/**
 * 副屏（划词辅助会话）：无欢迎页、无免责声明、无 Cmd+F；其余保持主对话同款。
 * 与旧 `hideWelcome` 的差别只在这里，升级为显式特性位。
 */
const PANEL_FEATURES: ThreadFeatures = {
  ...MAIN_FEATURES,
  welcome: false,
  disclaimer: false,
  find: false,
};

Object.freeze(PANEL_FEATURES);

export const MAIN_THREAD_FEATURES = MAIN_FEATURES;

export const PANEL_THREAD_FEATURES = PANEL_FEATURES;

export function resolveThreadFeatures(
  preset: ThreadPreset = "main",
  overrides?: Partial<ThreadFeatures>,
): ThreadFeatures {
  const base = preset === "panel" ? PANEL_FEATURES : MAIN_FEATURES;
  return overrides ? { ...base, ...overrides } : base;
}
