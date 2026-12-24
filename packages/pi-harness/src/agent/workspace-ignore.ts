/**
 * 工作区忽略规则（对齐 External `.externalignore` 的单一真相源语义）：
 * - 工作区根 `.kovaignore`（gitignore 语法）优先；
 * - 缺失时回退根 `.gitignore`；
 * - 再缺失回退内置默认排除（node_modules/.git/dist/...）。
 * 文件自身始终不进入搜索候选。
 */
import ignore from "ignore";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const KOVA_IGNORE_FILE = ".kovaignore";
export const DEFAULT_WORKSPACE_IGNORE_PATTERNS = [
  "node_modules/",
  ".git/",
  "dist/",
  "build/",
  "out/",
  "target/",
  ".next/",
  ".turbo/",
  "vendor/",
  "__pycache__/",
  ".venv/",
  "venv/",
] as const;

export type WorkspaceIgnoreSource = ".kovaignore" | ".gitignore" | "builtin";

export type WorkspaceIgnore = {
  root: string;
  path: string;
  source: WorkspaceIgnoreSource;
  patterns: string[];
  ignores(relPath: string, isDir?: boolean): boolean;
};

function readRules(path: string): string | undefined {
  try {
    if (!existsSync(path)) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** 回退 .gitignore 时仍附加内置默认排除（与 External 初始模板一致），
 *  避免仓库 .gitignore 漏写 node_modules 等目录时放开全仓扫描。 */
export function withDefaultWorkspaceIgnore(text: string): string {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  const defaults = DEFAULT_WORKSPACE_IGNORE_PATTERNS.join("\n");
  return trimmed ? `${trimmed}\n${defaults}` : defaults;
}

export function workspaceIgnoreFromText(
  root: string,
  text: string,
  source: WorkspaceIgnoreSource = ".kovaignore",
  path = join(root, KOVA_IGNORE_FILE),
): WorkspaceIgnore {
  const patterns = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const ig = ignore().add(patterns);
  ig.add(KOVA_IGNORE_FILE);
  return {
    root,
    path,
    source,
    patterns,
    ignores(relPath: string, isDir = false): boolean {
      let rel = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
      if (!rel || rel === ".") return false;
      if (isDir && !rel.endsWith("/")) rel += "/";
      try {
        return ig.ignores(rel);
      } catch {
        return false;
      }
    },
  };
}

export function loadWorkspaceIgnore(root: string): WorkspaceIgnore {
  const kovaPath = join(root, KOVA_IGNORE_FILE);
  const gitPath = join(root, ".gitignore");
  let source: WorkspaceIgnoreSource = "builtin";
  let path = kovaPath;
  let text = readRules(kovaPath);
  if (text !== undefined) {
    source = ".kovaignore";
  } else {
    const gitText = readRules(gitPath);
    if (gitText !== undefined) {
      source = ".gitignore";
      path = gitPath;
      text = withDefaultWorkspaceIgnore(gitText);
    } else {
      text = DEFAULT_WORKSPACE_IGNORE_PATTERNS.join("\n");
    }
  }
  return workspaceIgnoreFromText(root, text, source, path);
}
