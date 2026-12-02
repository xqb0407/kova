/**
 * 应用内升级的 feed 推导（纯函数，便于单测）。
 *
 * 更新清单给的是当前平台安装包直链；electron-updater 的 latest.yml 与安装包
 * 放在同一个 Release 目录，所以 feed 目录 = 安装包直链所在目录。这样
 * preview / stable 与具体版本都跟着清单走，构建时不需要硬编码渠道地址。
 */

/** Windows 安装包扩展名；改成 msi / msix 时同步这里与 electron-builder 配置 */
export const WINDOWS_INSTALLER_EXT = ".exe";

export function releaseDirUrl(fileUrl: string | null): string | null {
  if (!fileUrl) return null;
  try {
    const u = new URL(fileUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.pathname.toLowerCase().endsWith(WINDOWS_INSTALLER_EXT)) return null;
    // new URL(".", ...) 会丢掉查询串并保留目录（含末尾 /）
    return new URL(".", u).toString();
  } catch {
    return null;
  }
}
