/**
 * 快捷命令图标集完整性：统一 Lucide 一套，key 唯一，默认 key 必须存在。
 * 只校验数据映射，不渲染 React 组件。
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TERMINAL_ACTION_ICON,
  TERMINAL_ACTION_ICON_BY_KEY,
  TERMINAL_ACTION_ICONS,
} from "@/components/ui/terminal-action-icon";

describe("terminal action icon set", () => {
  test("key 唯一且有默认图标", () => {
    const keys = TERMINAL_ACTION_ICONS.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain(DEFAULT_TERMINAL_ACTION_ICON);
    expect(TERMINAL_ACTION_ICONS.length).toBeGreaterThanOrEqual(12);
  });

  test("映射与清单一致，未知 key 可由调用方回落", () => {
    for (const choice of TERMINAL_ACTION_ICONS) {
      expect(TERMINAL_ACTION_ICON_BY_KEY[choice.key]).toBe(choice);
    }
    expect(TERMINAL_ACTION_ICON_BY_KEY["__missing__"]).toBeUndefined();
  });
});
