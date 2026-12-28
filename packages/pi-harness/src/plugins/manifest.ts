/**
 * 插件清单解析与生态兼容规范化（纯函数，无运行时状态）：
 * 清单三态探测（.kova-plugin / .claude-plugin / .codex-plugin）、组件路径
 * 包含性校验、hooks 文件形状判定与读取。市场/安装的写路径见 marketplaces.ts，
 * 运行时启停与扫描缓存见 store.ts，市场登记表见 registry.ts。
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import type { HookConfig, HookEventName } from "../agent/hooks";
import { pluginDepsStatus } from "./plugin-deps";
import { selectPluginManifest } from "./compat";
import { SUPPORTED_AGENT_PLUGIN_SCHEMA_VERSIONS } from "./compat/types";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 清单探测来源：kova 原生，或生态清单规范化而来 */
export type PluginManifestKind = "kova" | "codex" | "claude" | "cursor" | "agent";

/** 可多实例的组件种类（生态清单支持字符串数组：多个 skills/命令目录、多个 hooks 文件） */
export type PluginMultiComponentKind =
  | "skills"
  | "mcpServers"
  | "hooks"
  | "subagents"
  | "commands";

/** 规范化后的组件相对路径（全部经过包含性校验；未声明/非法的不出现） */
export type PluginComponents = {
  skills?: string[];
  mcpServers?: string[];
  /** Codex 清单内联 mcpServers 对象（路径声明之外的另一种形状） */
  mcpServersInline?: Record<string, unknown>;
  hooks?: string[];
  /** Codex 清单内联 hooks（HooksFile 对象或对象数组） */
  hooksInline?: unknown[];
  subagents?: string[];
  /** 自定义命令目录（*.md 提示词模板；形状见 commands/commands.ts） */
  commands?: string[];
  /** UI 面板声明文件（JSON 数组，形状见 readPluginPanelsFile） */
  panels?: string;
  /** Codex apps 声明路径（当前只记诊断，不加载） */
  apps?: string;
};

export type PluginConfigFieldType = "string" | "secret" | "enum" | "boolean";

/**
 * 插件装后配置字段声明（清单 `config` 块规范化产物）。
 *
 * 值由平台统一存储与注入（非敏感进 kv 并合并进插件 MCP 进程 env；secret 进
 * hostdb 密钥库并自动建 MCP/技能两层绑定），插件不再自行读配置文件或钥匙串。
 */
export type PluginConfigField = {
  /** 稳定 id（插件内唯一；密钥名 `plugin.<pluginId>.<key>` 与 kv 键都用它） */
  key: string;
  /** 展示名 */
  title: string;
  description?: string;
  type: PluginConfigFieldType;
  /** enum 的候选值 */
  options?: string[];
  /** 必填：缺值时 configState = missing，装后自动弹配置弹窗 */
  required?: boolean;
  /** 非敏感字段的缺省值（secret 类型禁止给 default） */
  default?: string;
  /** 注入插件 MCP 进程的环境变量名（非敏感直接进 env；secret 走密钥绑定） */
  env?: string;
  /** 注入 http 服务器请求头的头名（secret 专用；走 mcp-secrets headers 绑定通道） */
  header?: string;
  /** 兼容生态别名 env：同一配置值同时注入这些环境变量名（如 Codex/Claude 的 OPTION 命名） */
  envAliases?: string[];
};

/** 插件展示/发现元数据（interface / extensions.com.openai.interface 归一产物） */
export type PluginInterfaceMeta = {
  displayName?: string;
  shortDescription?: string;
  longDescription?: string;
  developerName?: string;
  category?: string;
  capabilities?: string[];
  websiteURL?: string;
  privacyPolicyURL?: string;
  termsOfServiceURL?: string;
  supportURL?: string;
  defaultPrompt?: string[];
  brandColor?: string;
  composerIcon?: string;
  logo?: string;
  logoDark?: string;
  screenshots?: string[];
};

/** App / Connector 声明（.app.json / apps 文件的归一产物） */
export type PluginAppBinding = {
  name: string;
  /** 连接器 / App 身份：Codex 为 id，MiniMax 风格为 provider */
  id?: string;
  provider?: string;
  sourcePath: string;
};

/** 原生 v2 Host Binding：声明式请求复用宿主已实现能力（不携带实现） */
export type PluginHostBinding = {
  schemaVersion: 1;
  bindingId: string;
  logicalToolName: string;
  hostCapability: { id: string; version: number };
  requiredSkills: string[];
  allowedSurfaces: ["interactive"];
  sourcePath: string;
};

/** 原生配置权限声明（安装前审查；默认拒绝未声明项） */
export type PluginPermissions = {
  filesystem?: {
    workspaceRead?: boolean;
    workspaceWrite?: boolean;
    pluginData?: boolean;
  };
  network?: { hosts?: string[] };
  shell?: boolean;
  secrets?: string[];
};

/** Showcases 展示条目（showcases.json） */
export type PluginShowcaseItem = {
  id: string;
  text: string;
  query: string;
  media?: {
    type: "image" | "video";
    path: string;
    posterPath?: string;
    alt?: string;
  };
};
export type PluginShowcaseDecl = {
  schemaVersion: 1;
  items: PluginShowcaseItem[];
};

/** 结构化诊断（字符串 diagnostics 保留兼容） */
export type PluginDiagnostic = {
  code: string;
  severity: "error" | "warning" | "unsupported" | "info";
  message: string;
  source?: string;
  params?: Record<string, unknown>;
};

export type PluginManifest = {
  /** 原生规范版本：缺省 = 1（旧清单）；2 = 原生 v2 */
  schemaVersion?: 1 | 2;
  /** 稳定标识（ASCII，且须与目录名一致）：pluginId、cache 路径与状态键都用它 */
  name: string;
  /** 展示名（可中文）：UI 优先显示；缺省回退 name */
  displayName?: string;
  version: string;
  description?: string;
  author?: { name?: string; url?: string };
  icon?: string;
  category?: string;
  keywords?: string[];
  homepage?: string;
  license?: string;
  manifestKind: PluginManifestKind;
  /** 插件根（绝对路径；安装后即 cache 目录） */
  root: string;
  components: PluginComponents;
  /** 装后配置字段声明（无声明或缺省 = 插件无需配置） */
  config?: PluginConfigField[];
  /** interface / extensions.com.openai.interface 归一后的完整展示元数据 */
  interfaceMeta?: PluginInterfaceMeta;
  /** Apps / Connector 绑定声明 */
  apps?: PluginAppBinding[];
  /** 安装后引导技能（SKILL.md 相对路径） */
  onboardingSkill?: string;
  /** 引导技能在清单技能组件里的规范化名字（解析派生，不写回清单） */
  onboardingSkillName?: string;
  /** Agent Plugins 便携清单版本（如 1.0.0/1.1.0；组件 $schema 校验用） */
  agentSchemaVersion?: string;
  /** 示例问题（≤3；Showcase 缺省时的详情页回退） */
  exampleQueries?: string[];
  /** Showcases 配置路径（相对插件根，原生/兼容可选） */
  showcasesPath?: string;
  /** Showcases 解析结果（原文缺省/为空时不出现） */
  showcases?: PluginShowcaseDecl;
  /** 原生 v2 Host Bindings（仅 kova 原生允许） */
  hostBindings?: PluginHostBinding[];
  /** MiniApp 清单路径（原生解析/展示；运行宿主后续里程碑） */
  miniappPath?: string;
  /** 原生 v2 权限声明 */
  permissions?: PluginPermissions;
  /** 结构化诊断（与 diagnostics 并行输出，兼容旧调用方） */
  structuredDiagnostics?: PluginDiagnostic[];
  /** 生态清单里 v1 不支持的组件（agents 等），提示性诊断 */
  unsupported: string[];
  /** 清单级诊断（未知字段、组件路径不存在等；不阻断安装） */
  diagnostics: string[];
};

export type InstalledPlugin = {
  pluginId: string;
  mktId: string;
  mktName: string;
  name: string;
  /** 市场目录条目名（清单 name 与条目名可以不同；用于更新时定位条目） */
  catalogName?: string;
  version: string;
  /** git 来源的短 revision（目录来源为内容签名，仅展示用） */
  revision?: string;
  installedAt: string;
  /** 内容摘要（安装时校验计算；链接安装或旧元数据缺省） */
  contentDigest?: string;
  /** 市场条目的认证策略（Codex policy.authentication；旧条目缺省） */
  authPolicy?: "on_install" | "on_use";
  /** 市场安装策略（官方预装 DEFAULT 不可卸载；旧条目缺省） */
  installationPolicy?: "USER_MANAGED" | "DEFAULT_INSTALLED_UNREMOVABLE";
  /** 来源市场已不在登记表中（插件保留可用，仅无更新通道） */
  sourceMissing: boolean;
  /** 链接安装（dev 模式，目录市场专属）：cache 条目是指向源目录的符号链接，
   *  读路径全部实时命中源码——改完插件重建产物即可生效，无需再走市场安装 */
  linked?: boolean;
  /** 源目录绝对路径：linked 项为链接目标；本地安装（拷贝）项为 installed.json 记录的来源 */
  sourcePath?: string;
  enabled: boolean;
  manifest: PluginManifest;
  diagnostics: string[];
};

export type MarketplaceType = "directory" | "git";

export type MarketplaceRecord = {
  id: string;
  /** 市场名（marketplace.json 的 name；解析前用 id 兜底） */
  name: string;
  type: MarketplaceType;
  /** directory：市场根绝对路径 */
  path?: string;
  /** git：仓库地址（clone 到 repos/<id>/） */
  repo?: string;
  /** git：克隆分支（缺省 = 仓库默认分支；内置市场固定 main） */
  branch?: string;
  /**
   * 市场 source 的解析根：manifest 在 `.agents/plugins/` / `.claude-plugin/`
   * 等布局下时，source 相对的是布局上层的市场根（可能与登记路径不同）。
   * 缺省回退 path / repo 工作副本。
   */
  sourceBase?: string;
  /** 内置市场（官方 kova-plugins / Codex personal 自动发现）：不可移除 */
  builtin?: boolean;
  addedAt: string;
  lastRefresh?: string;
};

/** 市场条目 source 的远程 git 形态（Codex `git` / `git-subdir` / `url`） */
export type CatalogGitSource = {
  kind: "git";
  url: string;
  /** 仓库内子目录（缺省 = 仓库根） */
  path?: string;
  /** 分支/标签 */
  ref?: string;
  /** 固定 commit（7-40 位 hex） */
  sha?: string;
};

export type CatalogPluginEntry = {
  name: string;
  /** 展示名（可中文）；目录未声明时回退读插件清单的 displayName */
  displayName?: string;
  version?: string;
  description?: string;
  icon?: string;
  category?: string;
  keywords?: string[];
  /** 相对市场根的插件目录（本地 source）；git source 时为仓库内子目录 */
  path: string;
  /** 远程 git source；缺省 = 本地 source（path 相对市场根） */
  source?: CatalogGitSource;
  /** Codex policy.authentication：安装时授权 / 使用时授权 */
  authPolicy?: "on_install" | "on_use";
  /** 安装策略（Codex policy.installation）：默认资产管理 / 官方预装不可卸载 */
  installationPolicy?: "USER_MANAGED" | "DEFAULT_INSTALLED_UNREMOVABLE";
  /** 分发目标（policy.deliveryTargets）：缺省视为仅 desktop */
  deliveryTargets?: Array<"desktop" | "cloud">;
};

export type MarketplaceCatalog = {
  name: string;
  displayName?: string;
  plugins: CatalogPluginEntry[];
  /** 目录解析诊断（不支持的 source 类型、被跳过的条目等） */
  diagnostics?: string[];
};

export type MarketplaceCatalogCache = {
  catalog: MarketplaceCatalog;
  /** git 来源的短 revision */
  revision?: string;
  /** 市场 source 解析根（同 MarketplaceRecord.sourceBase） */
  sourceBase?: string;
  readAt: string;
};

// ---------------------------------------------------------------------------
// 路径解析（测试经 PI_PLUGINS_DIR 钉住；生产从 PI_DB_PATH 同级推导）
// ---------------------------------------------------------------------------

export function pluginsRootDir(): string {
  if (process.env.PI_PLUGINS_DIR) return resolve(process.env.PI_PLUGINS_DIR);
  const db = process.env.PI_DB_PATH;
  if (db) return join(resolve(db), "..", "plugins");
  return join(homedir(), ".kova", "plugins");
}

export function marketplacesFilePath(): string {
  return join(pluginsRootDir(), "marketplaces.json");
}

export function installedPluginDir(mktId: string, name: string): string {
  return join(pluginsRootDir(), "cache", mktId, name);
}

/** 插件数据目录（Codex `PLUGIN_DATA` 语义；跨插件更新持久） */
export function pluginDataRootFor(pluginId: string): string {
  const safe = pluginId.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(pluginsRootDir(), "plugin-data", safe);
}

/**
 * AI 脚手架的专属 dev 市场（plugins_scaffold 落盘目标）：固定在本机插件根下，
 * 首次 scaffold 时自动登记为 directory 市场，之后用户在市场 UI 一键刷新安装。
 */
export function devMarketplaceDir(): string {
  return join(pluginsRootDir(), "dev-marketplace");
}

/**
 * 「本地安装」内置伪市场：不经登记，直接把任意含清单的插件目录物化到
 * cache/local/<name>/，身份仍是 `name@local`。登记表里没有它的记录（不参与
 * add/remove/refresh），目录视图由已装 local 条目现场合成（见 buildLocalCatalog）；
 * "更新" = 从 installed.json 记的 sourcePath 重新拷贝。
 */
export const LOCAL_MKT_ID = "local";
export const LOCAL_MKT_NAME = "本地安装";

// ---------------------------------------------------------------------------
// 清单解析与生态兼容规范化
// ---------------------------------------------------------------------------

export const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
/** Codex 生态名字：大小写字母/数字/`._-`，但点只能作为分隔符（不允许开头/结尾/连续点） */
const ECOSYSTEM_NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const AGENT_PLUGIN_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;

/** 组件字段 → 规范化后的路径数组（未声明返回空数组） */
export function pluginComponentPaths(
  components: PluginComponents,
  kind: PluginMultiComponentKind,
): string[] {
  const value = components[kind];
  return Array.isArray(value) ? value : [];
}

/** 组件路径解析的公共入口（供 store/mcp/skills/commands/subagents 共同使用） */
export function pluginComponentRelPath(
  components: PluginComponents,
  kind: PluginMultiComponentKind,
): string | undefined {
  return pluginComponentPaths(components, kind)[0];
}

function ecosystemNameError(name: string): string | undefined {
  if (!ECOSYSTEM_NAME_RE.test(name)) return "name 只能包含 ASCII 字母、数字、`_`、`-`、`.`";
  if (name === "." || name === ".." || name.includes("..")) return "name 的点必须分隔非空片段";
  if (name.startsWith(".") || name.endsWith(".")) return "name 不能以点开头或结尾";
  return undefined;
}

function agentPluginNameError(name: string): string | undefined {
  if (name.length > 64) return "name 不能超过 64 字符";
  if (name.includes("--") || name.includes("..")) return "name 不能包含 `--` 或 `..`";
  if (!AGENT_PLUGIN_NAME_RE.test(name)) {
    return "name 只能包含小写字母、数字、`.`、`-`，且首尾必须是字母或数字";
  }
  return undefined;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/**
 * 组件相对路径包含性校验：拒绝绝对路径与 ".." 逃逸。返回规整后的相对路径
 * （正斜杠、去 "./" 前缀）；非法返回 undefined 并记诊断。
 */
export function containedRelPath(
  root: string,
  raw: string,
  label: string,
  diagnostics: string[],
): string | undefined {
  const trimmed = raw.trim().replace(/^\.\//, "").replace(/[\\/]+$/, "");
  if (!trimmed) {
    diagnostics.push(`${label}: 组件路径为空`);
    return undefined;
  }
  if (isAbsolute(trimmed) || trimmed.split(/[\\/]/).includes("..")) {
    diagnostics.push(`${label}: 组件路径必须相对且不得逃逸插件根（"${raw}"）`);
    return undefined;
  }
  const abs = resolve(root, trimmed);
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  if (abs !== root && !abs.startsWith(rootWithSep)) {
    diagnostics.push(`${label}: 组件路径逃逸插件根（"${raw}"）`);
    return undefined;
  }
  return trimmed.split("\\").join("/");
}

/** 目录存在性探测（默认路径兜底用） */
function dirExists(root: string, rel: string): boolean {
  const p = resolve(root, rel);
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  return existsSync(p) && statSync(p).isDirectory() && p.startsWith(rootWithSep);
}

function fileExists(root: string, rel: string): boolean {
  const p = resolve(root, rel);
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  return existsSync(p) && statSync(p).isFile() && p.startsWith(rootWithSep);
}

// ---------------------------------------------------------------------------
// 装后配置字段（kova 清单 config 块 / codex interface.userConfig）规范化
// ---------------------------------------------------------------------------

const PLUGIN_CONFIG_LIMIT = 16;
const PLUGIN_CONFIG_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** env 名：与 mcp-secrets 的 ENV 名同款（值将成为子进程环境变量名） */
const PLUGIN_CONFIG_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** header 名：RFC 7230 token（与 mcp-secrets 的 HEADER_NAME_RE 同款，允许连字符） */
const PLUGIN_CONFIG_HEADER_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;

const CONFIG_TYPE_ALIASES: Record<string, PluginConfigFieldType> = {
  string: "string",
  text: "string",
  url: "string",
  password: "secret",
  secret: "secret",
  token: "secret",
  apikey: "secret",
  enum: "enum",
  select: "enum",
  boolean: "boolean",
  bool: "boolean",
};

type ConfigNormalizeOptions = {
  /** 缺省注入 env 前缀（如 KOVA_PLUGIN_OPTION_ / CODEX_PLUGIN_OPTION_）
   *  指定后，未写 env/header 的字段自动派生 `${prefix}${KEY}`，不再丢弃 */
  defaultEnvPrefix?: string;
  /** 兼容同义 env 前缀（如 CLAUDE_PLUGIN_OPTION_）：与主 env 同时注入 */
  altEnvPrefixes?: string[];
};

/**
 * 归一配置声明。source 标签用于诊断（kova=config / codex=userConfig）。
 * 非法整条丢弃并记诊断（不阻断安装）；返回 undefined = 无有效声明。
 * 生态形状宽容解析：数组或「key → 字段」映射均可，type 同义词归一
 * （password/token/apikey/secret + sensitive:true → secret、select → enum、
 * bool/boolean → boolean）。未写 env/header 时按 options 派生默认 OPTION 环境变量。
 */
function normalizePluginConfig(
  raw: unknown,
  source: string,
  diagnostics: string[],
  options: ConfigNormalizeOptions = {},
): PluginConfigField[] | undefined {
  const items: unknown[] = Array.isArray(raw)
    ? raw
    : isRecord(raw)
      ? Object.entries(raw).map(([key, v]) => ({ ...(isRecord(v) ? v : {}), key }))
      : [];
  if (items.length === 0) {
    if (raw !== undefined) diagnostics.push(`${source}: 应为字段数组，已忽略`);
    return undefined;
  }
  if (items.length > PLUGIN_CONFIG_LIMIT) {
    diagnostics.push(`${source}: 字段数超过上限 ${PLUGIN_CONFIG_LIMIT}，截断`);
    items.length = PLUGIN_CONFIG_LIMIT;
  }
  const out: PluginConfigField[] = [];
  const seen = new Set<string>();
  for (const [i, item] of items.entries()) {
    if (!isRecord(item)) {
      diagnostics.push(`${source}[${i}]: 必须是对象，已忽略`);
      continue;
    }
    const key = asString(item.key) ?? asString(item.name) ?? asString(item.id);
    if (!key) {
      diagnostics.push(`${source}[${i}]: 缺少 key，已忽略`);
      continue;
    }
    if (!PLUGIN_CONFIG_KEY_RE.test(key)) {
      diagnostics.push(`${source}.${key}: key 需匹配 ${PLUGIN_CONFIG_KEY_RE.source}，已忽略`);
      continue;
    }
    if (seen.has(key)) {
      diagnostics.push(`${source}.${key}: key 重复，已忽略`);
      continue;
    }
    const rawType = asString(item.type)?.toLowerCase();
    let type: PluginConfigFieldType =
      (rawType && CONFIG_TYPE_ALIASES[rawType]) || "string";
    // Codex/MiniMax 风格的 sensitive:true 归一为 secret（显式 enum 仍保留）
    if (item.sensitive === true && type !== "enum") type = "secret";
    const enumOptions = Array.isArray(item.options)
      ? item.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
      : undefined;
    if (type === "enum" && (!enumOptions || enumOptions.length === 0)) {
      diagnostics.push(`${source}.${key}: enum 类型必须给 options，已忽略`);
      continue;
    }
    const title = asString(item.title) ?? asString(item.label) ?? key;
    const description = asString(item.description);
    let env = asString(item.env);
    const header = asString(item.header);
    const rawDefault = item.default;
    let def =
      typeof rawDefault === "string"
        ? asString(rawDefault)
        : typeof rawDefault === "boolean"
          ? String(rawDefault)
          : typeof rawDefault === "number" && Number.isFinite(rawDefault)
            ? String(rawDefault)
            : undefined;
    if (def && type === "secret") {
      diagnostics.push(`${source}.${key}: secret 类型禁止 default，已丢弃`);
      def = undefined;
    }
    if (def && type === "enum" && enumOptions && !enumOptions.includes(def)) {
      diagnostics.push(`${source}.${key}: default 不在 options 内，已丢弃`);
      def = undefined;
    }
    if (def && type === "boolean" && def !== "true" && def !== "false") {
      diagnostics.push(`${source}.${key}: boolean 的 default 只能是 true/false，已丢弃`);
      def = undefined;
    }
    // 注入目标：显式 env/header 优先；未声明时按生态约定派生默认 OPTION env
    const keyEnvSegment = key.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
    let envAliases: string[] = [];
    if (!env && !header) {
      if (options.defaultEnvPrefix) {
        env = `${options.defaultEnvPrefix}${keyEnvSegment}`;
        envAliases = (options.altEnvPrefixes ?? [])
          .map((prefix) => `${prefix}${keyEnvSegment}`)
          .filter((name) => name !== env);
      } else {
        diagnostics.push(`${source}.${key}: 缺少 env 或 header（配置值需要注入目标），已忽略`);
        continue;
      }
    }
    if (env && !PLUGIN_CONFIG_ENV_RE.test(env)) {
      diagnostics.push(`${source}.${key}: env 名需匹配 ${PLUGIN_CONFIG_ENV_RE.source}，已忽略`);
      continue;
    }
    if (header && !PLUGIN_CONFIG_HEADER_RE.test(header)) {
      diagnostics.push(`${source}.${key}: header 名需为合法 HTTP 头名（RFC 7230 token），已忽略`);
      continue;
    }
    seen.add(key);
    out.push({
      key,
      title,
      ...(description ? { description } : {}),
      type,
      ...(type === "enum" && enumOptions ? { options: enumOptions } : {}),
      ...(item.required === true ? { required: true } : {}),
      ...(def && type !== "secret" ? { default: def } : {}),
      ...(env ? { env } : {}),
      ...(envAliases.length ? { envAliases } : {}),
      // header 对两类类型都有意义：非敏感 → http def.headers 直注入；
      // secret → mcp-secrets headers 绑定（握手时解密注入）
      ...(header ? { header } : {}),
    });
  }
  return out.length ? out : undefined;
}

/**
 * 解析插件根目录的清单（三态探测 + 兼容规范化）。
 * 硬错误（无清单/坏 JSON/名字非法或与目录名不一致）抛出；
 * 软问题进 unsupported / diagnostics。
 */
const HOST_BINDING_FIELDS = new Set([
  "$schema",
  "schemaVersion",
  "bindingId",
  "logicalToolName",
  "hostCapability",
  "requiredSkills",
  "allowedSurfaces",
]);
const HOST_BINDING_IDENTIFIER_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const HOST_BINDING_PATH_RE = /^bindings\/[A-Za-z0-9._-]+\.binding\.json$/;

const SHOWCASE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 读取 showcases.json（结构宽松校验；非法条目跳过并记诊断） */
export function readPluginShowcasesFile(
  root: string,
  rel: string,
  diagnostics: string[],
): PluginShowcaseDecl | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(resolve(root, rel), "utf8"));
  } catch (err) {
    diagnostics.push(`${rel}: 解析失败（${err instanceof Error ? err.message : String(err)}）`);
    return undefined;
  }
  if (!isRecord(doc) || doc.schemaVersion !== 1 || !Array.isArray(doc.items)) {
    diagnostics.push(`${rel}: 需要 { schemaVersion: 1, items: [...] } 形状，已忽略`);
    return undefined;
  }
  if (doc.items.length > 10) {
    diagnostics.push(`${rel}: items 超过 10 项上限，截断`);
  }
  const items: PluginShowcaseItem[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of doc.items.slice(0, 10).entries()) {
    if (!isRecord(raw)) continue;
    const id = asString(raw.id);
    if (!id || !SHOWCASE_ID_RE.test(id) || seen.has(id)) {
      diagnostics.push(`${rel}: items[${i}] id 缺失/非法/重复，已忽略`);
      continue;
    }
    const text = asString(raw.text);
    const query = asString(raw.query);
    if (!text || !query) {
      diagnostics.push(`${rel}: items[${i}] 缺少 text/query，已忽略`);
      continue;
    }
    let media: PluginShowcaseItem["media"];
    if (raw.media !== undefined) {
      const m = raw.media;
      if (!isRecord(m) || (m.type !== "image" && m.type !== "video")) {
        diagnostics.push(`${rel}: items[${i}].media 类型非法，已忽略媒体`);
      } else {
        const pathRaw = asString(m.path);
        const posterRaw = asString(m.posterPath);
        const pathRel = pathRaw
          ? containedRelPath(root, pathRaw, `showcases.items[${i}].media.path`, diagnostics)
          : undefined;
        if (!pathRel || !pathRel.startsWith("showcase/")) {
          if (pathRaw) diagnostics.push(`${rel}: items[${i}].media.path 需位于 showcase/ 下，已忽略媒体`);
        } else {
          const posterRel =
            m.type === "video" && posterRaw
              ? containedRelPath(root, posterRaw, `showcases.items[${i}].media.posterPath`, diagnostics)
              : undefined;
          if (m.type === "video" && !posterRel) {
            diagnostics.push(`${rel}: items[${i}] 视频缺少合法 posterPath，已忽略媒体`);
          } else {
            media = {
              type: m.type,
              path: pathRel,
              ...(posterRel ? { posterPath: posterRel } : {}),
              ...(asString(m.alt) ? { alt: asString(m.alt)!.slice(0, 512) } : {}),
            };
          }
        }
      }
    }
    seen.add(id);
    items.push({
      id,
      text: text.slice(0, 4096),
      query: query.slice(0, 4096),
      ...(media ? { media } : {}),
    });
  }
  return { schemaVersion: 1, items };
}

/** 读技能文件 frontmatter name；缺失/坏文件回退给定名（onboardingSkill / hostBindings 共用） */
function readSkillNameFromFile(file: string, fallback: string): string {
  try {
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const match = /^---\s*\n([\s\S]*?)\n---/.exec(raw);
    const nameMatch = match
      ? /^name:\s*["']?([^"'\n]+?)["']?\s*$/mu.exec(match[1] ?? "")
      : null;
    return (nameMatch?.[1]?.trim() || fallback).trim();
  } catch {
    return fallback.trim();
  }
}

function declaredPluginSkillNames(
  root: string,
  skillDirs: readonly string[] | undefined,
): Set<string> {
  const names = new Set<string>();
  const readName = (file: string, fallback: string): void => {
    names.add(readSkillNameFromFile(file, fallback));
  };
  for (const rel of skillDirs ?? []) {
    const dir = resolve(root, rel);
    if (!existsSync(dir)) continue;
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) {
      if (dir.endsWith(".md")) {
        readName(dir, basename(dir, ".md"));
      }
      continue;
    }
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      try {
        if (statSync(full).isDirectory()) {
          const skillFile = join(full, "SKILL.md");
          if (existsSync(skillFile)) readName(skillFile, entry);
        } else if (entry.endsWith(".md")) {
          readName(full, entry.slice(0, -3));
        }
      } catch {
        /* ignore */
      }
    }
  }
  return names;
}

/** 解析原生 v2 权限声明；声明存在即按「未授权即拒绝」处理，非法声明回落空权限（不是放宽） */
function readPluginPermissions(
  raw: unknown,
  diagnostics: string[],
): PluginPermissions {
  if (!isRecord(raw)) {
    diagnostics.push("permissions: 必须是对象，已按空权限（默认拒绝）处理");
    return {};
  }
  const out: PluginPermissions = {};
  if (raw.filesystem !== undefined) {
    if (isRecord(raw.filesystem)) {
      const fs = raw.filesystem;
      const next: NonNullable<PluginPermissions["filesystem"]> = {};
      for (const key of ["workspaceRead", "workspaceWrite", "pluginData"] as const) {
        if (fs[key] === true) next[key] = true;
      }
      if (Object.keys(next).length) out.filesystem = next;
    } else {
      diagnostics.push("permissions.filesystem: 必须是对象，已忽略");
    }
  }
  if (raw.network !== undefined) {
    if (isRecord(raw.network) && Array.isArray(raw.network.hosts)) {
      const hosts = raw.network.hosts
        .filter((h): h is string => typeof h === "string" && h.trim().length > 0)
        .map((h) => h.trim())
        .slice(0, 64);
      if (hosts.length) out.network = { hosts };
    } else {
      diagnostics.push("permissions.network: 必须是 { hosts: string[] }，已忽略");
    }
  }
  if (raw.shell !== undefined) {
    if (typeof raw.shell === "boolean") out.shell = raw.shell;
    else diagnostics.push("permissions.shell: 必须是布尔值，已忽略");
  }
  if (raw.secrets !== undefined) {
    if (Array.isArray(raw.secrets)) {
      const secrets = raw.secrets
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim())
        .slice(0, 64);
      if (secrets.length) out.secrets = secrets;
    } else {
      diagnostics.push("permissions.secrets: 必须是字符串数组，已忽略");
    }
  }
  return out;
}

/** 读取原生 v2 hostBindings 绑定文件（只允许 kova 原生；不存在/非法项记诊断并跳过） */
export function readPluginHostBindings(
  root: string,
  rawPaths: unknown,
  diagnostics: string[],
): PluginHostBinding[] {
  const values = Array.isArray(rawPaths) ? rawPaths : rawPaths === undefined ? [] : [rawPaths];
  if (values.length > 64) {
    diagnostics.push("hostBindings: 超过 64 项上限，截断");
  }
  const out: PluginHostBinding[] = [];
  const seenIds = new Set<string>();
  const seenTools = new Set<string>();
  for (const [i, rawPath] of values.slice(0, 64).entries()) {
    const label = values.length > 1 ? `hostBindings[${i}]` : "hostBindings";
    if (typeof rawPath !== "string") {
      diagnostics.push(`${label}: 必须为路径字符串，已忽略`);
      continue;
    }
    const rel = containedRelPath(root, rawPath, label, diagnostics);
    if (!rel) continue;
    if (!HOST_BINDING_PATH_RE.test(rel)) {
      diagnostics.push(`${label}: 路径需匹配 bindings/<name>.binding.json（"${rawPath}"），已忽略`);
      continue;
    }
    if (!fileExists(root, rel)) {
      diagnostics.push(`${label}: 声明的路径 "${rel}" 不存在或类型不符`);
      continue;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(readFileSync(resolve(root, rel), "utf8"));
    } catch (err) {
      diagnostics.push(`${rel}: 解析失败（${err instanceof Error ? err.message : String(err)}）`);
      continue;
    }
    if (!isRecord(doc)) {
      diagnostics.push(`${rel}: 顶层必须是对象，已忽略`);
      continue;
    }
    for (const key of Object.keys(doc)) {
      if (!HOST_BINDING_FIELDS.has(key)) {
        diagnostics.push(`${rel}: 忽略未知字段 "${key}"`);
      }
    }
    const readIdent = (value: unknown, field: string): string | undefined => {
      if (typeof value !== "string" || value.length > 128 || !HOST_BINDING_IDENTIFIER_RE.test(value)) {
        diagnostics.push(`${rel}: ${field} 非法（需匹配 ${HOST_BINDING_IDENTIFIER_RE.source}），已忽略`);
        return undefined;
      }
      return value;
    };
    if (doc.schemaVersion !== 1) {
      diagnostics.push(`${rel}: schemaVersion 必须为 1，已忽略`);
      continue;
    }
    const bindingId = readIdent(doc.bindingId, "bindingId");
    const logicalToolName = readIdent(doc.logicalToolName, "logicalToolName");
    let hostCapability: PluginHostBinding["hostCapability"] | undefined;
    if (!isRecord(doc.hostCapability)) {
      diagnostics.push(`${rel}: hostCapability 必须是对象，已忽略`);
    } else {
      const id = readIdent(doc.hostCapability.id, "hostCapability.id");
      const version = doc.hostCapability.version;
      if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
        diagnostics.push(`${rel}: hostCapability.version 必须为 >=1 的整数，已忽略`);
      } else if (id) {
        hostCapability = { id, version };
      }
    }
    let requiredSkills: string[] | undefined;
    if (!Array.isArray(doc.requiredSkills) || doc.requiredSkills.length === 0) {
      diagnostics.push(`${rel}: requiredSkills 必须是非空字符串数组，已忽略`);
    } else {
      const skills: string[] = [];
      for (const item of doc.requiredSkills) {
        const name = readIdent(item, "requiredSkills[]");
        if (name && !skills.includes(name)) skills.push(name);
      }
      if (skills.length === 0) diagnostics.push(`${rel}: requiredSkills 无有效项，已忽略`);
      else requiredSkills = skills;
    }
    let allowedSurfaces: ["interactive"] | undefined;
    if (
      !Array.isArray(doc.allowedSurfaces) ||
      doc.allowedSurfaces.length !== 1 ||
      doc.allowedSurfaces[0] !== "interactive"
    ) {
      diagnostics.push(`${rel}: allowedSurfaces 仅支持 ["interactive"]，已忽略`);
    } else {
      allowedSurfaces = ["interactive"];
    }
    if (!bindingId || !logicalToolName || !hostCapability || !requiredSkills || !allowedSurfaces) {
      continue;
    }
    if (seenIds.has(bindingId)) {
      diagnostics.push(`${rel}: bindingId "${bindingId}" 重复，已忽略`);
      continue;
    }
    if (seenTools.has(logicalToolName)) {
      diagnostics.push(`${rel}: logicalToolName "${logicalToolName}" 重复，已忽略`);
      continue;
    }
    seenIds.add(bindingId);
    seenTools.add(logicalToolName);
    out.push({
      schemaVersion: 1,
      bindingId,
      logicalToolName,
      hostCapability,
      requiredSkills,
      allowedSurfaces,
      sourcePath: rel,
    });
  }
  return out;
}

/** 解析 .app.json / apps 文件：`{ apps: { <name>: { id? , provider? } } }` */
export function readPluginAppsFile(
  root: string,
  rel: string,
  diagnostics: string[],
): PluginAppBinding[] {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(resolve(root, rel), "utf8"));
  } catch (err) {
    diagnostics.push(`${rel}: 解析失败（${err instanceof Error ? err.message : String(err)}）`);
    return [];
  }
  if (!isRecord(doc) || !isRecord(doc.apps)) {
    diagnostics.push(`${rel}: 需要 { apps: { ... } } 形状，已忽略`);
    return [];
  }
  const out: PluginAppBinding[] = [];
  for (const [name, raw] of Object.entries(doc.apps).slice(0, 256)) {
    if (!isRecord(raw)) continue;
    const id = asString(raw.id);
    const provider = asString(raw.provider);
    if (!id && !provider && !asString(raw.appId)) continue;
    out.push({
      name,
      ...(id ?? asString(raw.appId) ? { id: id ?? asString(raw.appId) } : {}),
      ...(provider ? { provider } : {}),
      sourcePath: rel,
    });
  }
  return out;
}

/** interface 元数据字段归一：展示名/图标/URL/颜色/截图都做安全过滤 */
function readInterfaceMeta(
  root: string,
  raw: Record<string, unknown> | undefined,
  fallback: {
    privacyPolicyURL?: string;
    termsOfServiceURL?: string;
  },
  diagnostics: string[],
): PluginInterfaceMeta | undefined {
  const out: PluginInterfaceMeta = {};
  const str = (key: string): string | undefined => asString(raw?.[key]);
  const url = (key: string): string | undefined => {
    const value = str(key);
    return value && /^https?:\/\//i.test(value) ? value : undefined;
  };
  const list = (value: unknown, max: number): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const items = value
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim())
      .slice(0, max);
    return items.length ? items : undefined;
  };
  const shownPath = (key: string): string | undefined => {
    const value = str(key);
    if (!value) return undefined;
    if (/^(https?:|data:)/i.test(value)) return value;
    const contained = containedRelPath(root, value, `interface.${key}`, diagnostics);
    return contained;
  };
  const displayName = str("displayName")?.slice(0, 80);
  if (displayName) out.displayName = displayName;
  for (const key of [
    "shortDescription",
    "longDescription",
    "developerName",
    "category",
  ] as const) {
    const value = str(key);
    if (value) out[key] = value.slice(0, key.endsWith("Description") ? 2000 : 160);
  }
  for (const key of [
    "websiteURL",
    "privacyPolicyURL",
    "termsOfServiceURL",
    "supportURL",
  ] as const) {
    const value = url(key) ?? (key === "websiteURL" ? url("websiteUrl") : undefined);
    if (value) out[key] = value.slice(0, 2048);
  }
  if (!out.privacyPolicyURL && fallback.privacyPolicyURL) {
    out.privacyPolicyURL = fallback.privacyPolicyURL;
  }
  if (!out.termsOfServiceURL && fallback.termsOfServiceURL) {
    out.termsOfServiceURL = fallback.termsOfServiceURL;
  }
  const capabilities = list(raw?.capabilities, 16);
  if (capabilities) out.capabilities = capabilities;
  const defaultPrompt = list(raw?.defaultPrompt, 8)?.map((p) => p.slice(0, 2000));
  if (defaultPrompt) out.defaultPrompt = defaultPrompt;
  const brandColor = str("brandColor");
  if (brandColor && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(brandColor)) {
    out.brandColor = brandColor;
  }
  for (const key of ["composerIcon", "logo", "logoDark"] as const) {
    const value = shownPath(key);
    if (value) out[key] = value;
  }
  if (Array.isArray(raw?.screenshots)) {
    const shots: string[] = [];
    for (const shot of raw.screenshots.slice(0, 16)) {
      if (typeof shot !== "string" || !shot.trim()) continue;
      const value = shot.trim();
      if (/^(https?:|data:)/i.test(value)) shots.push(value);
      else {
        const contained = containedRelPath(root, value, "interface.screenshots", diagnostics);
        if (contained) shots.push(contained);
      }
    }
    if (shots.length) out.screenshots = shots;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 原生/生态 manifest 中 exampleQueries 的宽松解析（≤3 项，非空） */
function readExampleQueries(raw: unknown, diagnostics: string[]): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    diagnostics.push("exampleQueries: 必须是字符串数组，已忽略");
    return undefined;
  }
  const out = raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim().slice(0, 4096))
    .slice(0, 3);
  return out.length ? out : undefined;
}

/**
 * 解析插件根目录的清单（Kova 原生 + 兼容适配器归一）。
 *
 * 硬错误（无清单/坏 JSON/名字非法或与目录名不一致/不支持的便携 schema）抛出；
 * 软问题进 unsupported / diagnostics。
 */
export function parsePluginManifest(
  root: string,
  options: { /** 测试注入：覆盖目录名一致性比对的基准名 */ dirName?: string } = {},
): PluginManifest {
  const diagnostics: string[] = [];
  const unsupported: string[] = [];

  // 原生永远优先；原生缺失才探测生态（详见 plugins/compat/index.ts）
  const selection = selectPluginManifest(root);
  diagnostics.push(...selection.diagnostics);
  const probeKind = selection.kind;
  const probeFile = selection.file;
  const doc = selection.doc;
  const isKova = probeKind === "kova";
  const openaiDoc = isKova ? undefined : selection.openai?.doc;
  const agentSchemaVersion = probeKind === "agent" ? selection.schemaVersion : undefined;

  if (probeKind === "agent") {
    if (!selection.schemaVersion) {
      const supported = SUPPORTED_AGENT_PLUGIN_SCHEMA_VERSIONS.map(
        (v) => `https://agent-plugins.org/schemas/${v}/plugin.schema.json`,
      ).join(" / ");
      throw new Error(
        `${probeFile}: 不支持的 Agent Plugins schema（${selection.schemaUri ?? asString(doc.$schema) ?? "缺失"}；支持 ${supported}）`,
      );
    }
  }

  const dirName = options.dirName ?? basename(root);
  let name = asString(doc.name);
  if (isKova) {
    if (!name) throw new Error(`${probeFile}: 缺少 name`);
    if (!PLUGIN_NAME_RE.test(name)) {
      throw new Error(`${probeFile}: name 需匹配 ${PLUGIN_NAME_RE.source}`);
    }
    if (dirName !== name) {
      throw new Error(`${probeFile}: name（${name}）须与插件目录名（${dirName}）一致`);
    }
  } else {
    if (probeKind === "agent") {
      if (!name) throw new Error(`${probeFile}: 缺少 name`);
      const error = agentPluginNameError(name);
      if (error) throw new Error(`${probeFile}: ${error}（"${name}"）`);
    } else {
      // Codex/Claude/Cursor 允许 name 缺省（回退目录/条目名），也允许目录名与
      // 清单名不同（市场条目/下载目录经常如此）。身份以清单 name 为准。
      name = name ?? dirName;
      const error = ecosystemNameError(name);
      if (error) throw new Error(`${probeFile}: ${error}（"${name}"）`);
      if (dirName !== name && options.dirName === undefined) {
        diagnostics.push(`name（${name}）与目录名（${dirName}）不一致，已按清单名处理`);
      }
    }
  }
  const pluginName = name ?? dirName;

  /** 主清单优先、overlay/extension 兜底的字段读取（仅非原生分支使用） */
  const pick = (key: string): unknown =>
    doc[key] !== undefined ? doc[key] : openaiDoc?.[key];
  const version = asString(pick("version")) ?? "0.0.0";
  const authorRaw = pick("author");
  const author = isRecord(authorRaw)
    ? { name: asString(authorRaw.name), url: asString(authorRaw.url) }
    : undefined;

  // ---- 组件字段：原生取声明值；生态清单有默认位置兜底 ----
  const components: PluginComponents = {};

  /** 声明字段 → 规整后的相对路径数组；字符串或字符串数组都收，重复去重 */
  const pathList = (
    key: string,
    source: Record<string, unknown> = doc,
    labelPrefix = key,
  ): string[] => {
    const value = source[key];
    if (value === undefined) return [];
    const values = Array.isArray(value) ? value : [value];
    const out: string[] = [];
    values.forEach((raw, i) => {
      const label = values.length > 1 ? `${labelPrefix}[${i}]` : labelPrefix;
      if (typeof raw !== "string") {
        diagnostics.push(`${label}: 组件路径必须是字符串，已忽略`);
        return;
      }
      const rel = containedRelPath(root, raw, label, diagnostics);
      if (rel && !out.includes(rel)) out.push(rel);
    });
    return out;
  };
  const pathOne = (
    key: string,
    source: Record<string, unknown> = doc,
    label = key,
  ): string | undefined => {
    const value = source[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      diagnostics.push(`${label}: 组件路径必须是字符串，已忽略`);
      return undefined;
    }
    return containedRelPath(root, value, label, diagnostics) ?? undefined;
  };
  const assignPaths = (key: PluginMultiComponentKind, paths: string[]): void => {
    if (paths.length) components[key] = paths;
  };

  // 装后配置 / v2 元数据
  let config: PluginConfigField[] | undefined;
  let hostBindings: PluginHostBinding[] | undefined;
  let examples: string[] | undefined;
  let showcasesPath: string | undefined;
  let onboardingSkill: string | undefined;
  let showcases: PluginShowcaseDecl | undefined;
  let miniappPath: string | undefined;
  let permissions: PluginPermissions | undefined;
  let schemaVersion: 1 | 2 | undefined;

  if (isKova) {
    if (doc.schemaVersion === 2) schemaVersion = 2;
    else if (doc.schemaVersion !== undefined && doc.schemaVersion !== 1) {
      diagnostics.push(
        `schemaVersion: 仅支持 1 或 2（"${String(doc.schemaVersion)}"），已按 1 处理`,
      );
    }
    assignPaths("skills", pathList("skills"));
    if (isRecord(doc.mcpServers)) {
      diagnostics.push("mcpServers: kova 清单只支持文件路径，内联对象已忽略");
    } else {
      assignPaths("mcpServers", pathList("mcpServers"));
    }
    assignPaths("hooks", pathList("hooks"));
    assignPaths("subagents", pathList("subagents"));
    assignPaths("commands", pathList("commands"));
    const panels = pathOne("panels");
    if (panels) components.panels = panels;
    const appsPath = pathOne("apps");
    if (appsPath) components.apps = appsPath;
    config = normalizePluginConfig(doc.config, "config", diagnostics, {
      defaultEnvPrefix: "KOVA_PLUGIN_OPTION_",
    });
    if (doc.hostBindings !== undefined) {
      if (schemaVersion === 2) {
        hostBindings = readPluginHostBindings(root, doc.hostBindings, diagnostics);
      } else {
        diagnostics.push("hostBindings: 仅原生 schemaVersion 2 支持，已忽略");
      }
    }
    examples = readExampleQueries(doc.exampleQueries, diagnostics);
    const showcasesRaw = pathOne("showcases");
    if (showcasesRaw) {
      showcasesPath = showcasesRaw;
      if (!fileExists(root, showcasesRaw)) {
        diagnostics.push(`showcases: 声明的路径 "${showcasesRaw}" 不存在或类型不符`);
      }
    }
    const onboardingRaw = pathOne("onboardingSkill");
    if (onboardingRaw) {
      onboardingSkill = onboardingRaw;
      if (!fileExists(root, onboardingRaw)) {
        diagnostics.push(`onboardingSkill: 声明的路径 "${onboardingRaw}" 不存在或类型不符`);
      }
    }
    const miniRaw = pathOne("miniapp");
    if (miniRaw) miniappPath = miniRaw;
    if (doc.permissions !== undefined) {
      if (schemaVersion === 2) {
        permissions = readPluginPermissions(doc.permissions, diagnostics);
      } else {
        diagnostics.push("permissions: 仅原生 schemaVersion 2 支持，已忽略");
      }
    }
    // 显式 permissions.secrets 未授权的密钥配置项直接下线：避免 UI 要求填写、
    // 保存又被拒绝，插件永远停在 configState=missing。
    if (schemaVersion === 2 && permissions && config?.length) {
      const allowedSecrets = permissions.secrets ?? [];
      config = config.filter((field) => {
        if (field.type !== "secret" || allowedSecrets.includes(field.key)) return true;
        diagnostics.push(`config.${field.key}: secret 字段未在 permissions.secrets 中声明，已忽略`);
        return false;
      });
      if (config.length === 0) config = undefined;
    }
    for (const key of Object.keys(doc)) {
      if (
        ![
          "name", "displayName", "version", "description", "author", "icon", "category",
          "keywords", "homepage", "license", "skills", "mcpServers", "hooks", "subagents",
          "panels", "commands", "config", "schemaVersion", "interface", "apps",
          "onboardingSkill", "exampleQueries", "showcases", "hostBindings", "miniapp",
          "permissions", "extensions",
        ].includes(key)
      ) {
        diagnostics.push(`${probeFile}: 忽略未知字段 "${key}"`);
      }
    }
  } else {
    // ---- skills：声明优先 → 根级 skills/ → Codex 迁移命令技能 ----
    let skills = pathList("skills", doc);
    if (!skills.length && openaiDoc?.skills !== undefined) {
      skills = pathList("skills", openaiDoc);
    }
    if (!skills.length && dirExists(root, "skills")) skills = ["skills"];
    if (probeKind === "codex" || (probeKind === "agent" && selection.openai?.source === "overlay")) {
      const migrated = ".codex-plugin/migrated-command-skills";
      if (dirExists(root, migrated) && !skills.includes(migrated)) skills.push(migrated);
    }
    assignPaths("skills", skills);

    // ---- mcpServers：路径（string/array）/ 内联对象 / 默认文件 ----
    const mcpSource =
      doc.mcpServers !== undefined
        ? doc
        : openaiDoc?.mcpServers !== undefined
          ? openaiDoc
          : undefined;
    const rawMcp = mcpSource?.mcpServers;
    if (isRecord(rawMcp)) {
      components.mcpServersInline = rawMcp;
    } else if (rawMcp !== undefined && mcpSource) {
      assignPaths("mcpServers", pathList("mcpServers", mcpSource));
    } else {
      const defaults = probeKind === "agent" ? ["mcp.json", ".mcp.json"] : [".mcp.json"];
      const hit = defaults.find((p) => fileExists(root, p));
      if (hit) components.mcpServers = [hit];
    }

    // ---- hooks：路径/路径数组/内联对象/内联数组（数组可混排） ----
    const hooksSource =
      doc.hooks !== undefined
        ? doc
        : openaiDoc?.hooks !== undefined
          ? openaiDoc
          : undefined;
    const rawHooks = hooksSource?.hooks;
    if (rawHooks !== undefined) {
      const values = Array.isArray(rawHooks) ? rawHooks : [rawHooks];
      const hookPaths: string[] = [];
      const inline: unknown[] = [];
      values.forEach((raw, i) => {
        const label = values.length > 1 ? `hooks[${i}]` : "hooks";
        if (typeof raw === "string") {
          const rel = containedRelPath(root, raw, label, diagnostics);
          if (rel && !hookPaths.includes(rel)) hookPaths.push(rel);
        } else if (isRecord(raw)) {
          inline.push(raw);
        } else {
          diagnostics.push(`${label}: 需为路径字符串或内联对象，已忽略`);
        }
      });
      assignPaths("hooks", hookPaths);
      if (inline.length) components.hooksInline = inline;
    } else if (probeKind === "agent") {
      const defaults: string[] = [];
      if (fileExists(root, "hooks.json")) defaults.push("hooks.json");
      if (fileExists(root, "hooks/hooks.json")) defaults.push("hooks/hooks.json");
      if (defaults.length) components.hooks = defaults;
    } else if (fileExists(root, join("hooks", "hooks.json"))) {
      components.hooks = ["hooks/hooks.json"];
    }

    // ---- commands：显式声明；claude/cursor 认根级 commands/ ----
    const commandsSource =
      doc.commands !== undefined
        ? doc
        : openaiDoc?.commands !== undefined
          ? openaiDoc
          : undefined;
    let commands = commandsSource ? pathList("commands", commandsSource) : [];
    if (
      !commands.length &&
      (probeKind === "claude" || probeKind === "cursor") &&
      dirExists(root, "commands")
    ) {
      commands = ["commands"];
    }
    assignPaths("commands", commands);

    // 生态清单显式声明的 subagents 照收
    const subagentsSource =
      doc.subagents !== undefined
        ? doc
        : openaiDoc?.subagents !== undefined
          ? openaiDoc
          : undefined;
    assignPaths("subagents", subagentsSource ? pathList("subagents", subagentsSource) : []);

    // UI 面板是本应用原生概念：生态清单无默认位置，但显式声明照收
    const panels = pathOne("panels", doc);
    if (panels) components.panels = panels;

    // Apps：Codex legacy / Agent extension、overlay 都归一到 .app.json 声明
    const appsSource =
      openaiDoc?.apps !== undefined
        ? openaiDoc
        : doc.apps !== undefined
          ? doc
          : undefined;
    const appsRel = appsSource ? pathOne("apps", appsSource) : undefined;
    if (appsRel) components.apps = appsRel;

    if (dirExists(root, "agents") && probeKind !== "agent") {
      unsupported.push(
        "agents: 生态 agents/ 元数据或子代理格式暂不支持（可在本应用内另建同名子智能体）",
      );
    }

    // userConfig：Codex legacy 顶层优先，兼容 interface.userConfig 与 Agent extension/overlay
    const configCandidates: Array<{ raw: unknown; label: string }> = [];
    if (probeKind === "codex") {
      if (doc.userConfig !== undefined) configCandidates.push({ raw: doc.userConfig, label: "userConfig" });
      if (isRecord(doc.interface) && doc.interface.userConfig !== undefined) {
        configCandidates.push({ raw: doc.interface.userConfig, label: "interface.userConfig" });
      }
    } else {
      if (openaiDoc?.userConfig !== undefined) {
        configCandidates.push({
          raw: openaiDoc.userConfig,
          label: selection.openai?.source === "extension" ? "extensions.com.openai.userConfig" : "userConfig",
        });
      }
      if (isRecord(openaiDoc?.interface) && openaiDoc.interface.userConfig !== undefined) {
        configCandidates.push({
          raw: openaiDoc.interface.userConfig,
          label:
            selection.openai?.source === "extension"
              ? "extensions.com.openai.interface.userConfig"
              : "interface.userConfig",
        });
      }
      if (doc.userConfig !== undefined) configCandidates.push({ raw: doc.userConfig, label: "userConfig" });
      if (isRecord(doc.interface) && doc.interface.userConfig !== undefined) {
        configCandidates.push({ raw: doc.interface.userConfig, label: "interface.userConfig" });
      }
    }
    const userConfigHit = configCandidates.find((c) => c.raw !== undefined);
    if (userConfigHit) {
      config = normalizePluginConfig(userConfigHit.raw, userConfigHit.label, diagnostics, {
        defaultEnvPrefix: "CODEX_PLUGIN_OPTION_",
        altEnvPrefixes: ["CLAUDE_PLUGIN_OPTION_"],
      });
    }

    // extension 元数据/能力字段
    const onboardCandidate =
      openaiDoc?.onboardingSkill !== undefined ? openaiDoc.onboardingSkill : doc.onboardingSkill;
    if (typeof onboardCandidate === "string") {
      const rel = containedRelPath(root, onboardCandidate, "onboardingSkill", diagnostics);
      if (rel) {
        onboardingSkill = rel;
        if (!fileExists(root, rel)) {
          diagnostics.push(`onboardingSkill: 声明的路径 "${rel}" 不存在或类型不符`);
        }
      }
    } else if (onboardCandidate !== undefined) {
      diagnostics.push("onboardingSkill: 必须是相对路径字符串，已忽略");
    }
    examples = readExampleQueries(
      doc.exampleQueries !== undefined ? doc.exampleQueries : openaiDoc?.exampleQueries,
      diagnostics,
    );
    const showcasesCandidate = doc.showcases !== undefined ? doc.showcases : openaiDoc?.showcases;
    if (typeof showcasesCandidate === "string") {
      const rel = containedRelPath(root, showcasesCandidate, "showcases", diagnostics);
      if (rel) {
        showcasesPath = rel;
        if (!fileExists(root, rel)) {
          diagnostics.push(`showcases: 声明的路径 "${rel}" 不存在或类型不符`);
        }
      }
    }
    if (probeKind === "claude") {
      for (const key of ["outputStyles", "lspServers", "monitors", "settings"]) {
        if (doc[key] !== undefined) unsupported.push(`${key}: 生态组件暂不支持`);
      }
    }
  }

  // 声明了但实际不存在的组件路径：提示（安装照常，加载层自然为空）
  const checkPaths = (kind: PluginMultiComponentKind, dirs: boolean): void => {
    for (const rel of components[kind] ?? []) {
      const ok =
        kind === "commands"
          ? dirExists(root, rel) || fileExists(root, rel)
          : dirs
            ? dirExists(root, rel)
            : fileExists(root, rel);
      if (!ok) {
        diagnostics.push(`${kind}: 声明的路径 "${rel}" 不存在或类型不符（${resolve(root, rel)}）`);
      }
    }
  };
  checkPaths("skills", true);
  checkPaths("subagents", true);
  checkPaths("commands", true);
  checkPaths("mcpServers", false);
  checkPaths("hooks", false);
  if (components.panels && !fileExists(root, components.panels)) {
    diagnostics.push(
      `panels: 声明的路径 "${components.panels}" 不存在或类型不符（${resolve(root, components.panels)}）`,
    );
  }
  let apps: PluginAppBinding[] | undefined;
  if (components.apps) {
    if (!fileExists(root, components.apps)) {
      diagnostics.push(
        `apps: 声明的路径 "${components.apps}" 不存在或类型不符（${resolve(root, components.apps)}）`,
      );
    } else {
      const parsed = readPluginAppsFile(root, components.apps, diagnostics);
      if (parsed.length) apps = parsed;
    }
  }
  if (onboardingSkill && !onboardingSkill.endsWith(".md")) {
    diagnostics.push(`onboardingSkill: 应为 SKILL.md 路径（"${onboardingSkill}"）`);
  }
  let onboardingSkillName: string | undefined;
  if (onboardingSkill) {
    const abs = resolve(root, onboardingSkill);
    if (!existsSync(abs) || !fileExists(root, onboardingSkill)) {
      onboardingSkill = undefined;
    } else {
      const declared = declaredPluginSkillNames(root, components.skills);
      const fallback =
        basename(abs) === "SKILL.md"
          ? basename(dirname(abs))
          : basename(abs, ".md");
      const skillName = readSkillNameFromFile(abs, fallback);
      if (declared.has(skillName)) {
        onboardingSkillName = skillName;
      } else {
        diagnostics.push(
          `onboardingSkill: 技能 "${skillName}" 未在组件 skills 中声明，已忽略引导技能`,
        );
        onboardingSkill = undefined;
      }
    }
  }
  if (miniappPath && !fileExists(root, miniappPath)) {
    diagnostics.push(`miniapp: 声明的路径 "${miniappPath}" 不存在或类型不符`);
  }

  if (showcasesPath && fileExists(root, showcasesPath)) {
    showcases = readPluginShowcasesFile(root, showcasesPath, diagnostics);
  }
  // hostBindings.requiredSkills 必须精确引用同清单声明的技能；缺失则丢弃该 binding
  if (hostBindings?.length) {
    const declaredSkills = declaredPluginSkillNames(root, components.skills);
    hostBindings = hostBindings.filter((binding) => {
      const missing = binding.requiredSkills.filter((name) => !declaredSkills.has(name));
      if (missing.length > 0) {
        diagnostics.push(
          `hostBindings[${binding.bindingId}]: requiredSkills 引用了未声明技能 ${missing.join("、")}，已忽略该 binding`,
        );
        return false;
      }
      return true;
    });
    if (hostBindings.length === 0) hostBindings = undefined;
  }

  // 依赖诊断（仅非原生：原生插件无强制 npm 依赖约定）
  const deps = pluginDepsStatus(root);
  if (!isKova && deps.missing) {
    diagnostics.push(
      `依赖未安装：package.json 声明了运行期依赖但 node_modules 缺失；请在插件详情页点「安装依赖」（npm ${deps.hasLockfile ? "ci" : "install"} --omit=dev --ignore-scripts）后重新启用插件`,
    );
  }

  // interface：原生/Codex interface 或 Agent extensions.com.openai.interface / overlay.interface
  const interfaceDoc = isKova
    ? isRecord(doc.interface)
      ? doc.interface
      : undefined
    : isRecord(openaiDoc?.interface)
      ? openaiDoc.interface
      : isRecord(doc.interface)
        ? doc.interface
        : undefined;
  const fallbackPrivacy =
    asString(doc.privacyPolicyUrl) && /^https?:\/\//i.test(asString(doc.privacyPolicyUrl)!)
      ? asString(doc.privacyPolicyUrl)
      : undefined;
  const fallbackTerms =
    asString(doc.termsOfServiceUrl) && /^https?:\/\//i.test(asString(doc.termsOfServiceUrl)!)
      ? asString(doc.termsOfServiceUrl)
      : undefined;
  const interfaceMeta = readInterfaceMeta(
    root,
    interfaceDoc,
    { privacyPolicyURL: fallbackPrivacy, termsOfServiceURL: fallbackTerms },
    diagnostics,
  );
  const defaultInterfaceIcon = probeKind === "agent"
    ? ["assets/icon.png", "assets/icon.svg", "assets/icon.webp", "assets/icon.jpg", "assets/icon.jpeg"]
        .find((p) => fileExists(root, p))
    : undefined;
  const rawIcon =
    asString(pick("icon")) ??
    interfaceMeta?.composerIcon ??
    interfaceMeta?.logo ??
    interfaceMeta?.logoDark ??
    defaultInterfaceIcon;
  const keywordsRaw = pick("keywords");
  const keywords = Array.isArray(keywordsRaw)
    ? (keywordsRaw as unknown[])
        .filter((k): k is string => typeof k === "string")
        .slice(0, 16)
    : undefined;
  // 展示名：允许中文/空格，只做长度裁剪；name 仍是 ASCII 稳定标识
  const displayName = (
    asString(pick("displayName")) ?? interfaceMeta?.displayName
  )
    ?.trim()
    .slice(0, 80);
  const description =
    asString(doc.description) ??
    asString(openaiDoc?.description) ??
    interfaceMeta?.shortDescription ??
    interfaceMeta?.longDescription;
  const category = asString(pick("category")) ?? interfaceMeta?.category;
  const homepage =
    asString(pick("homepage")) ??
    interfaceMeta?.websiteURL;
  const developerName = interfaceMeta?.developerName;
  const finalAuthor: PluginManifest["author"] =
    author ?? (developerName ? { name: developerName } : undefined);

  // 图标：远程 URL（http/https/data）原样保留；相对路径做包含性校验后规整。
  let icon: string | undefined;
  if (rawIcon) {
    if (/^(https?:|data:)/i.test(rawIcon)) {
      icon = rawIcon;
    } else {
      const contained = containedRelPath(root, rawIcon, "icon", diagnostics);
      if (contained) icon = contained;
    }
  }

  const structuredDiagnostics: PluginDiagnostic[] = [
    ...diagnostics.map((message) => ({
      code: "plugin.diagnostic",
      severity: "warning" as const,
      message,
    })),
    ...unsupported.map((message) => ({
      code: "plugin.unsupported",
      severity: "unsupported" as const,
      message,
    })),
  ];

  return {
    ...(schemaVersion ? { schemaVersion } : {}),
    ...(agentSchemaVersion ? { agentSchemaVersion } : {}),
    name: pluginName,
    ...(displayName ? { displayName } : {}),
    version,
    ...(description ? { description } : {}),
    ...(finalAuthor && (finalAuthor.name || finalAuthor.url) ? { author: finalAuthor } : {}),
    ...(icon ? { icon } : {}),
    ...(category ? { category } : {}),
    ...(keywords?.length ? { keywords } : {}),
    ...(homepage ? { homepage } : {}),
    ...(asString(pick("license")) ? { license: asString(pick("license")) } : {}),
    manifestKind: probeKind,
    root,
    components,
    ...(config?.length ? { config } : {}),
    ...(interfaceMeta ? { interfaceMeta } : {}),
    ...(apps?.length ? { apps } : {}),
    ...(onboardingSkill ? { onboardingSkill } : {}),
    ...(onboardingSkillName ? { onboardingSkillName } : {}),
    ...(examples?.length ? { exampleQueries: examples } : {}),
    ...(showcasesPath ? { showcasesPath } : {}),
    ...(showcases?.items.length ? { showcases } : {}),
    ...(hostBindings?.length ? { hostBindings } : {}),
    ...(miniappPath ? { miniappPath } : {}),
    ...(permissions ? { permissions } : {}),
    ...(structuredDiagnostics.length ? { structuredDiagnostics } : {}),
    unsupported,
    diagnostics,
  };
}

// ---------------------------------------------------------------------------
// hooks 文件读取（自有 HookConfig[] 与 Claude 形状二选一，按顶层形状判定）
// ---------------------------------------------------------------------------

const KNOWN_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreModelRequest",
  "PostModelRequest",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "Interrupt",
]);

export type PluginHookEntry = Omit<
  Pick<
    HookConfig,
    | "id"
    | "name"
    | "command"
    | "args"
    | "matcher"
    | "timeoutMs"
    | "event"
    | "enabled"
    | "type"
    | "shell"
    | "commandWindows"
    | "onFailure"
    | "cwd"
    | "background"
    | "statusMessage"
  >,
  "type"
> & {
  /** command 的 shell/process，或 mcp_tool（直接调 MCP 工具） */
  type?: HookConfig["type"] | "mcp_tool";
  /** type=mcp_tool 时的目标与模板输入（服务端/工具在运行时解析） */
  mcpTool?: {
    server: string;
    tool: string;
    input?: Record<string, unknown>;
  };
  /** 展开时命中 ${BUN}：执行层据此补 BUN_BE_BUN=1（编译态 sidecar 充当 bun CLI） */
  usedBun?: boolean;
  /** 所属插件身份（store.activePluginHooks 填充；mcp_tool 解析同插件 MCP 优先） */
  pluginId?: string;
  /** 插件根：执行层注入 CLAUDE_PLUGIN_ROOT / PLUGIN_ROOT 环境变量 */
  pluginRoot?: string;
  /** 插件数据目录：执行层注入 PLUGIN_DATA（Codex Agent Plugins 语义） */
  pluginDataRoot?: string;
};

function readMcpToolFields(
  raw: Record<string, unknown>,
  diagnostics: string[],
): { server: string; tool: string; input?: Record<string, unknown> } | undefined {
  const nested = isRecord(raw.mcpTool) ? raw.mcpTool : raw;
  const server = asString(nested.server);
  const tool = asString(nested.tool);
  if (!server || !tool) {
    diagnostics.push("hooks: mcp_tool handler 缺少 server 或 tool，已忽略");
    return undefined;
  }
  if (nested.input !== undefined && !isRecord(nested.input)) {
    diagnostics.push("hooks: mcp_tool handler 的 input 必须是对象，已忽略");
    return undefined;
  }
  return {
    server,
    tool,
    ...(isRecord(nested.input) ? { input: { ...nested.input } } : {}),
  };
}

function readHooksOurs(doc: unknown, pluginId: string, diagnostics: string[]): PluginHookEntry[] {
  if (!Array.isArray(doc)) return [];
  const out: PluginHookEntry[] = [];
  doc.forEach((item, i) => {
    if (!isRecord(item)) return;
    const event = typeof item.event === "string" ? item.event : "";
    if (!KNOWN_HOOK_EVENTS.has(event)) {
      diagnostics.push(`hooks[${i}]: 未知事件 "${event}"，已忽略`);
      return;
    }
    if (item.type === "mcp_tool") {
      const mcpTool = readMcpToolFields(item, diagnostics);
      if (!mcpTool) return;
      out.push({
        id: `${pluginId}:hook-${i}`,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : `hook-${i + 1}`,
        command: "",
        mcpTool,
        type: "mcp_tool",
        event: event as HookEventName,
        enabled: item.enabled !== false,
        ...(typeof item.matcher === "string" && item.matcher.trim() ? { matcher: item.matcher.trim() } : {}),
        ...(typeof item.timeoutMs === "number" && Number.isFinite(item.timeoutMs)
          ? { timeoutMs: Math.min(Math.max(item.timeoutMs, 1_000), 120_000) }
          : {}),
        ...(item.async === true ? { background: true } : {}),
        ...(item.onFailure === "block" || item.onFailure === "continue"
          ? { onFailure: item.onFailure }
          : {}),
        ...(typeof item.statusMessage === "string" && item.statusMessage.trim()
          ? { statusMessage: item.statusMessage.trim().slice(0, 200) }
          : {}),
      });
      return;
    }
    if (typeof item.command !== "string" || !item.command.trim()) {
      diagnostics.push(`hooks[${i}]: 缺少 command，已忽略`);
      return;
    }
    out.push({
      id: `${pluginId}:hook-${i}`,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : `hook-${i + 1}`,
      command: item.command,
      event: event as HookEventName,
      // 自有形状支持单条开关；Claude 生态没有这个字段，恒为启用
      enabled: item.enabled !== false,
      ...(Array.isArray(item.args) ? { args: item.args.filter((a): a is string => typeof a === "string") } : {}),
      ...(item.type === "shell" || item.type === "process" ? { type: item.type } : {}),
      ...(typeof item.shell === "string" && item.shell.trim() ? { shell: item.shell.trim() } : {}),
      ...(typeof item.commandWindows === "string" && item.commandWindows.trim()
        ? { commandWindows: item.commandWindows.trim() }
        : {}),
      ...(item.onFailure === "block" || item.onFailure === "continue"
        ? { onFailure: item.onFailure }
        : {}),
      ...(typeof item.matcher === "string" && item.matcher.trim() ? { matcher: item.matcher.trim() } : {}),
      ...(typeof item.timeoutMs === "number" && Number.isFinite(item.timeoutMs)
        ? { timeoutMs: Math.min(Math.max(item.timeoutMs, 1_000), 120_000) }
        : {}),
    });
  });
  return out;
}

/**
 * Claude/Codex 形状：按事件名分组的对象
 * `{ "PreToolUse": [{ matcher?, hooks: [{ type: "command", command, timeout? }] }] }`
 * 以及 Agent Plugins 1.1 便携 hooks 的直接 handler：
 * `{ "Stop": [{ command, args? }] }`（无嵌套 hooks 数组、无 type 字段）。
 * timeout 是秒（Claude 语义）→ 毫秒钳制；非 command 类型只接受 mcp_tool。
 */
function readHooksClaude(
  doc: unknown,
  pluginId: string,
  pluginName: string,
  diagnostics: string[],
): PluginHookEntry[] {
  if (!isRecord(doc)) return [];
  const out: PluginHookEntry[] = [];
  let n = 0;
  for (const [event, groups] of Object.entries(doc)) {
    if (event === "$schema") continue;
    if (!KNOWN_HOOK_EVENTS.has(event)) {
      diagnostics.push(`hooks: 未知事件 "${event}"，已忽略`);
      continue;
    }
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isRecord(group)) continue;
      const groupMatcher =
        typeof group.matcher === "string" && group.matcher.trim()
          ? group.matcher.trim()
          : undefined;
      // 便携直接 handler：group 自身带 command 或 type=mcp_tool，没有嵌套 hooks 数组
      const direct =
        !Array.isArray(group.hooks) &&
        (typeof group.command === "string" || group.type === "mcp_tool");
      const inner = Array.isArray(group.hooks) ? group.hooks : direct ? [group] : [];
      for (const h of inner) {
        if (!isRecord(h)) continue;
        const matcher = groupMatcher;
        if (h.type === "mcp_tool") {
          const mcpTool = readMcpToolFields(h, diagnostics);
          if (!mcpTool) continue;
          const timeoutSec =
            typeof h.timeout === "number" && Number.isFinite(h.timeout) ? h.timeout : undefined;
          out.push({
            id: `${pluginId}:hook-${n}`,
            name: `${pluginName}:${n + 1}`,
            command: "",
            mcpTool,
            type: "mcp_tool",
            event: event as HookEventName,
            enabled: true,
            ...(h.async === true ? { background: true } : {}),
            ...(matcher ? { matcher } : {}),
            ...(h.onFailure === "block" || h.onFailure === "continue"
              ? { onFailure: h.onFailure }
              : {}),
            ...(typeof h.statusMessage === "string" && h.statusMessage.trim()
              ? { statusMessage: h.statusMessage.trim().slice(0, 200) }
              : {}),
            ...(timeoutSec !== undefined
              ? { timeoutMs: Math.min(Math.max(Math.round(timeoutSec * 1000), 1_000), 120_000) }
              : {}),
          });
          n += 1;
          continue;
        }
        if (h.type !== undefined && h.type !== "command") {
          diagnostics.push(
            `hooks: handler 类型 "${String(h.type ?? "未声明")}" 暂不支持，已忽略`,
          );
          continue;
        }
        if (typeof h.command !== "string" || !h.command.trim()) {
          diagnostics.push("hooks: command handler 缺少 command，已忽略");
          continue;
        }
        const timeoutSec = typeof h.timeout === "number" && Number.isFinite(h.timeout) ? h.timeout : undefined;
        out.push({
          id: `${pluginId}:hook-${n}`,
          name: `${pluginName}:${n + 1}`,
          command: h.command,
          event: event as HookEventName,
          enabled: true,
          // Claude 嵌套形状的 type:"command" 语义是整串交 shell 解释（引号/变量由
          // shell 处理），对应 kova 的 type:"shell"；Agent Plugins 1.1 便携直接
          // handler `{command, args}` 是 command + args 新进程直执行（args 必须
          // 生效），对应 type:"process"。其 shell 字段（Claude 默认用户 shell）一并透传。
          type: direct ? "process" : "shell",
          ...(Array.isArray(h.args)
            ? { args: h.args.filter((a): a is string => typeof a === "string") }
            : {}),
          ...(typeof h.shell === "string" && h.shell.trim() ? { shell: h.shell.trim() } : {}),
          ...(typeof h.commandWindows === "string" && h.commandWindows.trim()
            ? { commandWindows: h.commandWindows.trim() }
            : {}),
          ...(h.onFailure === "block" || h.onFailure === "continue"
            ? { onFailure: h.onFailure }
            : {}),
          // Codex command handler：async → 后台运行；statusMessage 供详情展示
          ...(h.async === true ? { background: true } : {}),
          ...(typeof h.statusMessage === "string" && h.statusMessage.trim()
            ? { statusMessage: h.statusMessage.trim().slice(0, 200) }
            : {}),
          ...(matcher ? { matcher } : {}),
          ...(timeoutSec !== undefined
            ? { timeoutMs: Math.min(Math.max(Math.round(timeoutSec * 1000), 1_000), 120_000) }
            : {}),
        });
        n += 1;
      }
    }
  }
  return out;
}

/**
 * 解析一份已读出的 hooks 值（文件内容或 manifest 内联对象共用）：
 * - 自有数组形状走 readHooksOurs；
 * - Claude/Codex 的 `{hooks: {事件名: [...]}}` 包装拆一层；
 * - 裸「事件名 → 分组数组」对象直接吃（含 Agent Plugins 1.1 便携直接 handler）。
 */
export function readPluginHooksValue(
  doc: unknown,
  pluginId: string,
  pluginName: string,
  diagnostics: string[],
  expectedSchemaVersion?: string,
): PluginHookEntry[] {
  if (
    expectedSchemaVersion &&
    isRecord(doc) &&
    "$schema" in doc
  ) {
    const expected = `https://agent-plugins.org/schemas/${expectedSchemaVersion}/hooks.schema.json`;
    if (doc.$schema !== expected) {
      diagnostics.push(
        `hooks: $schema 与 plugin.json 版本不一致（期望 ${expected}，实际 ${doc.$schema}），已忽略该组件`,
      );
      return [];
    }
  }
  if (Array.isArray(doc)) return readHooksOurs(doc, pluginId, diagnostics);
  if (isRecord(doc)) {
    // Claude/Codex 的 hooks 文件外层还有一层 `{"hooks": {事件名: [...]}}` 包装，
    // 而 readHooksClaude 吃的是内层「事件名 → 分组数组」。不拆这层的话顶层唯一的
    // 键 `hooks` 会被当成事件名，撞进未知事件白名单被丢弃，整个插件的 hooks
    // 静默为空。裸事件名对象仍按原样吃，两种写法都支持。
    const inner = isRecord(doc.hooks) ? doc.hooks : doc;
    return readHooksClaude(inner, pluginId, pluginName, diagnostics);
  }
  diagnostics.push("hooks: 顶层必须是数组或对象");
  return [];
}

/** 读取插件 hooks 文件（形状自动判定）；文件缺失/坏 JSON 返回空并记诊断 */
export function readPluginHooksFile(
  absPath: string,
  pluginId: string,
  pluginName: string,
  diagnostics: string[],
  expectedSchemaVersion?: string,
): PluginHookEntry[] {
  if (!existsSync(absPath)) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(absPath, "utf8"));
  } catch (err) {
    diagnostics.push(`hooks: 解析失败（${err instanceof Error ? err.message : String(err)}）`);
    return [];
  }
  return readPluginHooksValue(
    doc,
    pluginId,
    pluginName,
    diagnostics,
    expectedSchemaVersion,
  );
}

// ---------------------------------------------------------------------------
// UI 面板声明（panels.json：插件向右侧面板贡献的自包含 HTML 面板清单）
// ---------------------------------------------------------------------------

/** 桥能力白名单：document=文档读写 / export=产物落盘 / agent=composer 预填 / notify=提示条 */
export const PANEL_PERMISSIONS = ["document", "export", "agent", "notify"] as const;
export type PluginPanelPermission = (typeof PANEL_PERMISSIONS)[number];

/** panels.json 单条目解析产物（字段已经过合法性与包含性校验） */
export type PluginPanelDecl = {
  id: string;
  title: string;
  /** 面板图标：相对路径（读取时转 data URL）或 http(s)/data URL 原样 */
  icon?: string;
  /** 自包含单文件 HTML（相对插件根；前端 blob 挂载进 sandboxed iframe） */
  entry: string;
  /** 匹配该 glob 的工作区文件可「在面板中打开」（如 "*.canvas.json"） */
  opens: string[];
  permissions: PluginPanelPermission[];
};

const PANEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 极简 glob 判定（仅 `*` 通配整段路径字符；opens 匹配与前端同款语义） */
export function globMatch(pattern: string, path: string): boolean {
  const re = new RegExp(
    "^" +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, ".") +
      "$",
    "i",
  );
  return re.test(path.replace(/\\/g, "/"));
}

/**
 * 读取插件面板声明文件（顶层数组）。硬错误（文件缺失/坏 JSON）返回空并记诊断；
 * 单条目坏（id 非法/entry 缺失或不逃逸但非 HTML/重复 id）跳过该条继续其余，
 * 权限与 opens 逐字段宽松过滤——面板可用性优先于严格性。
 */
export function readPluginPanelsFile(
  absPath: string,
  pluginRoot: string,
  diagnostics: string[],
): PluginPanelDecl[] {
  if (!existsSync(absPath)) {
    diagnostics.push("panels: 声明的文件不存在");
    return [];
  }
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(absPath, "utf8"));
  } catch (err) {
    diagnostics.push(`panels: 解析失败（${err instanceof Error ? err.message : String(err)}）`);
    return [];
  }
  if (!Array.isArray(doc)) {
    diagnostics.push("panels: 顶层必须是数组");
    return [];
  }
  const out: PluginPanelDecl[] = [];
  const seen = new Set<string>();
  doc.forEach((item, i) => {
    if (!isRecord(item)) {
      diagnostics.push(`panels[${i}]: 条目必须是对象，已忽略`);
      return;
    }
    const id = asString(item.id);
    if (!id || !PANEL_ID_RE.test(id)) {
      diagnostics.push(`panels[${i}]: id 缺失或非法（需匹配 ${PANEL_ID_RE.source}），已忽略`);
      return;
    }
    if (seen.has(id)) {
      diagnostics.push(`panels[${i}]: 重复 id "${id}"，已忽略`);
      return;
    }
    const title = asString(item.title) ?? id;
    const entryRaw = asString(item.entry);
    if (!entryRaw) {
      diagnostics.push(`panels[${i}]: 缺少 entry，已忽略`);
      return;
    }
    const contained = containedRelPath(pluginRoot, entryRaw, `panels[${i}].entry`, diagnostics);
    if (!contained) return;
    if (!/\.html?$/i.test(contained)) {
      diagnostics.push(`panels[${i}]: entry 必须是 .html 文件（"${entryRaw}"），已忽略`);
      return;
    }
    const perms: PluginPanelPermission[] = [];
    if (Array.isArray(item.permissions)) {
      for (const p of item.permissions) {
        if (
          typeof p === "string" &&
          (PANEL_PERMISSIONS as readonly string[]).includes(p) &&
          !perms.includes(p as PluginPanelPermission)
        ) {
          perms.push(p as PluginPanelPermission);
        }
      }
    }
    const opens: string[] = [];
    if (Array.isArray(item.opens)) {
      for (const g of item.opens) {
        if (typeof g === "string" && g.trim()) opens.push(g.trim());
      }
    }
    const icon = asString(item.icon);
    let iconRel: string | undefined;
    if (icon) {
      if (/^(https?:|data:)/i.test(icon)) iconRel = icon;
      else iconRel = containedRelPath(pluginRoot, icon, `panels[${i}].icon`, diagnostics);
    }
    seen.add(id);
    out.push({
      id,
      title,
      ...(iconRel ? { icon: iconRel } : {}),
      entry: contained,
      opens,
      permissions: perms,
    });
  });
  return out;
}
