/**
 * 仓库发现单测（真 git + 临时目录）。
 *
 * discoverRepos 是纯模块（不 import store/electron），bun test 可直跑。
 */
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  changedPathsForRepos,
  discoverRepos,
  repoStats,
} from "../main/git-repos";

setDefaultTimeout(20_000);

const leftovers: string[] = [];

const git = (cwd: string, ...args: string[]): void => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
};

const initRepo = (name: string, withCommit = true): string => {
  const dir = mkdtempSync(join(tmpdir(), `kova-repos-${name}-`));
  leftovers.push(dir);
  git(dir, "init", "-q", "-b", "main");
  if (withCommit) {
    writeFileSync(join(dir, "README.md"), "# test\n");
    git(dir, "add", "-A");
    git(
      dir,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "-m",
      "init",
    );
  }
  return realpathSync(dir);
};

const childRepo = (parent: string, name: string): string => {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# child\n");
  git(dir, "add", "-A");
  git(
    dir,
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "init",
  );
  return realpathSync(dir);
};

const parentDir = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `kova-repos-parent-${name}-`));
  leftovers.push(dir);
  return realpathSync(dir);
};

afterAll(() => {
  for (const dir of leftovers) rmSync(dir, { recursive: true, force: true });
});

describe("discoverRepos", () => {
  let repo = "";
  beforeEach(() => {
    repo = initRepo("single");
  });

  test("cwd 本身就是仓库：返回一个仓库与当前分支", async () => {
    const repos = await discoverRepos(repo);
    expect(repos).toHaveLength(1);
    expect(repos[0]!.root).toBe(repo);
    expect(repos[0]!.cwd).toBe(repo);
    expect(repos[0]!.name).toBe(repo.split("/").at(-1)!);
    expect(repos[0]!.branch).toBe("main");
    expect(repos[0]!.detached).toBe(false);
    expect(repos[0]!.unborn).toBe(false);
    expect(repos[0]!.statsLoaded).toBe(false);
    expect(repos[0]!.dirty).toBe(0);
  });

  test("多仓库容器：只回直接子目录里的仓库，按名称排序", async () => {
    const parent = parentDir("multi");
    const beta = childRepo(parent, "beta");
    const alpha = childRepo(parent, "alpha");
    // 普通目录不是仓库：跳过
    mkdirSync(join(parent, "notes"));

    const repos = await discoverRepos(parent);
    expect(repos.map((r) => r.name)).toEqual(["alpha", "beta"]);
    expect(repos.map((r) => r.root)).toEqual([alpha, beta]);
    expect(repos.every((r) => r.branch === "main")).toBe(true);
  });

  test("cwd 是仓库子目录（monorepo）：root 指仓库根，cwd 保留子目录", async () => {
    const sub = join(repo, "packages", "pkg");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "index.ts"), "export {};\n");
    const repos = await discoverRepos(sub);
    expect(repos).toHaveLength(1);
    expect(repos[0]!.root).toBe(repo);
    expect(repos[0]!.cwd).toBe(sub);
  });

  test("符号链接子目录不当作仓库（不越出受信根）", async () => {
    const parent = parentDir("symlink");
    const outside = initRepo("outside");
    try {
      symlinkSync(outside, join(parent, "linked"));
    } catch {
      return; // Windows 无权限创建 symlink 时跳过
    }
    expect(await discoverRepos(parent)).toEqual([]);
  });

  test("空目录 / 非仓库目录：回空数组", async () => {
    const parent = parentDir("empty");
    expect(await discoverRepos(parent)).toEqual([]);
  });

  test("repoStats 补未提交改动数（扫描本身不跑 status）", async () => {
    writeFileSync(join(repo, "README.md"), "# changed\n");
    const repos = await discoverRepos(repo);
    expect(repos[0]!.dirty).toBe(0);
    const stats = await repoStats([repo]);
    expect(stats).toHaveLength(1);
    expect(stats[0]!.cwd).toBe(repo);
    expect(stats[0]!.dirty).toBe(1);
  });

  test("未出生仓库：unborn=true，branch 保留 symbolic 分支名", async () => {
    const unborn = initRepo("unborn", false);
    const repos = await discoverRepos(unborn);
    expect(repos).toHaveLength(1);
    expect(repos[0]!.unborn).toBe(true);
    expect(repos[0]!.branch).toBe("main");
  });

  test("repoStats 按子仓库分别计数", async () => {
    const parent = parentDir("dirty-children");
    const one = childRepo(parent, "one");
    const two = childRepo(parent, "two");
    writeFileSync(join(one, "README.md"), "# dirty\n");

    const stats = await repoStats([one, two]);
    expect(stats.find((s) => s.cwd === one)!.dirty).toBe(1);
    expect(stats.find((s) => s.cwd === two)!.dirty).toBe(0);
  });

  test("changedPathsForRepos：根为仓库时路径相对根", async () => {
    writeFileSync(join(repo, "README.md"), "# changed\n");
    const repos = await discoverRepos(repo);
    const result = await changedPathsForRepos(repo, repos);
    expect(result.repoCount).toBe(1);
    expect(result.paths).toEqual(["README.md"]);
  });

  test("changedPathsForRepos：多仓库容器路径带子目录前缀", async () => {
    const parent = parentDir("changed-children");
    childRepo(parent, "one");
    childRepo(parent, "two");
    writeFileSync(join(parent, "one", "README.md"), "# one\n");
    writeFileSync(join(parent, "two", "README.md"), "# two\n");

    const repos = await discoverRepos(parent);
    const result = await changedPathsForRepos(parent, repos);
    expect(result.repoCount).toBe(2);
    expect([...result.paths].sort()).toEqual([
      "one/README.md",
      "two/README.md",
    ]);
  });
});
