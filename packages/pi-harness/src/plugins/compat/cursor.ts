/** Cursor 生态清单探测（行为保持既有：.cursor-plugin/plugin.json） */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readPluginJson } from "./io";

export const CURSOR_MANIFEST_REL = ".cursor-plugin/plugin.json";

export function readCursorManifest(
  root: string,
): Record<string, unknown> | undefined {
  if (!existsSync(join(root, CURSOR_MANIFEST_REL))) return undefined;
  return readPluginJson(root, CURSOR_MANIFEST_REL);
}
