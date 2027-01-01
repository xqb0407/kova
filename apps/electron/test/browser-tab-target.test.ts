import { describe, expect, test } from "bun:test";
import {
  browserTabUnknownMessage,
  resolveBrowserTabTarget,
  withBrowserTabFallbackNote,
  type BrowserTabTargetRow,
} from "../main/browser-tab-target";

const row = (tabId: string, mounted = true, active = false): BrowserTabTargetRow => ({
  tabId,
  active,
  mounted,
});

describe("resolveBrowserTabTarget", () => {
  test("不传 tabId：按原逻辑定靶", () => {
    expect(resolveBrowserTabTarget("", [row("tab-a", true, true)])).toEqual({ kind: "ok" });
  });

  test("已知 tabId：照常驱动（挂不挂载都先交给等待循环）", () => {
    expect(resolveBrowserTabTarget("tab-a", [row("tab-a", true), row("tab-b")])).toEqual({
      kind: "ok",
    });
    expect(resolveBrowserTabTarget("tab-b", [row("tab-a", true), row("tab-b", false)])).toEqual({
      kind: "ok",
    });
  });

  test("未知 tabId + 只有一个标签：直接回落到它", () => {
    expect(resolveBrowserTabTarget("mcp:2", [row("tab-only", true, true)])).toEqual({
      kind: "fallback",
      tabId: "tab-only",
    });
    // 未挂载（正在 attach）也算：会话里就这一个
    expect(resolveBrowserTabTarget("mcp:2", [row("tab-only", false)])).toEqual({
      kind: "fallback",
      tabId: "tab-only",
    });
  });

  test("多标签时不回退，即使只有一个已挂载（宁可失败也不打错页）", () => {
    expect(
      resolveBrowserTabTarget("mcp:3", [row("tab-a", true, true), row("tab-b", false)]),
    ).toEqual({ kind: "unknown", validIds: ["tab-a", "tab-b"] });
  });

  test("未知 tabId + 多个标签：立刻判负并回传有效 id（已挂载优先）", () => {
    const result = resolveBrowserTabTarget("mcp:3", [
      row("tab-b", false),
      row("tab-a", true, true),
    ]);
    expect(result).toEqual({ kind: "unknown", validIds: ["tab-a", "tab-b"] });
  });

  test("未知 tabId + 空清单：同样立刻判负（没有可等的东西）", () => {
    expect(resolveBrowserTabTarget("t2:13684", [])).toEqual({ kind: "unknown", validIds: [] });
  });

  test("索引还没同步（null）：不下判断，交给等待循环", () => {
    expect(resolveBrowserTabTarget("tab-a", null)).toEqual({ kind: "undetermined" });
  });

  test("有效 id 列表有条数上限", () => {
    const many = Array.from({ length: 15 }, (_, i) => row(`tab-${i}`, true));
    const result = resolveBrowserTabTarget("nope", many);
    expect(result.kind).toBe("unknown");
    if (result.kind !== "unknown") return;
    expect(result.validIds).toHaveLength(10);
  });
});

describe("browserTabUnknownMessage", () => {
  test("带上有效 id 与省略 tabId 的出路", () => {
    const text = browserTabUnknownMessage("mcp:2", ["tab-a", "tab-b"]);
    expect(text).toContain('"mcp:2" is not in this conversation');
    expect(text).toContain("tab-a, tab-b");
    expect(text).toContain("Omit tabId");
  });

  test("没有任何标签时指向 browser_navigate", () => {
    const text = browserTabUnknownMessage("mcp:2", []);
    expect(text).toContain("browser_navigate");
    expect(text).not.toContain("Valid tab ids");
  });
});

describe("withBrowserTabFallbackNote", () => {
  test("文本回程前置说明", () => {
    expect(withBrowserTabFallbackNote({ output: "snapshot body" }, "note: used x")).toEqual({
      output: "note: used x\nsnapshot body",
    });
  });

  test("图片信封（无 output 字段）原样返回", () => {
    const shot = { base64: "abc", mimeType: "image/jpeg" };
    expect(withBrowserTabFallbackNote(shot, "note: used x")).toBe(shot);
  });

  test("空说明不改变结果", () => {
    const result = { output: "body" };
    expect(withBrowserTabFallbackNote(result, "")).toBe(result);
  });
});
