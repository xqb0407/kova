/** 团队工具卡投影单测：结果线形解析、成员合并、动作摘要。 */
import { describe, expect, test } from "bun:test";
import {
  mergeLiveMembers,
  parseTeamResult,
  teamCardMembers,
  teamCardSummary,
  teamResultText,
} from "./team-card-model";

describe("team-card-model", () => {
  test("parses JSON result, plain-text error, and content-array line shape", () => {
    expect(parseTeamResult('{"teamId":"t1","members":[]}').data).toEqual({
      teamId: "t1",
      members: [],
    });
    expect(parseTeamResult("worktree-create-failed: 请选择受信项目的 Git 仓库").error).toContain(
      "受信项目",
    );
    expect(
      parseTeamResult({
        content: [{ type: "text", text: '{"status":"merged","targetBranch":"main"}' }],
      }).data,
    ).toEqual({ status: "merged", targetBranch: "main" });
    expect(teamResultText({ error: "boom" })).toBe("boom");
  });

  test("members: parses names/status and ignores malformed entries", () => {
    const members = teamCardMembers({
      members: [
        { name: "alpha", status: "running", sessionId: "s-alpha", branch: "kova/team/a" },
        { name: "", status: "running" },
        { status: "completed" },
        { name: "beta", status: undefined },
      ],
    });
    expect(members).toEqual([
      { name: "alpha", status: "running", sessionId: "s-alpha", branch: "kova/team/a" },
      { name: "beta", status: "running" },
    ]);
  });

  test("mergeLiveMembers overlays live status by name; falls back to live when tool has none", () => {
    const tool = [
      { name: "alpha", status: "running", sessionId: "s-alpha", branch: "kova/team/a" },
      { name: "beta", status: "running" },
    ];
    const live = [
      { name: "alpha", status: "completed" },
      { name: "beta", status: "failed", branch: "kova/team/b" },
    ];
    expect(mergeLiveMembers(tool, live)).toEqual([
      { name: "alpha", status: "completed", sessionId: "s-alpha", branch: "kova/team/a" },
      { name: "beta", status: "failed", branch: "kova/team/b" },
    ]);
    expect(mergeLiveMembers([], live)).toEqual(live);
    expect(mergeLiveMembers(tool, undefined)).toEqual(tool);
  });

  test("summaries per action", () => {
    const members = [
      { name: "alpha", status: "completed", sessionId: "s-alpha", branch: "kova/team/a" },
      { name: "beta", status: "completed", sessionId: "s-beta", branch: "kova/team/b" },
    ];
    expect(
      teamCardSummary("delegate", { teamId: "t1" }, members, 2),
    ).toBe("独立 Worktree 已创建");
    expect(
      teamCardSummary("wait", { status: "completed" }, members, 2),
    ).toBe("全部完成");
    expect(
      teamCardSummary("wait", { status: "running" }, [{ name: "alpha", status: "running" }], 1),
    ).toBeUndefined();
    expect(
      teamCardSummary("accept", { accepted: [{ member: "alpha" }, { member: "beta" }] }, members, 2),
    ).toBe("已验收 2 个成员");
    expect(
      teamCardSummary(
        "merge",
        { status: "conflict", targetBranch: "main", conflicts: ["a.ts", "b.ts"] },
        members,
        2,
      ),
    ).toBe("合并 → main：冲突已中止 · 冲突 a.ts, b.ts");
    expect(teamCardSummary("done", { stopped: ["alpha"] }, members, 2)).toBe("团队已结束");
    expect(teamCardSummary("message", { member: "alpha" }, members, 2)).toBe("已发送给 alpha");
    expect(teamCardSummary("status", {}, members, 2)).toBeUndefined();
    expect(teamCardSummary("unknown", {}, members, 2)).toBeUndefined();
  });
});
