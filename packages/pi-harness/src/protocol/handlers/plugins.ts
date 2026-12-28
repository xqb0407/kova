/**
 * 插件命令：清单/开关/卸载走变更-重载-回清单；市场添加/刷新/安装是耗时操作
 * （git clone / 大目录复制），受理即应答 plugin_op_accepted，后台执行完成后
 * 自发 plugin_op_result 帧（载荷见 payloads.ts，写路径见 plugins/marketplaces.ts）。
 */
import { basename } from "node:path";
import { logErr } from "../../log";
import { send } from "../stream";
import { scopedCwd, scopedProjectId } from "./workspace-cwd";
import { readPluginPanelAsset, readPluginPanelRev } from "../../plugins/store";
import {
  addMarketplace,
  installLocalPlugin,
  installPlugin,
  listInstalledPlugins,
  LOCAL_MKT_ID,
  parsePluginManifest,
  refreshMarketplace,
  removeMarketplace,
  resolvePluginComponents,
  setPluginEnabled,
  uninstallPlugin,
} from "../../plugins/plugins";
import { nextFallbackSeq } from "../command";
import { readPluginComponentDoc } from "../plugin-component-docs";
import { marketplacePluginPreviewPayload, marketplacesPayload, pluginsPayload, reloadAllPluginComponents } from "../payloads";
import { activeMcpServers, listPluginMcpComponents, loadMcpServers, loadMcpServersSync } from "../../mcp/mcp-config";
import { dropServer } from "../../mcp/mcp-cache";
import { mcpManager } from "../../mcp/mcp-manager";
import { installPluginDeps, pluginDepsStatus } from "../../plugins/plugin-deps";
import { secretList } from "../../storage/hostdb";
import {
  getPluginConfigState,
  pluginConfigView,
  purgePluginConfig,
  rebindPluginConfig,
  savePluginConfig,
} from "../../plugins/plugin-config";
import { listPluginSkillEntries } from "../../skills/skills";
import { markPluginOnboarding } from "../../plugins/onboarding";
import { markPluginAuthPrompted, pluginAuthPromptShown } from "../../plugins/auth-prompt";
import type { CommandHandler } from "../command";

/**
 * 更新/卸载插件前先断开它已连接的 MCP 服务器。
 *
 * 插件 stdio MCP 默认 cwd = 插件目录（mcp-config 注入），Windows 会锁住任何
 * 进程的当前目录：不先断开，后续 replace/rm 会 EPERM/EBUSY。断开失败只记
 * 日志，真正的安装/卸载继续走，让真实错误自然呈现。
 */
async function disconnectPluginMcp(
  pluginId: string,
  cwd: string | undefined,
  reason: string,
  projectId?: string,
): Promise<void> {
  try {
    const defs = (await activeMcpServers(cwd, projectId)).filter(
      (def) => def.pluginId === pluginId,
    );
    for (const def of defs) mcpManager.disconnect(def.name, reason);
  } catch (err) {
    logErr(
      `plugin ${reason}: disconnect mcp failed:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export const handlers: Record<string, CommandHandler> = {
  list_plugins: async (reqId, msg) => {
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    send({ id: reqId, ...(await pluginsPayload(cwd, scopedProjectId(msg.projectId))) });
  },

  set_plugin_enabled: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    if (!pluginId) throw new Error("set_plugin_enabled: pluginId is required");
    await setPluginEnabled(pluginId, msg.enabled === true);
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    await reloadAllPluginComponents(cwd, scopedProjectId(msg.projectId));
    send({ id: reqId, ...(await pluginsPayload(cwd, scopedProjectId(msg.projectId))) });
  },

  // 依赖状态：插件详情页判断是否显示「安装依赖」入口
  get_plugin_deps: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    const plugin = listInstalledPlugins().find((p) => p.pluginId === pluginId);
    if (!plugin) throw new Error(`get_plugin_deps: 未找到插件 ${pluginId}`);
    send({
      id: reqId,
      type: "plugin_deps" as const,
      pluginId,
      status: pluginDepsStatus(plugin.manifest.root),
    });
  },

  // 安装依赖是用户显式动作（UI 按钮），默认 --ignore-scripts；完成后断开该插件
  // 的 MCP 连接并重新预热，让之前因缺依赖进入退避的服务器可立即重试。
  install_plugin_deps: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    const plugin = listInstalledPlugins().find((p) => p.pluginId === pluginId);
    if (!plugin) throw new Error(`install_plugin_deps: 未找到插件 ${pluginId}`);
    const result = await installPluginDeps(plugin.manifest.root);
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    if (result.ok) {
      const defs = loadMcpServersSync(cwd, scopedProjectId(msg.projectId)).defs.filter((def) => def.pluginId === pluginId);
      for (const def of defs) mcpManager.disconnect(def.name, "plugin_deps_installed");
      mcpManager.warmCatalog(defs);
    }
    send({
      id: reqId,
      type: "plugin_deps_result" as const,
      pluginId,
      ...result,
      status: pluginDepsStatus(plugin.manifest.root),
    });
  },

  uninstall_plugin: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    if (!pluginId) throw new Error("uninstall_plugin: pluginId is required");
    const targetPlugin = listInstalledPlugins().find((p) => p.pluginId === pluginId);
    if (targetPlugin?.installationPolicy === "DEFAULT_INSTALLED_UNREMOVABLE") {
      throw new Error("该插件为官方预装不可卸载（可停用）");
    }
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    // 卸载前先记下该插件声明的 MCP 名（含当前禁用的插件：元数据缓存可能还在）。
    // 卸载后只在同名定义彻底没人用时才清缓存，避免误清系统/工作区同名服务器。
    // 清单读取失败不能挡住卸载本身。
    let declaredMcp: Array<{ name: string }> = [];
    try {
      const plugin = listInstalledPlugins().find((p) => p.pluginId === pluginId);
      if (plugin) {
        declaredMcp = (await listPluginMcpComponents(plugin.manifest, pluginId)).servers;
      }
    } catch (err) {
      logErr(
        "uninstall_plugin: read mcp components failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
    // 先断开该插件自己的 MCP：Windows 上进程 cwd 在插件目录内会锁住目录，
    // uninstall 的 rm 会 EBUSY/EPERM（重试兜底在 marketplaces 层）。按
    // pluginId 过滤，避免同名服务器被系统/工作区层遮蔽时误断无关进程。
    await disconnectPluginMcp(pluginId, cwd, "plugin_uninstall", scopedProjectId(msg.projectId));
    await uninstallPlugin(pluginId);
    await reloadAllPluginComponents(cwd, scopedProjectId(msg.projectId));
    try {
      const { defs: afterDefs } = await loadMcpServers(cwd, scopedProjectId(msg.projectId));
      const goneNames = declaredMcp
        .filter(({ name }) => !afterDefs.some((d) => d.name === name))
        .map(({ name }) => name);
      for (const name of goneNames) dropServer(name);
      // 装后配置清理（kv 分桶 + 密钥值 + secrets-env 授权必清；mcp-secrets
      // 绑定只清卸载后已无同名定义的服务器，与上面 dropServer 同判据）
      await purgePluginConfig(pluginId, goneNames);
    } catch (err) {
      // 缓存/配置清理是附带账：卸载/重载已完成，不能因为清缓存失败把卸载报成失败
      logErr(
        "uninstall_plugin: drop mcp cache failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
    send({ id: reqId, ...(await pluginsPayload(cwd, scopedProjectId(msg.projectId))) });
  },

  // 装后配置读路径：schema + 掩码视图（secret 只回是否已设置）+ 三态。
  // 未声明 config 的插件回空 schema（UI 不出现配置入口）。
  get_plugin_config: async (reqId, msg) => {
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    const plugin = listInstalledPlugins().find((p) => p.pluginId === String(msg.pluginId ?? ""));
    if (!plugin) throw new Error(`get_plugin_config: 未找到插件 ${String(msg.pluginId ?? "")}`);
    const schema = plugin.manifest.config;
    let state;
    if (schema?.length) {
      const defsOfPlugin = loadMcpServersSync(cwd, scopedProjectId(msg.projectId)).defs.filter(
        (d) => d.pluginId === plugin.pluginId,
      );
      state = await getPluginConfigState(
        plugin.pluginId,
        plugin.manifest,
        defsOfPlugin,
        await secretList(),
      );
    }
    send({
      id: reqId,
      type: "plugin_config" as const,
      pluginId: plugin.pluginId,
      ...(schema?.length ? { schema } : {}),
      ...(state ? { state } : {}),
      ...pluginConfigView(plugin.pluginId, plugin.manifest),
    });
  },

  // 装后配置写路径：secret 转发 hostdb 密钥库并自动建两层绑定，非敏感进 kv 并
  // 热重载；rebind=true = stale 一键重绑（不接明文帧，按 kv 记录重建绑定）。
  set_plugin_config: async (reqId, msg) => {
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    const plugin = listInstalledPlugins().find((p) => p.pluginId === String(msg.pluginId ?? ""));
    if (!plugin) throw new Error(`set_plugin_config: 未找到插件 ${String(msg.pluginId ?? "")}`);
    if (!plugin.manifest.config?.length) throw new Error("set_plugin_config: 插件未声明 config");
    const values = (msg.values ?? {}) as Record<string, string>;
    const skillLists = await Promise.all(
      resolvePluginComponents(plugin.manifest, "skills").map((dir) =>
        listPluginSkillEntries(dir, plugin.pluginId, plugin.manifest.name),
      ),
    );
    const skills = skillLists.flat();
    // defs 由 save/rebind 内部在缓存失效后现取（绑定哈希必须对齐注入后的 def）
    const state =
      msg.rebind === true
        ? await rebindPluginConfig(
            plugin.manifest,
            plugin.pluginId,
            skills.map((s) => s.name),
          )
        : await savePluginConfig(
            plugin.manifest,
            plugin.pluginId,
            values,
            skills.map((s) => s.name),
          );
    await reloadAllPluginComponents(cwd, scopedProjectId(msg.projectId));
    send({
      id: reqId,
      type: "plugin_config" as const,
      pluginId: plugin.pluginId,
      schema: plugin.manifest.config,
      ...(state ? { state } : {}),
      ...pluginConfigView(plugin.pluginId, plugin.manifest),
    });
  },

  mark_plugin_onboarding: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    if (!pluginId) throw new Error("mark_plugin_onboarding: pluginId is required");
    const action = msg.action;
    if (action !== "completed" && action !== "dismissed" && action !== "reset") {
      throw new Error("mark_plugin_onboarding: action must be completed/dismissed/reset");
    }
    const plugin = listInstalledPlugins().find((p) => p.pluginId === pluginId);
    const skillName =
      typeof msg.skillName === "string" && msg.skillName.trim()
        ? msg.skillName.trim()
        : plugin?.manifest.onboardingSkillName;
    if (!skillName && action !== "reset") {
      throw new Error("mark_plugin_onboarding: skillName is required");
    }
    const onboardingState = await markPluginOnboarding(
      pluginId,
      action,
      skillName,
    );
    send({
      id: reqId,
      type: "plugin_onboarding" as const,
      pluginId,
      onboardingState,
    });
  },

  plugin_auth_prompted: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    const version = String(msg.version ?? "");
    const servers = Array.isArray(msg.servers)
      ? msg.servers.map((x) => String(x)).filter(Boolean).slice(0, 64)
      : [];
    if (!pluginId || !version) {
      throw new Error("plugin_auth_prompted: pluginId and version are required");
    }
    send({
      id: reqId,
      type: "plugin_auth_prompted" as const,
      ok: true,
      prompted: await pluginAuthPromptShown(pluginId, version, servers),
    });
  },

  mark_plugin_auth_prompted: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    const version = String(msg.version ?? "");
    const servers = Array.isArray(msg.servers)
      ? msg.servers.map((x) => String(x)).filter(Boolean).slice(0, 64)
      : [];
    if (!pluginId || !version) {
      throw new Error("mark_plugin_auth_prompted: pluginId and version are required");
    }
    await markPluginAuthPrompted(pluginId, version, servers);
    send({ id: reqId, type: "plugin_auth_prompted" as const, ok: true });
  },

  list_marketplaces: async (reqId) => {
    send({ id: reqId, ...marketplacesPayload() });
  },

  remove_marketplace: async (reqId, msg) => {
    // 注意：不能用 "id" 字段——传输层会注入请求 id 覆盖它（mgr-pi-*），
    // 市场身份用 marketplaceId（与 install_plugin 一致）
    const marketplaceId = String(msg.marketplaceId ?? "");
    if (!marketplaceId) throw new Error("remove_marketplace: marketplaceId is required");
    removeMarketplace(marketplaceId);
    send({ id: reqId, ...marketplacesPayload() });
  },

  add_marketplace: pluginOp,
  refresh_marketplace: pluginOp,
  install_plugin: pluginOp,
  // 直接安装任意本地插件目录（不经市场）：path 指向含三态清单的插件根
  install_plugin_local: pluginOp,

  /**
   * UI 插件面板入口 HTML（blob 挂载进 sandboxed iframe 的数据源）：
   * 未装/禁用/面板不存在回 error；rev = mtime+size 供前端 rev 协商与重载判据。
   */
  get_plugin_panel_asset: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    const panelId = String(msg.panelId ?? "");
    if (!pluginId || !panelId) {
      throw new Error("get_plugin_panel_asset: pluginId and panelId are required");
    }
    const asset = readPluginPanelAsset(pluginId, panelId);
    if (!asset) {
      send({
        id: reqId,
        type: "error",
        errorText: `get_plugin_panel_asset: 面板不可用（未安装/未启用/不存在）：${panelId}@${pluginId}`,
      });
      return;
    }
    send({
      id: reqId,
      type: "plugin_panel_asset",
      pluginId,
      panelId,
      contentType: "text/html",
      base64: asset.base64,
      rev: asset.rev,
    });
  },

  /**
   * 市场条目预览（未安装插件详情页的组件清单）：直接读市场源目录里的插件
   * 清单，不能等安装完才知道带了哪些技能 / MCP / 子智能体 / 钩子 / 面板。
   * 目录未刷新、条目不在目录或源目录缺失时回 error。
   */
  get_marketplace_plugin_preview: async (reqId, msg) => {
    const marketplaceId = String(msg.marketplaceId ?? "");
    const name = String(msg.name ?? "");
    if (!marketplaceId || !name) {
      throw new Error(
        "get_marketplace_plugin_preview: marketplaceId and name are required",
      );
    }
    const payload = await marketplacePluginPreviewPayload(marketplaceId, name);
    send({ id: reqId, ...payload });
  },

  /**
   * 单个插件组件的正文（插件详情页"查看内容"）：技能 SKILL.md / 子智能体 YAML /
   * MCP 条目 JSON / 钩子条目 JSON，按需现取。插件未安装或该组件不存在回 error。
   */
  get_plugin_component_doc: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    const kind = String(msg.kind ?? "");
    const name = String(msg.name ?? "");
    if (
      !pluginId ||
      !name ||
      (kind !== "skill" && kind !== "mcp" && kind !== "subagent" && kind !== "hook")
    ) {
      throw new Error("get_plugin_component_doc: pluginId, kind and name are required");
    }
    const doc = await readPluginComponentDoc(pluginId, kind, name);
    if (!doc) {
      send({
        id: reqId,
        type: "error",
        errorText: `get_plugin_component_doc: 组件不可用（未安装/不存在/读失败）：${name}@${pluginId}`,
      });
      return;
    }
    send({ id: reqId, type: "plugin_component_doc", ...doc });
  },

  /**
   * 面板入口指纹的轻量查询（宿主 dev 自动重载轮询专用）：只 stat 不读文件；
   * 面板不可用回 rev:null（宿主静默停轮，下次挂载再走资产加载）。
   */
  get_plugin_panel_rev: async (reqId, msg) => {
    const pluginId = String(msg.pluginId ?? "");
    const panelId = String(msg.panelId ?? "");
    if (!pluginId || !panelId) {
      throw new Error("get_plugin_panel_rev: pluginId and panelId are required");
    }
    const r = readPluginPanelRev(pluginId, panelId);
    send({
      id: reqId,
      type: "plugin_panel_rev",
      pluginId,
      panelId,
      rev: r?.rev ?? null,
      linked: r?.linked === true,
    });
  },
};

/** 耗时操作（git clone / 大目录复制）：受理即应答，后台执行，完成自发帧 */
async function pluginOp(reqId: string, msg: Record<string, unknown>): Promise<void> {
  const opId = `plugin-op-${Date.now().toString(36)}-${nextFallbackSeq()}`;
  const op =
    msg.type === "add_marketplace"
      ? "add_marketplace"
      : msg.type === "refresh_marketplace"
        ? "refresh_marketplace"
        : msg.type === "install_plugin_local"
          ? "install_plugin_local"
          : "install_plugin";
  send({ id: reqId, type: "plugin_op_accepted", opId, op });
  const cwd = scopedCwd(msg.cwd, msg.projectId);
  /** 本次安装/更新落盘的插件身份：重载后据此踢掉旧 MCP 连接 */
  let materializedPluginId: string | undefined;
  void (async () => {
    try {
      if (op === "add_marketplace") {
        const type = msg.mtype === "git" ? "git" : "directory";
        if (type === "git" && typeof msg.repo !== "string") {
          throw new Error("add_marketplace: repo is required");
        }
        if (type === "directory" && typeof msg.path !== "string") {
          throw new Error("add_marketplace: path is required");
        }
        await addMarketplace({
          type,
          ...(type === "git" ? { repo: String(msg.repo) } : { path: String(msg.path) }),
        });
      } else if (op === "refresh_marketplace") {
        const marketplaceId = String(msg.marketplaceId ?? "");
        if (!marketplaceId) throw new Error("refresh_marketplace: marketplaceId is required");
        await refreshMarketplace(marketplaceId);
      } else if (op === "install_plugin_local") {
        const path = String(msg.path ?? "");
        if (!path.trim()) throw new Error("install_plugin_local: path is required");
        // 更新已装同名 local 插件前先断开它的 MCP（Windows 目录锁）；
        // 清单坏了不在这里报错，交给 installLocalPlugin 给真实诊断。
        try {
          const manifest = parsePluginManifest(path);
          await disconnectPluginMcp(
            `${manifest.name}@${LOCAL_MKT_ID}`,
            cwd,
            "plugin_update",
            scopedProjectId(msg.projectId),
          );
        } catch {
          /* 清单解析失败由安装路径统一报错 */
        }
        materializedPluginId = (await installLocalPlugin(path)).plugin.pluginId;
      } else {
        const marketplaceId = String(msg.marketplaceId ?? "");
        const name = String(msg.name ?? "");
        if (!marketplaceId || !name) {
          throw new Error("install_plugin: marketplaceId and name are required");
        }
        // 更新同一插件前先断开旧 MCP：Windows 上进程 cwd 在插件目录内会锁住
        // 目录，替换时 rename/rm 报 EPERM/EBUSY。市场条目名可能不等于清单名，
        // 两个字段都匹配。
        const existing = listInstalledPlugins().find(
          (plugin) =>
            plugin.mktId === marketplaceId &&
            (plugin.name === name || plugin.catalogName === name),
        );
        if (existing) {
          await disconnectPluginMcp(existing.pluginId, cwd, "plugin_update", scopedProjectId(msg.projectId));
        }
        // link 三态：true=链接装 false=强制拷贝装 缺省=保持现有模式
        const link =
          msg.link === true ? true : msg.link === false ? false : undefined;
        materializedPluginId = (
          await installPlugin(marketplaceId, name, link === undefined ? {} : { link })
        ).plugin.pluginId;
      }
      // 安装/更新完成后必须做四链热重载：技能提示词、子智能体、MCP 连接池
      // 都按插件层清单重建。此前只在启停/卸载做，安装后的组件要等下一次
      // 会话装配才生效（实报「插件装完 MCP 不出现」）。
      // 重载失败不把已完成的安装报成失败：插件已在盘上，下一次会话装配会再读。
      if (op === "install_plugin" || op === "install_plugin_local") {
        try {
          await reloadAllPluginComponents(cwd, scopedProjectId(msg.projectId));
        } catch (err) {
          logErr(
            `plugin ${op}: reload components failed:`,
            err instanceof Error ? err.message : String(err),
          );
        }
        // 更新/重装会替换插件目录，但 .mcp.json 文本通常没变 → 配置哈希不变，
        // applyConfig 不会断开旧连接，更新后的 MCP 进程/daemon 仍跑旧文件。
        // 这里显式踢掉该插件当前启用的服务器并清工具缓存，再后台预热新连接。
        if (materializedPluginId) {
          try {
            const defs = (await activeMcpServers(cwd, scopedProjectId(msg.projectId))).filter(
              (def) => def.pluginId === materializedPluginId,
            );
            for (const def of defs) {
              mcpManager.disconnect(def.name, "plugin_materialized");
              dropServer(def.name);
            }
            mcpManager.warmCatalog(defs);
          } catch (err) {
            logErr(
              `plugin ${op}: reset mcp connections failed:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }
      // 载荷里的 type 字段弃用，结果帧以 plugin_op_result 为准
      const { type: _pType, ...pluginsData } = await pluginsPayload(cwd, scopedProjectId(msg.projectId));
      const { type: _mType, ...marketplacesData } = marketplacesPayload();
      // 安装类操作附带目标插件名（结果帧到达时前端 pending 可能尚未登记，
      // 成功提示不依赖 key）：优先用实际物化的 manifest.name（市场条目名/本地目录
      // 名可能与清单 name 不同，用错会让装后配置引导按 name 查不到条目）。
      const materializedName = materializedPluginId
        ? materializedPluginId.slice(0, materializedPluginId.lastIndexOf("@"))
        : "";
      const targetName =
        op === "install_plugin"
          ? materializedName || String(msg.name ?? "")
          : op === "install_plugin_local"
            ? materializedName || basename(String(msg.path ?? ""))
            : "";
      send({
        type: "plugin_op_result",
        opId,
        op,
        ok: true,
        ...(targetName ? { name: targetName } : {}),
        ...pluginsData,
        ...marketplacesData,
      });
    } catch (err) {
      logErr(`plugin op ${op}:`, err);
      send({
        type: "plugin_op_result",
        opId,
        op,
        ok: false,
        errorText: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}
