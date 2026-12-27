import { describe, expect, test } from "bun:test";
import {
  MAIN_THREAD_FEATURES,
  PANEL_THREAD_FEATURES,
  resolveThreadFeatures,
} from "./thread-features";

describe("thread features", () => {
  test("main preset keeps all page-level chrome", () => {
    expect(MAIN_THREAD_FEATURES.welcome).toBe(true);
    expect(MAIN_THREAD_FEATURES.disclaimer).toBe(true);
    expect(MAIN_THREAD_FEATURES.find).toBe(true);
    expect(MAIN_THREAD_FEATURES.previewRail).toBe(true);
    expect(MAIN_THREAD_FEATURES.selectionToolbar).toBe(true);
  });

  test("panel preset only drops welcome/disclaimer/find", () => {
    expect(PANEL_THREAD_FEATURES.welcome).toBe(false);
    expect(PANEL_THREAD_FEATURES.disclaimer).toBe(false);
    expect(PANEL_THREAD_FEATURES.find).toBe(false);
    // 其余保持主对话同款（与旧 hideWelcome 行为一致）
    expect(PANEL_THREAD_FEATURES.previewRail).toBe(true);
    expect(PANEL_THREAD_FEATURES.selectionToolbar).toBe(true);
    expect(PANEL_THREAD_FEATURES.scrollToBottom).toBe(true);
    expect(PANEL_THREAD_FEATURES.workingIndicator).toBe(true);
  });

  test("overrides merge over the preset", () => {
    const resolved = resolveThreadFeatures("panel", { find: true });
    expect(resolved.find).toBe(true);
    expect(resolved.welcome).toBe(false);
    expect(resolved.disclaimer).toBe(false);
  });

  test("default preset is main", () => {
    expect(resolveThreadFeatures()).toBe(MAIN_THREAD_FEATURES);
  });
});
