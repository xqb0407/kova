/**
 * teams/store 单测：团队资产的原子写、任务/成员状态机、目录隔离。
 * PI_TEAMS_DIR 指向临时目录；initStorage 提供 sessionsDirRoot。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initStorage } from "../../src/storage/storage";
import {
  addMember,
  addTask,
  createTeam,
  findActiveTeamForSession,
  listTeamsForSession,
  patchMember,
  patchTask,
  readTeam,
  teamDirPath,
  updateTeam,
} from "../../src/teams/store";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kova-teams-store-"));
  process.env.PI_TEAMS_DIR = dir;
  initStorage(join(dir, "state.db"), join(dir, "sessions"));
});

afterEach(() => {
  delete process.env.PI_TEAMS_DIR;
  rmSync(dir, { recursive: true, force: true });
});

function baseTeamInput() {
  return {
    goal: "修复登录与文档",
    leadSessionId: "lead-1",
    projectId: "p1",
    repoRoot: "/tmp/repo",
  };
}

describe("teams store", () => {
  test("create + read round-trips team.json atomically", () => {
    const team = createTeam(baseTeamInput());
    expect(team.status).toBe("active");
    expect(existsSync(teamDirPath(team.teamId))).toBe(true);
    const parsed = JSON.parse(readFileSync(teamConfigPathOf(team.teamId), "utf8"));
    expect(parsed.version).toBe(1);
    expect(parsed.goal).toBe("修复登录与文档");
    const reread = readTeam(team.teamId);
    expect(reread?.teamId).toBe(team.teamId);
  });

  test("one active team per lead session; done allows a new one", async () => {
    const first = createTeam(baseTeamInput());
    expect(() => createTeam(baseTeamInput())).toThrow(/进行中的团队/);
    await updateTeam(first.teamId, (draft) => {
      draft.status = "completed";
    });
    const second = createTeam(baseTeamInput());
    expect(second.teamId).not.toBe(first.teamId);
    expect(findActiveTeamForSession("lead-1")?.teamId).toBe(second.teamId);
  });

  test("tasks allocate sequential ids and patch keeps subject non-empty", async () => {
    const team = createTeam(baseTeamInput());
    const a = await addTask(team.teamId, { subject: "A" });
    const b = await addTask(team.teamId, { subject: "B", description: "d", owner: "api" });
    expect([a.id, b.id]).toEqual(["1", "2"]);
    await patchTask(team.teamId, a.id, { status: "in_progress", owner: "api" });
    const reread = readTeam(team.teamId)!;
    expect(reread.tasks[0].status).toBe("in_progress");
    expect(reread.tasks[0].owner).toBe("api");
    expect(patchTask(team.teamId, a.id, { subject: "  " })).rejects.toThrow();
    expect(patchTask(team.teamId, "999", { status: "completed" })).rejects.toThrow(/not found/);

    const c = await addTask(team.teamId, {
      subject: "C",
      dependsOn: ["1", "1", " 2 "],
    });
    expect(c.dependsOn).toEqual(["1", "2"]);
    await patchTask(team.teamId, c.id, { dependsOn: ["2"] });
    expect(readTeam(team.teamId)!.tasks[2].dependsOn).toEqual(["2"]);
    await patchTask(team.teamId, c.id, { dependsOn: [] });
    expect(readTeam(team.teamId)!.tasks[2].dependsOn).toBeUndefined();
  });

  test("members: unique names, patch status/report, truncated report", async () => {
    const team = createTeam(baseTeamInput());
    const member = {
      name: "api",
      sessionId: "s1",
      status: "running" as const,
      worktreeId: "wt1",
      worktreePath: "/wt/api",
      startedAt: new Date().toISOString(),
    };
    await addMember(team.teamId, member);
    expect(addMember(team.teamId, member)).rejects.toThrow(/already exists/);
    await patchMember(team.teamId, "api", {
      status: "completed",
      completedAt: new Date().toISOString(),
      report: "x".repeat(9_000),
    });
    const reread = readTeam(team.teamId)!;
    expect(reread.members[0].status).toBe("completed");
    // 报告截断到 8K + 省略号
    expect(reread.members[0].report!.length).toBeLessThanOrEqual(8_100);
    expect(patchMember(team.teamId, "ghost", { status: "idle" })).rejects.toThrow(/not found/);
  });

  test("listTeamsForSession filters by lead session, newest first", () => {
    createTeam({ ...baseTeamInput(), leadSessionId: "lead-2" });
    const t2 = createTeam({ ...baseTeamInput(), leadSessionId: "lead-1", goal: "second goal" });
    const list = listTeamsForSession("lead-1");
    expect(list.map((t) => t.teamId)).toEqual([t2.teamId]);
    expect(listTeamsForSession("nobody")).toEqual([]);
  });
});

function teamConfigPathOf(teamId: string): string {
  return join(teamDirPath(teamId), "team.json");
}
