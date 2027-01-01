/**
 * pi-agent sidecar 运行时入口：由宿主（Electron / ACP 编辑器 / standalone
 * 调用方）以子进程方式拉起。职责只有装配：初始化存储 → 加载自定义提供商 →
 * 启动 stdin 读取循环。
 *
 * 五种运行形态：
 *   - PI_SESSIONS_DIR 存在（桌面生产）：业务表由宿主（apps/electron/main/data.ts）
 *     持有，本进程经 stdout host_query RPC 读写；stdin 是 NDJSON 命令。
 *   - --standalone：无宿主自包含模式；本地 SQLite + local-host + 数据目录隔离，
 *     stdin/stdout 是内部 NDJSON 协议。
 *   - 无 PI_SESSIONS_DIR / 无 --standalone（冒烟/本地直跑）：本地 SQLite；
 *     stdin 是 NDJSON 命令（兼容旧测试与开发脚本）。
 *   - --acp / KOVA_ACP=1：本地 SQLite；stdin/stdout 是 ACP JSON-RPC 2.0；
 *     内部帧由 src/acp/bridge.ts 的 frame sink 拦截，工具由 src/local-host/
 *     在进程内执行（没有 Electron 宿主）。
 *   - --serve：无宿主常驻服务形态；沿用 standalone 的数据布局，同一套 NDJSON
 *     帧经 WebSocket `/ws` 暴露（src/server/），不读 stdin。
 *
 * 模块划分（src/ 按域分目录，run.ts / types.ts / log.ts 留在根部）：
 *   acp/          ACP agent：config/runtime/bridge/translate/history/agent
 *   local-host/   ACP/standalone 本地工具执行器（bash/read/write/edit/http/task_*）
 *   protocol/     协议命令分发（protocol: handleLine / dispatch / dispatchPrompt）、
 *                 stream: Agent 事件 -> UIMessageChunk 流（stdout）、trace、prompt-attachments
 *   sessions/     sessions: threadId -> Agent 会话映射与会话解析、transcript: JSONL 转录与
 *                 索引表持久化、prompt-queue、session-title-summarize
 *   mcp/          MCP 接入（config 配置双层合并 / manager 连接池 / cache 元数据缓存 /
 *                 output-guard 输出防护 / tools 网关工具与审批挂起 / oauth / audit）
 *   tools/        内置编码工具与系统提示词（tools）+ 浏览器/截图/打开文件/HTTP 等工具
 *   skills/       skills 技能装载、skill-mgmt-tools 管理、skill-use-tool 使用
 *   subagent/     Task/TaskWait/TaskList/TaskStop 工具组与 SubagentRun、子代理定义三层发现
 *                 （内置常量 + 系统 <app_data>/subagents/*.yml + 工作区 <cwd>/.kova/subagents/*.yml）
 *   todo/         待办（todo / todo-state）
 *   model/        model-catalog 模型目录 + 自定义提供商注册、provider-retry、usage-stats
 *   storage/      hostdb 数据访问层（host RPC / 本地 SQLite 双模式）、storage 存储装配
 *                 （JSONL 目录 + CredentialStore）
 *   agent/        运行时横切：context、modes、memory、instructions、personalization、
 *                 hooks、app-mode、agent-errors
 *   plugins/      插件（plugins / plugin-mgmt-tools）
 *   observability/ observability、otlp-exporter
 *   automation/   定时任务（vendored pi-task-scheduler + runtime/runner 装配，见目录内溯源头）
 *   types.ts      共享类型
 */
import { createInterface } from "node:readline";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { logErr } from "./log";
import { initHostMode, initStorage } from "./storage/storage";
import { migrateArtifactFilePrefixes } from "./sessions/artifact-name-migration";
import { injectSharedCredentials } from "./storage/shared-credentials";
import {
  loadCustomProviders,
  applyModelOverrides,
  initCurrentModelKey,
  initLastUsedModelKey,
  reconcileLastUsedModel,
  sweepStaleDiscoveries,
} from "./model/model-catalog";
import { initPersonalization } from "./agent/personalization";
import { initAppMode } from "./agent/app-mode";
import { initMemory } from "./agent/memory";
import { initPtc } from "./tools/ptc-config";
import { initBrowserConfig } from "./tools/browser-config";
import { initComputerConfig } from "./tools/computer-config";
import { initImageGenConfig } from "./tools/imagegen-config";
import { initVisionToolConfig } from "./tools/vision-tool-config";
import { initWebSearchConfig } from "./tools/websearch/config";
import { initSttConfig } from "./voice/config";
import { initConstrainedSamplingConfig } from "./tools/constrained-sampling-config";
import { initQuestionSettings } from "./tools/question-settings";
import { initMessageStreamSettings } from "./tools/message-stream-settings";
import { initMirrorConfig } from "./tools/mirror-config";
import { initObservability } from "./observability/observability";
import { initHooks, setHookSystemMessageSink } from "./agent/hooks";
import { initCapabilities } from "./agent/assembly";
import { initAutoReview } from "./permissions/auto-review";
import { initSandboxConfig } from "./permissions/sandbox-config";
import { initShellPolicy } from "./permissions/shell-policy";
import { initSubagentState } from "./subagent/subagent-definitions";
import { initSubagentSettings } from "./subagent/settings";
import { initCrashRecoverySettings } from "./durability/settings";
import { pruneActivityFiles } from "./subagent/activity-store";
import { sweepOrphanTaskDirs } from "./sessions/sessions";
import { startIdleSessionSweeper } from "./sessions/registry";
import { initSkillsState } from "./skills/skills";
import { initProjects } from "./agent/projects";
import { initMcpEnabledState } from "./mcp/mcp-config";
import { initMcpSecretBindings } from "./mcp/mcp-secrets";
import { initBuiltinMarketplace, initPluginsState, pluginsRootDir } from "./plugins/plugins";
import { initPluginConfig } from "./plugins/plugin-config";
import { initSecretsConfig } from "./secrets/secrets";
import { syncBuiltinSkills } from "./skills/builtin-sync";
import { syncBuiltinThemes } from "./design-md/builtin-sync";
import { clearRemovedBuiltinThemes } from "./design-md/ref-integrity";
import { initDesignThemeState } from "./design-md/state";
import { refreshThemes } from "./design-md/store";
import { mcpManager } from "./mcp/mcp-manager";
import { handleLine, markStdinClosed, setInitGate } from "./protocol/protocol";
import { setExitDrain } from "./protocol/exit";
import { send, setFrameSink } from "./protocol/stream";
import { initInbox, setInboxBroadcaster } from "./inbox/store";
import { initAutomation, stopAutomation, backfillAutomationProjectIds } from "./automation/runtime";
import { automationRunner } from "./automation/runner";
import { applyAcpPaths, ensureAcpPaths, isAcpMode, resolveAcpPaths } from "./acp/config";
import { setAcpRuntime } from "./acp/runtime";
import { startAcpServer } from "./acp";
import { setDesktopUiAvailable } from "./runtime-mode";
import {
  applyStandalonePaths,
  ensureStandalonePaths,
  resolveStandalonePaths,
} from "./paths";
import { isServeMode, startServeMode } from "./server/serve";

export type HarnessMode = "host" | "standalone" | "serve" | "acp";

export type HarnessOptions = {
  /**
   * 强制指定形态；缺省按 argv/env 推导。只有 standalone / serve 与 ACP 能被强制——
   * host 形态由 PI_SESSIONS_DIR 决定（嵌入场景先设好这个环境变量再调用）。
   */
  mode?: Exclude<HarnessMode, "host">;
  /** standalone / serve / ACP 的数据目录（等价 --data-dir，优先于 argv 与环境变量） */
  dataDir?: string;
  /** 测试/嵌入场景注入；缺省 process.argv */
  argv?: readonly string[];
};

/**
 * 启动 Agent 运行时。模式优先级：
 *   --acp > --serve > --standalone > PI_SESSIONS_DIR（host）> 兼容本地模式
 * 显式 options.mode 优先于 argv/env。
 *
 * 只接受 argv 注入、不接受 env 注入：harness 内各模块直接读 process.env，
 * 传入自定义 env 对象只会半生效。嵌入场景请改 process.env 后再调用。
 */
export async function runHarness(options: HarnessOptions = {}): Promise<void> {
  const argv = options.argv ?? process.argv;
  const env = process.env;
  // 配置 CLI 直接管理本地 dataDir：跳过共享凭据全量镜像，否则每个命令启动
  // 新 worker 都会把刚写入的 provider 当作“镜像里没有”的行删掉。
  const skipSharedCredentials = env.KOVA_SKIP_SHARED_CREDENTIALS === "1";
  const acpMode =
    options.mode === "acp" || (options.mode === undefined && isAcpMode(argv, env));
  const serve =
    !acpMode &&
    (options.mode === "serve" ||
      (options.mode === undefined && isServeMode(argv, env)));
  const standalone =
    !acpMode &&
    !serve &&
    (options.mode === "standalone" ||
      (options.mode === undefined && argv.includes("--standalone")));
  const standaloneLayout = standalone || serve;
  // 注意：这里按「trim 后非空」判定，比抽取前（原 index.ts 直接读原值、非空串即
  // 生效）严格一点——首尾带空白的路径不再被当成有效值，与 ACP/standalone 的路径
  // 口径一致。宿主传入的是干净路径，桌面/ACP/本地直跑的实际行为不变。
  const hostMode =
    !acpMode && !standaloneLayout && Boolean(env.PI_SESSIONS_DIR?.trim());
  if (acpMode) setAcpRuntime(true);
  // 进程显示名：活动监视器 / 任务管理器里看到的是它（二进制名之外的兜底，
  // 例如有人直接跑 kova-worker-<triple> 或 bun src/main.ts 时）
  try {
    process.title = acpMode
      ? "Kova ACP"
      : serve
        ? "Kova Server"
        : standalone
          ? "Kova Standalone"
          : "Kova Worker";
  } catch {
    /* 平台不支持则忽略：只是显示名 */
  }
  // 宿主关闭管道后，stdout 写入的异步 error（EPIPE / write after end）
  // 没有监听会变成 uncaughtException；进程即将退出时这些帧本就没有接收方。
  process.stdout.on("error", () => {});

  let sessionsDir: string;
  let standaloneDataDir: string | null = null;
  let acpDataDir: string | null = null;
  if (acpMode) {
    // ACP 模式没有 Electron 宿主：强制本地 SQLite，数据目录默认 ~/.kova/acp
    // options.dataDir 等价 --data-dir，且优先于 argv 里已有的：解析取第一个
    // --data-dir，所以前置而不是追加
    const paths = resolveAcpPaths(
      options.dataDir ? ["--data-dir", options.dataDir, ...argv] : argv,
      env,
    );
    applyAcpPaths(paths, env);
    ensureAcpPaths(paths);
    acpDataDir = paths.dataDir;
    sessionsDir = paths.sessionsDir;
    initStorage(paths.dbPath, paths.sessionsDir);
    logErr("ACP mode: data dir", paths.dataDir);
    // 桌面端导出的共享凭据/模型镜像（~/.kova/credentials.json）：缺文件/损坏
    // 都是非致命 no-op，回退环境变量凭据
    if (!skipSharedCredentials) await injectSharedCredentials();
  } else if (standaloneLayout) {
    // standalone / serve：无宿主自包含模式。数据目录/会话/任务工作区/资料库/身份/
    // 记忆/检查点/触发器/MCP 任务/技能/插件/设计主题全部收敛到一个 dataDir。
    const paths = resolveStandalonePaths({
      argv,
      dataDir: options.dataDir,
    });
    applyStandalonePaths(paths);
    ensureStandalonePaths(paths);
    standaloneDataDir = paths.dataDir;
    sessionsDir = paths.sessionsDir;
    initStorage(paths.dbPath, paths.sessionsDir);
    // 没有 Electron 壳：过滤 browser/screenshot/open_file/panel 等只对桌面 UI
    // 有意义的工具（ask 档出口工具 ask_needs_work 不受影响，见 runtime-mode.ts）
    setDesktopUiAvailable(false);
    logErr(serve ? "serve mode: data dir" : "standalone mode: data dir", paths.dataDir);
    if (!skipSharedCredentials) await injectSharedCredentials();
  } else {
    sessionsDir = env.PI_SESSIONS_DIR?.trim() || "./sessions";
    if (hostMode) {
      // 生产：数据层在宿主（apps/electron/main/data.ts）
      initHostMode(sessionsDir);
    } else {
      // 冒烟/直跑：无宿主接 host_result，退回本地 SQLite
      initStorage(env.PI_DB_PATH?.trim() || "pi-agent.db", sessionsDir);
    }
  }
  // standalone / serve 无条件安装进程内工具执行器；兼容本地模式仍由 PI_LOCAL_TOOLS=1
  // 显式开启（保持旧测试/开发脚本行为）；生产宿主模式与 ACP 模式都不走这里。
  if (standaloneLayout) {
    const { installLocalHost } = await import("./local-host");
    installLocalHost();
  } else if (!acpMode && !hostMode && env.PI_LOCAL_TOOLS === "1") {
    const { installLocalHost } = await import("./local-host");
    installLocalHost();
  }
  // read-state 跨进程存活（进程重启 / ACP 重连后不用把读过的文件重读一遍）：
  // 落到本形态 dataDir 下的 read-state.json（与 tool-output 同口径；只有路径与
  // sha256）。没 dataDir 的裸跑/冒烟不配置 = 只走内存。
  const localHostDataDir = acpDataDir ?? standaloneDataDir;
  if (localHostDataDir) {
    const { configureReadStateStore } = await import("./local-host/tool-exec");
    configureReadStateStore(join(localHostDataDir, "read-state.json"));
  }
  // 存量 artifact 文件名迁移（旧版带 pi- 前缀）：一次性、幂等。
  // 放在 stdin 循环 / ACP server 之前，迁移期间没有并发转录写入；失败只记日志，
  // 绝不阻断启动（下次启动幂等重试）。
  try {
    migrateArtifactFilePrefixes(sessionsDir);
  } catch (err) {
    logErr("artifact-prefix-migration failed:", err);
  }
  // Inbox 投影：ACP 模式关闭（编辑器已有自己的权限 UI）；广播帧与
  // sessions_changed 同族，远程网关白名单另行放行。
  initInbox({ enabled: !acpMode });
  setInboxBroadcaster((frame) => send(frame));
  // 子代理活动文件：启动扫盘清理超限的旧文件（重启后内存注册表为空，只能靠扫盘；
  // 此刻没有任何委派在跑，剔除谓词恒 false）
  pruneActivityFiles(() => false);
  // 任务工作区孤儿目录清扫（历史 EBUSY 删除失败/清扫放弃的残留）：异步执行
  // 不阻塞启动；失败只记日志（sweepOrphanTaskDirs 内部已有防护）
  void sweepOrphanTaskDirs().catch((err) => {
    logErr("orphan task dir sweep failed:", err);
  });
  // 自动化调度器：store/锁放 <sessionsDir>/automation/，随进程存亡。
  // ACP 模式不启动：编辑器里的 agent 不该接管桌面端定时任务，也不该持有调度锁。
  // 失败不阻断主流程（任务系统坏掉不该拖垮聊天），错误进 stderr 日志。
  const automationReady = acpMode
    ? Promise.resolve()
    : initAutomation(sessionsDir, automationRunner).catch((err) => {
        logErr("automation init failed:", err);
      });

  logErr("starting (pid", process.pid, "cwd", process.cwd() + ")");

  // ACP：先装 frame sink 与闸门再跑初始化——初始化期间的任何 send 都不会以
  // NDJSON 泄漏到 ACP stdout。命令闸门用 deferred：initialize 立即响应，
  // session/* 等 runtime 就绪后再放行。桌面模式：闸门直接用下方 catalogReady。
  let acpReleaseGate: (() => void) | null = null;
  if (acpMode) {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    setInitGate(gate);
    startAcpServer();
    acpReleaseGate = releaseGate;
  } else if (serve) {
    // 服务形态没有 stdin 循环：先接管 frame sink，避免启动期任何帧写到 stdout。
    // 真正的 WebSocket 网关在初始化闸门就绪后由 startServeMode() 启动并接管 sink。
    setFrameSink(() => {});
  } else {
    // 先挂 stdin 循环再 await 异步初始化：宿主可能在启动早期就写命令，
    // 且 host_result 响应需要 handleLine 结算（readline 不能晚于第一个 stdin 行）
    const rl = createInterface({ input: process.stdin, terminal: false });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      handleLine(trimmed);
    });
    rl.on("close", () => {
      markStdinClosed();
      void automationReady.then(() => stopAutomation());
    });
    // 换代广播（dev bun --watch 热重启与崩溃重启共用同一条路径；宿主 close 事件
    // 都看不到）：running 表等模块状态已随旧实例清零，在跑轮次没有 agent_end
    // 收尾，前端会永远停在 running——点停止也是对空表 abort。广播让前端立刻
    // 拉快照对账归位（快照权威：新实例的 running 表必然为空）。冷启动无在跑
    // 轮次，帧是无害 no-op。
    send({ type: "pi_restarted" });
    if (standalone) installStandaloneExitHooks();
  }

  // 模型目录初始化作为命令分发闸门：目录就绪前到达的命令（含启动恢复的 set_model）
  // 在 handleLine 里缓冲，避免自定义提供商模型被 "model not found" 拒绝后回落默认模型。
  // 闸门 promise 内部 catch，保证不会卡死命令分发。
  const catalogReady = (async () => {
    await loadCustomProviders();
    await applyModelOverrides();
    // 模型键 kv 恢复（sidecar 侧）：只写内存键，放闸门前完成，保证首批会话
    // resolve 时取到的就是上次使用的模型（前端不再承担启动恢复职责）
    await initCurrentModelKey();
    // 最近使用缓存（新会话首选）：恢复后立刻按目录/凭据/过滤可见性自愈——
    // 失效即改写成默认模型，默认也不可用则清空（口径见 model/last-used.ts）
    await initLastUsedModelKey();
    await reconcileLastUsedModel();
    // 个性化设置在闸门内恢复：闸门放行前到达的命令都会缓冲，
    // 保证首批会话组装系统提示词时读到的已是 kv 里恢复的设置
    await initPersonalization();
    // 全局工作模式（work/code/design）同走 kv，提示词注入块读这份内存状态
    await initAppMode();
    // 记忆设置同理（提示词注入块 + 工具门控都读这份内存配置）
    await initMemory();
    // PTC 开关同走 kv：会话物化时快照到 run.ptcEnabled（run_code 工具的条件）
    await initPtc();
    // 浏览器驱动开关同走 kv（browser_* 工具 execute 门控读这份内存配置）
    await initBrowserConfig();
    // 电脑控制开关同走 kv（computer_* 工具条件注册读这份内存配置；主进程 cu_*
    // 读的是同一行 pi.computer，所以设置一改两侧同时生效）
    await initComputerConfig();
    // 文生图配置同走 kv（generate_image 工具 execute 门控读这份内存配置）
    await initImageGenConfig();
    // 视觉辅助开关同走 kv（see_image 条件注册 + streamFn 占位替换都读这份内存配置；
    // 必须在会话物化前就位，保证首批会话的工具表即按开关装配）
    await initVisionToolConfig();
    // 网页搜索配置同走 kv：总开关决定 WebSearch 是否进工具表，必须在首批
    // 会话物化前就位；provider 顺序/端点/超时由工具每次调用实时读
    await initWebSearchConfig();
    // 语音输入配置同走 kv：只影响管理命令与远程代理，不进工具表；
    // 启动载入后设置页/转写命令直接读内存
    await initSttConfig();
    // constrained sampling 总开关同走 kv（edit 工具的 schema 采样约束读这份内存配置；
    // 必须在会话物化前就位，首批工具表即生效）
    await initConstrainedSamplingConfig();
    // 访问加速（镜像改写）同走 kv：WebFetch 与 bash 的 git 注入每次调用实时读
    await initMirrorConfig();
    // 可观测性导出配置同走 kv（otlp-exporter 每次 run 结算实时读这份内存配置）
    await initObservability();
    // 项目实体（id + folders）：必须在子智能体/MCP 等“工作区作用域”状态
    // 迁移之前就位——它们要按项目主目录重写历史 kv 键。
    await initProjects();
    // 历史定时任务只有 workspaceDir：项目就绪后补 projectId（唯一归属才写）
    await automationReady;
    await backfillAutomationProjectIds();
    // 子智能体开关/工作区信任同走 kv，理由同上（定义文件本身按需带签名加载）
    await initSubagentState();
    // 子智能体并发上限同走 kv（Task/resume 执行时实时读，必须在闸门放行前恢复）
    await initSubagentSettings();
    // 崩溃恢复模式同走 kv（写账本/恢复决策实时读，设置页翻转即时生效）
    await initCrashRecoverySettings();
    // shell 操作分类解析器：Plan/Goal 只读门控与 Agent 手写拦截都依赖它。
    // 失败只降级到保守扫描，不阻断启动。
    await initShellPolicy();
    // 技能启用开关同走 kv（技能目录本身按需带签名加载，resolveSession 预热）
    await initSkillsState();
    // MCP 启用开关同走 kv（服务器定义文件按需带签名加载）；就绪后启动空闲连接回收
    await initMcpEnabledState();
    // 插件装后配置同走 kv（非敏感值镜像进内存供 loadSync 同步注入）
    await initPluginConfig();
    // MCP 密钥绑定同走 kv（用户级；工作区配置文件不能自我授权）
    await initMcpSecretBindings();
    mcpManager.startReaper();
    // 会话空闲驻留回收（10 分钟 TTL；unref 定时器，不阻止退出）
    startIdleSessionSweeper();
    // 生命周期钩子配置同走 kv（PreToolUse/PermissionRequest 在工具路径同步读取，
    // 必须在闸门放行前就位，保证首批会话即生效）
    // 钩子 systemMessage → hook_message 自发帧；桌面端订阅后以 toast 展示。
    // 远程网关不在广播白名单里（钩子文本可能含本机路径/环境信息）。
    setHookSystemMessageSink((message) =>
      send({
        type: "hook_message",
        sessionId: message.sessionId,
        ...(message.threadId ? { threadId: message.threadId } : {}),
        event: message.event,
        hookName: message.hookName,
        text: message.text,
      }),
    );
    await initHooks();
    // 能力装配层：读开关/参数并安装内置能力；失败只记日志、装配退化为无能力，
    // 不阻断启动（同 hooks 的失败策略）
    await initCapabilities();
    // AI 审查（approvalLevel = review）的配置同走 kv：审查发生在工具调用路径上，
    // 模型覆盖与超时必须在闸门放行前就位（同 initHooks 的理由）
    await initAutoReview();
    // Question 等待策略同走 kv：提问发生在工具调用路径上，block/skip/auto 必须
    // 在闸门放行前就位，首批会话的提问即按设置裁决
    await initQuestionSettings();
    // 消息流显示设置同走 kv：桌面端设置页首帧／重连即读，须在闸门放行前就位
    await initMessageStreamSettings();
    // 沙箱配置同走 kv：工具调用路径每次实时读内存档位，必须在闸门放行前就位
    await initSandboxConfig();
    // 插件启用开关同走 kv（插件清单本身带签名扫描；四条合并链的插件层读取它）
    await initPluginsState();
    // 内置官方插件市场（kova-plugins main）：只登记，不在启动时拉取；用户
    // 在市场页点刷新时才浅克隆。ACP 模式没有插件市场 UI，不登记。
    if (!acpMode) initBuiltinMarketplace();
    // 内置插件包机制已移除（插件改由外部市场安装）：一次性清扫老版本残留的
    // cache/builtin/ 物化目录，幂等；kv 里的旧开关键失配后无害，无需清理。
    // 延续原同步链「失败非致命」契约：Windows 上杀毒/索引器占用文件会
    // EPERM/EBUSY，不兜底会让 init 在闸门放行前崩掉（宿主见超时+无限 respawn）。
    // 清扫失败就留到下次启动重试；期间这些条目按 mktId 原样呈现，仍可手动卸载。
    try {
      rmSync(join(pluginsRootDir(), "cache", "builtin"), { recursive: true, force: true });
    } catch (err) {
      logErr("builtin-cache-sweep:", err instanceof Error ? err.message : String(err));
    }
    // 密钥绑定策略同走 kv（值本身是 Rust 侧的密文；bash 注入时实时读这份内存配置）
    await initSecretsConfig();
    // 内置技能（control-browser / web-gui-tester）：随应用打包，启动时同步到
    // 系统技能目录，用户零安装。ACP / standalone 没有桌面浏览器工具，不 seed，
    // 避免目录里出现“能加载但没有对应工具”的空技能。裸本地直跑没有显式
    // PI_DB_PATH / PI_SKILLS_DIR 时也不要 seed——systemSkillsDir 会回落到
    // 用户真实目录 ~/.kova/skills，冒烟进程不应污染真实配置。失败非致命：
    // 技能缺失时浏览器工具门控回退旧行为。
    const hasExplicitSkillsDir = Boolean(
      env.PI_SKILLS_DIR?.trim() || env.PI_DB_PATH?.trim(),
    );
    if (!acpMode && !standaloneLayout && (hostMode || hasExplicitSkillsDir)) {
      await syncBuiltinSkills();
    }
    // 设计主题三段初始化：内置主题包按 zip catalog 版本做「解压/升级/剪旧」同步
    // （首启即解压，之后仅版本变更时重写，失败非致命——清单与正文走 zip 内存副本）；
    // 「最近使用」kv 恢复；快照预热一次（compose 主题句与 use_design_theme 同步读快照）
    const themeSync = await syncBuiltinThemes();
    await initDesignThemeState();
    // 升级剪掉的内置主题：把指向它的会话偏好列/驻留 run/最近使用收口为
    // 「显式不使用」（否则悬空引用回落链会悄悄换成别的主题）
    if (themeSync.status === "synced" && themeSync.removed.length > 0) {
      await clearRemovedBuiltinThemes(themeSync.removed);
    }
    await refreshThemes();
  })().catch((err) => {
    logErr("model catalog init failed:", err);
  });
  if (acpMode) {
    // ACP：闸门已在 startAcpServer 前装好（deferred）；runtime 初始化完成即放行
    await catalogReady;
    acpReleaseGate?.();
  } else {
    setInitGate(catalogReady);
    await catalogReady;
    if (serve) {
      if (!standaloneDataDir) {
        throw new Error("serve mode requires a standalone data dir");
      }
      const handle = await startServeMode({ argv, env, dataDir: standaloneDataDir });
      installStandaloneExitHooks(() => handle.close());
    }
  }

  // 动态模型发现后台扫描（见 docs/dynamic-model-discovery.md）：启用了自动发现
  // 的 provider 缓存过期才逐个联网刷新（串行），有增删才广播帧。网络不挡启动、
  // 不挡命令分发（闸门已在上方放行）；此刻无运行会话，无需刷新运行中模型引用。
  setTimeout(() => {
    void sweepStaleDiscoveries((provider, result) => {
      send({ type: "dynamic_models_updated", provider, ...result, source: "startup" });
    }).catch((err) => logErr("dynamic-discovery: startup sweep failed:", err));
  }, 0);
}

/**
 * standalone 的进程级退出钩子。桌面形态的退出由宿主掌管（先发 shutdown 命令、
 * 超时再杀整个进程树），standalone 没有宿主，这两件事得自己接上：
 * - Ctrl-C / kill 走与 shutdown 命令同一条优雅终止路径：在飞 run 结算为 aborted
 *   并落盘、清队列、停调度、冲刷 stdout 再退出。不接的话是默认的立即终止，在飞
 *   那一轮不留任何记录。once 卸载后第二次信号落回默认行为，需要时仍可强杀。
 * - 退出前收掉前台/后台工具进程：后台任务是自己一个进程组，进程退出后没有
 *   owner 再去读它，不杀就是孤儿。
 */
function installStandaloneExitHooks(extraDrain?: () => Promise<void> | void): void {
  let shutdownSignaledAt = 0;
  const gracefulShutdown = () => {
    const now = Date.now();
    if (shutdownSignaledAt > 0) {
      // CLI 包装进程转发与终端进程组投递可能让同一次 Ctrl-C 到达两次：
      // 300ms 内的重复信号按同一次处理；之后再次按 Ctrl-C 才强退。
      if (now - shutdownSignaledAt < 300) return;
      process.exit(130);
    }
    shutdownSignaledAt = now;
    handleLine(JSON.stringify({ type: "shutdown" }));
  };
  process.on("SIGINT", gracefulShutdown);
  process.on("SIGTERM", gracefulShutdown);
  setExitDrain(async () => {
    // serve 形态先收掉网关（断 WS / 关 HTTP），再清本地工具进程
    try {
      await extraDrain?.();
    } catch (err) {
      logErr("server exit drain failed:", err);
    }
    // 与 ACP 的退出排空同款：收掉前台在飞进程与后台任务
    const { disposeLocalHost } = await import("./local-host");
    disposeLocalHost();
  });
}
