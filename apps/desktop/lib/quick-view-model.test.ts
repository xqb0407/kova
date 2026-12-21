/**
 * 快速查看展示模型的单测：交付物分组（todo 行映射已迁 task-capsule-model.test，
 * taskDelegations 随浮层子智能体分区一起删除——归属改由会话索引记账）。
 */
import { describe, expect, test } from "bun:test";
import { groupArtifacts } from "./quick-view-model";

describe("groupArtifacts", () => {
  const artifact = (path: string, openMode?: "browser" | "file" | "system") => ({
    toolCallId: `t-${path}`,
    path,
    base: path,
    size: 1,
    ...(openMode ? { openMode } : {}),
  });

  test("browser 产物归 preview，其余归 workspace", () => {
    const groups = groupArtifacts(
      [artifact("index.html", "browser"), artifact("main.ts"), artifact("a.pdf", "system")],
      { canPreview: true },
    );
    expect(groups.preview.map((a) => a.path)).toEqual(["index.html"]);
    expect(groups.workspace.map((a) => a.path)).toEqual(["main.ts", "a.pdf"]);
  });

  test("canPreview=false（网页端）全部归 workspace", () => {
    const groups = groupArtifacts([artifact("index.html", "browser")], {
      canPreview: false,
    });
    expect(groups.preview).toEqual([]);
    expect(groups.workspace).toHaveLength(1);
  });

  test("openMode 缺省按扩展名推导（html → browser）", () => {
    const groups = groupArtifacts([artifact("page.html")], { canPreview: true });
    expect(groups.preview.map((a) => a.path)).toEqual(["page.html"]);
  });
});
