/**
 * 插件运行时状态与读模型：启用开关（kv 整包，默认启用，显式关闭记键）、
 * 已装插件扫描（签名缓存）、组件/图标解析、生效插件 hooks 读取。
 * 写路径（安装/卸载/市场操作）见 marketplaces.ts，经 invalidateCaches 失效本层缓存。
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { kvGet, kvSet } from "../storage/hostdb";
import { logErr } from "../log";
import {
  parsePluginManifest,
  readPluginHooksFile,
  readPluginHooksValue,
  readPluginPanelsFile,
  asString,
  pluginDataRootFor,
  pluginsRootDir,
  LOCAL_MKT_ID,
  LOCAL_MKT_NAME,
  type PluginHookEntry,
  type PluginPanelDecl,
  type PluginManifest,
  type PluginMultiComponentKind,
  type InstalledPlugin,
  pluginComponentPaths,
} from "./manifest";
import { readMarketplaceRecords } from "./registry";
import { expandPluginValue } from "./expand";
import { pluginShellAllowed } from "./permissions";

// ---------------------------------------------------------------------------
// 启用开关（kv 整包，默认启用，显式关闭记键）
// ---------------------------------------------------------------------------

export type PluginsEnabledState = { disabled: Record<string, true> };

export const PLUGINS_ENABLED_KV_KEY = "pi.plugins";

let enabledState: PluginsEnabledState = { disabled: {} };
let stateLoad: Promise<void> | undefined;

/** 启动装配调一次（index.ts 闸门内）；幂等 */
export function initPluginsState(): Promise<void> {
  stateLoad ??= (async () => {
    try {
      const row = await kvGet(PLUGINS_ENABLED_KV_KEY);
      if (!row?.value) return;
      const parsed = JSON.parse(row.value) as Partial<PluginsEnabledState>;
      enabledState = { disabled: (parsed.disabled ?? {}) as Record<string, true> };
    } catch (err) {
      logErr("plugins-state:", err instanceof Error ? err.message : String(err));
    }
  })();
  return stateLoad;
}

async function persistEnabledState(): Promise<void> {
  try {
    await kvSet(PLUGINS_ENABLED_KV_KEY, JSON.stringify(enabledState));
  } catch (err) {
    logErr("plugins-state save:", err instanceof Error ? err.message : String(err));
  }
}

export function isPluginEnabled(pluginId: string): boolean {
  return enabledState.disabled[pluginId] !== true;
}

/** 卸载/安装路径清残留键（不改其余记录） */
export async function setPluginEnabled(pluginId: string, enabled: boolean): Promise<void> {
  await initPluginsState();
  if (enabled) delete enabledState.disabled[pluginId];
  else enabledState.disabled[pluginId] = true;
  await persistEnabledState();
  // 开关参与扫描缓存（enabled 字段）与各合并链签名：立即失效，下一次读取即生效
  invalidateCaches();
}

// ---------------------------------------------------------------------------
// 已装插件扫描（签名缓存；同步读取，init 后可用）
// ---------------------------------------------------------------------------

type ScanCache = { sig: string; plugins: InstalledPlugin[] };
let scanCache: ScanCache | undefined;

function cacheRootSignature(): string {
  const cacheDir = join(pluginsRootDir(), "cache");
  if (!existsSync(cacheDir)) return "";
  try {
    return readdirSync(cacheDir)
      .map((mkt) => {
        const mktDir = join(cacheDir, mkt);
        try {
          return `${mkt}:${readdirSync(mktDir).sort().join(",")}`;
        } catch {
          return `${mkt}:`;
        }
      })
      .sort()
      .join("|");
  } catch {
    return "";
  }
}

/** 安装元数据读取：拷贝装 = 目录内 installed.json；链接装 = `${dir}.installed.json` 兄弟文件。
 *  两个落点都探测（模式切换后旧元数据兜底），坏 JSON/缺失按空处理 */
function readInstallMeta(dir: string, linked: boolean): Record<string, unknown> {
  for (const p of linked
    ? [`${dir}.installed.json`, join(dir, "installed.json")]
    : [join(dir, "installed.json"), `${dir}.installed.json`]) {
    try {
      return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    } catch {
      /* 缺省：试下一个落点 */
    }
  }
  return {};
}

export function scanInstalledSync(): InstalledPlugin[] {
  const sig = cacheRootSignature();
  if (scanCache && scanCache.sig === sig) return scanCache.plugins;

  const records = readMarketplaceRecords();
  const mktNames = new Map(records.map((r) => [r.id, r.name]));
  const plugins: InstalledPlugin[] = [];
  const cacheDir = join(pluginsRootDir(), "cache");
  if (!existsSync(cacheDir)) {
    scanCache = { sig, plugins: [] };
    return plugins;
  }
  for (const mktId of readdirSync(cacheDir).sort()) {
    const mktDir = join(cacheDir, mktId);
    let names: string[];
    try {
      names = readdirSync(mktDir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      // 原子物化的 staging/backup 使用 "." 前缀：扫描窗口里不能把它们当成
      // 已装插件（否则并发 list_plugins 会短暂看到幽灵条目）
      if (name.startsWith(".")) continue;
      const dir = join(mktDir, name);
      // linked（符号链接安装）识别：lstat 不追随；stat 失败（并发卸载/链接悬空）按已消失处理
      let linked = false;
      let sourcePath: string | undefined;
      try {
        if (lstatSync(dir).isSymbolicLink()) {
          linked = true;
          sourcePath = readlinkSync(dir);
        }
        if (!statSync(dir).isDirectory()) continue; // 链接指向文件/已悬空：不算插件
      } catch {
        continue;
      }
      const pluginId = `${name}@${mktId}`;
      // 伪市场（「本地安装」）不在登记表里：身份固定、无"市场已移除"一说
      const isLocal = mktId === LOCAL_MKT_ID;
      // 安装元数据落点分模式：拷贝装在目录内 installed.json；
      // 链接装在 cache 条目的兄弟文件（写进源目录会污染用户仓库）。
      // 元数据必须在解析清单前读取：清单损坏时安装策略（不可卸载）仍须生效。
      const meta = readInstallMeta(dir, linked);
      const metaAuthPolicy =
        meta.authPolicy === "on_install" || meta.authPolicy === "on_use"
          ? meta.authPolicy
          : undefined;
      const metaInstallationPolicy =
        meta.installationPolicy === "USER_MANAGED" ||
        meta.installationPolicy === "DEFAULT_INSTALLED_UNREMOVABLE"
          ? meta.installationPolicy
          : undefined;
      try {
        const manifest = parsePluginManifest(dir);
        // 拷贝装的本地安装插件也带 sourcePath（installed.json 记录），"检查更新"据此重拷
        const metaSourcePath = !linked ? asString(meta.sourcePath) : undefined;
        const catalogName = asString(meta.catalogName);
        plugins.push({
          pluginId,
          mktId,
          mktName: isLocal ? LOCAL_MKT_NAME : (mktNames.get(mktId) ?? mktId),
          name: manifest.name,
          ...(catalogName ? { catalogName } : {}),
          version: asString(meta.version) ?? manifest.version,
          ...(typeof meta.revision === "string" && meta.revision ? { revision: meta.revision } : {}),
          ...(typeof meta.contentDigest === "string" && meta.contentDigest
            ? { contentDigest: meta.contentDigest }
            : {}),
          ...(metaAuthPolicy ? { authPolicy: metaAuthPolicy } : {}),
          ...(metaInstallationPolicy
            ? { installationPolicy: metaInstallationPolicy }
            : {}),
          installedAt: typeof meta.installedAt === "string" ? meta.installedAt : "",
          sourceMissing: !isLocal && !mktNames.has(mktId),
          ...(linked ? { linked: true, sourcePath } : {}),
          ...(!linked && metaSourcePath ? { sourcePath: metaSourcePath } : {}),
          enabled: isPluginEnabled(pluginId),
          manifest,
          diagnostics: manifest.diagnostics,
        });
      } catch (err) {
        plugins.push({
          pluginId,
          mktId,
          mktName: isLocal ? LOCAL_MKT_NAME : (mktNames.get(mktId) ?? mktId),
          name,
          version: "0.0.0",
          installedAt: "",
          ...(metaAuthPolicy ? { authPolicy: metaAuthPolicy } : {}),
          ...(metaInstallationPolicy
            ? { installationPolicy: metaInstallationPolicy }
            : {}),
          sourceMissing: !isLocal && !mktNames.has(mktId),
          enabled: isPluginEnabled(pluginId),
          manifest: {
            name,
            version: "0.0.0",
            manifestKind: "kova",
            root: dir,
            components: {},
            unsupported: [],
            diagnostics: [],
          },
          diagnostics: [err instanceof Error ? err.message : String(err)],
        });
      }
    }
  }
  scanCache = { sig, plugins };
  return plugins;
}

/** 设置页/协议清单：全部已装插件（含禁用与坏清单，diagnostics 随行） */
export function listInstalledPlugins(): InstalledPlugin[] {
  return scanInstalledSync().map((p) => ({ ...p }));
}

/** 合并链用：启用的插件，pluginId 稳定排序（同名遮蔽顺序确定） */
export function activePlugins(): InstalledPlugin[] {
  return scanInstalledSync().filter((p) => p.enabled);
}

/** Codex 插件的平台专属 MCP 配置：Windows 下优先同目录的 `<stem>.windows.json` */
function platformComponentPath(abs: string, platform: string): string {
  if (platform !== "win32" || !abs.toLowerCase().endsWith(".json")) return abs;
  const variant = `${abs.slice(0, -".json".length)}.windows.json`;
  return existsSync(variant) ? variant : abs;
}

/** 插件根内某类组件的全部绝对路径（再次包含性校验；声明顺序保留） */
export function resolvePluginComponents(
  manifest: PluginManifest,
  kind: PluginMultiComponentKind,
  platform: string = process.platform,
): string[] {
  const rootWithSep = manifest.root.endsWith(sep) ? manifest.root : manifest.root + sep;
  const out: string[] = [];
  for (const rel of pluginComponentPaths(manifest.components, kind)) {
    const abs = resolve(manifest.root, rel);
    if (abs.startsWith(rootWithSep)) {
      out.push(kind === "mcpServers" ? platformComponentPath(abs, platform) : abs);
    }
  }
  return out;
}

/** 单路径组件（panels/apps）或某类组件的第一个路径（兼容旧调用） */
export function resolvePluginComponent(
  manifest: PluginManifest,
  kind: PluginMultiComponentKind | "panels" | "apps",
): string | undefined {
  if (kind === "panels" || kind === "apps") {
    const rel = manifest.components[kind];
    if (!rel) return undefined;
    const abs = resolve(manifest.root, rel);
    const rootWithSep = manifest.root.endsWith(sep) ? manifest.root : manifest.root + sep;
    return abs.startsWith(rootWithSep) ? abs : undefined;
  }
  return resolvePluginComponents(manifest, kind)[0];
}

// ---------------------------------------------------------------------------
// 图标解析（载荷直接给可显示的 src：远程 URL 原样，本地文件读成 data URL）
// ---------------------------------------------------------------------------

const ICON_MAX_BYTES = 256 * 1024;

const ICON_MIME: Readonly<Record<string, string>> = {
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
};

export function readIconDataUrl(abs: string): string | undefined {
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > ICON_MAX_BYTES || st.size === 0) return undefined;
    const ext = abs.split(".").pop()?.toLowerCase() ?? "";
    const mime = ICON_MIME[ext];
    if (!mime) return undefined;
    return `data:${mime};base64,${readFileSync(abs).toString("base64")}`;
  } catch {
    return undefined;
  }
}

/**
 * 插件清单图标 → 可显示 src：http(s)/data URL 原样返回；相对路径按插件根做
 * 包含性校验后读文件转 data URL（webview CSP img-src 已含 data:/https:）。
 */
export function resolvePluginIconDataUrl(manifest: PluginManifest): string | undefined {
  const icon = manifest.icon;
  if (!icon) return undefined;
  if (/^(https?:|data:)/i.test(icon)) return icon;
  const abs = resolve(manifest.root, icon);
  const rootWithSep = manifest.root.endsWith(sep) ? manifest.root : manifest.root + sep;
  if (!abs.startsWith(rootWithSep)) return undefined;
  return readIconDataUrl(abs);
}

// ---------------------------------------------------------------------------
// 运行时钩子读取（hooks.ts 的 matchingHooks 每次调用；文件签名缓存兜底）
// ---------------------------------------------------------------------------

type HookCacheEntry = {
  sig: string;
  /** 未展开的原始条目：占位符按每次读取的工作区上下文现算 */
  raw: PluginHookEntry[];
  /** 文件解析诊断（与工作区无关，随缓存复用） */
  parseDiagnostics: string[];
};

const hookCache = new Map<string, HookCacheEntry>();

function fileSignature(path: string): string {
  try {
    const st = statSync(path);
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return "";
  }
}

/** 读插件 hooks（多文件 + manifest 内联；按签名缓存原始条目与解析诊断） */
function loadPluginHookEntries(plugin: InstalledPlugin): HookCacheEntry | undefined {
  const files = resolvePluginComponents(plugin.manifest, "hooks");
  const inline = plugin.manifest.components.hooksInline ?? [];
  if (files.length === 0 && inline.length === 0) return undefined;
  const sig = [
    ...files.map((file) => fileSignature(file)),
    inline.length ? JSON.stringify(inline) : "",
    plugin.manifest.agentSchemaVersion ?? "",
  ].join("|");
  const cached = hookCache.get(plugin.pluginId);
  if (cached && cached.sig === sig) return cached;
  const parseDiagnostics: string[] = [];
  const raw: PluginHookEntry[] = [];
  // 多文件/内联混排时，解析器内部的 hook-N 会重复；只有多来源才重编号成
  // `${pluginId}:${sourceKey}:${n}`。单来源保留原 id，兼容既有详情/测试。
  const singleSource = files.length === 1 && inline.length === 0;
  const append = (sourceKey: string, entries: PluginHookEntry[]): void => {
    entries.forEach((entry, index) => {
      raw.push(
        singleSource
          ? entry
          : { ...entry, id: `${plugin.pluginId}:${sourceKey}:${index}` },
      );
    });
  };
  const expectedSchema = plugin.manifest.agentSchemaVersion;
  files.forEach((file, fileIndex) => {
    append(
      `f${fileIndex}`,
      readPluginHooksFile(
        file,
        plugin.pluginId,
        plugin.name,
        parseDiagnostics,
        expectedSchema,
      ),
    );
  });
  inline.forEach((value, inlineIndex) => {
    append(
      `i${inlineIndex}`,
      readPluginHooksValue(
        value,
        plugin.pluginId,
        plugin.name,
        parseDiagnostics,
        expectedSchema,
      ),
    );
  });
  const entry: HookCacheEntry = { sig, raw, parseDiagnostics };
  hookCache.set(plugin.pluginId, entry);
  for (const d of parseDiagnostics) logErr(`plugin ${plugin.pluginId}:`, d);
  return entry;
}

/**
 * 单个插件的 hooks（命令已展开；文件解析走签名缓存，展开按本次 workspace 现算）。
 * 展开结果依赖调用时的会话工作区，不能连同缓存一起固化——同一插件在不同工作区
 * 里 ${WORKSPACE} 必须得到不同路径；详情读模型与运行时也共用这条规则。
 * 解析诊断随缓存复用，占位符诊断按本次上下文现算（工作区就绪后不再误报）。
 */
export function listPluginHookEntriesWithDiagnostics(
  plugin: InstalledPlugin,
  workspace?: string,
): {
  hooks: PluginHookEntry[];
  /** 文件解析诊断（坏 JSON / 未知事件）：与工作区无关，详情页展示 */
  diagnostics: string[];
  /** 占位符展开诊断：只对本次上下文有意义，运行时/测试消费，不随详情页展示 */
  expansionDiagnostics: string[];
} {
  const cached = loadPluginHookEntries(plugin);
  if (!cached) return { hooks: [], diagnostics: [], expansionDiagnostics: [] };
  const ctx = {
    root: plugin.manifest.root,
    // 所有插件（原生与兼容）统一提供 PLUGIN_DATA / *_PLUGIN_DATA 展开值；
    // 目录在首次使用/启动时创建（hooks.ts / mcp-manager）。
    dataRoot: pluginDataRootFor(plugin.pluginId),
    ...(workspace ? { workspace } : {}),
  };
  const diagnostics = [...cached.parseDiagnostics];
  if (
    !pluginShellAllowed(plugin.manifest) &&
    cached.raw.some((h) => h.type !== "mcp_tool")
  ) {
    diagnostics.push(
      "hooks: 插件 permissions 未允许 shell（缺少 permissions.shell=true），命令型 hooks 运行时不会执行；mcp_tool 钩子不受影响",
    );
  }
  const expansionDiagnostics: string[] = [];
  const hooks: PluginHookEntry[] = [];
  for (const h of cached.raw) {
    let usedBun = false;
    const pushMissing = (tokens: string[]) => {
      for (const token of tokens) {
        const msg = `hooks ${h.id}: 占位符 ${token} 无法展开（缺少展开上下文）`;
        if (!expansionDiagnostics.includes(msg)) expansionDiagnostics.push(msg);
      }
    };
    // 命令串按工作区/插件根展开占位符：第三方 hooks.json 普遍用
    // ${CLAUDE_PLUGIN_ROOT} 定位自带脚本（Claude Code 由宿主注入同名环境变量），
    // ${WORKSPACE} 则指向当前会话工作区。不展开的话命令原样交给 shell，
    // spawn 因路径不存在而失败——而 spawn 失败是静默放行的，症状是插件
    // 「装了但没反应」且无任何日志。
    const cmd = expandPluginValue(h.command, ctx);
    usedBun = usedBun || cmd.usedBun;
    pushMissing(cmd.missing);
    const args = h.args?.map((a) => {
      const r = expandPluginValue(a, ctx);
      usedBun = usedBun || r.usedBun;
      pushMissing(r.missing);
      return r.value;
    });
    hooks.push({
      ...h,
      command: cmd.value,
      ...(args ? { args } : {}),
      ...(usedBun ? { usedBun: true } : {}),
    });
  }
  return { hooks, diagnostics, expansionDiagnostics };
}

/** 单个插件声明的 hooks（含 enabled:false 的条目；详情页据此展示停用项） */
export function listPluginHookEntries(
  plugin: InstalledPlugin,
  workspace?: string,
): PluginHookEntry[] {
  return listPluginHookEntriesWithDiagnostics(plugin, workspace).hooks;
}

/** 生效插件里已启用的 hooks（合并链入口，同事件/matcher 过滤在 hooks.ts 侧做）。
 *  运行时额外带 pluginRoot：Claude 生态脚本常用不带花括号的
 *  `$CLAUDE_PLUGIN_ROOT`（宿主注入的 env），占位符展开只认 `${...}`。根目录只
 *  进运行时条目，不随插件详情负载发给 UI/远程。 */
export function activePluginHooks(workspace?: string): PluginHookEntry[] {
  return activePlugins()
    .flatMap((plugin) => {
      // Codex / Agent Plugins 与原生 v2 hook 以插件根为进程 cwd（相对脚本/资源
      // 按此找），并注入 PLUGIN_ROOT / PLUGIN_DATA；Claude / 原生 v1 保持工作区 cwd。
      const rootCwd =
        plugin.manifest.manifestKind === "codex" ||
        plugin.manifest.manifestKind === "agent" ||
        (plugin.manifest.manifestKind === "kova" &&
          plugin.manifest.schemaVersion === 2);
      const shellAllowed = pluginShellAllowed(plugin.manifest);
      return listPluginHookEntries(plugin, workspace)
        // 显式 permissions 未允许 shell 时拒绝命令型 hooks；mcp_tool 不起子进程，保留
        .filter((h) => shellAllowed || h.type === "mcp_tool")
        .map((h) => ({
          ...h,
          pluginId: plugin.pluginId,
          pluginRoot: plugin.manifest.root,
          pluginDataRoot: pluginDataRootFor(plugin.pluginId),
          ...(rootCwd ? { cwd: plugin.manifest.root } : {}),
        }));
    })
    .filter((h) => h.enabled);
}

// ---------------------------------------------------------------------------
// UI 面板声明（panels.json 读模型 + 入口资产解析；签名缓存同 hooks 链）
// ---------------------------------------------------------------------------

const panelCache = new Map<string, { sig: string; panels: PluginPanelDecl[] }>();

/** 插件声明的 UI 面板清单（未声明返回空；单条坏形状在解析层已跳过并记诊断） */
export function readPluginPanels(plugin: InstalledPlugin): PluginPanelDecl[] {
  const file = resolvePluginComponent(plugin.manifest, "panels");
  if (!file) return [];
  const sig = fileSignature(file);
  const cached = panelCache.get(plugin.pluginId);
  if (cached && cached.sig === sig) return cached.panels;
  const diagnostics: string[] = [];
  const panels = readPluginPanelsFile(file, plugin.manifest.root, diagnostics);
  panelCache.set(plugin.pluginId, { sig, panels });
  for (const d of diagnostics) logErr(`plugin ${plugin.pluginId}:`, d);
  return panels;
}

/** 面板图标 → 可显示 src（远程/data 原样；本地读文件 data URL），与清单图标同语义 */
export function resolvePanelIconDataUrl(
  manifest: PluginManifest,
  icon: string,
): string | undefined {
  if (/^(https?:|data:)/i.test(icon)) return icon;
  const abs = resolve(manifest.root, icon);
  const rootWithSep = manifest.root.endsWith(sep) ? manifest.root : manifest.root + sep;
  if (!abs.startsWith(rootWithSep)) return undefined;
  return readIconDataUrl(abs);
}

/**
 * 入口 HTML 上限：单文件构建（依赖全部内联）的合理天花板，超限视为坏插件。
 * Univer 级办公引擎单文件 10-20MB 是常态（office 插件三引擎合一），32MB 起评。
 */
const PANEL_ASSET_MAX_BYTES = 32 * 1024 * 1024;

export type PluginPanelAsset = {
  base64: string;
  /** 文件签名（mtime+size）：前端 rev 协商与 iframe 重载判据 */
  rev: string;
};

/**
 * 读某已装且启用面板的入口 HTML（get_plugin_panel_asset 与 open_plugin_panel
 * 存在性校验共用一条定位链）。未装/禁用/面板不存在/入口缺失返回 undefined；
 * 超限抛错（调用方转成协议错误）。
 */
export function readPluginPanelAsset(
  pluginId: string,
  panelId: string,
): PluginPanelAsset | undefined {
  const found = findEnabledPluginPanel(pluginId, panelId);
  if (!found) return undefined;
  const { plugin, panel } = found;
  const abs = resolve(plugin.manifest.root, panel.entry);
  const rootWithSep = plugin.manifest.root.endsWith(sep) ? plugin.manifest.root : plugin.manifest.root + sep;
  if (!abs.startsWith(rootWithSep)) return undefined;
  let st;
  try {
    st = statSync(abs);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size === 0) return undefined;
  if (st.size > PANEL_ASSET_MAX_BYTES) {
    throw new Error(
      `plugin panel asset too large (> ${PANEL_ASSET_MAX_BYTES} bytes): ${pluginId}/${panelId}`,
    );
  }
  return {
    base64: readFileSync(abs).toString("base64"),
    rev: `${Math.round(st.mtimeMs)}:${st.size}`,
  };
}

/**
 * 面板入口的轻量指纹（宿主轮询自动重载判据）：与 readPluginPanelAsset 同一定位链，
 * 只 stat 不读文件。linked 一并带回——宿主只对链接安装（dev 模式）的面板做自动重载，
 * 拷贝装的正常用户不该被无预警换页内容。
 */
export function readPluginPanelRev(
  pluginId: string,
  panelId: string,
): { rev: string; linked: boolean } | undefined {
  const found = findEnabledPluginPanel(pluginId, panelId);
  if (!found) return undefined;
  const { plugin, panel } = found;
  const abs = resolve(plugin.manifest.root, panel.entry);
  const rootWithSep = plugin.manifest.root.endsWith(sep) ? plugin.manifest.root : plugin.manifest.root + sep;
  if (!abs.startsWith(rootWithSep)) return undefined;
  try {
    const st = statSync(abs);
    if (!st.isFile()) return undefined;
    return { rev: `${Math.round(st.mtimeMs)}:${st.size}`, linked: plugin.linked === true };
  } catch {
    return undefined;
  }
}

/** 定位已装且启用插件的面板声明（open_plugin_panel 工具的校验入口） */
export function findEnabledPluginPanel(
  pluginId: string,
  panelId: string,
): { plugin: InstalledPlugin; panel: PluginPanelDecl } | undefined {
  const plugin = scanInstalledSync().find((p) => p.pluginId === pluginId && p.enabled);
  if (!plugin) return undefined;
  const panel = readPluginPanels(plugin).find((p) => p.id === panelId);
  return panel ? { plugin, panel } : undefined;
}

// ---------------------------------------------------------------------------
// 市场/安装操作（写路径）
// ---------------------------------------------------------------------------

export function invalidateCaches(): void {
  scanCache = undefined;
  hookCache.clear();
  panelCache.clear();
  pluginsStateVersion += 1;
}

/**
 * 插件状态版本号：开关/安装/卸载/市场移除都会递增。MCP loadSync 把它并入
 * 文件签名——插件层缓存失效不能只靠文件 mtime（开关翻转不改任何文件）。
 */
let pluginsStateVersion = 0;

export function currentPluginsStateVersion(): number {
  return pluginsStateVersion;
}

/** 测试钩子：清内存缓存与 kv 装载（不删磁盘文件） */
export function resetPluginsForTest(): void {
  enabledState = { disabled: {} };
  stateLoad = undefined;
  scanCache = undefined;
  hookCache.clear();
  panelCache.clear();
}
