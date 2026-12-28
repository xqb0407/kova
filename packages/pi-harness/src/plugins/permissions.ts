/**
 * 原生 v2 权限声明（`permissions`）的运行时判定。
 *
 * 只有 Kova 原生 v2（schemaVersion === 2）且显式声明了 permissions 才启用收紧；
 * 老插件 / 兼容生态（Codex/Agent/Claude/Cursor）没有 permissions 字段，保持原行为。
 */
import type { PluginManifest, PluginManifestKind, PluginPermissions } from "./manifest";

type PermissionCarrier = {
  manifestKind?: PluginManifestKind;
  schemaVersion?: 1 | 2;
  permissions?: PluginPermissions;
};

function strictPermissions(manifest: PermissionCarrier): PluginPermissions | undefined {
  if (manifest.manifestKind !== "kova" || manifest.schemaVersion !== 2) return undefined;
  return manifest.permissions;
}

/** 是否是有权限声明的原生 v2 插件 */
export function hasDeclaredPermissions(
  manifest: PermissionCarrier,
): boolean {
  return strictPermissions(manifest) !== undefined;
}

/** 插件自己的 PLUGIN_DATA 是否可写（未声明权限的旧/兼容插件维持默认可写） */
export function pluginDataWriteAllowed(
  manifest: PermissionCarrier,
): boolean {
  const perms = strictPermissions(manifest);
  if (!perms) return true;
  return perms.filesystem?.pluginData === true;
}

/** 插件是否声明了工作区读/写（供审查与后续工具策略使用） */
export function pluginWorkspaceAccess(
  manifest: PermissionCarrier,
): { read: boolean; write: boolean } {
  const perms = strictPermissions(manifest);
  if (!perms) return { read: true, write: true };
  return {
    read: perms.filesystem?.workspaceRead === true,
    write: perms.filesystem?.workspaceWrite === true,
  };
}

/** 插件是否允许启动本地进程（stdio MCP / command hooks）；显式 permissions 但未授权 shell 时拒绝 */
export function pluginShellAllowed(
  manifest: PermissionCarrier,
): boolean {
  const perms = strictPermissions(manifest);
  if (!perms) return true;
  return perms.shell === true;
}

/** HTTP MCP 端点主机是否在 network.hosts 白名单内（支持精确 host 与 * / *.suffix） */
export function pluginHostAllowed(
  manifest: PermissionCarrier,
  url: string,
): boolean {
  const perms = strictPermissions(manifest);
  if (!perms) return true;
  const hosts = perms.network?.hosts ?? [];
  if (hosts.length === 0) return false;
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return hosts.some((raw) => {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) return false;
    if (pattern === "*") return true;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // ".example.com"
      return hostname.endsWith(suffix) && hostname.length > suffix.length;
    }
    return hostname === pattern;
  });
}

/** 密钥配置字段是否在 permissions.secrets 内（未声明权限的旧/兼容插件不限制） */
export function pluginSecretAllowed(
  manifest: PermissionCarrier,
  key: string,
): boolean {
  const perms = strictPermissions(manifest);
  if (!perms) return true;
  return (perms.secrets ?? []).includes(key);
}
