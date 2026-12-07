/**
 * standalone（无 Electron 宿主）数据目录解析与隔离。
 *
 * 与 ACP 不同，standalone 仍走内部 NDJSON 协议；两者共用同一套“无宿主”
 * 路径语义：业务表本地 SQLite、会话 JSONL、任务工作区、资料库根都落在
 * 一个 dataDir 下，避免污染开发机真实的 ~/.kova。
 *
 * 收敛进 dataDir 的：数据库 / 会话 / 任务工作区 / 资料库 / 身份 / 记忆 /
 * 检查点 / 触发器 / MCP 任务 / 技能 / 插件 / 设计主题；以及跟着数据库路径走的
 * 系统级子智能体定义（<dataDir>/subagents）。
 * 刻意不收敛、继续跟随用户的机器级配置（与 ACP、桌面端同源）：MCP 配置/缓存/
 * OAuth/审计（~/.kova/mcp.json 等）、全局 AGENTS.md / CLAUDE.md、全局命令
 * （~/.kova/commands）、生态技能目录（~/.agents/skills）、桌面导出的共享凭据镜像
 * （~/.kova/credentials.json）。这些是“同一台机器上的同一个用户”的配置，不是
 * 某个运行形态的私有数据。
 *
 * 注意：PI_SESSIONS_DIR 是 host_query 宿主模式开关，这里绝不设置，且会主动
 * 清掉——否则从宿主环境污染出来的 shell 里起 standalone，自动化等模块会
 * 误以为有宿主而改走远程代理。standalone 的 sessionsDir 直接传给 initStorage。
 */
import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { dataDirArg } from "./acp/config";

export type HarnessPaths = {
  dataDir: string;
  dbPath: string;
  sessionsDir: string;
  taskCwd: string;
  libraryRoot: string;
  identityDir: string;
  memoryDir: string;
  checkpointDir: string;
  triggersPath: string;
  mcpTasksPath: string;
  skillsDir: string;
  pluginsDir: string;
  designMdDir: string;
};

export function resolveStandalonePaths(options: {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
} = {}): HarnessPaths {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  // 用 || 而非 ??：空串环境变量视为未设置，不能遮住下一级
  const override = (
    options.dataDir ||
    dataDirArg(argv) ||
    env.KOVA_STANDALONE_DATA_DIR ||
    env.KOVA_DATA_DIR
  )?.trim();
  const dataDir = resolve(override || join(homedir(), ".kova", "standalone"));

  const pick = (value: string | undefined, fallback: string) =>
    resolve(value?.trim() || fallback);

  return {
    dataDir,
    dbPath: pick(env.PI_DB_PATH, join(dataDir, "state.db")),
    sessionsDir: join(dataDir, "sessions"),
    taskCwd: pick(env.PI_TASK_CWD, join(dataDir, "task-workspace")),
    libraryRoot: pick(env.PI_LIBRARY_ROOT, join(dataDir, "library")),
    identityDir: pick(env.PI_IDENTITY_DIR, join(dataDir, "identity")),
    memoryDir: pick(env.PI_MEMORY_DIR, join(dataDir, "memory")),
    checkpointDir: pick(env.PI_CHECKPOINT_DIR, join(dataDir, "checkpoints")),
    triggersPath: pick(env.PI_TRIGGERS_PATH, join(dataDir, "triggers.json")),
    mcpTasksPath: pick(env.PI_MCP_TASKS_PATH, join(dataDir, "mcp-tasks.json")),
    skillsDir: pick(env.PI_SKILLS_DIR, join(dataDir, "skills")),
    pluginsDir: pick(env.PI_PLUGINS_DIR, join(dataDir, "plugins")),
    designMdDir: pick(env.PI_DESIGN_MD_DIR, join(dataDir, "design-md")),
  };
}

/** 建目录（0700）：会话正文/本地明文凭据不向同机其他用户开放。 */
export function ensureStandalonePaths(paths: HarnessPaths): void {
  for (const dir of [paths.dataDir, paths.sessionsDir, paths.taskCwd, paths.libraryRoot]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* Windows chmod 语义有限：失败不阻断启动 */
    }
  }
}

/**
 * 把解析结果写回 env：后续模块（skills/plugins/design/checkpoint/triggers/
 * mcp-task-store/local-host 等）直接读取这些变量，避免各自回退 ~/.kova。
 */
export function applyStandalonePaths(
  paths: HarnessPaths,
  env: NodeJS.ProcessEnv = process.env,
): void {
  env.KOVA_DATA_DIR = paths.dataDir;
  env.PI_DB_PATH = paths.dbPath;
  env.PI_TASK_CWD = paths.taskCwd;
  env.PI_LIBRARY_ROOT = paths.libraryRoot;
  env.PI_IDENTITY_DIR = paths.identityDir;
  env.PI_MEMORY_DIR = paths.memoryDir;
  env.PI_CHECKPOINT_DIR = paths.checkpointDir;
  env.PI_TRIGGERS_PATH = paths.triggersPath;
  env.PI_MCP_TASKS_PATH = paths.mcpTasksPath;
  env.PI_SKILLS_DIR = paths.skillsDir;
  env.PI_PLUGINS_DIR = paths.pluginsDir;
  env.PI_DESIGN_MD_DIR = paths.designMdDir;
  // 会话目录没有环境变量开关：standalone 永远用 initStorage 传入的
  // <dataDir>/sessions。PI_SESSIONS_DIR 必须清掉（host 模式开关，见文件头）。
  delete env.PI_SESSIONS_DIR;
}
