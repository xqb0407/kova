/**
 * 非 Git 工作区的伪隔离（目录快照）。
 *
 * 不是 Git 仓库时没有分支/worktree 可用：队长创建团队时把工作区复制为
 * `<teamDir>/base` 基线，每个成员启动前再从基线复制一份独立目录作为会话
 * cwd。成员各自的写入只落在自己的快照里；验收计算相对基线的文件差异，
 * 合并按「三方比对（基线 / 成员快照 / 当前主工作区）」逐文件应用：
 * - 主工作区自基线后没改过的文件直接采用成员版本/删除；
 * - 主工作区已改过（或与成员改动冲突）则整体中止并报告冲突文件，绝不覆盖。
 *
 * 忽略 `.git`、`node_modules` 等大目录/生成物（同名文件两侧都忽略，不参与同步）。
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TeamDiffSummary } from "pi-protocol";

const IGNORED_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".turbo",
  ".cache",
  "coverage",
]);
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db"]);
const MAX_DIFF_PATHS = 200;

export type CopyChangeKind = "added" | "modified" | "deleted";
export type CopyChange = { path: string; kind: CopyChangeKind };

export type CopyMergeResult = {
  status: "merged" | "conflict";
  changes: string[];
  conflicts?: string[];
};

function relSegments(rel: string): string[] {
  return rel.split(path.sep).filter(Boolean);
}

function shouldIgnoreRelative(rel: string): boolean {
  if (!rel) return false;
  return relSegments(rel).some(
    (segment) => IGNORED_SEGMENTS.has(segment) || IGNORED_NAMES.has(segment),
  );
}

function shouldIgnoreAbsolute(root: string, src: string): boolean {
  const rel = path.relative(root, src);
  return shouldIgnoreRelative(rel);
}

/** 清空目标目录后从 source 复制一份工作区快照（保留子目录结构）。 */
export function prepareCopyWorkspace(sourceDir: string, destDir: string): void {
  const source = path.resolve(sourceDir);
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    throw new Error(`copy-isolation: source directory not found: ${sourceDir}`);
  }
  const dest = path.resolve(destDir);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(source, dest, {
    recursive: true,
    errorOnExist: false,
    // 源工作区里的符号链接不进入快照：快照是独立工作区副本，链接目标可能在
    // 工作区外；合并侧已禁止跟随 symlink，复制侧同样保持快照只含普通文件/目录。
    filter: (src) => {
      if (shouldIgnoreAbsolute(source, src)) return false;
      if (path.resolve(src) === source) return true;
      return !lstatSync(src, { throwIfNoEntry: false })?.isSymbolicLink();
    },
  });
}

/** 复制一份已有快照（base → member），避免每个成员重复遍历主工作区。 */
export function copySnapshot(sourceDir: string, destDir: string): void {
  prepareCopyWorkspace(sourceDir, destDir);
}

function collectFiles(root: string, dir = root, out = new Map<string, string>()): Map<string, string> {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full);
    if (shouldIgnoreRelative(rel)) continue;
    // 符号链接不参与差异/合并：成员可创建指向宿主机任意文件的 symlink，
    // 若参与同步，copyFileSync 会跟随它把宿主文件内容复制进工作区。
    if (entry.isDirectory()) {
      collectFiles(root, full, out);
    } else if (entry.isFile()) {
      out.set(rel, full);
    }
  }
  return out;
}

function hashFile(fullPath: string): string {
  try {
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (stat.isSymbolicLink() || !stat.isFile()) return "unsafe";
    return createHash("sha1").update(readFileSync(fullPath)).digest("hex");
  } catch {
    return "unreadable";
  }
}

/** 逐段 lstat 检查目标路径：已存在的 symlink（含父级目录）一律视为不安全，
 *  避免通过主工作区里的符号链接把合并写入引到工作区外。 */
function isUnsafeTargetPath(targetDir: string, rel: string): boolean {
  const segments = relSegments(rel);
  let current = targetDir;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]!);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) return true;
    if (index < segments.length - 1 && !stat.isDirectory()) return true;
  }
  return false;
}

/** 基线 → 成员快照的变更清单（文件内容按 sha1 比对）。 */
export function computeCopyChanges(baseDir: string, memberDir: string): CopyChange[] {
  const baseFiles = collectFiles(path.resolve(baseDir));
  const memberFiles = collectFiles(path.resolve(memberDir));
  const changes: CopyChange[] = [];
  const allPaths = new Set([...baseFiles.keys(), ...memberFiles.keys()]);
  for (const rel of [...allPaths].sort()) {
    const baseFile = baseFiles.get(rel);
    const memberFile = memberFiles.get(rel);
    if (!baseFile) {
      if (memberFile) changes.push({ path: rel, kind: "added" });
      continue;
    }
    if (!memberFile) {
      changes.push({ path: rel, kind: "deleted" });
      continue;
    }
    if (hashFile(baseFile) !== hashFile(memberFile)) {
      changes.push({ path: rel, kind: "modified" });
    }
  }
  return changes;
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r?\n/).filter((line) => line.length > 0).length;
}

/** 验收用 diff 汇总：文件数/增删行/路径（按文件内容粗算行数）。 */
export function copyDiffSummary(baseDir: string, memberDir: string): TeamDiffSummary {
  const baseFiles = collectFiles(path.resolve(baseDir));
  const memberFiles = collectFiles(path.resolve(memberDir));
  const changes = computeCopyChanges(baseDir, memberDir);
  let added = 0;
  let removed = 0;
  const paths: string[] = [];
  let truncated = false;
  for (const change of changes) {
    if (paths.length < MAX_DIFF_PATHS) paths.push(change.path);
    else truncated = true;
    try {
      if (change.kind === "added") {
        added += countLines(readFileSync(memberFiles.get(change.path)!, "utf8"));
      } else if (change.kind === "deleted") {
        removed += countLines(readFileSync(baseFiles.get(change.path)!, "utf8"));
      } else {
        const before = readFileSync(baseFiles.get(change.path)!, "utf8");
        const after = readFileSync(memberFiles.get(change.path)!, "utf8");
        const beforeLines = before.split(/\r?\n/);
        const afterLines = after.split(/\r?\n/);
        const beforeSet = new Set(beforeLines);
        const afterSet = new Set(afterLines);
        for (const line of afterLines) if (line && !beforeSet.has(line)) added += 1;
        for (const line of beforeLines) if (line && !afterSet.has(line)) removed += 1;
      }
    } catch {
      /* 二进制/不可读文件只计文件数，不强行解码 */
    }
  }
  return {
    files: changes.length,
    added,
    removed,
    ...(paths.length ? { paths } : {}),
    ...(truncated ? { truncated } : {}),
  };
}

function sameContent(a: string, b: string): boolean {
  try {
    return hashFile(a) === hashFile(b);
  } catch {
    return false;
  }
}

/** 判定成员对某文件的改动是否与主工作区自基线后的改动冲突。 */
function hasCopyConflict(
  baseDir: string,
  memberDir: string,
  targetDir: string,
  change: CopyChange,
): boolean {
  const rel = change.path;
  const baseFile = path.join(baseDir, rel);
  const memberFile = path.join(memberDir, rel);
  const targetFile = path.join(targetDir, rel);
  const targetExists = existsSync(targetFile);
  const baseExists = existsSync(baseFile);

  if (change.kind === "added") {
    return targetExists && !sameContent(targetFile, memberFile);
  }
  if (change.kind === "deleted") {
    if (!targetExists) return false;
    return !baseExists || !sameContent(targetFile, baseFile);
  }
  // modified
  if (!targetExists) return true;
  return (
    baseExists &&
    !sameContent(targetFile, baseFile) &&
    !sameContent(targetFile, memberFile)
  );
}

function applyCopyChange(
  baseDir: string,
  memberDir: string,
  targetDir: string,
  change: CopyChange,
): void {
  const memberFile = path.join(memberDir, change.path);
  const targetFile = path.join(targetDir, change.path);
  if (change.kind === "deleted") {
    if (existsSync(targetFile)) rmSync(targetFile, { force: true });
    return;
  }
  mkdirSync(path.dirname(targetFile), { recursive: true });
  copyFileSync(memberFile, targetFile);
}

export type CopyApplyOptions = {
  baseDir: string;
  memberDir: string;
  targetDir: string;
  /** 冲突策略：缺省 abort（整体不落盘）；ours=保留主工作区版本跳过冲突文件；
   *  theirs=用成员快照版本覆盖冲突文件。 */
  strategy?: "abort" | "ours" | "theirs";
};

/** 合并成员快照到主工作区：abort 模式有任一冲突则整体不落盘并返回冲突清单；
 *  ours/theirs 模式自动处理冲突文件并继续落盘。 */
export function applyCopySnapshot(options: CopyApplyOptions): CopyMergeResult & {
  resolved?: string[];
} {
  const baseDir = path.resolve(options.baseDir);
  const memberDir = path.resolve(options.memberDir);
  const targetDir = path.resolve(options.targetDir);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new Error(`copy-isolation: target directory not found: ${options.targetDir}`);
  }
  const strategy = options.strategy ?? "abort";
  const changes = computeCopyChanges(baseDir, memberDir);
  // 目标路径里有 symlink（含父级目录）永远按未解决冲突处理，ours/theirs 也不能
  // 越过工作区边界。
  const unsafe = changes
    .filter((change) => isUnsafeTargetPath(targetDir, change.path))
    .map((change) => change.path);
  if (unsafe.length > 0) {
    return { status: "conflict", changes: [], conflicts: unsafe };
  }
  const conflicts: string[] = [];
  const resolved: string[] = [];
  for (const change of changes) {
    if (!hasCopyConflict(baseDir, memberDir, targetDir, change)) continue;
    if (strategy === "abort") conflicts.push(change.path);
    else resolved.push(change.path);
  }
  if (conflicts.length > 0) {
    return { status: "conflict", changes: [], conflicts };
  }
  const skipped = new Set(strategy === "ours" ? resolved : []);
  const toApply = changes.filter((change) => !skipped.has(change.path));
  // IO 失败回滚：应用前备份所有将被覆盖/删除的目标文件，失败时按逆序恢复。
  let backupDir: string | undefined;
  const backups: Array<{ rel: string; existed: boolean; backupPath?: string }> = [];
  try {
    if (toApply.length > 0) {
      backupDir = mkdtempSync(path.join(tmpdir(), "kova-copy-apply-"));
      for (const change of toApply) {
        const targetFile = path.join(targetDir, change.path);
        const existed = existsSync(targetFile);
        let backupPath: string | undefined;
        if (existed) {
          backupPath = path.join(backupDir, String(backups.length));
          copyFileSync(targetFile, backupPath);
        }
        backups.push({ rel: change.path, existed, ...(backupPath ? { backupPath } : {}) });
      }
    }
    for (const change of toApply) {
      applyCopyChange(baseDir, memberDir, targetDir, change);
    }
  } catch (error) {
    for (const entry of [...backups].reverse()) {
      try {
        const targetFile = path.join(targetDir, entry.rel);
        if (entry.existed && entry.backupPath) {
          mkdirSync(path.dirname(targetFile), { recursive: true });
          copyFileSync(entry.backupPath, targetFile);
        } else if (!entry.existed && existsSync(targetFile)) {
          rmSync(targetFile, { force: true });
        }
      } catch {
        /* 回滚尽力而为，原始错误优先 */
      }
    }
    throw error;
  } finally {
    if (backupDir) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  return {
    status: "merged",
    changes: toApply.map((change) => change.path),
    ...(resolved.length ? { resolved } : {}),
  };
}

/** 清理成员快照目录（自动删 worktree 的 copy 版本）。 */
export function removeCopySnapshot(dir: string): void {
  if (!dir) return;
  rmSync(path.resolve(dir), { recursive: true, force: true });
}
