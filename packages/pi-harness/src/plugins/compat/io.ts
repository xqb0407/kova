import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function fileInPlugin(root: string, rel: string): boolean {
  const p = join(root, rel);
  if (!existsSync(p)) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 读插件根内的 JSON 对象；错误文案与原先 parsePluginManifest 保持一致 */
export function readPluginJson(
  root: string,
  rel: string,
  options: { readonly optional?: boolean } = {},
): Record<string, unknown> | undefined {
  const abs = resolve(root, rel);
  if (!existsSync(abs)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(abs, "utf8");
  } catch (err) {
    if (options.optional) return undefined;
    throw new Error(`${rel}: 解析失败（${err instanceof Error ? err.message : String(err)}）`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (options.optional) throw err;
    throw new Error(`${rel}: 解析失败（${err instanceof Error ? err.message : String(err)}）`);
  }
  if (!isJsonRecord(parsed)) {
    if (options.optional) throw new Error("not an object");
    throw new Error(`${rel}: 顶层必须是对象`);
  }
  return parsed;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
