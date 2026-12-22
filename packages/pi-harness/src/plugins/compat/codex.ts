/**
 * Codex 兼容适配：读取 `.codex-plugin/plugin.json`。
 * 既作为独立清单（legacy），也作为 Agent Plugins 的双清单 overlay。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readPluginJson } from "./io";

export const CODEX_MANIFEST_REL = ".codex-plugin/plugin.json";

export function hasCodexManifest(root: string): boolean {
  return existsSync(join(root, CODEX_MANIFEST_REL));
}

export function readCodexManifest(root: string): Record<string, unknown> | undefined {
  if (!hasCodexManifest(root)) return undefined;
  return readPluginJson(root, CODEX_MANIFEST_REL);
}

/** 读取 overlay：坏 JSON 只记诊断，不阻断 Agent 便携清单 */
export function readCodexOverlay(
  root: string,
): { doc: Record<string, unknown>; diagnostics: string[] } | undefined {
  if (!hasCodexManifest(root)) return undefined;
  try {
    const doc = readPluginJson(root, CODEX_MANIFEST_REL);
    return doc ? { doc, diagnostics: [] } : undefined;
  } catch (err) {
    return {
      doc: {},
      diagnostics: [
        `${CODEX_MANIFEST_REL}: ${
          err instanceof Error ? err.message : String(err)
        }（作为兼容 overlay 已忽略）`,
      ],
    };
  }
}
