/**
 * 渲染层用的最小路径工具（纯字符串，不依赖 node:path）：
 * 浏览器产物里不能引入 node 内置模块，而正文链接、预览卡候选都需要
 * 「绝对/相对判断 + 规范化 + 相对化」这三件小事。
 * 只处理 POSIX 与 Windows 盘符两类形态；不做 realpath（渲染层拿不到 inode）。
 */

export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

/** 规范化：统一分隔符、消掉 `.` 与可消的 `..`；Windows 盘符保留原样前缀 */
export function normalizePath(path: string): string {
  const slashed = path.replace(/\\/g, "/");
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(slashed);
  const drive = driveMatch ? `${driveMatch[1]}/` : "";
  const body = driveMatch ? (driveMatch[2] ?? "") : slashed;
  const absolute = body.startsWith("/");
  const segments: string[] = [];
  for (const segment of body.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(segment);
  }
  const joined = segments.join("/");
  if (drive) return `${drive}${joined}`;
  return absolute ? `/${joined}` : joined || ".";
}

/** 以 base 为根解析（base 为绝对路径时 rel 保持相对语义） */
export function resolvePath(base: string, rel: string): string {
  if (isAbsolutePath(rel)) return normalizePath(rel);
  const normalizedBase = normalizePath(base).replace(/\/$/, "");
  return normalizePath(`${normalizedBase}/${rel}`);
}

/** cwd 到 abs 的相对路径；越出 cwd（`..` 开头或跨盘）返回 null */
export function relativeToPath(cwd: string, abs: string): string | null {
  const base = normalizePath(cwd).replace(/\/$/, "");
  const target = normalizePath(abs);
  if (target === base) return "";
  const prefix = base.endsWith("/") ? base : `${base}/`;
  const sameDrive =
    /^[A-Za-z]:\//.test(base) === /^[A-Za-z]:\//.test(target);
  if (!sameDrive) return null;
  return target.startsWith(prefix) ? target.slice(prefix.length) : null;
}

/** 文件名（末段） */
export function leafOfPath(path: string): string {
  const norm = path.replace(/\\/g, "/");
  return norm.split("/").filter(Boolean).at(-1) ?? path;
}

/** 扩展名（小写，含点）；无扩展名或点开头返回空串 */
export function extensionOfPath(path: string): string {
  const base = leafOfPath(path);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}
