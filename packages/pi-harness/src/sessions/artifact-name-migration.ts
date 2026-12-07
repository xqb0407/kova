/**
 * 一次性迁移：artifact 文件名去掉 `pi-` 前缀，并同步改写转录里的引用。
 *
 * 旧版文件名 = `<turnId>-<toolCallId>-<toolName>.txt`，turnId 是前端 prompt 的
 * requestId（`pi-<uuid>`），所以磁盘上都是 `pi-*`。新版写入时已剥掉前缀（见
 * artifact-store.ts 的 artifactTurnSegment），这里负责存量：
 *   artifacts/<sessionId>/pi-xxx-...txt → artifacts/<sessionId>/xxx-...txt
 * 转录里两种引用都要跟着改：
 *   - 回执正文 `Artifact: <绝对路径>`
 *   - 工具结果 `"reference":"<绝对路径>"`
 * 用 artifact-store 的 rewriteArtifactReferences（JSON 转义形态替换，Windows
 * 反斜杠同样命中）。
 *
 * 顺序与崩溃安全：
 *   1. 先改名（目标已存在视为冲突，保留旧名，不改写该引用）；
 *   2. 再改写转录（只在目标新文件存在时建立映射）。
 * 若在两步之间崩溃，标记未写，下次启动会按「旧引用 + 新文件已存在」自愈；
 * 改名失败的文件保持旧引用，不会产生悬空路径。有实际迁移且全部成功才写标记，
 * 之后启动直接跳过；没有旧数据时不写标记，保证之后恢复旧备份仍能迁移。
 * 失败/冲突只记日志，绝不阻断 sidecar 启动。
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, sep } from "node:path";
import { logAt, logErr } from "../log";
import { sessionsDirRoot } from "../storage/storage";
import {
  LEGACY_ARTIFACT_TURN_PREFIX as LEGACY_PREFIX,
  rewriteArtifactReferences,
} from "./artifact-store";

/** 迁移完成标记（放在 sessions 根下；storage 统计只收顶层 *.jsonl，不会混入） */
export const ARTIFACT_PREFIX_MIGRATION_MARKER = ".artifact-prefix-migrated.v1";

export type ArtifactPrefixMigrationResult = {
  /** 标记已存在或无可迁移目录：未做任何事 */
  skipped: boolean;
  /** 改名的 artifact 文件数 */
  renamed: number;
  /** 改写过的转录文件数 */
  rewritten: number;
  /** 目标新文件名已存在、保留旧文件的个数 */
  conflicts: number;
  /** 改名/改写失败个数（不写标记，下次启动重试） */
  failures: number;
};

/** 文件名各段都过 safeSegment（最长 120），整名上限留足余量 */
const MAX_REF_NAME = 512;
const SCAN_CHUNK = 1024 * 1024;

function emptyResult(skipped: boolean): ArtifactPrefixMigrationResult {
  return { skipped, renamed: 0, rewritten: 0, conflicts: 0, failures: 0 };
}

/** 读侧 realpath 兜底：目录不存在/无权限时退回原路径（迁移失败不升级为异常） */
function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** fs.writeSync 允许短写；循环到整块落盘，返回 <= 0 视为异常 */
function writeAll(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error("short write while rewriting transcript for artifact migration");
    }
    offset += written;
  }
}

/** 同目录 tmp + fsync + rename：中途失败源文件保持原样 */
function writeFileAtomic(file: string, content: string): void {
  const stat = statSync(file);
  const tmp = `${file}.artifact-migrate-${randomBytes(6).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w");
    // 会话文件可能含敏感内容：保留原权限（Windows 上 fchmod 无效，跳过）
    const mode = stat.mode & 0o777;
    if (process.platform !== "win32" && mode !== 0) {
      try {
        fchmodSync(fd, mode);
      } catch {
        /* 权限保留尽力而为，不影响内容 */
      }
    }
    writeAll(fd, Buffer.from(content, "utf8"));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* tmp 未创建或已清理 */
    }
    throw error;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

/**
 * 流式判断文件里是否出现任一 needle（不存在/读失败按未命中）。
 * Buffer 级匹配，避免 UTF-8 截断把路径拆成替换字符；carry 覆盖跨块 needle。
 */
function fileContainsAny(file: string, needles: readonly Buffer[]): boolean {
  if (needles.length === 0) return false;
  const carryLength = Math.max(...needles.map((needle) => needle.length)) - 1;
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const chunk = Buffer.alloc(SCAN_CHUNK);
    let carry = Buffer.alloc(0);
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) return false;
      const body = carry.length
        ? Buffer.concat([carry, chunk.subarray(0, read)])
        : Buffer.from(chunk.subarray(0, read));
      if (needles.some((needle) => body.indexOf(needle) !== -1)) return true;
      carry =
        carryLength > 0
          ? body.length > carryLength
            ? Buffer.from(body.subarray(body.length - carryLength))
            : Buffer.from(body)
          : Buffer.alloc(0);
    }
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

/** JSON 转义后的绝对路径前缀（与 rewriteArtifactReferences 同形态） */
function escapedPath(path: string): string {
  return JSON.stringify(path).slice(1, -1);
}

/** 从转录正文里收集 needle 之后的安全文件名字符（safeSegment 的输出字符集） */
function collectReferencedNames(text: string, needles: readonly string[]): Set<string> {
  const names = new Set<string>();
  const isNameChar = (char: string): boolean => /[A-Za-z0-9._-]/.test(char);
  for (const needle of needles) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at === -1) break;
      let end = at + needle.length;
      const limit = Math.min(text.length, end + MAX_REF_NAME);
      while (end < limit && isNameChar(text[end]!)) end += 1;
      const name = text.slice(at + needle.length, end);
      if (name) names.add(name);
      from = at + needle.length;
    }
  }
  return names;
}

/**
 * 迁移一个会话的 artifact 目录与转录。
 * rawDir / realDir：artifact 目录的原始与 realpath 形态（写盘时 reference 用
 * realpath，历史转录可能两种形态都有；两套都建映射）。
 */
function migrateSession(
  sessionsRoot: string,
  segment: string,
  rawDir: string,
  realDir: string,
  result: ArtifactPrefixMigrationResult,
): void {
  const mapping = new Map<string, string>();
  /** 目标新名已存在的旧文件名：保留旧名，也不把引用改到不确定的新文件上 */
  const conflicted = new Set<string>();

  // 1) 改名：目标已存在视为冲突（同 turn/artifact 理论上不会撞，撞了不猜哪份
  //    权威）；改名失败保留旧文件，对应引用也不改，避免悬空。
  let entries;
  try {
    entries = readdirSync(rawDir, { withFileTypes: true });
  } catch (error) {
    result.failures += 1;
    logErr("artifact-prefix-migration: read artifact dir failed:", rawDir, error);
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(LEGACY_PREFIX)) continue;
    const stripped = entry.name.slice(LEGACY_PREFIX.length);
    if (!stripped) continue;
    const from = join(rawDir, entry.name);
    const to = join(rawDir, stripped);
    if (existsSync(to)) {
      result.conflicts += 1;
      conflicted.add(entry.name);
      logErr("artifact-prefix-migration: target exists, kept old name:", to);
      continue;
    }
    try {
      renameSync(from, to);
      result.renamed += 1;
      mapping.set(join(rawDir, entry.name), to);
      if (realDir !== rawDir) {
        mapping.set(join(realDir, entry.name), join(realDir, stripped));
      }
    } catch (error) {
      result.failures += 1;
      logErr("artifact-prefix-migration: rename failed:", from, error);
    }
  }

  // 2) 改写转录：只有真的出现旧引用才读全文。
  const transcript = join(sessionsRoot, `${segment}.jsonl`);
  if (!existsSync(transcript)) return;
  const needles = [
    escapedPath(rawDir + sep) + LEGACY_PREFIX,
    ...(realDir !== rawDir
      ? [escapedPath(realDir + sep) + LEGACY_PREFIX]
      : []),
  ];
  const buffers = needles.map((needle) => Buffer.from(needle, "utf8"));
  if (!fileContainsAny(transcript, buffers)) return;

  try {
    const raw = readFileSync(transcript, "utf8");
    // 崩溃自愈/手工改名：旧引用还在、旧文件已不在，但目标新文件存在时补映射
    for (const name of collectReferencedNames(raw, needles)) {
      // 冲突文件名保持旧引用：新文件内容未必是这条引用的正主
      if (conflicted.has(`${LEGACY_PREFIX}${name}`)) continue;
      const oldRaw = join(rawDir, `${LEGACY_PREFIX}${name}`);
      const newRaw = join(rawDir, name);
      const oldReal = join(realDir, `${LEGACY_PREFIX}${name}`);
      const newReal = join(realDir, name);
      if (!existsSync(newRaw) && !existsSync(newReal)) continue;
      mapping.set(oldRaw, newRaw);
      if (realDir !== rawDir) mapping.set(oldReal, newReal);
    }
    if (mapping.size === 0) return;

    const lines = raw.split("\n");
    const rewritten = rewriteArtifactReferences(lines, mapping);
    let next = rewritten.join("\n");
    if (!next.endsWith("\n")) next += "\n";
    if (next === raw) return;
    writeFileAtomic(transcript, next);
    result.rewritten += 1;
  } catch (error) {
    result.failures += 1;
    logErr("artifact-prefix-migration: rewrite transcript failed:", transcript, error);
  }
}

/**
 * 执行一次性迁移。root 缺省取 storage 初始化的会话根。
 * 幂等：成功时写入 marker，之后直接返回 skipped。
 */
export function migrateArtifactFilePrefixes(
  root: string = sessionsDirRoot(),
): ArtifactPrefixMigrationResult {
  if (!root || !existsSync(root)) return emptyResult(true);
  const marker = join(root, ARTIFACT_PREFIX_MIGRATION_MARKER);
  if (existsSync(marker)) return emptyResult(true);

  const artifactsRoot = join(root, "artifacts");
  const result = emptyResult(false);
  // 没有 artifacts 目录时不写标记：之后恢复旧备份/手工搬入旧文件时仍能迁移
  if (!existsSync(artifactsRoot)) return result;

  let dirents;
  try {
    dirents = readdirSync(artifactsRoot, { withFileTypes: true });
  } catch (error) {
    result.failures += 1;
    logErr("artifact-prefix-migration: read artifacts root failed:", artifactsRoot, error);
    return result;
  }

  const realArtifactsRoot = safeRealpath(artifactsRoot);
  for (const dirent of dirents) {
    // 只处理真实目录：符号链接可能指向根外，改名/改写都不该跨出去
    if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
    const rawDir = join(artifactsRoot, dirent.name);
    const realDir = safeRealpath(rawDir);
    // realpath 后仍须在 artifacts 根内（挂载点/被替换的目录同样拒绝）。
    // 跳过而非记失败：这种目录不受迁移管，别让它把 marker 永久卡住。
    if (
      realDir !== realArtifactsRoot &&
      !realDir.startsWith(realArtifactsRoot + sep)
    ) {
      logErr("artifact-prefix-migration: artifact dir escapes root, skipped:", rawDir);
      continue;
    }
    migrateSession(root, dirent.name, rawDir, realDir, result);
  }

  // 冲突/失败不写标记：下次启动重试（改名/改写均幂等）。没有实际迁移时也不
  // 写——之后从旧备份恢复/手工搬入的旧文件仍能在下次启动被处理。
  if (
    result.conflicts === 0 &&
    result.failures === 0 &&
    (result.renamed > 0 || result.rewritten > 0)
  ) {
    writeMarker(marker, result);
  }
  if (result.renamed || result.rewritten || result.conflicts || result.failures) {
    logAt(
      "event",
      "artifact-prefix-migration:",
      `renamed=${result.renamed} rewritten=${result.rewritten} ` +
        `conflicts=${result.conflicts} failures=${result.failures}`,
    );
  }
  return result;
}

function writeMarker(marker: string, result: ArtifactPrefixMigrationResult): void {
  try {
    writeFileSync(
      marker,
      JSON.stringify({
        version: 1,
        migratedAt: new Date().toISOString(),
        renamed: result.renamed,
        rewritten: result.rewritten,
      }) + "\n",
      { encoding: "utf8", mode: 0o600 },
    );
  } catch (error) {
    // 标记写失败只意味着下次启动重跑（幂等），不影响本次迁移结果
    logErr("artifact-prefix-migration: write marker failed:", marker, error);
  }
}
