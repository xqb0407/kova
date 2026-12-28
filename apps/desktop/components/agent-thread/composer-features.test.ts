import { describe, expect, test } from "bun:test";
import {
  MAIN_COMPOSER_FEATURES,
  SIDE_CHAT_COMPOSER_FEATURES,
  resolveComposerFeatures,
} from "./composer-features";

describe("composer features", () => {
  test("main preset keeps the full capability set", () => {
    expect(MAIN_COMPOSER_FEATURES.input.mentions).toBe(true);
    expect(MAIN_COMPOSER_FEATURES.input.slashCommands).toBe(true);
    expect(MAIN_COMPOSER_FEATURES.input.annotations).toBe(true);
    expect(MAIN_COMPOSER_FEATURES.toolbar.plusMenu).toBe(true);
    expect(MAIN_COMPOSER_FEATURES.toolbar.capabilityModes).toBe(true);
    expect(MAIN_COMPOSER_FEATURES.toolbar.dictation).toBe(true);
    expect(MAIN_COMPOSER_FEATURES.footer.workspace).toBe(true);
  });

  test("side-chat keeps the main toolbar but drops unsupported entries", () => {
    expect(SIDE_CHAT_COMPOSER_FEATURES.toolbar.plusMenu).toBe(true);
    expect(SIDE_CHAT_COMPOSER_FEATURES.toolbar.modePicker).toBe(true);
    expect(SIDE_CHAT_COMPOSER_FEATURES.toolbar.dictation).toBe(true);
    expect(SIDE_CHAT_COMPOSER_FEATURES.input.optimize).toBe(true);

    // 副屏不承载能力档/设计主题/工作目录；任务胶囊维持原副屏行为
    expect(SIDE_CHAT_COMPOSER_FEATURES.toolbar.capabilityModes).toBe(false);
    expect(SIDE_CHAT_COMPOSER_FEATURES.toolbar.capabilityChip).toBe(false);
    expect(SIDE_CHAT_COMPOSER_FEATURES.toolbar.designTheme).toBe(false);
    expect(SIDE_CHAT_COMPOSER_FEATURES.footer.workspace).toBe(false);
    expect(SIDE_CHAT_COMPOSER_FEATURES.sections.taskCapsules).toBe(false);
  });

  test("overrides merge per group without touching the rest", () => {
    const resolved = resolveComposerFeatures("side-chat", {
      toolbar: { modelPicker: false },
      footer: { workspace: true },
    });
    expect(resolved.toolbar.modelPicker).toBe(false);
    expect(resolved.footer.workspace).toBe(true);
    expect(resolved.toolbar.plusMenu).toBe(true);
    expect(resolved.input.mentions).toBe(true);
  });

  test("default preset is main", () => {
    expect(resolveComposerFeatures()).toBe(MAIN_COMPOSER_FEATURES);
  });
});
