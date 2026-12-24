/**
 * 跨机配置包：格式、脱敏、加密、校验与差异计算（纯函数，不直接读写用户配置）。
 *
 * 文件落点与热重载见 config-sync.ts。设计约束：
 * - 默认导出不含 MCP env/headers 明文与 hooks 命令里的疑似密钥（保留 key 名与
 *   `<redacted>` 占位）；显式包含凭据时必须带口令整包 AES-256-GCM 加密
 *   （PBKDF2-SHA256 600k 迭代，参数口径对齐 backup-stream.ts）；
 * - 包内所有路径字段按相对路径白名单校验，拒绝绝对路径/`..`/控制字符；
 * - 差异状态：new / update / conflict / same；冲突默认不勾选，应用时跳过；
 * - 永不删除本地独有条目（导入只按选中项写入/合并）。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  pbkdf2Sync,
  randomBytes,
} from "node:crypto";

export const CONFIG_PACK_FORMAT = "kova-config";
export const CONFIG_PACK_VERSION = 1;
export const CONFIG_PACK_KDF_ITERATIONS = 600_000;
export const CONFIG_PACK_MAX_BYTES = 16 * 1024 * 1024;
export const CONFIG_PACK_MAX_FILE_BYTES = 1024 * 1024;
export const CONFIG_PACK_MAX_SKILL_BYTES = 2 * 1024 * 1024;
export const CONFIG_REDACTED = "<redacted>";

export const CONFIG_CATEGORIES = [
  "skills",
  "commands",
  "subagents",
  "mcpServers",
  "hooks",
  "pluginRefs",
] as const;

export type ConfigCategory = (typeof CONFIG_CATEGORIES)[number];

export type SkillPackEntry = {
  id: string;
  /** 采集时的相对位置（仅参考，应用按 id/规范化名字匹配） */
  relPath: string;
  sha256: string;
  /** 技能目录内相对路径 → 文本内容；单文件技能为 { "SKILL.md": 原文 } */
  files: Record<string, string>;
};

export type CommandPackEntry = {
  /** 文件名（含 .md） */
  id: string;
  content: string;
  sha256: string;
};

export type SubagentPackEntry = {
  /** 文件名（含 .yml/.yaml） */
  id: string;
  content: string;
  sha256: string;
};

export type McpPackEntry = {
  name: string;
  /** mcp.json 内的原始条目（env/headers 默认脱敏） */
  def: Record<string, unknown>;
};

export type PluginRefSummary = {
  pluginId: string;
  name: string;
  marketplaceId: string;
  version: string;
};

export type PluginRefsPack = {
  marketplaces: Array<Record<string, unknown>>;
  installed: PluginRefSummary[];
};

export type ConfigPackCategories = {
  skills?: SkillPackEntry[];
  commands?: CommandPackEntry[];
  subagents?: SubagentPackEntry[];
  mcpServers?: McpPackEntry[];
  hooks?: Array<Record<string, unknown>>;
  pluginRefs?: PluginRefsPack;
};

export type ConfigPack = {
  format: typeof CONFIG_PACK_FORMAT;
  version: typeof CONFIG_PACK_VERSION;
  createdAt: string;
  source: { appVersion?: string; platform: string };
  categories: ConfigPackCategories;
};

export type EncryptedConfigPack = {
  format: typeof CONFIG_PACK_FORMAT;
  version: typeof CONFIG_PACK_VERSION;
  encrypted: {
    algorithm: "aes-256-gcm";
    kdf: {
      algo: "PBKDF2-SHA256";
      iterations: number;
      salt: string;
      nonce: string;
    };
    ciphertext: string;
    tag: string;
  };
};

export type ConfigPackFile = ConfigPack | EncryptedConfigPack;

export type ConfigPackSummary = {
  createdAt: string;
  source: ConfigPack["source"];
  encrypted: boolean;
  bytes: number;
  counts: Record<ConfigCategory, number>;
  totalItems: number;
  hasRedactedValues: boolean;
};

export type LocalConfigSnapshot = {
  skills: SkillPackEntry[];
  commands: CommandPackEntry[];
  subagents: SubagentPackEntry[];
  mcpServers: McpPackEntry[];
  hooks: Array<Record<string, unknown>>;
  pluginRefs: PluginRefsPack;
  /** 只读生态/插件层的技能名（规范化小写）：同名导入默认冲突 */
  readonlySkillNames?: string[];
};

export type PackDiffStatus = "new" | "update" | "conflict" | "same";

export type ConfigPreviewItem = {
  category: ConfigCategory;
  id: string;
  status: PackDiffStatus;
  sha256: string;
  localSha256?: string;
  selectedByDefault: boolean;
  note?: string;
};

export type ConfigPreview = {
  categories: Array<{ id: ConfigCategory; items: ConfigPreviewItem[] }>;
};

export type ConfigApplyStatus = "applied" | "skipped" | "failed";

export type ConfigApplyResultItem = {
  category: ConfigCategory;
  id: string;
  status: ConfigApplyStatus;
  message?: string;
};

/* ------------------------------ 基础工具 ------------------------------ */

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 稳定 JSON：对象键排序、数组保序（哈希与 diff 用） */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

export function hashSkillFiles(files: Record<string, string>): string {
  return sha256Hex(stableJson(files));
}

/** 相对路径安全：禁止绝对路径、盘符、反斜杠、`.`/`..`/空段与控制字符 */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const p = value;
  if (!p || p.length > 240) return false;
  if (p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  if (/[\x00-\x1f\x7f]/.test(p)) return false;
  const segments = p.split("/");
  return segments.every(
    (seg) => seg.length > 0 && seg !== "." && seg !== ".." && seg.trim() === seg,
  );
}

function isSafeFileName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 160 &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !/[\x00-\x1f\x7f]/.test(value) &&
    value !== "." &&
    value !== ".." &&
    !value.startsWith(".")
  );
}

const MCP_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/* ------------------------------ 脱敏 ------------------------------ */

function redactStringMap(value: unknown): unknown {
  if (!isPlainRecord(value)) {
    // 畸形 env/headers（字符串/数组）同样可能藏密钥：整体置占位，绝不原样带出
    return CONFIG_REDACTED;
  }
  const out: Record<string, string> = {};
  for (const key of Object.keys(value)) out[key] = CONFIG_REDACTED;
  return out;
}

/** MCP 条目脱敏：仅保留 env/headers 的 key，值统一替换为占位符 */
export function redactMcpDef(def: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...def };
  if ("env" in out && out.env !== undefined) out.env = redactStringMap(out.env);
  if ("headers" in out && out.headers !== undefined) out.headers = redactStringMap(out.headers);
  return out;
}

/** hooks 命令/参数里的疑似密钥（KEY=...、Bearer ...、常见 token 前缀） */
export function redactSecretText(text: string): string {
  let out = text;
  out = out.replace(
    /\b([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)[A-Za-z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|[^\s'";|&]+)/gi,
    "$1=<redacted>",
  );
  out = out.replace(
    /\b((?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd)\s*[:=]\s*)(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s'";|&]+)/gi,
    "$1<redacted>",
  );
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 <redacted>");
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,})\b/g,
    "<redacted>",
  );
  return out;
}

function redactHookField(value: unknown): unknown {
  if (typeof value === "string") return redactSecretText(value);
  if (Array.isArray(value)) return value.map((item) => redactHookField(item));
  return value;
}

/** 单条 hook 脱敏：只处理命令相关字段，id/event/matcher 等结构字段保留 */
export function redactHookConfig(hook: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...hook };
  for (const field of ["command", "commandWindows", "shell", "args"]) {
    if (field in out) out[field] = redactHookField(out[field]);
  }
  return out;
}

export function redactHooks(
  hooks: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return hooks.map((hook) => redactHookConfig(hook));
}

export function containsRedacted(value: unknown): boolean {
  if (typeof value === "string") return value.includes(CONFIG_REDACTED);
  if (Array.isArray(value)) return value.some((item) => containsRedacted(item));
  if (isPlainRecord(value)) {
    return Object.values(value).some((item) => containsRedacted(item));
  }
  return false;
}

/* ------------------------------ 加密/解密 ------------------------------ */

function deriveKey(passphrase: string, salt: Buffer, iterations: number): Buffer {
  return pbkdf2Sync(Buffer.from(passphrase, "utf8"), salt, iterations, 32, "sha256");
}

function encryptPackObject(pack: ConfigPack, passphrase: string): EncryptedConfigPack {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = deriveKey(passphrase, salt, CONFIG_PACK_KDF_ITERATIONS);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const plaintext = Buffer.from(JSON.stringify(pack), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: CONFIG_PACK_FORMAT,
    version: CONFIG_PACK_VERSION,
    encrypted: {
      algorithm: "aes-256-gcm",
      kdf: {
        algo: "PBKDF2-SHA256",
        iterations: CONFIG_PACK_KDF_ITERATIONS,
        salt: salt.toString("base64"),
        nonce: nonce.toString("base64"),
      },
      ciphertext: ciphertext.toString("base64"),
      tag: tag.toString("base64"),
    },
  };
}

function decryptPackObject(envelope: EncryptedConfigPack, passphrase: string): unknown {
  const enc = envelope.encrypted;
  if (!isPlainRecord(enc) || enc.algorithm !== "aes-256-gcm") {
    throw new Error("配置包加密格式不支持（需要 aes-256-gcm）");
  }
  const kdf = enc.kdf;
  if (
    !isPlainRecord(kdf) ||
    kdf.algo !== "PBKDF2-SHA256" ||
    typeof kdf.iterations !== "number" ||
    !Number.isInteger(kdf.iterations) ||
    kdf.iterations < 10_000 ||
    kdf.iterations > 2_000_000 ||
    typeof kdf.salt !== "string" ||
    typeof kdf.nonce !== "string" ||
    typeof enc.ciphertext !== "string" ||
    typeof enc.tag !== "string"
  ) {
    throw new Error("配置包加密参数无效或已损坏");
  }
  const salt = Buffer.from(kdf.salt, "base64");
  const nonce = Buffer.from(kdf.nonce, "base64");
  const tag = Buffer.from(enc.tag, "base64");
  const ciphertext = Buffer.from(enc.ciphertext, "base64");
  if (salt.length < 8 || nonce.length !== 12 || tag.length !== 16) {
    throw new Error("配置包加密参数无效或已损坏");
  }
  try {
    const key = deriveKey(passphrase, salt, kdf.iterations);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plain.toString("utf8")) as unknown;
  } catch {
    throw new Error("口令错误或配置包已损坏（GCM 校验失败）");
  }
}

/* ------------------------------ 校验/规范化 ------------------------------ */

function normalizeSkillEntry(raw: unknown, index: number): SkillPackEntry {
  if (!isPlainRecord(raw)) throw new Error(`skills[${index}] 必须是对象`);
  const filesRaw = raw.files;
  if (!isPlainRecord(filesRaw)) throw new Error(`skills[${index}].files 必须是对象`);
  const keys = Object.keys(filesRaw);
  if (keys.length === 0 || keys.length > 64) {
    throw new Error(`skills[${index}].files 条目数无效`);
  }
  if (!("SKILL.md" in filesRaw)) {
    throw new Error(`skills[${index}].files 缺少 SKILL.md`);
  }
  const files: Record<string, string> = {};
  let total = 0;
  for (const key of keys.sort()) {
    if (!isSafeRelativePath(key)) {
      throw new Error(`skills[${index}].files 含非法路径: ${key}`);
    }
    const content = filesRaw[key];
    if (typeof content !== "string") {
      throw new Error(`skills[${index}].files["${key}"] 必须是文本`);
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > CONFIG_PACK_MAX_FILE_BYTES) {
      throw new Error(`skills[${index}].files["${key}"] 超过单文件大小上限`);
    }
    total += bytes;
    files[key] = content;
  }
  if (total > CONFIG_PACK_MAX_SKILL_BYTES) {
    throw new Error(`skills[${index}] 超过技能大小上限`);
  }
  const idRaw = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!idRaw || idRaw.length > 128) throw new Error(`skills[${index}].id 无效`);
  const relPath =
    typeof raw.relPath === "string" && raw.relPath.trim() ? raw.relPath.trim() : idRaw;
  const relCheck = relPath.replace(/\/+$/, "");
  if (!isSafeRelativePath(relCheck)) {
    throw new Error(`skills[${index}].relPath 非法`);
  }
  return {
    id: idRaw,
    relPath,
    sha256: hashSkillFiles(files),
    files,
  };
}

function normalizeTextEntry(
  raw: unknown,
  category: "commands" | "subagents",
  index: number,
): CommandPackEntry | SubagentPackEntry {
  if (!isPlainRecord(raw)) throw new Error(`${category}[${index}] 必须是对象`);
  if (!isSafeFileName(raw.id)) throw new Error(`${category}[${index}].id 非法`);
  if (typeof raw.content !== "string") {
    throw new Error(`${category}[${index}].content 必须是文本`);
  }
  if (Buffer.byteLength(raw.content, "utf8") > CONFIG_PACK_MAX_FILE_BYTES) {
    throw new Error(`${category}[${index}] 超过单文件大小上限`);
  }
  return {
    id: raw.id,
    content: raw.content,
    sha256: sha256Hex(raw.content),
  };
}

export function parseConfigPackObject(raw: unknown): ConfigPack {
  if (!isPlainRecord(raw)) throw new Error("配置包内容不是对象");
  if (raw.format !== CONFIG_PACK_FORMAT) {
    throw new Error(`配置包 format 必须为 "${CONFIG_PACK_FORMAT}"`);
  }
  if (raw.version !== CONFIG_PACK_VERSION) {
    throw new Error(`配置包版本不支持: ${String(raw.version)}`);
  }
  const categoriesRaw = raw.categories;
  if (!isPlainRecord(categoriesRaw)) throw new Error("配置包缺少 categories 对象");
  const categories: ConfigPackCategories = {};
  if (categoriesRaw.skills !== undefined) {
    if (!Array.isArray(categoriesRaw.skills) || categoriesRaw.skills.length > 256) {
      throw new Error("配置包 skills 格式无效或超过上限");
    }
    const seenSkills = new Set<string>();
    categories.skills = categoriesRaw.skills.map((item, i) => {
      const entry = normalizeSkillEntry(item, i);
      const key = entry.id.trim().toLowerCase();
      if (seenSkills.has(key)) throw new Error(`skills 含重复名称: ${entry.id}`);
      seenSkills.add(key);
      return entry;
    });
  }
  if (categoriesRaw.commands !== undefined) {
    if (!Array.isArray(categoriesRaw.commands) || categoriesRaw.commands.length > 512) {
      throw new Error("配置包 commands 格式无效或超过上限");
    }
    const seenCommands = new Set<string>();
    categories.commands = categoriesRaw.commands.map((item, i) => {
      const entry = normalizeTextEntry(item, "commands", i) as CommandPackEntry;
      if (seenCommands.has(entry.id)) throw new Error(`commands 含重复 id: ${entry.id}`);
      seenCommands.add(entry.id);
      return entry;
    });
  }
  if (categoriesRaw.subagents !== undefined) {
    if (!Array.isArray(categoriesRaw.subagents) || categoriesRaw.subagents.length > 256) {
      throw new Error("配置包 subagents 格式无效或超过上限");
    }
    const seenSubagents = new Set<string>();
    categories.subagents = categoriesRaw.subagents.map((item, i) => {
      const entry = normalizeTextEntry(item, "subagents", i) as SubagentPackEntry;
      if (seenSubagents.has(entry.id)) throw new Error(`subagents 含重复 id: ${entry.id}`);
      seenSubagents.add(entry.id);
      return entry;
    });
  }
  if (categoriesRaw.mcpServers !== undefined) {
    if (!Array.isArray(categoriesRaw.mcpServers) || categoriesRaw.mcpServers.length > 256) {
      throw new Error("配置包 mcpServers 格式无效或超过上限");
    }
    const seen = new Set<string>();
    categories.mcpServers = categoriesRaw.mcpServers.map((item, i) => {
      if (!isPlainRecord(item)) throw new Error(`mcpServers[${i}] 必须是对象`);
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!MCP_NAME_RE.test(name)) throw new Error(`mcpServers[${i}].name 非法`);
      if (seen.has(name)) throw new Error(`mcpServers 含重复名称: ${name}`);
      seen.add(name);
      if (!isPlainRecord(item.def)) throw new Error(`mcpServers[${i}].def 必须是对象`);
      if (Buffer.byteLength(JSON.stringify(item.def), "utf8") > CONFIG_PACK_MAX_FILE_BYTES) {
        throw new Error(`mcpServers[${i}] 超过大小上限`);
      }
      return { name, def: item.def };
    });
  }
  if (categoriesRaw.hooks !== undefined) {
    if (!Array.isArray(categoriesRaw.hooks) || categoriesRaw.hooks.length > 512) {
      throw new Error("配置包 hooks 格式无效或超过上限");
    }
    const seen = new Set<string>();
    categories.hooks = categoriesRaw.hooks.map((item, i) => {
      if (!isPlainRecord(item)) throw new Error(`hooks[${i}] 必须是对象`);
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!id || id.length > 160) throw new Error(`hooks[${i}].id 无效`);
      if (seen.has(id)) throw new Error(`hooks 含重复 id: ${id}`);
      if (
        typeof item.command !== "string" ||
        typeof item.event !== "string" ||
        typeof item.enabled !== "boolean"
      ) {
        throw new Error(`hooks[${i}] 缺少 command/event/enabled`);
      }
      seen.add(id);
      return { ...item, id };
    });
  }
  if (categoriesRaw.pluginRefs !== undefined) {
    const refs = categoriesRaw.pluginRefs;
    if (!isPlainRecord(refs)) throw new Error("pluginRefs 必须是对象");
    const marketplaces = Array.isArray(refs.marketplaces) ? refs.marketplaces : [];
    const installed = Array.isArray(refs.installed) ? refs.installed : [];
    if (marketplaces.length > 256 || installed.length > 512) {
      throw new Error("pluginRefs 超过上限");
    }
    categories.pluginRefs = {
      marketplaces: marketplaces.map((item, i) => {
        if (!isPlainRecord(item)) {
          throw new Error(`pluginRefs.marketplaces[${i}] 必须是对象`);
        }
        const id = typeof item.id === "string" ? item.id.trim() : "";
        if (!id || id.length > 200 || /[\x00-\x1f\x7f]/.test(id)) {
          throw new Error(`pluginRefs.marketplaces[${i}].id 无效`);
        }
        const type = item.type === "git" || item.type === "directory" ? item.type : null;
        if (!type) {
          throw new Error(`pluginRefs.marketplaces[${i}].type 必须是 git 或 directory`);
        }
        const clean: Record<string, unknown> = {
          id,
          name:
            typeof item.name === "string" && item.name.trim()
              ? item.name.trim().slice(0, 200)
              : id,
          type,
        };
        for (const field of ["path", "repo", "branch", "sourceBase", "addedAt", "lastRefresh"]) {
          const value = item[field];
          if (typeof value !== "string") continue;
          if (value.length > 2048 || /[\x00-\x1f\x7f]/.test(value)) {
            throw new Error(`pluginRefs.marketplaces[${i}].${field} 非法`);
          }
          if (value) clean[field] = value;
        }
        if (item.builtin === true) clean.builtin = true;
        if (Buffer.byteLength(JSON.stringify(clean), "utf8") > CONFIG_PACK_MAX_FILE_BYTES) {
          throw new Error(`pluginRefs.marketplaces[${i}] 超过大小上限`);
        }
        return clean;
      }),
      installed: installed.map((item, i) => {
        if (
          !isPlainRecord(item) ||
          typeof item.pluginId !== "string" ||
          !item.pluginId.trim() ||
          typeof item.name !== "string" ||
          typeof item.marketplaceId !== "string" ||
          typeof item.version !== "string"
        ) {
          throw new Error(`pluginRefs.installed[${i}] 字段无效`);
        }
        return {
          pluginId: item.pluginId.trim(),
          name: item.name,
          marketplaceId: item.marketplaceId,
          version: item.version,
        };
      }),
    };
  }
  const sourceRaw = isPlainRecord(raw.source) ? raw.source : {};
  const source: ConfigPack["source"] = {
    platform: typeof sourceRaw.platform === "string" ? sourceRaw.platform : "unknown",
    ...(typeof sourceRaw.appVersion === "string" && sourceRaw.appVersion
      ? { appVersion: sourceRaw.appVersion }
      : {}),
  };
  const pack: ConfigPack = {
    format: CONFIG_PACK_FORMAT,
    version: CONFIG_PACK_VERSION,
    createdAt:
      typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : new Date().toISOString(),
    source,
    categories,
  };
  if (Buffer.byteLength(JSON.stringify(pack), "utf8") > CONFIG_PACK_MAX_BYTES) {
    throw new Error("配置包超过大小上限");
  }
  return pack;
}

/** 解析配置包文本：明文 JSON 或加密信封；加密包缺口令/错口令明确报错 */
export function parseConfigPackText(
  text: string,
  passphrase?: string,
): { pack: ConfigPack; encrypted: boolean } {
  if (typeof text !== "string" || !text.trim()) throw new Error("配置包内容为空");
  if (Buffer.byteLength(text, "utf8") > CONFIG_PACK_MAX_BYTES) {
    throw new Error("配置包超过大小上限");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("配置包不是有效 JSON");
  }
  if (isPlainRecord(parsed) && "encrypted" in parsed && parsed.encrypted !== undefined) {
    const envelope = parsed as unknown as EncryptedConfigPack;
    if (envelope.format !== CONFIG_PACK_FORMAT) {
      throw new Error(`配置包 format 必须为 "${CONFIG_PACK_FORMAT}"`);
    }
    const pass = typeof passphrase === "string" ? passphrase : "";
    if (!pass) throw new Error("配置包已加密，需要口令");
    const decrypted = decryptPackObject(envelope, pass);
    return { pack: parseConfigPackObject(decrypted), encrypted: true };
  }
  return { pack: parseConfigPackObject(parsed), encrypted: false };
}

/** 编码为落盘文本：includeSecrets=true 强制口令并整包加密 */
export function encodeConfigPackText(
  pack: ConfigPack,
  options: { includeSecrets?: boolean; passphrase?: string } = {},
): { data: string; encrypted: boolean } {
  if (options.includeSecrets) {
    const pass = typeof options.passphrase === "string" ? options.passphrase : "";
    if (!pass) {
      throw new Error("包含凭据导出必须设置口令（用于整包加密）");
    }
    const envelope = encryptPackObject(pack, pass);
    return { data: JSON.stringify(envelope, null, 2), encrypted: true };
  }
  const data = JSON.stringify(pack, null, 2);
  if (Buffer.byteLength(data, "utf8") > CONFIG_PACK_MAX_BYTES) {
    throw new Error("配置包超过大小上限");
  }
  return { data, encrypted: false };
}

export function summarizePack(
  pack: ConfigPack,
  options: { data: string; encrypted: boolean },
): ConfigPackSummary {
  const counts: Record<ConfigCategory, number> = {
    skills: pack.categories.skills?.length ?? 0,
    commands: pack.categories.commands?.length ?? 0,
    subagents: pack.categories.subagents?.length ?? 0,
    mcpServers: pack.categories.mcpServers?.length ?? 0,
    hooks: pack.categories.hooks?.length ?? 0,
    pluginRefs:
      (pack.categories.pluginRefs?.marketplaces.length ?? 0) +
      (pack.categories.pluginRefs?.installed.length ?? 0),
  };
  const totalItems = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return {
    createdAt: pack.createdAt,
    source: pack.source,
    encrypted: options.encrypted,
    bytes: Buffer.byteLength(options.data, "utf8"),
    counts,
    totalItems,
    hasRedactedValues: containsRedacted(pack.categories),
  };
}

/* ------------------------------ 差异计算 ------------------------------ */

export function hashMcpEntry(entry: McpPackEntry): string {
  return sha256Hex(stableJson(entry.def));
}

function hashHookEntry(hook: Record<string, unknown>): string {
  return sha256Hex(stableJson(hook));
}

export function diffConfigPack(pack: ConfigPack, local: LocalConfigSnapshot): ConfigPreview {
  const categories: ConfigPreview["categories"] = [];
  const statusFor = (
    hasLocal: boolean,
    same: boolean,
    conflict = false,
    note?: string,
  ): { status: PackDiffStatus; selectedByDefault: boolean } => {
    if (conflict) return { status: "conflict", selectedByDefault: false };
    if (!hasLocal) return { status: "new", selectedByDefault: true };
    if (same) return { status: "same", selectedByDefault: false };
    return { status: "update", selectedByDefault: true };
  };

  if (pack.categories.skills !== undefined) {
    const localSkills = new Map(
      local.skills.map((entry) => [entry.id.trim().toLowerCase(), entry]),
    );
    const readonly = new Set(
      (local.readonlySkillNames ?? []).map((name) => name.trim().toLowerCase()),
    );
    const items: ConfigPreviewItem[] = pack.categories.skills.map((entry) => {
      const key = entry.id.trim().toLowerCase();
      const localEntry = localSkills.get(key);
      const sha = hashSkillFiles(entry.files);
      if (!localEntry && readonly.has(key)) {
        return {
          category: "skills",
          id: entry.id,
          status: "conflict",
          sha256: sha,
          selectedByDefault: false,
          note: "本地只读生态/插件层已有同名技能，默认不导入",
        };
      }
      const same = Boolean(localEntry && localEntry.sha256 === sha);
      const { status, selectedByDefault } = statusFor(Boolean(localEntry), same);
      return {
        category: "skills",
        id: entry.id,
        status,
        sha256: sha,
        ...(localEntry ? { localSha256: localEntry.sha256 } : {}),
        selectedByDefault,
      };
    });
    categories.push({ id: "skills", items });
  }

  if (pack.categories.commands !== undefined) {
    const localMap = new Map(local.commands.map((entry) => [entry.id, entry]));
    categories.push({
      id: "commands",
      items: pack.categories.commands.map((entry) => {
        const localEntry = localMap.get(entry.id);
        const same = Boolean(localEntry && localEntry.sha256 === entry.sha256);
        const { status, selectedByDefault } = statusFor(Boolean(localEntry), same);
        return {
          category: "commands",
          id: entry.id,
          status,
          sha256: entry.sha256,
          ...(localEntry ? { localSha256: localEntry.sha256 } : {}),
          selectedByDefault,
        };
      }),
    });
  }

  if (pack.categories.subagents !== undefined) {
    const localMap = new Map(local.subagents.map((entry) => [entry.id, entry]));
    categories.push({
      id: "subagents",
      items: pack.categories.subagents.map((entry) => {
        const localEntry = localMap.get(entry.id);
        const same = Boolean(localEntry && localEntry.sha256 === entry.sha256);
        const { status, selectedByDefault } = statusFor(Boolean(localEntry), same);
        return {
          category: "subagents",
          id: entry.id,
          status,
          sha256: entry.sha256,
          ...(localEntry ? { localSha256: localEntry.sha256 } : {}),
          selectedByDefault,
        };
      }),
    });
  }

  if (pack.categories.mcpServers !== undefined) {
    const localMap = new Map(local.mcpServers.map((entry) => [entry.name, entry]));
    categories.push({
      id: "mcpServers",
      items: pack.categories.mcpServers.map((entry) => {
        const localEntry = localMap.get(entry.name);
        const sha = hashMcpEntry(entry);
        const redactedIncoming = containsRedacted(entry.def);
        const comparableLocal =
          localEntry && redactedIncoming ? redactMcpDef(localEntry.def) : localEntry?.def;
        const same = Boolean(
          localEntry && sha256Hex(stableJson(comparableLocal)) === sha,
        );
        const { status, selectedByDefault } = statusFor(Boolean(localEntry), same);
        return {
          category: "mcpServers",
          id: entry.name,
          status,
          sha256: sha,
          ...(localEntry ? { localSha256: hashMcpEntry(localEntry) } : {}),
          selectedByDefault,
          ...(redactedIncoming && localEntry && !same
            ? { note: "含脱敏占位值：应用时保留本地同名 env/headers 值" }
            : {}),
        };
      }),
    });
  }

  if (pack.categories.hooks !== undefined) {
    const localMap = new Map(
      local.hooks
        .filter((hook) => typeof hook.id === "string")
        .map((hook) => [String(hook.id), hook]),
    );
    categories.push({
      id: "hooks",
      items: pack.categories.hooks.map((hook) => {
        const id = String(hook.id);
        const localHook = localMap.get(id);
        const sha = hashHookEntry(hook);
        const redactedIncoming = containsRedacted(hook);
        const comparableLocal =
          localHook && redactedIncoming ? redactHookConfig(localHook) : localHook;
        const same = Boolean(
          localHook && sha256Hex(stableJson(comparableLocal)) === sha,
        );
        const { status, selectedByDefault } = statusFor(Boolean(localHook), same);
        return {
          category: "hooks",
          id,
          status,
          sha256: sha,
          ...(localHook ? { localSha256: hashHookEntry(localHook) } : {}),
          selectedByDefault,
          ...(redactedIncoming && localHook && !same
            ? { note: "含脱敏占位值：应用时保留本地同名钩子的命令" }
            : {}),
        };
      }),
    });
  }

  if (pack.categories.pluginRefs !== undefined) {
    const refs = pack.categories.pluginRefs;
    const localMkts = new Map(local.pluginRefs.marketplaces.map((m) => [String(m.id), m]));
    const localInstalled = new Map(
      local.pluginRefs.installed.map((p) => [p.pluginId, p]),
    );
    const items: ConfigPreviewItem[] = [];
    for (const mkt of refs.marketplaces) {
      const id = String(mkt.id);
      const localMkt = localMkts.get(id);
      const sha = sha256Hex(stableJson(mkt));
      const same = Boolean(localMkt && sha256Hex(stableJson(localMkt)) === sha);
      const { status, selectedByDefault } = statusFor(Boolean(localMkt), same);
      items.push({
        category: "pluginRefs",
        id: `marketplace:${id}`,
        status,
        sha256: sha,
        ...(localMkt ? { localSha256: sha256Hex(stableJson(localMkt)) } : {}),
        selectedByDefault,
        ...(mkt.builtin === true && !localMkt ? { note: "内置市场，通常随应用自动创建" } : {}),
      });
    }
    for (const plugin of refs.installed) {
      const localPlugin = localInstalled.get(plugin.pluginId);
      const sha = sha256Hex(stableJson(plugin));
      const same = Boolean(localPlugin && sha256Hex(stableJson(localPlugin)) === sha);
      const { status } = statusFor(Boolean(localPlugin), same);
      items.push({
        category: "pluginRefs",
        id: `plugin:${plugin.pluginId}`,
        status,
        sha256: sha,
        ...(localPlugin ? { localSha256: sha256Hex(stableJson(localPlugin)) } : {}),
        selectedByDefault: false,
        note: "插件包文件不随配置包迁移，需在插件市场重新安装",
      });
    }
    categories.push({ id: "pluginRefs", items });
  }
  return { categories };
}
