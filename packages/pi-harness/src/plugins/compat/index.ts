/**
 * 插件清单兼容调度：Kova 原生永远优先；原生缺失时才按生态探测并归一。
 *
 * 优先级：
 *   1. `.kova-plugin/plugin.json`（原生，不再探测生态清单）
 *   2. 根 `plugin.json`（Agent Plugins 1.0/1.1 便携清单）
 *      - `extensions["com.openai"]` 为对象 → 替换 `.codex-plugin` overlay
 *      - 否则若 `.codex-plugin/plugin.json` 存在 → 作为 overlay 提供 OpenAI 设置
 *   3. `.codex-plugin/plugin.json`（Codex legacy）
 *   4. `.claude-plugin/plugin.json`
 *   5. `.cursor-plugin/plugin.json`
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readCodexManifest, readCodexOverlay, CODEX_MANIFEST_REL } from "./codex";
import { readClaudeManifest, CLAUDE_MANIFEST_REL } from "./claude";
import { readCursorManifest, CURSOR_MANIFEST_REL } from "./cursor";
import { readAgentPortableManifest } from "./agent";
import { isJsonRecord, readPluginJson } from "./io";
import type { SelectedPluginManifest } from "./types";

export const KOVA_MANIFEST_REL = ".kova-plugin/plugin.json";

function readKovaNative(root: string): SelectedPluginManifest | undefined {
  if (!existsSync(join(root, KOVA_MANIFEST_REL))) return undefined;
  const doc = readPluginJson(root, KOVA_MANIFEST_REL);
  if (!doc) return undefined;
  return {
    kind: "kova",
    file: KOVA_MANIFEST_REL,
    path: join(root, KOVA_MANIFEST_REL),
    doc,
    diagnostics: [],
  };
}

export function selectPluginManifest(root: string): SelectedPluginManifest {
  // 1) 原生分支
  const native = readKovaNative(root);
  if (native) return native;

  // 2) Agent Plugins 便携清单（含双清单 overlay 规则）
  const portable = readAgentPortableManifest(root);
  if (portable) {
    const extension = isJsonRecord(portable.doc.extensions)
      ? portable.doc.extensions["com.openai"]
      : undefined;
    const diagnostics: string[] = [];
    let openai: SelectedPluginManifest["openai"];
    if (isJsonRecord(extension)) {
      // 官方规范：extensions.com.openai 对象替换 .codex-plugin overlay，不合并
      openai = { source: "extension", file: "plugin.json", doc: extension };
    } else {
      const overlay = readCodexOverlay(root);
      if (overlay) {
        diagnostics.push(...overlay.diagnostics);
        if (overlay.doc && Object.keys(overlay.doc).length > 0) {
          openai = {
            source: "overlay",
            file: CODEX_MANIFEST_REL,
            doc: overlay.doc,
          };
        }
      }
    }
    return {
      kind: "agent",
      file: "plugin.json",
      path: join(root, "plugin.json"),
      doc: portable.doc,
      ...(openai ? { openai } : {}),
      ...(portable.schemaVersion ? { schemaVersion: portable.schemaVersion } : {}),
      ...(portable.schemaRaw ? { schemaUri: portable.schemaRaw } : {}),
      diagnostics,
    };
  }

  // 3) Codex legacy
  const codex = readCodexManifest(root);
  if (codex) {
    return {
      kind: "codex",
      file: CODEX_MANIFEST_REL,
      path: join(root, CODEX_MANIFEST_REL),
      doc: codex,
      diagnostics: [],
    };
  }

  // 4) Claude
  const claude = readClaudeManifest(root);
  if (claude) {
    return {
      kind: "claude",
      file: CLAUDE_MANIFEST_REL,
      path: join(root, CLAUDE_MANIFEST_REL),
      doc: claude,
      diagnostics: [],
    };
  }

  // 5) Cursor
  const cursor = readCursorManifest(root);
  if (cursor) {
    return {
      kind: "cursor",
      file: CURSOR_MANIFEST_REL,
      path: join(root, CURSOR_MANIFEST_REL),
      doc: cursor,
      diagnostics: [],
    };
  }

  const probed = [
    KOVA_MANIFEST_REL,
    "plugin.json",
    CODEX_MANIFEST_REL,
    CLAUDE_MANIFEST_REL,
    CURSOR_MANIFEST_REL,
  ];
  throw new Error(
    `${root}: 未找到插件清单（已探测 ${probed.join(" / ")}）`,
  );
}

export type { SelectedPluginManifest } from "./types";
