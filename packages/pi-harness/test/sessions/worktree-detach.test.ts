/**
 * 解除 Worktree 绑定：Worktree 不可用时，会话迁回原项目目录并清空 worktree_id。
 *
 * 本地 hostdb 不提供受管 Worktree 对象（session_get 只回 id），正好覆盖
 * 「记录已丢失、只剩 sessions.worktree_id」这条最棘手的恢复路径：目标目录
 * 从项目主目录推导。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProjects } from "../../src/agent/projects";
import { dispatch } from "../../src/protocol/protocol";
import { getLocalDb } from "../../src/storage/hostdb/local";
import { initStorage } from "../../src/storage/storage";

const root = mkdtempSync(join(tmpdir(), "pi-agent-worktree-detach-"));
const repo = join(root, "repo");
const sessionId = "detach-src";

beforeAll(async () => {
  mkdirSync(repo, { recursive: true });
  initStorage(join(root, "state.db"), join(root, "sessions"));
  const db = getLocalDb()!;
  db.exec(
    `INSERT INTO projects(id,display_name,name_is_custom,created_at,updated_at,archived,show_when_empty,hidden_from_sidebar)
     VALUES('p','P',0,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',0,0,0)`,
  );
  db.exec(
    `INSERT INTO project_folders(project_id,path,sort_order,is_primary)
     VALUES('p',${JSON.stringify(repo)},0,1)`,
  );
  await initProjects();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

test("Worktree 记录丢失：解除绑定迁回项目主目录并清空 worktree_id", async () => {
  const db = getLocalDb()!;
  db.exec(
    `INSERT INTO sessions(id,title,first_message,cwd,created_at,updated_at,message_count,kind,parent_session,project_id,worktree_id)
     VALUES(${JSON.stringify(sessionId)},'S','',${JSON.stringify(join(root, "wt-missing"))},
            '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',1,'','','p','wt-missing')`,
  );

  let out = "";
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    out += String(chunk);
    return true;
  };
  try {
    await dispatch("detach-req", {
      type: "detach_worktree_session",
      sessionId,
    });
  } finally {
    (process.stdout as unknown as { write: typeof orig }).write = orig;
  }

  const row = db
    .query("SELECT cwd, worktree_id, project_id FROM sessions WHERE id = ?")
    .get(sessionId) as { cwd: string; worktree_id: string | null; project_id: string | null };
  expect(row.cwd).toBe(repo);
  expect(row.worktree_id).toBeNull();
  expect(row.project_id).toBe("p");

  const frames = out
    .trim()
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as { type?: string; id?: string; cwd?: string });
  const response = frames.find((frame) => frame.type === "worktree_detached");
  expect(response?.id).toBe("detach-req");
  expect(response?.cwd).toBe(repo);
});
