/** Claude 生态清单探测（行为保持既有：.claude-plugin/plugin.json） */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readPluginJson } from "./io";

export const CLAUDE_MANIFEST_REL = ".claude-plugin/plugin.json";

export function readClaudeManifest(
  root: string,
): Record<string, unknown> | undefined {
  if (!existsSync(join(root, CLAUDE_MANIFEST_REL))) return undefined;
  return readPluginJson(root, CLAUDE_MANIFEST_REL);
}
