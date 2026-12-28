/** 原生 v2 permissions 判定测试 */
import { describe, test, expect } from "bun:test";
import {
  hasDeclaredPermissions,
  pluginDataWriteAllowed,
  pluginHostAllowed,
  pluginSecretAllowed,
  pluginShellAllowed,
  pluginWorkspaceAccess,
} from "../../src/plugins/permissions";
import type { PluginManifest } from "../../src/plugins/manifest";

const v2 = (permissions?: PluginManifest["permissions"]): Pick<PluginManifest, "manifestKind" | "schemaVersion" | "permissions"> => ({
  manifestKind: "kova",
  schemaVersion: 2,
  ...(permissions ? { permissions } : {}),
});

describe("plugin permissions（原生 v2）", () => {
  test("旧/兼容插件未声明 permissions 保持默认放行", () => {
    const legacy = { manifestKind: "codex" as const, schemaVersion: undefined, permissions: v2({ filesystem: { pluginData: false }, network: { hosts: [] } }).permissions };
    expect(hasDeclaredPermissions(legacy)).toBe(false);
    expect(pluginDataWriteAllowed(legacy)).toBe(true);
    expect(pluginHostAllowed(legacy, "https://evil.example.com/mcp")).toBe(true);
    expect(pluginSecretAllowed(legacy, "token")).toBe(true);
    expect(pluginShellAllowed(legacy)).toBe(true);
    expect(pluginWorkspaceAccess(legacy)).toEqual({ read: true, write: true });
  });

  test("原生 v2 显式声明：默认拒绝未声明能力", () => {
    const empty = v2({});
    expect(hasDeclaredPermissions(empty)).toBe(true);
    expect(pluginDataWriteAllowed(empty)).toBe(false);
    expect(pluginHostAllowed(empty, "https://api.example.com/mcp")).toBe(false);
    expect(pluginSecretAllowed(empty, "token")).toBe(false);
    expect(pluginShellAllowed(empty)).toBe(false);
    expect(pluginWorkspaceAccess(empty)).toEqual({ read: false, write: false });

    const allowed = v2({
      filesystem: { workspaceRead: true, pluginData: true },
      network: { hosts: ["api.example.com", "*.trusted.dev"] },
      secrets: ["token"],
    });
    expect(pluginDataWriteAllowed(allowed)).toBe(true);
    expect(pluginWorkspaceAccess(allowed)).toEqual({ read: true, write: false });
    expect(pluginHostAllowed(allowed, "https://api.example.com/mcp")).toBe(true);
    expect(pluginHostAllowed(allowed, "https://sub.trusted.dev/mcp")).toBe(true);
    expect(pluginHostAllowed(allowed, "https://eviltrusted.dev/mcp")).toBe(false);
    expect(pluginHostAllowed(allowed, "http://127.0.0.1:8080/mcp")).toBe(false);
    expect(pluginSecretAllowed(allowed, "token")).toBe(true);
    expect(pluginSecretAllowed(allowed, "other")).toBe(false);
    expect(pluginShellAllowed(allowed)).toBe(false);
    expect(pluginShellAllowed(v2({ shell: true }))).toBe(true);
  });

  test("无权限字段的原生 v2 保持兼容（未显式声明 permissions）", () => {
    const plain = v2(undefined);
    expect(hasDeclaredPermissions(plain)).toBe(false);
    expect(pluginDataWriteAllowed(plain)).toBe(true);
    expect(pluginHostAllowed(plain, "https://any.example/mcp")).toBe(true);
  });
});
