import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { openDb, type Db } from "../main/db";
import { initProjectTables, projectSave } from "../main/projects-db";
import {
  bindSession, createWorktree, failWorktreeSession, leaseWorktreeSession, listWorktrees,
  prepareWorktreeSession, removeWorktree, resetWorktreesForTest, restoreWorktree,
  setWorktreeSettings, sweepActiveBeyondLimit, sweepTrash, unbindSession, worktreeSessionFields,
  __setLiveSessionsForTest,
} from "../main/worktrees";

let root: string;
let repo: string;
let db: Db;
let previousRoot: string | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
async function rejectsWith(promise: Promise<unknown>, message: string): Promise<void> {
  let error: unknown;
  try { await promise; } catch (cause) { error = cause; }
  expect(error instanceof Error && error.message.includes(message)).toBe(true);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "worktree-sessions-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "file.txt"), "baseline\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline");
  previousRoot = process.env.KOVA_WORKTREES_DIR;
  process.env.KOVA_WORKTREES_DIR = join(root, "worktrees");
  resetWorktreesForTest();
  db = openDb(":memory:");
  db.exec("CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE sessions(id TEXT PRIMARY KEY,cwd TEXT,kind TEXT DEFAULT '',parent_session TEXT DEFAULT '',created_at TEXT,worktree_id TEXT);");
  initProjectTables(db);
  projectSave(db, { id: "project", folders: [{ path: repo, isPrimary: true }] });
});
afterEach(() => {
  db.close();
  resetWorktreesForTest();
  if (previousRoot === undefined) delete process.env.KOVA_WORKTREES_DIR;
  else process.env.KOVA_WORKTREES_DIR = previousRoot;
  rmSync(root, { recursive: true, force: true });
});

function insert(sessionId: string, cwd: string, worktreeId: string, projectId = "project") {
  db.prepare("INSERT INTO sessions(id,cwd,project_id,worktree_id,created_at) VALUES(?,?,?,?,?)")
    .run(sessionId, cwd, projectId, worktreeId, new Date().toISOString());
}

describe("worktree 任务生命周期", () => {
  test("创建预留保护新目录；重试复用目录和会话身份", async () => {
    const request = { requestId: "draft-1", repoRoot: repo, base: "main" };
    const first = await prepareWorktreeSession(db, request, "project");
    const retry = await prepareWorktreeSession(db, request, "project");
    expect(retry.sessionId).toBe(first.sessionId);
    expect(retry.worktree.id).toBe(first.worktree.id);
    expect(listWorktrees()).toHaveLength(1);
    expect(listWorktrees()[0]?.protected).toBe(true);
    expect(first.worktree.path).not.toBe(repo);
    insert(first.sessionId, first.worktree.path, first.worktree.id);
    await bindSession(first.worktree.id, first.sessionId);
    const resumed = await prepareWorktreeSession(db, request, "project");
    expect(resumed.existing).toBe(true);
    expect(listWorktrees()[0]?.creating).toBe(true);
    await bindSession(first.worktree.id, first.sessionId);
    expect(listWorktrees()[0]?.creating).toBe(false);
  });

  test("创建失败解除忙状态后，同请求仍能找回原目录", async () => {
    const request = { requestId: "retry-failed", repoRoot: repo, base: "main" };
    const first = await prepareWorktreeSession(db, request, "project");
    await failWorktreeSession(first.sessionId);
    expect(listWorktrees()[0]?.creating).toBe(false);
    expect((await prepareWorktreeSession(db, request, "project")).sessionId).toBe(first.sessionId);
  });

  test("上限已被受保护任务占满时，新创建目录不会被立即清走", async () => {
    setWorktreeSettings({ autoCleanup: true, autoCleanupLimit: 1 });
    const old = (await createWorktree({ repoRoot: repo, base: "main" })).record;
    await bindSession(old.id, "live");
    __setLiveSessionsForTest(["live"]);
    const fresh = await prepareWorktreeSession(db, { requestId: "new", repoRoot: repo, base: "main" }, "project");
    await sweepActiveBeyondLimit();
    expect(existsSync(fresh.worktree.path)).toBe(true);
    expect(listWorktrees().filter((wt) => wt.status === "active")).toHaveLength(2);
  });

  test("不允许重试更换基线或把 worktree 绑定到其他项目", async () => {
    const request = { requestId: "same", repoRoot: repo, base: "main" };
    await prepareWorktreeSession(db, request, "project");
    await rejectsWith(prepareWorktreeSession(db, { ...request, base: "HEAD" }, "project"), "重试请求");
    projectSave(db, { id: "other", folders: [{ path: join(root, "other") }] });
    await rejectsWith(prepareWorktreeSession(db, { requestId: "wrong", repoRoot: repo, base: "main" }, "other"), "不属于");
  });

  test("旧 cwd 会话补齐原项目身份，回收和恢复保持身份", async () => {
    const { record } = await createWorktree({ repoRoot: repo, base: "main" });
    insert("legacy", record.path, record.id);
    const fields = worktreeSessionFields(db, { id: "legacy", cwd: record.path });
    expect(fields.projectId).toBe("project");
    expect(fields.worktreeId).toBe(record.id);
    expect(fields.worktree?.status).toBe("active");
    expect(fields.worktree?.exists).toBe(true);
    await bindSession(record.id, "legacy");
    await removeWorktree(record.id);
    const trashed = worktreeSessionFields(db, { id: "legacy", cwd: record.path, worktree_id: record.id }).worktree;
    expect(trashed?.status).toBe("trashed");
    expect(trashed?.exists).toBe(true);
    await restoreWorktree(record.id);
    expect(worktreeSessionFields(db, { id: "legacy", cwd: record.path, worktree_id: record.id }).worktree?.status).toBe("active");
  });

  test("执行占用阻止删除，释放后可回收，回收后不能继续执行", async () => {
    const prepared = await prepareWorktreeSession(db, { requestId: "lease", repoRoot: repo, base: "main" }, "project");
    insert(prepared.sessionId, prepared.worktree.path, prepared.worktree.id);
    await bindSession(prepared.worktree.id, prepared.sessionId);
    leaseWorktreeSession(db, prepared.sessionId, "turn", true);
    await rejectsWith(removeWorktree(prepared.worktree.id), "worktree-busy");
    leaseWorktreeSession(db, prepared.sessionId, "turn", false);
    await removeWorktree(prepared.worktree.id);
    expect(() => leaseWorktreeSession(db, prepared.sessionId, "next", true)).toThrow("worktree-unavailable");
  });

  test("外部删除目录：会话按 missing 呈现且不能再执行", async () => {
    const { record } = await createWorktree({ repoRoot: repo, base: "main" });
    insert("external", record.path, record.id);
    await bindSession(record.id, "external");
    // 绕过 App 的删除入口，直接从磁盘移除（rm -rf / git worktree remove）
    rmSync(record.path, { recursive: true, force: true });
    const fields = worktreeSessionFields(db, { id: "external", cwd: record.path, worktree_id: record.id });
    // 与 App 内删除（trashed、可恢复）区分：外部删除没有 trash 目录
    expect(fields.worktree?.status).toBe("missing");
    expect(fields.worktree?.exists).toBe(false);
    expect(() => leaseWorktreeSession(db, "external", "next", true)).toThrow("worktree-unavailable");
    // 外部删除后又在设置里「删除」：落成 trashed 但没有 trashPath，
    // exists=false 让前端不再显示必然失败的「恢复」按钮。
    await removeWorktree(record.id);
    const trashed = worktreeSessionFields(db, { id: "external", cwd: record.path, worktree_id: record.id }).worktree;
    expect(trashed?.status).toBe("trashed");
    expect(trashed?.exists).toBe(false);
  });

  test("解除绑定只摘除目标会话，worktree 记录保留", async () => {
    const { record } = await createWorktree({ repoRoot: repo, base: "main" });
    await bindSession(record.id, "a");
    await bindSession(record.id, "b");
    await unbindSession(record.id, "a");
    expect(listWorktrees()[0]?.sessionIds).toEqual(["b"]);
    expect(listWorktrees()[0]?.status).toBe("active");
  });

  test("未提交成果不会自动清理，回收站到期仍可恢复", async () => {
    const { record } = await createWorktree({ repoRoot: repo, base: "main" });
    writeFileSync(join(record.path, "file.txt"), "keep me\n");
    const other = (await createWorktree({ repoRoot: repo, base: "main" })).record;
    await bindSession(other.id, "live");
    __setLiveSessionsForTest(["live"]);
    setWorktreeSettings({ autoCleanup: true, autoCleanupLimit: 1 });
    expect(await sweepActiveBeyondLimit()).toBe(0);
    await removeWorktree(record.id);
    expect(await sweepTrash(0)).toBe(0);
    await restoreWorktree(record.id);
    expect(readFileSync(join(record.path, "file.txt"), "utf8")).toBe("keep me\n");
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("baseline\n");
  });

  test("detached HEAD 的独有提交不会随自动清理丢失", async () => {
    const { record } = await createWorktree({ repoRoot: repo, base: "main" });
    writeFileSync(join(record.path, "file.txt"), "committed work\n");
    git(record.path, "add", ".");
    git(record.path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "isolated");
    await removeWorktree(record.id);
    expect(await sweepTrash(0)).toBe(0);
    await restoreWorktree(record.id);
    expect(git(record.path, "show", "HEAD:file.txt")).toBe("committed work");
  });

  test("并发绑定不会覆盖其他会话", async () => {
    const { record } = await createWorktree({ repoRoot: repo, base: "main" });
    await Promise.all(Array.from({ length: 10 }, (_, i) => bindSession(record.id, `s-${i}`)));
    expect(listWorktrees()[0]?.sessionIds).toHaveLength(10);
  });
});
