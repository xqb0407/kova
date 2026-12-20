/**
 * 团队协议 handler 单测：面板动作必须能通过 session-control 的同项目归属校验。
 * 真机 bug：handler 曾用缺 projectId 的假 run 调 teamMessage，assertTarget 把
 * 同项目成员判成域外，面板发消息必失败。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initStorage } from "../../src/storage/storage";
import { projectSave, sessionInsert } from "../../src/storage/hostdb";
import { initProjects, resetProjectsForTest } from "../../src/agent/projects";
import {
  installSessionControlBridge,
  type SessionControlBridge,
} from "../../src/sessions/session-control-bridge";
import { resetSessionControlForTest } from "../../src/sessions/session-control";
import { running } from "../../src/sessions/registry";
import { addMember, createTeam, resetTeamsForTest } from "../../src/teams/store";
import { handlers } from "../../src/protocol/handlers/teams";

let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "kova-teams-handler-"));
  process.env.PI_TEAMS_DIR = join(dir, "teams");
  initStorage(join(dir, "state.db"), join(dir, "sessions"));
  await projectSave({
    id: "p1",
    displayName: "P1",
    folders: [{ path: join(dir, "ws"), isPrimary: true }],
  });
  await projectSave({
    id: "p2",
    displayName: "P2",
    folders: [{ path: join(dir, "ws2"), isPrimary: true }],
  });
  resetProjectsForTest();
  await initProjects();
  await sessionInsert("lead-1", join(dir, "ws"), { projectId: "p1" });
  await sessionInsert("member-1", join(dir, "wt"), { projectId: "p1" });
  await sessionInsert("other", join(dir, "ws2"), { projectId: "p2" });
  const team = createTeam({
    goal: "g",
    leadSessionId: "lead-1",
    projectId: "p1",
    repoRoot: join(dir, "ws"),
  });
  await addMember(team.teamId, {
    name: "api",
    sessionId: "member-1",
    threadId: "t-member",
    status: "running",
    worktreeId: "wt-1",
    worktreePath: join(dir, "wt"),
    startedAt: new Date().toISOString(),
  });
  const bridge: SessionControlBridge = {
    async createControlledSession() {
      return { sessionId: "member-1", threadId: "t-member" };
    },
    // isTeamEligible 的宿主能力位：桌面桥必须实现；本用例只测消息归属
    async createTeammateSession() {
      throw new Error("unused in handler test");
    },
    async resolveExistingSession(sessionId) {
      return { sessionId, threadId: "t-member" };
    },
    async dispatch(_requestId, _msg, onOutcome) {
      onOutcome?.({ ok: true });
    },
    abort() {},
  };
  installSessionControlBridge(bridge);
});

afterEach(() => {
  delete process.env.PI_TEAMS_DIR;
  installSessionControlBridge(undefined);
  resetSessionControlForTest();
  resetTeamsForTest();
  resetProjectsForTest();
  running.clear();
  rmSync(dir, { recursive: true, force: true });
});

async function captureStdout(fn: () => Promise<void>): Promise<Record<string, unknown>[]> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (
    chunk: unknown,
  ) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await fn();
  } finally {
    (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write =
      original as unknown as (chunk: unknown) => boolean;
  }
  return chunks
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((frame): frame is Record<string, unknown> => frame !== null);
}

describe("teams protocol handlers", () => {
  test("team_message from the panel reaches a same-project teammate", async () => {
    const frames = await captureStdout(async () => {
      await handlers.team_message("req-msg", {
        sessionId: "lead-1",
        member: "api",
        text: "hello",
      });
    });
    const result = frames.find((frame) => frame.type === "team_message_result");
    expect(result).toMatchObject({ member: "api" });
  });

  test("team_snapshot refuses a teamId owned by another session", async () => {
    const { listTeamsForSession } = await import("../../src/teams/store");
    const teamId = listTeamsForSession("lead-1")[0]!.teamId;
    const snapshot = await captureStdout(async () => {
      await handlers.team_snapshot("req-snap", {
        sessionId: "other",
        teamId,
      });
    });
    expect(snapshot.find((frame) => frame.type === "team_snapshot")?.team).toBeNull();
  });
});
