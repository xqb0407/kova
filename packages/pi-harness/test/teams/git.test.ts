/**
 * teams/git 单测：真 Git 仓库跑 commit/diff/merge；冲突必须 abort 干净。
 * 用 fake runner 不可信——合并语义值得真进程验证（同 smoke:worktrees 的取舍）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commitWorktreeChanges,
  createPullRequest,
  currentBranch,
  diffSummary,
  dirtyPaths,
  mergeBranches,
  preflightMerge,
  resolveRepoRoot,
  type TeamGitRunner,
} from "../../src/teams/git";

let dir: string;
let repo: string;

/**
 * 测试沙箱 PATH 与 existsSync 都不可靠（bun test seatbelt）：git 一律走绝对
 * 路径，测试 runner 自行 spawn，不复用 defaultTeamGitRunner（它按 PATH 找）。
 */
const GIT = process.env.KOVA_TEST_GIT?.trim() || "/usr/bin/git";

const testGit: TeamGitRunner = (cwd, args, opts = {}) => {
  const proc = Bun.spawnSync([GIT, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
    timeout: opts.timeoutMs ?? 30_000,
  });
  return Promise.resolve({
    code: proc.exitCode,
    stdout: proc.stdout.toString().trimEnd(),
    stderr: proc.stderr.toString().trimEnd(),
  });
};

async function run(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawnSync([GIT, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kova-teams-git-"));
  repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  run(repo, ["init", "-b", "main"]);
  run(repo, ["config", "user.email", "test@kova.local"]);
  run(repo, ["config", "user.name", "Kova Test"]);
  writeFileSync(join(repo, "README.md"), "# base\n");
  run(repo, ["add", "-A"]);
  run(repo, ["commit", "-m", "init"]);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("teams git", () => {
  test("resolveRepoRoot / dirtyPaths / currentBranch", async () => {
    expect(await resolveRepoRoot(repo, testGit)).toBe(await run(repo, ["rev-parse", "--show-toplevel"]));
    expect(await currentBranch(repo, testGit)).toBe("main");
    expect(await dirtyPaths(repo, testGit)).toEqual([]);
    writeFileSync(join(repo, "dirty.txt"), "x");
    expect(await dirtyPaths(repo, testGit)).toEqual(["?? dirty.txt"]);
  });

  test("commitWorktreeChanges commits or reports no changes", async () => {
    expect(await commitWorktreeChanges(repo, "empty", testGit)).toEqual({ hadChanges: false });
    writeFileSync(join(repo, "feat.txt"), "1\n");
    const result = await commitWorktreeChanges(repo, "feat: x", testGit);
    expect(result.hadChanges).toBe(true);
    expect(result.commit).toBeTruthy();
    expect(await dirtyPaths(repo, testGit)).toEqual([]);
  });

  test("diffSummary counts files/lines vs base", async () => {
    const base = await run(repo, ["rev-parse", "HEAD"]);
    const wt = join(dir, "wt");
    run(repo, ["worktree", "add", "-b", "kova/t/wt", wt, "HEAD"]);
    writeFileSync(join(wt, "a.txt"), "one\ntwo\n");
    await commitWorktreeChanges(wt, "team: a", testGit);
    const summary = await diffSummary(wt, base, testGit);
    expect(summary.files).toBe(1);
    expect(summary.added).toBe(2);
    expect(summary.removed).toBe(0);
  });

  test("mergeBranches merges clean branches sequentially", async () => {
    const branchA = join(dir, "wt-a");
    const branchB = join(dir, "wt-b");
    run(repo, ["worktree", "add", "-b", "kova/t/a", branchA, "HEAD"]);
    run(repo, ["worktree", "add", "-b", "kova/t/b", branchB, "HEAD"]);
    writeFileSync(join(branchA, "a.txt"), "a\n");
    await commitWorktreeChanges(branchA, "team: a", testGit);
    writeFileSync(join(branchB, "b.txt"), "b\n");
    await commitWorktreeChanges(branchB, "team: b", testGit);

    const result = await mergeBranches({
      targetCwd: repo,
      branches: [
        { member: "a", branch: "kova/t/a" },
        { member: "b", branch: "kova/t/b" },
      ],
      git: testGit,
    });
    expect(result.status).toBe("merged");
    expect(result.merged?.length).toBe(2);
    expect(result.targetBranch).toBe("main");
  });

  test("mergeBranches stops at conflict, aborts, reports files; dirty target rejected", async () => {
    const branchA = join(dir, "wt-a");
    const branchB = join(dir, "wt-b");
    run(repo, ["worktree", "add", "-b", "kova/c/a", branchA, "HEAD"]);
    run(repo, ["worktree", "add", "-b", "kova/c/b", branchB, "HEAD"]);
    writeFileSync(join(branchA, "shared.txt"), "from A\n");
    await commitWorktreeChanges(branchA, "team: a", testGit);
    writeFileSync(join(branchB, "shared.txt"), "from B\n");
    await commitWorktreeChanges(branchB, "team: b", testGit);

    const result = await mergeBranches({
      targetCwd: repo,
      branches: [
        { member: "a", branch: "kova/c/a" },
        { member: "b", branch: "kova/c/b" },
      ],
      git: testGit,
    });
    expect(result.status).toBe("conflict");
    expect(result.conflicts).toEqual(["shared.txt"]);
    // 已合并的前序成员保留
    expect(result.merged?.map((m) => m.member)).toEqual(["a"]);
    // MERGE_HEAD 必须被 abort 清掉
    const mergeHead = Bun.spawnSync([GIT, "rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: repo });
    expect(mergeHead.exitCode).not.toBe(0);

    // 脏工作区直接拒绝
    writeFileSync(join(repo, "dirty.txt"), "x");
    expect(preflightMerge(repo, testGit)).rejects.toThrow(/未提交改动/);
  });

  test("mergeBranches auto-resolves conflicts with strategy ours/theirs", async () => {
    const branchA = join(dir, "wt-ours-a");
    const branchB = join(dir, "wt-ours-b");
    run(repo, ["worktree", "add", "-b", "kova/o/a", branchA, "HEAD"]);
    run(repo, ["worktree", "add", "-b", "kova/o/b", branchB, "HEAD"]);
    writeFileSync(join(branchA, "shared.txt"), "from A\n");
    await commitWorktreeChanges(branchA, "team: a", testGit);
    writeFileSync(join(branchB, "shared.txt"), "from B\n");
    await commitWorktreeChanges(branchB, "team: b", testGit);

    const ours = await mergeBranches({
      targetCwd: repo,
      branches: [
        { member: "a", branch: "kova/o/a" },
        { member: "b", branch: "kova/o/b" },
      ],
      strategy: "ours",
      git: testGit,
    });
    expect(ours.status).toBe("merged");
    expect(ours.conflictStrategy).toBe("ours");
    expect(ours.merged?.map((m) => m.member)).toEqual(["a", "b"]);
    expect(await Bun.file(join(repo, "shared.txt")).text()).toBe("from A\n");
  });

  test("createPullRequest pushes the branch and parses gh PR output", async () => {
    const calls: string[][] = [];
    const fakeRunner = (kind: "git" | "gh"): TeamGitRunner => (_cwd, args) => {
      calls.push([kind, ...args]);
      if (kind === "gh" && args[0] === "pr" && args[1] === "create") {
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/acme/repo/pull/17\n",
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };
    const pr = await createPullRequest({
      cwd: repo,
      branch: "kova/team/api",
      base: "main",
      title: "team: api",
      body: "body",
      git: fakeRunner("git"),
      gh: fakeRunner("gh"),
    });
    expect(pr).toEqual({
      branch: "kova/team/api",
      base: "main",
      url: "https://github.com/acme/repo/pull/17",
      number: 17,
    });
    expect(calls[0]).toEqual(["git", "push", "-u", "origin", "kova/team/api"]);
    expect(calls[1]?.slice(0, 5)).toEqual(["gh", "pr", "create", "--base", "main"]);
  });
});
