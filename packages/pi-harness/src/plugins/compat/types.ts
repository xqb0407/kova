/**
 * 插件清单兼容层的公共类型（不依赖 manifest.ts，避免循环依赖）。
 *
 * 兼容层只负责发现并解析第三方清单（Agent Plugins / Codex / Claude / Cursor），
 * 输出给 manifest.ts 归一到 Kova 原生模型；原生分支不经过任何生态语义。
 */

export type CompatManifestKind = "kova" | "codex" | "claude" | "cursor" | "agent";

/** Agent Plugins 1.0 / 1.1 是当前支持的便携清单版本 */
export const SUPPORTED_AGENT_PLUGIN_SCHEMA_VERSIONS = ["1.0.0", "1.1.0"] as const;
export type AgentPluginSchemaVersion =
  (typeof SUPPORTED_AGENT_PLUGIN_SCHEMA_VERSIONS)[number];

export const AGENT_PLUGIN_SCHEMA_PREFIX = "https://agent-plugins.org/schemas/";

/**
 * 已选中的清单来源。
 *
 * - `doc`：主清单（Kova 原生 / 便携根 plugin.json / 生态清单）的 JSON 对象；
 * - `openai`：Agent Plugins 场景下 OpenAI 设置来源：
 *   - `source="extension"`：根清单 `extensions["com.openai"]` 对象（按官方规范
 *     **替换** `.codex-plugin` overlay，而不是合并）；
 *   - `source="overlay"`：`extensions["com.openai"]` 缺失时回退的
 *     `.codex-plugin/plugin.json`（提供 OpenAI 设置与 legacy 字段）。
 */
export type SelectedPluginManifest = {
  kind: CompatManifestKind;
  /** 错误/诊断展示用相对路径 */
  file: string;
  /** 清单绝对路径 */
  path: string;
  doc: Record<string, unknown>;
  openai?: {
    source: "extension" | "overlay";
    file: string;
    doc: Record<string, unknown>;
  };
  /** Agent Plugins 清单声明的版本段（如 1.0.0）；其它生态为 undefined */
  schemaVersion?: AgentPluginSchemaVersion;
  /** Agent Plugins 原始 $schema URI（用于不支持版本的诊断文案） */
  schemaUri?: string;
  /** 兼容解析过程中产生的非致命诊断（如坏掉的 overlay） */
  diagnostics: string[];
};
