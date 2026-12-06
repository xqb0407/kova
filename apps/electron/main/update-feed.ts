/**
 * 应用内升级的 feed 推导（纯函数，便于单测）。
 *
 * 更新清单给的是当前平台安装包直链；electron-updater 的 latest.yml 与安装包
 * 放在同一个 Release 目录，所以 feed 目录 = 安装包直链所在目录。这样
 * preview / stable 与具体版本都跟着清单走，构建时不需要硬编码渠道地址。
 */

/** 安装包扩展名：Windows 用 exe，macOS 用 dmg；改成 msi/msix/pkg 时同步这里 */
const INSTALLER_EXTS = [".exe", ".dmg"];

export function releaseDirUrl(fileUrl: string | null): string | null {
  if (!fileUrl) return null;
  try {
    const u = new URL(fileUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const pathname = u.pathname.toLowerCase();
    if (!INSTALLER_EXTS.some((ext) => pathname.endsWith(ext))) return null;
    // new URL(".", ...) 会丢掉查询串并保留目录（含末尾 /）
    return new URL(".", u).toString();
  } catch {
    return null;
  }
}
