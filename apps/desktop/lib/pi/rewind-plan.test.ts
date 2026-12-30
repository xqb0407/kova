import { describe, expect, test } from "bun:test";
import { buildRewindPlan, REWIND_REASON_TEXT } from "./rewind-plan";
import type { TurnEdit } from "./pi-edits";

const editOf = (over: Partial<TurnEdit>): TurnEdit => ({
  root: "/ws",
  rel: "a.ts",
  primary: true,
  status: "modified",
  additions: 1,
  deletions: 0,
  exact: true,
  undoable: true,
  ...over,
});

describe("文件撤销预检", () => {
  test("可撤销 / 不可撤销 / bash 忽略三类分流，任一不可撤销就整体拒绝", () => {
    const plan = buildRewindPlan([
      editOf({ rel: "safe.ts" }),
      editOf({ rel: "touched.ts", undoable: false, exact: false }),
      editOf({ rel: "gen.ts", source: "bash" }),
    ]);
    expect(plan.safeFiles.map((f) => f.rel)).toEqual(["safe.ts"]);
    expect(plan.unsafeFiles.map((f) => f.rel)).toEqual(["touched.ts"]);
    expect(plan.unsafeFiles[0]?.reason).toBe("external_modified");
    expect(plan.ignoredFiles.map((f) => f.rel)).toEqual(["gen.ts"]);
    expect(plan.ignoredFiles[0]?.reason).toBe("bash_ignored");
    expect(plan.canApply).toBe(false);
  });

  test("bash 忽略项不影响放行；全部可撤销时可提交", () => {
    const plan = buildRewindPlan([
      editOf({ rel: "a.ts" }),
      editOf({ rel: "gen.ts", source: "bash" }),
    ]);
    expect(plan.canApply).toBe(true);
    expect(plan.safeFiles).toHaveLength(1);
    expect(plan.ignoredFiles).toHaveLength(1);
  });

  test("卡片清单里有、所有权层没有记录的路径按缺少 checkpoint 拒绝", () => {
    const plan = buildRewindPlan([editOf({ rel: "a.ts" })], [{ rel: "lost.ts" }]);
    expect(plan.canApply).toBe(false);
    expect(plan.unsafeFiles.map((f) => [f.rel, f.reason])).toEqual([
      ["lost.ts", "checkpoint_missing"],
    ]);
  });

  test("项目附加根记录带 root；没有可撤销文件时不放行", () => {
    const plan = buildRewindPlan([
      editOf({ rel: "z.ts", root: "/ext", primary: false }),
    ]);
    expect(plan.safeFiles[0]?.root).toBe("/ext");
    expect(plan.canApply).toBe(true);
    expect(buildRewindPlan([]).canApply).toBe(false);
    expect(buildRewindPlan([editOf({ rel: "x.ts", undoable: false })]).canApply).toBe(false);
  });

  test("三条理由的文案（界面与测试共用）", () => {
    expect(REWIND_REASON_TEXT).toEqual({
      bash_ignored: "bash/shell 修改已忽略",
      checkpoint_missing: "缺少 checkpoint",
      external_modified: "当前文件已被外部修改",
    });
  });
});
