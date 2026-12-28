/**
 * 宿主能力（Host Capabilities）基础目录与运行时元数据登记。
 *
 * 设计边界：
 * - 纯声明/元数据，不 import tools/ 业务模块（plugins 是叶子，避免环）；
 * - 真正的适配器在 `tools/host-capabilities/*` 里按目录 id@version 注册执行器；
 * - 插件只通过原生 v2 `hostBindings` 声明复用宿主能力，不携带实现，也不因此
 *   获得任何权限；每次调用仍走宿主自己的设置/审批/审计。
 */
import type { PluginHostBinding, PluginManifest } from "./manifest";
import { pluginWorkspaceAccess } from "./permissions";

export type HostCapabilityCatalogEntry = {
  id: string;
  version: number;
  title: string;
  description: string;
  /** 可选的说明：适配器需要哪些宿主设置 */
  settingsHint?: string;
};

/** 当前 Kova 实现的宿主能力目录（版本冻结；新增能力只能加新 id/version）。 */
export const HOST_CAPABILITY_CATALOG: readonly HostCapabilityCatalogEntry[] = [
  {
    id: "browser.use",
    version: 1,
    title: "内置浏览器",
    description: "复用 Kova 内置浏览器面板的导航、快照与交互能力",
    settingsHint: "设置 → 浏览器 → 浏览器驱动",
  },
  {
    id: "computer.use",
    version: 1,
    title: "电脑控制",
    description: "复用 Kova 宿主电脑控制（窗口观察 / 前台输入）能力",
    settingsHint: "设置 → 智能体 → 电脑控制",
  },
  {
    id: "web.use",
    version: 1,
    title: "联网工具",
    description: "复用宿主 WebFetch / WebSearch（网络层、镜像与搜索设置门控）",
    settingsHint: "设置 → 智能体 → 网页搜索（search 动作）",
  },
  {
    id: "panel.open",
    version: 1,
    title: "侧边面板",
    description: "在用户侧边面板打开文件或已安装插件面板（只读 UI 动作）",
  },
  {
    id: "imagegen.use",
    version: 1,
    title: "文生图",
    description: "复用宿主文生图/图生图能力（按配置开关与模型凭据门控）",
    settingsHint: "设置 → 模型 → 文生图",
  },
  {
    id: "workspace.use",
    version: 1,
    title: "工作区文件",
    description: "复用宿主工作区 read/glob/grep 与 write/edit 工具（按 permissions.filesystem 授权）",
    settingsHint: "插件 permissions.filesystem.workspaceRead / workspaceWrite",
  },
];

export function hostCapabilityKey(id: string, version: number): string {
  return `${id}@${version}`;
}

export function findHostCapability(
  id: string,
  version: number,
): HostCapabilityCatalogEntry | undefined {
  return HOST_CAPABILITY_CATALOG.find(
    (entry) => entry.id === id && entry.version === version,
  );
}

export function isHostCapabilitySupported(
  binding: Pick<PluginHostBinding, "hostCapability">,
): boolean {
  return Boolean(
    findHostCapability(binding.hostCapability.id, binding.hostCapability.version),
  );
}

/** 绑定在 UI/诊断里的静态状态（不含当前线程/设置态；运行时再做可用性检查） */
export type HostBindingStaticState = "available" | "needs-permission" | "unsupported";

export function hostBindingStaticState(
  binding: PluginHostBinding,
  manifest?: Pick<PluginManifest, "manifestKind" | "schemaVersion" | "permissions">,
): HostBindingStaticState {
  if (!isHostCapabilitySupported(binding)) return "unsupported";
  if (binding.hostCapability.id === "workspace.use" && manifest) {
    const access = pluginWorkspaceAccess(manifest);
    if (!access.read && !access.write) return "needs-permission";
  }
  return "available";
}

/** hostBindings 里声明的技能名是否命中某次 use_skill 加载（用于触发工具表重建） */
export function hostBindingMatchesLoadedSkill(
  bindings: readonly PluginHostBinding[] | undefined,
  pluginName: string,
  info: { name?: string; qualifiedName?: string },
): boolean {
  if (!bindings?.length) return false;
  const qualified = info.qualifiedName ?? (info.name ? `${pluginName}:${info.name}` : "");
  const bare = info.name;
  return bindings.some((binding) =>
    binding.requiredSkills.some(
      (skill) => skill === bare || skill === qualified,
    ),
  );
}

// ---------------------------------------------------------------------------
// 运行时工具名 / 审批元数据（由 tools/host-capabilities 在构建工具表时登记）
// ---------------------------------------------------------------------------

export type HostCapabilityToolRuntime = {
  toolName: string;
  pluginId: string;
  pluginName: string;
  bindingId: string;
  capabilityId: string;
  capabilityVersion: number;
  /** 该工具调用是否需要逐次审批（按 action 参数判定；与宿主原工具同口径） */
  requiresApproval?: (args: unknown) => boolean;
};

const runtimeMeta = new Map<string, HostCapabilityToolRuntime>();

export function registerHostCapabilityToolRuntime(meta: HostCapabilityToolRuntime): void {
  runtimeMeta.set(meta.toolName, meta);
}

/** 插件重建/停用/卸载后清掉已不存在的 binding 对应的审批元数据 */
export function pruneHostCapabilityToolRuntime(
  isActive: (meta: HostCapabilityToolRuntime) => boolean,
): void {
  for (const [name, meta] of runtimeMeta) {
    if (!isActive(meta)) runtimeMeta.delete(name);
  }
}

export function getHostCapabilityToolRuntime(
  toolName: string,
): HostCapabilityToolRuntime | undefined {
  return runtimeMeta.get(toolName);
}

export const HOST_CAPABILITY_TOOL_PREFIX = "hostcap_";

export function isHostCapabilityToolName(toolName: string): boolean {
  return toolName.startsWith(HOST_CAPABILITY_TOOL_PREFIX);
}

/** 审批核心用：hostcap 工具按登记的回调判定（如 computer 的 action=act） */
export function hostCapabilityApprovalRequired(toolName: string, args: unknown): boolean {
  const meta = runtimeMeta.get(toolName);
  return meta?.requiresApproval?.(args) ?? false;
}

function toolNameSlug(value: string): string {
  const slug = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return slug || "plugin";
}

/** 为插件绑定生成稳定且不超过 64 字符的工具名（`hostcap_<plugin>_<binding>`） */
export function hostCapabilityToolName(
  pluginName: string,
  bindingId: string,
): string {
  const base = `${HOST_CAPABILITY_TOOL_PREFIX}${toolNameSlug(pluginName)}_${toolNameSlug(bindingId)}`;
  if (base.length <= 64) return base;
  // 稳定后缀：截断主体 + 简单 FNV-1a 哈希，避免同前缀插件互相撞名
  let hash = 2166136261;
  for (const ch of base) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const suffix = `_${hash.toString(36).slice(0, 6)}`;
  return `${base.slice(0, 64 - suffix.length)}${suffix}`;
}
