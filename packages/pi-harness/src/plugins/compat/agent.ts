/**
 * Agent Plugins 便携清单适配：根 `plugin.json`（$schema 指向 agent-plugins.org）。
 *
 * 只负责发现清单与解析版本；字段归一继续由 manifest.ts 的统一解析器完成。
 * 对 `extensions["com.openai"]` 与 `.codex-plugin/plugin.json` overlay 的优先级
 * 解析见 ./index.ts。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_PLUGIN_SCHEMA_PREFIX,
  type AgentPluginSchemaVersion,
} from "./types";
import { isJsonRecord, readPluginJson } from "./io";

export type AgentPortableManifest = {
  doc: Record<string, unknown>;
  schemaVersion?: AgentPluginSchemaVersion;
  schemaRaw?: string;
};

/** 读取根 plugin.json；不是 Agent Plugins 清单（无有效 schema 前缀）返回 undefined */
export function readAgentPortableManifest(
  root: string,
): AgentPortableManifest | undefined {
  const manifestPath = join(root, "plugin.json");
  if (!existsSync(manifestPath)) return undefined;
  let doc: Record<string, unknown>;
  try {
    const parsed = readPluginJson(root, "plugin.json", { optional: true });
    if (!parsed) return undefined;
    doc = parsed;
  } catch {
    // 根 plugin.json 坏掉或不是对象：与原先探测一致，不阻断其它生态清单探测
    return undefined;
  }
  const schemaRaw = typeof doc.$schema === "string" ? doc.$schema : undefined;
  if (!schemaRaw || !schemaRaw.startsWith(AGENT_PLUGIN_SCHEMA_PREFIX)) {
    return undefined;
  }
  const match = /^https:\/\/agent-plugins\.org\/schemas\/([^/]+)\/plugin\.schema\.json$/.exec(
    schemaRaw,
  );
  const version = match?.[1];
  return {
    doc,
    ...(version === "1.0.0" || version === "1.1.0"
      ? { schemaVersion: version }
      : {}),
    ...(schemaRaw ? { schemaRaw } : {}),
  };
}

export function isAgentRecord(value: unknown): value is Record<string, unknown> {
  return isJsonRecord(value);
}
