"use client";

/**
 * Composer 能力描述符。
 *
 * 输入卡的差异不靠组件内部的 `useSideChatScope()` 隐式分支表达，而是由调用方
 * 选 preset / 覆盖 features。主对话是全集；划词辅助会话是同一套实现 + 不同
 * 能力集；后续其他智能体页面可以直接：
 *
 *   <Composer preset="side-chat" features={{ toolbar: { modelPicker: false } }} />
 *
 * 或整块替换输入区：`<Thread composer={<MyComposer />} />`。
 *
 * 注意：这里是 **UI 入口** 的能力位。附件/引用的运行时接纳由传进
 * `usePiRuntime/usePinnedPiRuntime` 的 attachment adapter 决定，关闭入口
 * 只代表用户看不到对应按钮，不代表粘贴/拖拽进来的数据会被拒绝。
 */

export type ComposerFeatures = {
  input: {
    /** 附件芯片与文件选择入口 */
    attachments: boolean;
    /** 引用预览（划词/消息引用） */
    quote: boolean;
    /** 划词注释芯片（仅注释也可发送） */
    annotations: boolean;
    /** `@` 提及（子智能体 + 资料库） */
    mentions: boolean;
    /** `/` 指令菜单 */
    slashCommands: boolean;
    /** 提示词优化（入口在 + 菜单里） */
    optimize: boolean;
    /** 资料库自动提示条 */
    libraryHints: boolean;
    /** 草稿失效引用守卫/琥珀条 */
    missingRefs: boolean;
  };
  toolbar: {
    /** 「+」菜单 */
    plusMenu: boolean;
    /** 权限档选择器（问不问） */
    modePicker: boolean;
    /** + 菜单 / 指令里的能力档（问答/计划/目标/团队） */
    capabilityModes: boolean;
    /** 能力模式胶囊（非能力档不渲染） */
    capabilityChip: boolean;
    /** design 档主题胶囊 */
    designTheme: boolean;
    /** 上下文占用读数 */
    contextReadout: boolean;
    /** 模型/思考选择器 */
    modelPicker: boolean;
    /** 语音输入 */
    dictation: boolean;
    /** Shift+Tab 循环切权限（嵌套 runtime 必须关，避免和主会话双监听串台） */
    modeCycleShortcut: boolean;
  };
  sections: {
    /** 审批卡 */
    approvals: boolean;
    /** ask_needs_work 切档提议 */
    askNeedsWork: boolean;
    /** 目标常驻条 */
    goalStrip: boolean;
    /** 进度/后台/目标胶囊行 */
    taskCapsules: boolean;
    /** 排队条 */
    queueBar: boolean;
    /** MCP 任务条 */
    mcpTaskStrip: boolean;
  };
  footer: {
    /** 输入卡下方的工作目录/分支灰带 */
    workspace: boolean;
  };
};

export type ComposerFeatureOverrides = {
  input?: Partial<ComposerFeatures["input"]>;
  toolbar?: Partial<ComposerFeatures["toolbar"]>;
  sections?: Partial<ComposerFeatures["sections"]>;
  footer?: Partial<ComposerFeatures["footer"]>;
};

export type ComposerPreset = "main" | "side-chat";

const MAIN_FEATURES: ComposerFeatures = {
  input: {
    attachments: true,
    quote: true,
    annotations: true,
    mentions: true,
    slashCommands: true,
    optimize: true,
    libraryHints: true,
    missingRefs: true,
  },
  toolbar: {
    plusMenu: true,
    modePicker: true,
    capabilityModes: true,
    capabilityChip: true,
    designTheme: true,
    contextReadout: true,
    modelPicker: true,
    dictation: true,
    modeCycleShortcut: true,
  },
  sections: {
    approvals: true,
    askNeedsWork: true,
    goalStrip: true,
    taskCapsules: true,
    queueBar: true,
    mcpTaskStrip: true,
  },
  footer: {
    workspace: true,
  },
};

/** 预设是导出的共享对象：冻结防止调用方原地改写全局默认能力位。 */
function freezeComposerFeatures(features: ComposerFeatures): ComposerFeatures {
  Object.freeze(features.input);
  Object.freeze(features.toolbar);
  Object.freeze(features.sections);
  Object.freeze(features.footer);
  return Object.freeze(features);
}

freezeComposerFeatures(MAIN_FEATURES);

/**
 * 划词辅助会话：工具行与主对话对齐（+ 菜单 / 权限 / 上下文 / 模型 / 语音 /
 * 优化全保留），只收掉副屏不承载的东西：
 * - 工作目录底栏（目录随创建继承，切目录请回主会话）；
 * - 能力档（sidecar 把副屏 mode 强制成 agent，plan/goal/team 入口点了也会被拒）；
 * - 设计主题（design 档不在副屏）；
 * - 进度胶囊（现有副屏行为：收敛成「输入 + 发送」）。
 */
const SIDE_CHAT_FEATURES: ComposerFeatures = {
  input: { ...MAIN_FEATURES.input },
  toolbar: {
    ...MAIN_FEATURES.toolbar,
    capabilityModes: false,
    capabilityChip: false,
    designTheme: false,
    modeCycleShortcut: false,
  },
  sections: { ...MAIN_FEATURES.sections, taskCapsules: false },
  footer: { workspace: false },
};

freezeComposerFeatures(SIDE_CHAT_FEATURES);

export const MAIN_COMPOSER_FEATURES = MAIN_FEATURES;

export const SIDE_CHAT_COMPOSER_FEATURES = SIDE_CHAT_FEATURES;

/** 逐组合并：覆盖项只改自己那一组，其余沿用 preset。 */
export function resolveComposerFeatures(
  preset: ComposerPreset = "main",
  overrides?: ComposerFeatureOverrides,
): ComposerFeatures {
  const base = preset === "side-chat" ? SIDE_CHAT_FEATURES : MAIN_FEATURES;
  if (!overrides) return base;
  return {
    input: { ...base.input, ...overrides.input },
    toolbar: { ...base.toolbar, ...overrides.toolbar },
    sections: { ...base.sections, ...overrides.sections },
    footer: { ...base.footer, ...overrides.footer },
  };
}
