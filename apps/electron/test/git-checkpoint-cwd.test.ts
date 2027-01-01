/**
 * 回归：影子仓库检查点的主进程 cwd 与内部目录隔离
 * 1) 主进程 cwd 在仓库子目录（如 bun run dev 从 apps/electron 拉起 Electron）时，
 *    git_diff / git_checkpoint_files / git_checkpoint_restore 仍按 --work-tree 根
 *    解析相对 paths（修复前 `:(literal)apps/desktop/...` 会被解析成
 *    `apps/electron/apps/desktop/...` 而静默返回空列表）。
 * 2) 影子快照排除 .kova/ 运行期状态目录：即使被测仓库没有 gitignore `.kova/`，
 *    `.kova/plan/runtime.json` 也不进快照 diff（含老影子仓 exclude 幂等补齐）。
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "kova-git-cp-cwd-"));
const dataDir = join(sandbox, "data");
const repo = join(sandbox, "repo");
const subCwd = join(repo, "apps", "electron");
const originalCwd = process.cwd();
let savedKovaDataDir: string | undefined;

// 不加载真实 store.ts（它会拉 data.ts → 顶层 import { shell } from "electron"，在全量
// bun test 里与其它测试对 electron 的部分导出 mock 冲突）；git.ts 只用 kvGet 和 emitToWindows。
const kvStore = new Map<string, string>();
mock.module("../main/store", () => ({
  kvGet: (key: string) => kvStore.get(key) ?? null,
}));
mock.module("../main/ipc", () => ({
  emitToWindows: () => {},
  register: () => {},
}));
mock.module("electron", () => ({
  app: {
    getPath: (name: string) => (name === "appData" ? join(sandbox, "appdata") : dataDir),
    getAppPath: () => dataDir,
    isPackaged: false,
    setName: () => {},
    setPath: () => {},
  },
  shell: { openPath: async () => "", openExternal: async () => "" },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {}, on: () => {} },
}));

const git = (args: string[], cwd = repo): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

let call: (name: string, args: Record<string, unknown>) => Promise<any>;
let baseHash = "";
let afterHash = "";

beforeAll(async () => {
  savedKovaDataDir = process.env.KOVA_DATA_DIR;
  process.env.KOVA_DATA_DIR = dataDir;
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(subCwd, { recursive: true });
  mkdirSync(join(repo, "apps", "desktop"), { recursive: true });
  writeFileSync(join(repo, "apps", "desktop", "card.tsx"), "line1\nline2\n");
  writeFileSync(join(subCwd, "main.ts"), "main1\n");
  writeFileSync(join(repo, "README.md"), "readme1\n");
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@kova.local"]);
  git(["config", "user.name", "Kova Test"]);
  git(["add", "-A"]);
  git(["commit", "-qm", "init"]);

  const { initPaths } = await import("../main/paths");
  initPaths();
  kvStore.set("workspace", repo);

  const { setupGitCommands } = await import("../main/git");
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  setupGitCommands((name, fn) => handlers.set(name, fn));
  call = async (name, args) => {
    const fn = handlers.get(name);
    if (!fn) throw new Error(`missing handler ${name}`);
    return fn(args);
  };

  baseHash = (await call("git_checkpoint_create", { cwd: repo, tag: "test-base" })).hash;
  writeFileSync(join(repo, "apps", "desktop", "card.tsx"), "line1\nchanged\n");
  writeFileSync(join(subCwd, "main.ts"), "main1\nmain2\n");
  writeFileSync(join(repo, "README.md"), "readme1\nreadme2\n");
  afterHash = (await call("git_checkpoint_create", { cwd: repo, tag: "test-after" })).hash;
});

afterAll(() => {
  process.chdir(originalCwd);
  if (savedKovaDataDir === undefined) delete process.env.KOVA_DATA_DIR;
  else process.env.KOVA_DATA_DIR = savedKovaDataDir;
  rmSync(sandbox, { recursive: true, force: true });
});

describe("影子仓库检查点：主进程 cwd 在仓库子目录内", () => {
  test("git_diff / git_checkpoint_files 按 work-tree 根解析相对 paths", async () => {
    process.chdir(subCwd);
    try {
      const paths = ["apps/desktop/card.tsx", "README.md"];
      const diff = await call("git_diff", { cwd: repo, checkpoint: baseHash, toHash: afterHash, paths });
      expect(diff.files.map((f: { path: string }) => f.path).sort()).toEqual(["README.md", "apps/desktop/card.tsx"]);
      expect(diff.files.find((f: { path: string }) => f.path === "apps/desktop/card.tsx").added).toBe(1);

      const listed = await call("git_checkpoint_files", { cwd: repo, hash: baseHash, toHash: afterHash, paths });
      expect(listed.files.map((f: { path: string }) => f.path).sort()).toEqual(["README.md", "apps/desktop/card.tsx"]);

      const all = await call("git_diff", { cwd: repo, checkpoint: baseHash, toHash: afterHash });
      expect(all.files).toHaveLength(3);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("git_checkpoint_restore 无存档 patch 兜底现算时也能定位子目录外文件", async () => {
    process.chdir(subCwd);
    try {
      const checkpointsRoot = join(dataDir, "checkpoints");
      for (const entry of readdirSync(checkpointsRoot)) {
        const patchDir = join(checkpointsRoot, entry, "kova-patches");
        if (!existsSync(patchDir)) continue;
        for (const file of readdirSync(patchDir)) rmSync(join(patchDir, file));
      }

      await call("git_checkpoint_restore", {
        cwd: repo,
        hash: baseHash,
        toHash: afterHash,
        paths: ["apps/desktop/card.tsx"],
      });
      expect(readFileSync(join(repo, "apps", "desktop", "card.tsx"), "utf8")).toBe("line1\nline2\n");
      expect(readFileSync(join(subCwd, "main.ts"), "utf8")).toBe("main1\nmain2\n");
    } finally {
      process.chdir(originalCwd);
    }
  });
});

describe("影子仓库排除 .kova/ 运行期目录", () => {
  test("仓库未 gitignore .kova/ 时也不进快照 diff；老影子仓 info/exclude 幂等补齐", async () => {
    const before = (await call("git_checkpoint_create", { cwd: repo, tag: "kova-before" })).hash;
    mkdirSync(join(repo, ".kova", "plan"), { recursive: true });
    writeFileSync(join(repo, ".kova", "plan", "runtime.json"), '{"run":1}\n');
    const after = (await call("git_checkpoint_create", { cwd: repo, tag: "kova-after" })).hash;

    // 全量 diff（不带 paths）也不含 .kova 文件
    const all = await call("git_diff", { cwd: repo, checkpoint: before, toHash: after });
    expect(all.files.some((f: { path: string }) => f.path.startsWith(".kova/"))).toBe(false);

    // 模拟老影子仓：已有 marker 但还没有 .kova/ 行 → 下一次 create 时补齐
    const { fnv1aHex } = await import("../main/git");
    const realpath = execFileSync("python3", ["-c", "import os,sys;print(os.path.realpath(sys.argv[1]))", repo], { encoding: "utf8" }).trim();
    const sd = join(dataDir, "checkpoints", fnv1aHex(realpath));
    const excludeFile = join(sd, "info", "exclude");
    writeFileSync(excludeFile, "# kova-checkpoint-excludes\nnode_modules/\n");
    // 构造老影子仓已把 .kova/plan/runtime.json 跟踪进索引的状态：直接往影子索引 add
    const { execFileSync: execGit } = await import("node:child_process");
    execGit("git", ["-C", repo, "--git-dir", sd, "--work-tree", repo, "add", "-f", ".kova/plan/runtime.json"]);
    execGit("git", ["-C", repo, "--git-dir", sd, "--work-tree", repo, "reset"]); // 先验证索引受控
    execGit("git", ["-C", repo, "--git-dir", sd, "--work-tree", repo, "add", "-f", ".kova/plan/runtime.json"]);
    expect(execGit("git", ["--git-dir", sd, "ls-files"], { encoding: "utf8" })).toContain(".kova/plan/runtime.json");
    writeFileSync(join(repo, ".kova", "plan", "runtime.json"), '{"run":2}\n');
    await call("git_checkpoint_create", { cwd: repo, tag: "kova-upgrade" });
    expect(readFileSync(excludeFile, "utf8")).toContain(".kova/");
    // 已被旧索引跟踪的 .kova 文件也被移出影子索引（git add -A 不再继续 stage 它的变化）
    const tracked = execFileSync("git", ["--git-dir", sd, "ls-files"], { encoding: "utf8" });
    expect(tracked.split("\n").filter(Boolean)).not.toContain(".kova/plan/runtime.json");
    // 磁盘上的 .kova 文件不受影响（只清影子索引，不动用户文件）
    expect(readFileSync(join(repo, ".kova", "plan", "runtime.json"), "utf8")).toContain('"run":2');
  });
});

describe("结算 patch 存档（防撤销覆盖运行后手改）", () => {
  test("带 scope（归属 paths）+ snapshot=true 的 git_diff 会落盘 patch，且运行后手改触发 apply-conflict 拒绝撤销", async () => {
    const base = (await call("git_checkpoint_create", { cwd: repo, tag: "undo-base" })).hash;
    writeFileSync(join(repo, "apps", "desktop", "card.tsx"), "line1\nagent-edit\n");
    const after = (await call("git_checkpoint_create", { cwd: repo, tag: "undo-after" })).hash;

    // 结算时刻：带 paths 作用域 + snapshot=true 调 git_diff，必须落盘 patch 存档
    const d = await call("git_diff", {
      cwd: repo,
      checkpoint: base,
      toHash: after,
      paths: ["apps/desktop/card.tsx"],
      snapshot: true,
    });
    expect(d.files.map((f: { path: string }) => f.path)).toEqual(["apps/desktop/card.tsx"]);

    // 用户在 run 结束后又手动改了这个文件
    writeFileSync(join(repo, "apps", "desktop", "card.tsx"), "line1\nagent-edit\nuser-manual-change\n");

    // 点整轮撤销（带 scopePaths）：必须报 apply-conflict 中止，绝不用现算 diff 覆盖用户手改
    let err = "";
    try {
      await call("git_checkpoint_restore", {
        cwd: repo,
        hash: base,
        toHash: after,
        paths: ["apps/desktop/card.tsx"],
      });
    } catch (e: any) {
      err = String(e?.message ?? e);
    }
    expect(err.startsWith("apply-conflict")).toBe(true);
    expect(readFileSync(join(repo, "apps", "desktop", "card.tsx"), "utf8")).toContain("user-manual-change");
  });
});
