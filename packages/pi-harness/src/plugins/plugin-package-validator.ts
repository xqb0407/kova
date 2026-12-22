/**
 * 插件包静态校验与内容摘要（借鉴 Agent Plugins / MiniMax 的包安全契约）。
 *
 * 两层：
 * - 所有生态：路径 containment、拒绝指向插件根外的符号链接/特殊文件、读取上限；
 * - Kova 原生 v2（strict）：额外强制 portable ASCII 路径契约、大小/文件数上限、
 *   拒绝运行期依赖之外的生命周期脚本与原生二进制。
 *
 * 摘要格式 `sha256-tree-v1:<hex>`：按相对路径字节升序覆盖所有 regular files
 * （目录/mtime/mode/符号链接不参与），文件内容按原始 bytes；兼容包内符号链接
 * 按拷贝语义（dereference）以实际内容/展开目录参与摘要，`.git` 与根级
 * `installed.json` 与安装拷贝的过滤保持一致，不进入摘要。
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, sep } from "node:path";
import type { PluginManifest } from "./manifest";

export class PluginPackageError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "PluginPackageError";
  }
}

export const PLUGIN_PACKAGE_LIMITS = {
  maxFiles: 1024,
  maxFileBytes: 16 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxPathBytes: 512,
  maxSegmentBytes: 128,
  maxPathSegments: 16,
} as const;

const PORTABLE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const WINDOWS_RESERVED = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);
const LIFECYCLE_SCRIPTS = new Set([
  "preinstall",
  "install",
  "postinstall",
  "prepare",
  "prepack",
  "postpack",
]);
const NATIVE_BINARY_RE = /\.(?:node|so|dylib|dll|exe|wasm)$/i;

export type PluginPackageValidationOptions = {
  /** 原生 v2：强制 portable ASCII 路径/大小上限/无生命周期脚本/无原生二进制 */
  strict?: boolean;
  /** 忽略的根级条目（例如安装源里的 .git / installed.json） */
  ignoreRootEntries?: readonly string[];
};

export type PluginPackageValidation = {
  contentDigest: string;
  fileCount: number;
  totalBytes: number;
  errors: string[];
  warnings: string[];
};

function pathBytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function assertContainedPath(rel: string, errors: string[]): boolean {
  if (!rel || rel.includes("\0") || /[\x00-\x1f\x7f]/.test(rel)) {
    errors.push(`PATH_INVALID: 非法路径 ${JSON.stringify(rel)}`);
    return false;
  }
  if (rel.startsWith("/") || rel.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(rel)) {
    errors.push(`ABSOLUTE_PATH: 不允许绝对路径 ${JSON.stringify(rel)}`);
    return false;
  }
  if (rel.split(/[\\/]/).includes("..")) {
    errors.push(`PATH_TRAVERSAL: 路径不得逃逸插件根 ${JSON.stringify(rel)}`);
    return false;
  }
  return true;
}

function assertPortablePath(rel: string, errors: string[]): void {
  if (!assertContainedPath(rel, errors)) return;
  if (!/^[\x00-\x7f]*$/.test(rel)) {
    errors.push(`NON_PORTABLE_PATH: 路径必须是 ASCII ${JSON.stringify(rel)}`);
    return;
  }
  if (rel.includes("\\")) {
    errors.push(`BACKSLASH_PATH: 路径不能包含反斜杠 ${JSON.stringify(rel)}`);
    return;
  }
  if (pathBytes(rel) > PLUGIN_PACKAGE_LIMITS.maxPathBytes) {
    errors.push(`PATH_TOO_LONG: 路径超过 ${PLUGIN_PACKAGE_LIMITS.maxPathBytes} bytes`);
  }
  const segments = rel.split("/");
  if (segments.length > PLUGIN_PACKAGE_LIMITS.maxPathSegments) {
    errors.push(`PATH_TOO_DEEP: 路径段数超过 ${PLUGIN_PACKAGE_LIMITS.maxPathSegments}`);
  }
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      errors.push(`PATH_TRAVERSAL: 非法路径段 ${JSON.stringify(rel)}`);
      continue;
    }
    if (pathBytes(segment) > PLUGIN_PACKAGE_LIMITS.maxSegmentBytes) {
      errors.push(`SEGMENT_TOO_LONG: 路径段超过 ${PLUGIN_PACKAGE_LIMITS.maxSegmentBytes} bytes`);
    }
    if (!PORTABLE_SEGMENT_RE.test(segment) || segment.endsWith(".")) {
      errors.push(`NON_PORTABLE_PATH: 路径段不合法 ${JSON.stringify(segment)}`);
    }
    const base = segment.split(".", 1)[0]?.toLowerCase() ?? "";
    if (WINDOWS_RESERVED.has(base)) {
      errors.push(`WINDOWS_RESERVED_PATH: Windows 保留名 ${JSON.stringify(segment)}`);
    }
  }
}

function hashHeader(path: string, contentLength: number): Buffer {
  const pathBuf = Buffer.from(path, "ascii");
  const header = Buffer.alloc(1 + 4 + pathBuf.length + 8);
  let off = 0;
  header.writeUInt8(0x46, off); // 'F'
  off += 1;
  header.writeUInt32BE(pathBuf.length, off);
  off += 4;
  pathBuf.copy(header, off);
  off += pathBuf.length;
  header.writeBigUInt64BE(BigInt(contentLength), off);
  return header;
}

/** 校验插件目录并计算 content_digest */
export function validatePluginPackage(
  root: string,
  manifest: Pick<PluginManifest, "manifestKind" | "schemaVersion">,
  options: PluginPackageValidationOptions = {},
): PluginPackageValidation {
  const strict =
    options.strict ?? (manifest.manifestKind === "kova" && manifest.schemaVersion === 2);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!existsSync(root)) {
    throw new PluginPackageError("PLUGIN_ROOT_INVALID", `插件目录不存在：${root}`);
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
    if (!statSync(realRoot).isDirectory()) {
      throw new Error("not a directory");
    }
  } catch {
    throw new PluginPackageError("PLUGIN_ROOT_INVALID", `插件目录不可用：${root}`);
  }
  const ignore = new Set(options.ignoreRootEntries ?? ["installed.json"]);
  const files: Array<{ rel: string; abs: string; size: number }> = [];
  let totalBytes = 0;
  const lowerPaths = new Map<string, string>();
  /** 当前递归栈的真实目录（防止符号链接目录指向祖先形成循环） */
  const activeDirs = new Set<string>();

  const walk = (dirAbs: string, relDir: string): void => {
    let realDir: string;
    try {
      realDir = realpathSync(dirAbs);
    } catch (err) {
      errors.push(
        `READ_FAILED: 无法解析目录 ${relDir || "."}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (activeDirs.has(realDir)) {
      errors.push(`SYMLINK_CYCLE: 目录循环引用 ${relDir || "."}`);
      return;
    }
    activeDirs.add(realDir);
    try {
      let entries: string[];
      try {
        entries = readdirSync(dirAbs).sort();
      } catch (err) {
        errors.push(`READ_FAILED: 无法读取 ${relDir || "."}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      for (const name of entries) {
        // `.git`（任意层级，与安装拷贝过滤一致）不进入包内容/摘要
        if (name === ".git") continue;
        if (!relDir && ignore.has(name)) continue;
        const abs = join(dirAbs, name);
        const rel = relDir ? `${relDir}/${name}` : name;
        if (strict) assertPortablePath(rel, errors);
        else assertContainedPath(rel, errors);
        // 大小写碰撞检查（跨平台一致性）
        const lower = rel.toLowerCase();
        const prev = lowerPaths.get(lower);
        if (prev && prev !== rel) {
          errors.push(`CASE_COLLISION: 路径大小写冲突 ${JSON.stringify(prev)} / ${JSON.stringify(rel)}`);
        } else if (!prev) {
          lowerPaths.set(lower, rel);
        }
        let st;
        try {
          st = lstatSync(abs);
        } catch (err) {
          errors.push(`STAT_FAILED: ${rel}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        if (st.isSymbolicLink()) {
          // 原生 v2 严格契约：包内不允许符号链接
          if (strict) {
            errors.push(`SYMLINK: 不允许符号链接 ${rel}`);
            continue;
          }
          let target: string;
          try {
            target = realpathSync(abs);
          } catch {
            errors.push(`SYMLINK_BROKEN: 符号链接不可解析 ${rel}`);
            continue;
          }
          const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
          if (target !== realRoot && !target.startsWith(prefix)) {
            errors.push(`SYMLINK_ESCAPE: 符号链接指向插件根外 ${rel}`);
            continue;
          }
          let targetStat;
          try {
            targetStat = statSync(target);
          } catch {
            errors.push(`SYMLINK_BROKEN: 符号链接不可解析 ${rel}`);
            continue;
          }
          if (targetStat.isFile()) {
            warnings.push(`SYMLINK: ${rel} 将被解引用为普通文件`);
            if (targetStat.size > PLUGIN_PACKAGE_LIMITS.maxFileBytes) {
              warnings.push(
                `FILE_TOO_LARGE: ${rel} 超过 ${PLUGIN_PACKAGE_LIMITS.maxFileBytes} bytes`,
              );
            }
            if (NATIVE_BINARY_RE.test(name)) {
              warnings.push(`NATIVE_BINARY: 不允许原生二进制 ${rel}`);
            }
            files.push({ rel, abs: target, size: targetStat.size });
            totalBytes += targetStat.size;
          } else if (targetStat.isDirectory()) {
            warnings.push(
              `SYMLINK_DIR: ${rel} 指向目录；拷贝时解引用，摘要按展开内容计算`,
            );
            walk(target, rel);
          } else {
            errors.push(`SPECIAL_FILE: 符号链接目标不是普通文件或目录 ${rel}`);
          }
          continue;
        }
        if (st.isDirectory()) {
          walk(abs, rel);
          continue;
        }
        if (!st.isFile()) {
          errors.push(`SPECIAL_FILE: 不允许特殊文件 ${rel}`);
          continue;
        }
        if (st.nlink > 1) {
          if (strict) errors.push(`HARDLINK: 不允许硬链接 ${rel}`);
          else warnings.push(`HARDLINK: ${rel} 存在硬链接`);
        }
        if (st.size > PLUGIN_PACKAGE_LIMITS.maxFileBytes) {
          (strict ? errors : warnings).push(
            `FILE_TOO_LARGE: ${rel} 超过 ${PLUGIN_PACKAGE_LIMITS.maxFileBytes} bytes`,
          );
        }
        if (NATIVE_BINARY_RE.test(name)) {
          (strict ? errors : warnings).push(`NATIVE_BINARY: 不允许原生二进制 ${rel}`);
        }
        files.push({ rel, abs, size: st.size });
        totalBytes += st.size;
      }
    } finally {
      activeDirs.delete(realDir);
    }
  };
  walk(realRoot, "");

  if (files.length > PLUGIN_PACKAGE_LIMITS.maxFiles) {
    (strict ? errors : warnings).push(
      `TOO_MANY_FILES: 普通文件数 ${files.length} 超过 ${PLUGIN_PACKAGE_LIMITS.maxFiles}`,
    );
  }
  if (totalBytes > PLUGIN_PACKAGE_LIMITS.maxTotalBytes) {
    (strict ? errors : warnings).push(
      `PACKAGE_TOO_LARGE: 总大小 ${totalBytes} 超过 ${PLUGIN_PACKAGE_LIMITS.maxTotalBytes}`,
    );
  }

  // package.json 生命周期脚本：不运行安装脚本，但严格模式下作为包卫生错误
  const pkgFile = files.find((f) => f.rel === "package.json");
  if (pkgFile && pkgFile.size <= 1024 * 1024) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile.abs, "utf8")) as {
        scripts?: Record<string, unknown>;
      };
      const bad = Object.keys(pkg.scripts ?? {}).filter((k) => LIFECYCLE_SCRIPTS.has(k));
      if (bad.length > 0) {
        (strict ? errors : warnings).push(
          `LIFECYCLE_SCRIPTS: package.json 含安装生命周期脚本 ${bad.join(", ")}（不会被执行）`,
        );
      }
    } catch {
      warnings.push("package.json 无法解析");
    }
  }

  // digest（按相对路径字节序；忽略编译/安装失败的坏文件仍按原始内容参与）
  files.sort((a, b) => Buffer.compare(Buffer.from(a.rel, "utf8"), Buffer.from(b.rel, "utf8")));
  const hash = createHash("sha256");
  hash.update(Buffer.from("KOVA-PLUGIN-CONTENT-DIGEST\0", "ascii"));
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32BE(files.length, 0);
  hash.update(countBuf);
  for (const f of files) {
    const content = readFileSync(f.abs);
    hash.update(hashHeader(f.rel, content.length));
    hash.update(content);
  }
  const contentDigest = `sha256-tree-v1:${hash.digest("hex")}`;
  return {
    contentDigest,
    fileCount: files.length,
    totalBytes,
    errors,
    warnings,
  };
}

/** 安装/导入时要求无错误（错误以 PluginPackageError 汇总抛出） */
export function assertValidPluginPackage(
  root: string,
  manifest: Pick<PluginManifest, "manifestKind" | "schemaVersion">,
  options: PluginPackageValidationOptions = {},
): PluginPackageValidation {
  const result = validatePluginPackage(root, manifest, options);
  if (result.errors.length > 0) {
    throw new PluginPackageError(
      "PLUGIN_PACKAGE_INVALID",
      `插件包校验失败：${result.errors.slice(0, 8).join("；")}`,
    );
  }
  return result;
}

/** 物化（拷贝/解引用）完成后核对落盘内容与安装前计算的摘要完全一致 */
export function assertPluginPackageMatchesDigest(
  root: string,
  manifest: Pick<PluginManifest, "manifestKind" | "schemaVersion">,
  expectedDigest: string,
): PluginPackageValidation {
  const result = validatePluginPackage(root, manifest);
  if (result.errors.length > 0) {
    throw new PluginPackageError(
      "PLUGIN_PACKAGE_INVALID",
      `插件包落盘校验失败：${result.errors.slice(0, 8).join("；")}`,
    );
  }
  if (result.contentDigest !== expectedDigest) {
    throw new PluginPackageError(
      "PLUGIN_PACKAGE_DIGEST_MISMATCH",
      `插件包落盘摘要不一致（期望 ${expectedDigest}，实际 ${result.contentDigest}）`,
    );
  }
  return result;
}
