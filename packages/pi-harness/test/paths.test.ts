/**
 * standalone 数据目录解析（src/paths.ts）的规则固化。
 *
 * 这些规则决定 standalone 会不会把数据写到别处（尤其是开发机真实的 ~/.kova），
 * 所以逐条钉住：数据目录优先级、逐项覆盖、会话目录没有开关、宿主模式开关必清。
 * 哪条断言红了，就是有人改动了 standalone 的落盘位置语义。
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  applyStandalonePaths,
  ensureStandalonePaths,
  resolveStandalonePaths,
} from "../src/paths";

const DEFAULT_DATA_DIR = join(homedir(), ".kova", "standalone");

describe("resolveStandalonePaths", () => {
  test("什么都不给：落在 ~/.kova/standalone，全部路径由它推导", () => {
    const paths = resolveStandalonePaths({ argv: [], env: {} });
    expect(paths).toEqual({
      dataDir: DEFAULT_DATA_DIR,
      dbPath: join(DEFAULT_DATA_DIR, "state.db"),
      sessionsDir: join(DEFAULT_DATA_DIR, "sessions"),
      taskCwd: join(DEFAULT_DATA_DIR, "task-workspace"),
      libraryRoot: join(DEFAULT_DATA_DIR, "library"),
      identityDir: join(DEFAULT_DATA_DIR, "identity"),
      memoryDir: join(DEFAULT_DATA_DIR, "memory"),
      checkpointDir: join(DEFAULT_DATA_DIR, "checkpoints"),
      triggersPath: join(DEFAULT_DATA_DIR, "triggers.json"),
      mcpTasksPath: join(DEFAULT_DATA_DIR, "mcp-tasks.json"),
      skillsDir: join(DEFAULT_DATA_DIR, "skills"),
      pluginsDir: join(DEFAULT_DATA_DIR, "plugins"),
      designMdDir: join(DEFAULT_DATA_DIR, "design-md"),
    });
  });

  test("数据目录优先级：入参 > --data-dir > KOVA_STANDALONE_DATA_DIR > KOVA_DATA_DIR", () => {
    const dataDirOf = (argv: string[], env: NodeJS.ProcessEnv, dataDir?: string) =>
      resolveStandalonePaths({ argv, env, dataDir }).dataDir;

    expect(dataDirOf(["--standalone"], { KOVA_DATA_DIR: "/g" })).toBe(resolve("/g"));
    expect(
      dataDirOf(["--standalone"], { KOVA_STANDALONE_DATA_DIR: "/s", KOVA_DATA_DIR: "/g" }),
    ).toBe(resolve("/s"));
    expect(
      dataDirOf(
        ["--standalone", "--data-dir", "/a"],
        { KOVA_STANDALONE_DATA_DIR: "/s" },
      ),
    ).toBe(resolve("/a"));
    expect(dataDirOf(["--standalone", "--data-dir=/b"], {})).toBe(resolve("/b"));
    expect(dataDirOf(["--standalone", "--data-dir", "/a"], {}, "/opt")).toBe(resolve("/opt"));
  });

  test("空串环境变量视为未设置，不遮住下一级", () => {
    expect(
      resolveStandalonePaths({
        argv: ["--standalone"],
        env: { KOVA_STANDALONE_DATA_DIR: "", KOVA_DATA_DIR: "/g" },
      }).dataDir,
    ).toBe(resolve("/g"));
    // `--data-dir` 后面没有值：不能把下一个 flag 当成路径
    expect(
      resolveStandalonePaths({ argv: ["--standalone", "--data-dir", "--acp"], env: {} })
        .dataDir,
    ).toBe(DEFAULT_DATA_DIR);
  });

  test("逐项环境变量覆盖各自位置（首尾空白忽略）；会话目录没有开关", () => {
    const paths = resolveStandalonePaths({
      argv: ["--standalone", "--data-dir", "/d"],
      env: {
        PI_DB_PATH: "/elsewhere/x.db",
        PI_TASK_CWD: "/w",
        PI_SKILLS_DIR: "  /skills  ",
        KOVA_SESSIONS_DIR: "/not-a-knob",
        PI_SESSIONS_DIR: "/host/sessions",
      },
    });
    expect(paths.dataDir).toBe(resolve("/d"));
    expect(paths.dbPath).toBe(resolve("/elsewhere/x.db"));
    expect(paths.taskCwd).toBe(resolve("/w"));
    expect(paths.skillsDir).toBe(resolve("/skills"));
    // 没被覆盖的项仍由数据目录推导
    expect(paths.memoryDir).toBe(join(resolve("/d"), "memory"));
    // 会话目录永远是 <dataDir>/sessions：KOVA_SESSIONS_DIR / PI_SESSIONS_DIR 都不参与
    expect(paths.sessionsDir).toBe(join(resolve("/d"), "sessions"));
  });
});

describe("applyStandalonePaths", () => {
  test("把解析结果写回 env，并清掉宿主模式开关", () => {
    const paths = resolveStandalonePaths({ argv: ["--standalone", "--data-dir", "/d"], env: {} });
    const env: NodeJS.ProcessEnv = { PI_SESSIONS_DIR: "/host/sessions", UNRELATED: "keep" };
    applyStandalonePaths(paths, env);

    expect(env).toEqual({
      UNRELATED: "keep",
      KOVA_DATA_DIR: paths.dataDir,
      PI_DB_PATH: paths.dbPath,
      PI_TASK_CWD: paths.taskCwd,
      PI_LIBRARY_ROOT: paths.libraryRoot,
      PI_IDENTITY_DIR: paths.identityDir,
      PI_MEMORY_DIR: paths.memoryDir,
      PI_CHECKPOINT_DIR: paths.checkpointDir,
      PI_TRIGGERS_PATH: paths.triggersPath,
      PI_MCP_TASKS_PATH: paths.mcpTasksPath,
      PI_SKILLS_DIR: paths.skillsDir,
      PI_PLUGINS_DIR: paths.pluginsDir,
      PI_DESIGN_MD_DIR: paths.designMdDir,
    });
  });

  test("重复调用幂等：已写回的值不会被改写", () => {
    const env: NodeJS.ProcessEnv = {};
    const first = resolveStandalonePaths({
      argv: ["--standalone", "--data-dir", "/d"],
      env,
    });
    applyStandalonePaths(first, env);
    const second = resolveStandalonePaths({
      argv: ["--standalone", "--data-dir", "/d"],
      env,
    });
    expect(second).toEqual(first);
  });
});

describe("ensureStandalonePaths", () => {
  test("建出数据目录/会话/任务工作区/资料库，权限 0700", () => {
    const root = mkdtempSync(join(tmpdir(), "kova-paths-test-"));
    try {
      const paths = resolveStandalonePaths({
        argv: ["--standalone", "--data-dir", join(root, "data")],
        env: {},
      });
      ensureStandalonePaths(paths);
      for (const dir of [paths.dataDir, paths.sessionsDir, paths.taskCwd, paths.libraryRoot]) {
        expect(existsSync(dir)).toBe(true);
        if (process.platform !== "win32") {
          expect(statSync(dir).mode & 0o777).toBe(0o700);
        }
      }
      // 幂等：重复调用不抛错
      ensureStandalonePaths(paths);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
