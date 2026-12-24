/**
 * 跨机配置同步的读写与编排层：收集本机 ~/.kova 配置 → 打包导出/预览 diff/
 * 备份后应用，并触发现有的热重载链。纯格式/脱敏/校验/差异函数在 config-pack.ts。
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getHookConfigs, initHooks, setHookConfigs } from "../agent/hooks";
import { globalCommandsDir } from "../commands/commands";
import { dropServer } from "../mcp/mcp-cache";
import { activeMcpServers, systemMcpConfigPath } from "../mcp/mcp-config";
import { mcpManager } from "../mcp/mcp-manager";
import {
  activePlugins,
  listInstalledPlugins,
  marketplacesFilePath,
  resolvePluginComponents,
} from "../plugins/plugins";
import {
  readMarketplaceRecords,
  writeMarketplaceRecords,
} from "../plugins/registry";
import { reloadMcpToolsIfPresenceChanged, reloadSkills, reloadSubagents } from "../sessions/sessions";
import {
  compatHomeSkillsDir,
  systemSkillsDir,
} from "../skills/discovery";
import { parseSkillDoc, saveSkillDoc } from "../skills/skills";
import {
  builtinSubagents,
  normalizeSubagentName,
  parseSubagentDraftYaml,
  systemSubagentsDir,
} from "../subagent/subagent-definitions";
import {
  CONFIG_CATEGORIES,
  CONFIG_PACK_FORMAT,
  CONFIG_PACK_MAX_FILE_BYTES,
  CONFIG_PACK_MAX_SKILL_BYTES,
  CONFIG_PACK_VERSION,
  CONFIG_REDACTED,
  containsRedacted,
  diffConfigPack,
  encodeConfigPackText,
  hashSkillFiles,
  isPlainRecord,
  parseConfigPackText,
  redactHookConfig,
  redactHooks,
  redactMcpDef,
  sha256Hex,
  stableJson,
  summarizePack,
  type CommandPackEntry,
  type ConfigApplyResultItem,
  type ConfigCategory,
  type ConfigPack,
  type ConfigPackCategories,
  type ConfigPackSummary,
  type ConfigPreview,
  type ConfigPreviewItem,
  type LocalConfigSnapshot,
  type McpPackEntry,
  type PluginRefsPack,
  type SkillPackEntry,
  type SubagentPackEntry,
} from "./config-pack";

// 注：ConfigPreviewResult 在下方定义（避免循环类型名冲突）
export type ConfigPreviewResult = ConfigPreview & {
  pack: {
    createdAt: string;
    source: ConfigPack["source"];
    encrypted: boolean;
  };
};

export type ConfigExportOptions = {
  categories?: ConfigCategory[];
  includeSecrets?: boolean;
  passphrase?: string;
  appVersion?: string;
};

export type ConfigExportResult = {
  data: string;
  summary: ConfigPackSummary;
};

export type ConfigSelection = { category: ConfigCategory; id: string } | string;

export type ConfigApplyResult = {
  items: ConfigApplyResultItem[];
  backupDir?: string;
  reloadErrors?: string[];
};

const SKILLS_MAX_SCAN = 256;
const COMMANDS_MAX_SCAN = 512;
const SUBAGENTS_MAX_SCAN = 256;
const MCP_MAX_SCAN = 256;
const HOOK_MAX_SCAN = 512;
const RESERVED_COMMAND_NAMES = new Set([
  "shell",
  "browser",
  "explorer",
  "activity",
  "review",
  "plan",
  "ask",
  "goal",
]);
const MCP_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function safeNameForBackup(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 120) || "item";
}

function isRegularFile(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function readTextLimited(path: string): string | undefined {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink()) return undefined;
    if (st.size > CONFIG_PACK_MAX_FILE_BYTES) return undefined;
    const raw = readFileSync(path, "utf8");
    if (raw.includes("\0")) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

/* ------------------------------ 本机配置收集 ------------------------------ */

function collectSkillDirFiles(root: string, diagnostics: string[]): Record<string, string> {
  const files: Record<string, string> = {};
  let totalBytes = 0;
  let count = 0;
  const walk = (dir: string, relPrefix: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const abs = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let lst;
      try {
        lst = lstatSync(abs);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!lst.isFile()) continue;
      if (count >= 64) {
        diagnostics.push(`skill ${root}: 附属文件超过 64 个，已忽略多余文件`);
        return;
      }
      if (lst.size > CONFIG_PACK_MAX_FILE_BYTES) {
        diagnostics.push(`skill ${root}: ${rel} 超过单文件上限，已跳过`);
        continue;
      }
      const content = readTextLimited(abs);
      if (content === undefined) {
        diagnostics.push(`skill ${root}: ${rel} 不是可读文本，已跳过`);
        continue;
      }
      if (totalBytes + Buffer.byteLength(content, "utf8") > CONFIG_PACK_MAX_SKILL_BYTES) {
        diagnostics.push(`skill ${root}: 文件总量超过上限，已忽略后续文件`);
        return;
      }
      totalBytes += Buffer.byteLength(content, "utf8");
      count += 1;
      files[rel] = content;
    }
  };
  walk(root, "");
  return files;
}

export function scanSkillsDirectory(
  dir: string,
  diagnostics: string[] = [],
): SkillPackEntry[] {
  if (!dir || !existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out: SkillPackEntry[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (name.startsWith(".")) continue;
    if (out.length >= SKILLS_MAX_SCAN) {
      diagnostics.push(`skills 目录 ${dir}: 条数超过上限，已截断`);
      break;
    }
    const full = join(dir, name);
    let lst;
    try {
      lst = lstatSync(full);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) continue;
    let files: Record<string, string> | undefined;
    let relPath = name;
    if (lst.isFile() && /\.md$/i.test(name)) {
      const raw = readTextLimited(full);
      if (raw === undefined) continue;
      files = { "SKILL.md": raw };
    } else if (lst.isDirectory()) {
      if (!isRegularFile(join(full, "SKILL.md"))) continue;
      files = collectSkillDirFiles(full, diagnostics);
      if (!files["SKILL.md"]) continue;
      relPath = `${name}/`;
    } else {
      continue;
    }
    const parsed = parseSkillDoc(files["SKILL.md"], {
      fallbackName: lst.isFile() ? name.replace(/\.md$/i, "") : name,
    });
    if (!parsed.ok) {
      diagnostics.push(`skill ${relPath}: 解析失败（${parsed.errors.join("；")}），已跳过`);
      continue;
    }
    const key = parsed.draft.name.trim().toLowerCase();
    if (seen.has(key)) {
      diagnostics.push(`skill ${relPath}: 与已扫描技能「${parsed.draft.name}」同名，已跳过`);
      continue;
    }
    seen.add(key);
    out.push({
      id: parsed.draft.name,
      relPath,
      sha256: hashSkillFiles(files),
      files,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function collectCommands(diagnostics: string[]): CommandPackEntry[] {
  const dir = globalCommandsDir();
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out: CommandPackEntry[] = [];
  for (const name of names) {
    if (!/\.md$/i.test(name) || name.startsWith(".")) continue;
    if (RESERVED_COMMAND_NAMES.has(name.slice(0, -3))) continue;
    if (out.length >= COMMANDS_MAX_SCAN) {
      diagnostics.push("commands 条数超过上限，已截断");
      break;
    }
    const full = join(dir, name);
    if (!isRegularFile(full)) continue;
    const content = readTextLimited(full);
    if (content === undefined) continue;
    out.push({ id: name, content, sha256: sha256Hex(content) });
  }
  return out;
}

function collectSubagents(diagnostics: string[]): SubagentPackEntry[] {
  const dir = systemSubagentsDir();
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out: SubagentPackEntry[] = [];
  for (const name of names) {
    if (!/\.ya?ml$/i.test(name) || name.startsWith(".")) continue;
    if (out.length >= SUBAGENTS_MAX_SCAN) {
      diagnostics.push("subagents 条数超过上限，已截断");
      break;
    }
    const full = join(dir, name);
    if (!isRegularFile(full)) continue;
    const content = readTextLimited(full);
    if (content === undefined) continue;
    const parsed = parseSubagentDraftYaml(content, "system");
    if (!parsed.ok) {
      diagnostics.push(`subagent ${name}: ${parsed.errors.join("；")}，已跳过`);
      continue;
    }
    out.push({ id: name, content, sha256: sha256Hex(content) });
  }
  return out;
}

function collectMcpServers(diagnostics: string[]): McpPackEntry[] {
  const path = systemMcpConfigPath();
  if (!existsSync(path)) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    diagnostics.push(
      `mcp.json 解析失败: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
  if (!isPlainRecord(doc) || !isPlainRecord(doc.mcpServers)) return [];
  const out: McpPackEntry[] = [];
  for (const name of Object.keys(doc.mcpServers).sort()) {
    if (out.length >= MCP_MAX_SCAN) {
      diagnostics.push("mcpServers 条数超过上限，已截断");
      break;
    }
    if (!MCP_NAME_RE.test(name)) continue;
    const def = doc.mcpServers[name];
    if (!isPlainRecord(def)) continue;
    out.push({ name, def: cloneJson(def) });
  }
  return out;
}

async function collectHooks(): Promise<Array<Record<string, unknown>>> {
  await initHooks();
  const hooks = getHookConfigs() as unknown as Array<Record<string, unknown>>;
  return cloneJson(hooks)
    .sort((a, b) => String(a.id ?? "").localeCompare(String(b.id ?? "")))
    .slice(0, HOOK_MAX_SCAN);
}

function collectPluginRefs(): PluginRefsPack {
  const marketplaces = readMarketplaceRecords()
    .map((record) => cloneJson(record as unknown as Record<string, unknown>))
    .sort((a, b) => String(a.id ?? "").localeCompare(String(b.id ?? "")));
  const installed = listInstalledPlugins()
    .map((plugin) => ({
      pluginId: plugin.pluginId,
      name: plugin.name,
      marketplaceId: plugin.mktId,
      version: plugin.version,
    }))
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  return { marketplaces, installed };
}

/** 递归收集只读技能名（兼容生态目录的 @org/@user 嵌套布局与插件技能目录） */
function collectSkillNamesDeep(
  dir: string,
  names: Set<string>,
  depth = 0,
): void {
  if (depth > 4 || !dir || !existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const full = join(dir, name);
    let lst;
    try {
      lst = lstatSync(full);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) continue;
    if (lst.isFile() && /\.md$/i.test(name)) {
      const raw = readTextLimited(full);
      if (raw === undefined) continue;
      const parsed = parseSkillDoc(raw, { fallbackName: name.replace(/\.md$/i, "") });
      if (parsed.ok) names.add(parsed.draft.name.trim().toLowerCase());
      continue;
    }
    if (!lst.isDirectory()) continue;
    const skillMd = join(full, "SKILL.md");
    if (isRegularFile(skillMd)) {
      const raw = readTextLimited(skillMd);
      if (raw !== undefined) {
        const parsed = parseSkillDoc(raw, { fallbackName: name });
        if (parsed.ok) names.add(parsed.draft.name.trim().toLowerCase());
      }
      continue; // 技能目录内部子目录是附属资源，不再往下找技能
    }
    collectSkillNamesDeep(full, names, depth + 1);
  }
}

function collectReadonlySkillNames(): string[] {
  const names = new Set<string>();
  const addFrom = (dir: string): void => collectSkillNamesDeep(dir, names);
  addFrom(compatHomeSkillsDir());
  for (const plugin of activePlugins()) {
    for (const dir of resolvePluginComponents(plugin.manifest, "skills")) {
      try {
        if (statSync(dir).isDirectory()) addFrom(dir);
      } catch {
        // 组件目录不存在/不可读：忽略
      }
    }
  }
  return [...names];
}

export async function collectLocalConfig(): Promise<LocalConfigSnapshot> {
  const diagnostics: string[] = [];
  const skills = scanSkillsDirectory(systemSkillsDir(), diagnostics);
  const commands = collectCommands(diagnostics);
  const subagents = collectSubagents(diagnostics);
  const mcpServers = collectMcpServers(diagnostics);
  const hooks = await collectHooks();
  const pluginRefs = collectPluginRefs();
  for (const diagnostic of diagnostics) {
    // 收集诊断不阻断导出；只在进程日志留痕（协议载荷不带噪声）
    if (process.env.PI_CONFIG_SYNC_DEBUG === "1") {
      console.warn("[config-sync]", diagnostic);
    }
  }
  return {
    skills,
    commands,
    subagents,
    mcpServers,
    hooks,
    pluginRefs,
    readonlySkillNames: collectReadonlySkillNames(),
  };
}

/* ------------------------------ 导出/预览 ------------------------------ */

function validateCategorySelection(categories: unknown): ConfigCategory[] {
  if (categories === undefined) return [...CONFIG_CATEGORIES];
  if (!Array.isArray(categories)) throw new Error("categories 必须是数组");
  const out: ConfigCategory[] = [];
  for (const raw of categories) {
    if (typeof raw !== "string" || !(CONFIG_CATEGORIES as readonly string[]).includes(raw)) {
      throw new Error(`未知配置类别: ${String(raw)}`);
    }
    if (!out.includes(raw as ConfigCategory)) out.push(raw as ConfigCategory);
  }
  return out;
}

export async function exportConfigPack(
  options: ConfigExportOptions = {},
): Promise<ConfigExportResult> {
  const categoriesSelected = new Set(validateCategorySelection(options.categories));
  const includeSecrets = options.includeSecrets === true;
  const passphrase = typeof options.passphrase === "string" ? options.passphrase : "";
  if (includeSecrets && !passphrase) {
    throw new Error("包含凭据导出必须设置口令（用于整包加密）");
  }
  const local = await collectLocalConfig();
  const categories: ConfigPackCategories = {};
  if (categoriesSelected.has("skills")) categories.skills = local.skills;
  if (categoriesSelected.has("commands")) categories.commands = local.commands;
  if (categoriesSelected.has("subagents")) categories.subagents = local.subagents;
  if (categoriesSelected.has("mcpServers")) {
    categories.mcpServers = local.mcpServers.map((entry) => ({
      name: entry.name,
      def: includeSecrets ? entry.def : redactMcpDef(entry.def),
    }));
  }
  if (categoriesSelected.has("hooks")) {
    categories.hooks = includeSecrets ? cloneJson(local.hooks) : redactHooks(local.hooks);
  }
  if (categoriesSelected.has("pluginRefs")) categories.pluginRefs = local.pluginRefs;
  const appVersion =
    options.appVersion ??
    (process.env.KOVA_APP_VERSION?.trim() ? process.env.KOVA_APP_VERSION.trim() : undefined);
  const pack: ConfigPack = {
    format: CONFIG_PACK_FORMAT,
    version: CONFIG_PACK_VERSION,
    createdAt: new Date().toISOString(),
    source: {
      platform: process.platform,
      ...(appVersion ? { appVersion } : {}),
    },
    categories,
  };
  const { data, encrypted } = encodeConfigPackText(pack, { includeSecrets, passphrase });
  return { data, summary: summarizePack(pack, { data, encrypted }) };
}

export async function previewConfigPackText(
  data: string,
  passphrase?: string,
): Promise<ConfigPreviewResult> {
  const { pack, encrypted } = parseConfigPackText(data, passphrase);
  const local = await collectLocalConfig();
  const preview = diffConfigPack(pack, local);
  return {
    ...preview,
    pack: {
      createdAt: pack.createdAt,
      source: pack.source,
      encrypted,
    },
  };
}

/* ------------------------------ 应用（写入 + 备份） ------------------------------ */

function configBackupRoot(): string {
  if (process.env.PI_CONFIG_SYNC_BACKUP_DIR?.trim()) {
    return resolve(process.env.PI_CONFIG_SYNC_BACKUP_DIR.trim());
  }
  if (process.env.PI_DB_PATH?.trim()) {
    return join(dirname(resolve(process.env.PI_DB_PATH.trim())), "config-sync-backups");
  }
  return join(homedir(), ".kova", "config-sync-backups");
}

function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, content, "utf8");
  try {
    renameSync(tmp, path);
  } catch {
    writeFileSync(path, content, "utf8");
    rmSync(tmp, { force: true });
  }
}

function readJsonRecord(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isPlainRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function mergeMcpDef(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  if (!containsRedacted(incoming)) return cloneJson(incoming);
  const merged: Record<string, unknown> = { ...cloneJson(existing), ...cloneJson(incoming) };
  for (const field of ["env", "headers"]) {
    const inc = incoming[field];
    if (inc === undefined) continue;
    if (!isPlainRecord(inc)) {
      // 畸形字段被脱敏成占位符时不能把本地有效 env/headers 覆盖掉
      if (containsRedacted(inc) && field in existing) {
        merged[field] = cloneJson(existing[field]);
      }
      continue;
    }
    const base = isPlainRecord(existing[field]) ? { ...(existing[field] as Record<string, unknown>) } : {};
    for (const [key, value] of Object.entries(inc)) {
      if (value === CONFIG_REDACTED && key in base) continue;
      base[key] = value;
    }
    merged[field] = base;
  }
  return merged;
}

function mergeHookConfig(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...cloneJson(existing), ...cloneJson(incoming) };
  for (const field of ["command", "commandWindows", "shell", "args"]) {
    if (field in incoming && containsRedacted(incoming[field]) && field in existing) {
      merged[field] = cloneJson(existing[field]);
    }
  }
  return merged;
}

function resolveSelectedItems(
  preview: ConfigPreview,
  selections?: ConfigSelection[],
): ConfigPreviewItem[] {
  const items = preview.categories.flatMap((category) => category.items);
  if (selections === undefined) {
    return items.filter((item) => item.selectedByDefault);
  }
  if (!Array.isArray(selections)) throw new Error("selections 必须是数组");
  const byKey = new Map(items.map((item) => [`${item.category}\0${item.id}`, item]));
  const out: ConfigPreviewItem[] = [];
  const seen = new Set<string>();
  for (const raw of selections) {
    let category = "";
    let id = "";
    if (typeof raw === "string") {
      const sep = raw.indexOf(":");
      if (sep <= 0) continue;
      category = raw.slice(0, sep);
      id = raw.slice(sep + 1);
    } else if (raw && typeof raw === "object") {
      category = String(raw.category ?? "");
      id = String(raw.id ?? "");
    }
    const key = `${category}\0${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const item = byKey.get(key);
    if (item) out.push(item);
  }
  return out;
}

async function reloadMcpConnectionsDirect(
  cwd?: string,
  projectId?: string,
): Promise<void> {
  const defs = await activeMcpServers(cwd, projectId);
  const keep = new Set(defs.map((def) => def.name));
  const removed = mcpManager.entryNames().filter((name) => !keep.has(name));
  mcpManager.applyConfig(defs);
  mcpManager.prewarm(defs);
  mcpManager.warmCatalog(defs.filter((def) => def.layer === "plugin"));
  for (const name of removed) dropServer(name);
}

export type ConfigApplyOptions = {
  cwd?: string;
  projectId?: string;
};

export async function applyConfigPackText(
  data: string,
  selections?: ConfigSelection[],
  passphrase?: string,
  options: ConfigApplyOptions = {},
): Promise<ConfigApplyResult> {
  const { pack } = parseConfigPackText(data, passphrase);
  const local = await collectLocalConfig();
  const preview = diffConfigPack(pack, local);
  const selected = resolveSelectedItems(preview, selections);
  const results: ConfigApplyResultItem[] = [];
  const reloadErrors: string[] = [];
  let backupDir: string | undefined;

  const ensureBackupDir = (): string => {
    if (backupDir) return backupDir;
    const root = configBackupRoot();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let candidate = join(root, stamp);
    let suffix = 1;
    while (existsSync(candidate)) {
      candidate = join(root, `${stamp}-${suffix}`);
      suffix += 1;
    }
    mkdirSync(candidate, { recursive: true });
    backupDir = candidate;
    return candidate;
  };
  const backupText = (rel: string, content: string): void => {
    const target = join(ensureBackupDir(), rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  };
  const backupFileIfExists = (rel: string, sourcePath: string): void => {
    if (!existsSync(sourcePath)) return;
    const target = join(ensureBackupDir(), rel);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(sourcePath, target);
  };

  const skillById = new Map(
    (pack.categories.skills ?? []).map((entry) => [entry.id.trim().toLowerCase(), entry]),
  );
  const commandById = new Map((pack.categories.commands ?? []).map((entry) => [entry.id, entry]));
  const subagentById = new Map(
    (pack.categories.subagents ?? []).map((entry) => [entry.id, entry]),
  );
  const mcpByName = new Map(
    (pack.categories.mcpServers ?? []).map((entry) => [entry.name, entry]),
  );
  const hookById = new Map(
    (pack.categories.hooks ?? []).map((entry) => [String(entry.id), entry]),
  );
  const marketplacesById = new Map(
    (pack.categories.pluginRefs?.marketplaces ?? []).map((entry) => [String(entry.id), entry]),
  );

  const hookOps: ConfigPreviewItem[] = [];
  const pluginOps: ConfigPreviewItem[] = [];
  let appliedSkills = false;
  let appliedSubagents = false;
  let appliedMcp = false;
  let mcpBackedUp = false;

  for (const item of selected) {
    if (item.status === "same") {
      results.push({ category: item.category, id: item.id, status: "skipped", message: "本地已是最新，无需更新" });
      continue;
    }
    if (item.status === "conflict") {
      results.push({
        category: item.category,
        id: item.id,
        status: "skipped",
        message: item.note ?? "与本地只读层/内置配置冲突，已跳过",
      });
      continue;
    }
    if (item.category === "hooks") {
      hookOps.push(item);
      continue;
    }
    if (item.category === "pluginRefs") {
      pluginOps.push(item);
      continue;
    }
    try {
      if (item.category === "skills") {
        const entry = skillById.get(item.id.trim().toLowerCase());
        if (!entry) throw new Error("配置包中缺少对应技能");
        const raw = entry.files["SKILL.md"];
        if (typeof raw !== "string") throw new Error("技能缺少 SKILL.md");
        const parsed = parseSkillDoc(raw, { fallbackName: item.id });
        if (!parsed.ok) throw new Error(parsed.errors.join("；"));
        const existing = local.skills.find(
          (skill) => skill.id.trim().toLowerCase() === item.id.trim().toLowerCase(),
        );
        if (existing) {
          for (const [rel, content] of Object.entries(existing.files)) {
            const base = safeNameForBackup(existing.id);
            backupText(join("skills", base, ...rel.split("/")), content);
          }
        }
        const auxFiles = Object.entries(entry.files)
          .filter(([rel]) => rel !== "SKILL.md")
          .map(([path, content]) => ({ path, content }));
        // 保留源 SKILL.md 原文（第三方 frontmatter/格式不丢）与目录形态
        const directoryForm =
          entry.relPath.trim().endsWith("/") || auxFiles.length > 0;
        await saveSkillDoc("system", parsed.draft, {
          rawSkillMd: raw,
          ...(auxFiles.length > 0 ? { files: auxFiles } : {}),
          ...(directoryForm ? { forceDirectory: true } : {}),
        });
        appliedSkills = true;
        results.push({ category: "skills", id: item.id, status: "applied" });
      } else if (item.category === "commands") {
        const entry = commandById.get(item.id);
        if (!entry) throw new Error("配置包中缺少对应命令");
        if (!/^[A-Za-z][\w-]*\.md$/.test(entry.id)) throw new Error("命令文件名非法");
        const name = entry.id.slice(0, -3);
        if (RESERVED_COMMAND_NAMES.has(name)) throw new Error(`命令名 "${name}" 为前端保留名`);
        const target = join(globalCommandsDir(), entry.id);
        backupFileIfExists(join("commands", entry.id), target);
        writeAtomic(target, entry.content);
        results.push({ category: "commands", id: item.id, status: "applied" });
      } else if (item.category === "subagents") {
        const entry = subagentById.get(item.id);
        if (!entry) throw new Error("配置包中缺少对应子代理定义");
        if (!/^(?!\.)[A-Za-z0-9._-]+\.ya?ml$/i.test(entry.id)) {
          throw new Error("子代理文件名非法");
        }
        const parsed = parseSubagentDraftYaml(entry.content, "system");
        if (!parsed.ok) throw new Error(parsed.errors.join("；"));
        const nameNorm = normalizeSubagentName(parsed.draft.name);
        if (builtinSubagents().some((def) => normalizeSubagentName(def.name) === nameNorm)) {
          throw new Error(`子代理「${parsed.draft.name}」与内置子代理同名，未覆盖`);
        }
        const target = join(systemSubagentsDir(), entry.id);
        backupFileIfExists(join("subagents", entry.id), target);
        writeAtomic(target, entry.content);
        appliedSubagents = true;
        results.push({ category: "subagents", id: item.id, status: "applied" });
      } else if (item.category === "mcpServers") {
        const entry = mcpByName.get(item.id);
        if (!entry) throw new Error("配置包中缺少对应 MCP 服务器");
        if (!MCP_NAME_RE.test(entry.name)) throw new Error("MCP 服务器名非法");
        const path = systemMcpConfigPath();
        if (!mcpBackedUp) {
          backupFileIfExists(join("mcpServers", "mcp.json"), path);
          mcpBackedUp = true;
        }
        const doc = readJsonRecord(path);
        const servers = isPlainRecord(doc.mcpServers) ? doc.mcpServers : {};
        const existing = servers[entry.name];
        const nextDef = isPlainRecord(existing)
          ? mergeMcpDef(existing as Record<string, unknown>, entry.def)
          : cloneJson(entry.def);
        servers[entry.name] = nextDef;
        doc.mcpServers = servers;
        writeAtomic(path, `${JSON.stringify(doc, null, 2)}\n`);
        appliedMcp = true;
        results.push({ category: "mcpServers", id: item.id, status: "applied" });
      } else {
        results.push({ category: item.category, id: item.id, status: "skipped", message: "不支持的类别" });
      }
    } catch (error) {
      results.push({
        category: item.category,
        id: item.id,
        status: "failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // hooks：整表合并后一次落 kv；只更新/追加选中项，绝不删除本地独有钩子
  if (hookOps.length > 0) {
    const original = getHookConfigs().map((hook) => cloneJson(hook as unknown as Record<string, unknown>));
    let next = original.map((hook) => cloneJson(hook));
    let changed = false;
    let overwroteExisting = false;
    const targets: Array<{ item: ConfigPreviewItem; ok: boolean; message?: string }> = [];
    for (const item of hookOps) {
      const incoming = hookById.get(item.id);
      if (!incoming) {
        targets.push({ item, ok: false, message: "配置包中缺少对应钩子" });
        continue;
      }
      const index = next.findIndex((hook) => String(hook.id) === item.id);
      if (index >= 0) {
        overwroteExisting = true;
        next[index] = mergeHookConfig(next[index]!, incoming);
      } else {
        next.push(cloneJson(incoming));
      }
      changed = true;
      targets.push({ item, ok: true });
    }
    if (changed) {
      if (overwroteExisting) {
        backupText("hooks/hooks.json", `${JSON.stringify(original, null, 2)}\n`);
      }
      const ok = await setHookConfigs(next);
      for (const target of targets) {
        if (!target.ok) {
          results.push({ category: "hooks", id: target.item.id, status: "skipped", message: target.message });
        } else if (ok) {
          results.push({ category: "hooks", id: target.item.id, status: "applied" });
        } else {
          results.push({ category: "hooks", id: target.item.id, status: "failed", message: "钩子配置写入失败" });
        }
      }
    } else {
      for (const target of targets) {
        results.push({
          category: "hooks",
          id: target.item.id,
          status: target.ok ? "skipped" : "failed",
          ...(target.message ? { message: target.message } : {}),
        });
      }
    }
  }

  // pluginRefs：市场登记表可合并回写；已装插件包文件不迁移，提示重装
  if (pluginOps.length > 0) {
    const marketplaceOps = pluginOps.filter((item) => item.id.startsWith("marketplace:"));
    const installedOps = pluginOps.filter((item) => item.id.startsWith("plugin:"));
    let changed = false;
    if (marketplaceOps.length > 0) {
      const current = readMarketplaceRecords().map((record) => cloneJson(record as unknown as Record<string, unknown>));
      let backedUp = false;
      for (const item of marketplaceOps) {
        const id = item.id.slice("marketplace:".length);
        const incoming = marketplacesById.get(id);
        if (!incoming) {
          results.push({ category: "pluginRefs", id: item.id, status: "failed", message: "配置包中缺少对应市场" });
          continue;
        }
        const index = current.findIndex((record) => String(record.id) === id);
        if (index >= 0) {
          if (current[index]!.builtin === true && incoming.builtin !== true) {
            results.push({
              category: "pluginRefs",
              id: item.id,
              status: "skipped",
              message: "内置市场由应用管理，已跳过",
            });
            continue;
          }
          if (!backedUp) {
            backupFileIfExists(join("pluginRefs", "marketplaces.json"), marketplacesFilePath());
            backedUp = true;
          }
          current[index] = { ...current[index]!, ...cloneJson(incoming) };
        } else {
          current.push(cloneJson(incoming));
        }
        changed = true;
        results.push({ category: "pluginRefs", id: item.id, status: "applied" });
      }
      if (changed) {
        writeMarketplaceRecords(current as unknown as Parameters<typeof writeMarketplaceRecords>[0]);
      }
    }
    for (const item of installedOps) {
      results.push({
        category: "pluginRefs",
        id: item.id,
        status: "skipped",
        message: "插件包文件不随配置包迁移，请在插件市场重新安装",
      });
    }
  }

  // 热重载：技能/子代理/ MCP 变更后让活动会话立即看到新配置
  if (appliedSkills) {
    try {
      await reloadSkills();
    } catch (error) {
      reloadErrors.push(`skills: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (appliedSubagents) {
    try {
      await reloadSubagents();
    } catch (error) {
      reloadErrors.push(`subagents: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (appliedMcp) {
    try {
      await reloadMcpConnectionsDirect(options.cwd, options.projectId);
      await reloadMcpToolsIfPresenceChanged();
    } catch (error) {
      reloadErrors.push(`mcp: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    items: results,
    ...(backupDir ? { backupDir } : {}),
    ...(reloadErrors.length > 0 ? { reloadErrors } : {}),
  };
}
