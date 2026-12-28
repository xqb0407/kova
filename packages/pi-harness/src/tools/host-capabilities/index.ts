/**
 * 原生 v2 Host Bindings 的工具构建：
 *
 * - 只对「插件启用 + capability 已支持 + surface=interactive + requiredSkills
 *   全部在本线程经 use_skill 加载 + 宿主设置允许」的 binding 暴露一个
 *   `hostcap_<plugin>_<binding>` 网关工具（参数 `{ action, input }`）；
 * - 每次调用重新校验插件/绑定仍启用、技能台账仍在、适配器设置仍允许，
 *   再转交适配器调用宿主原有工具（不复制实现，不绕过原工具设置/审批）；
 * - 注入不进任何额外进程/端口；调用审计带 pluginId/capability/binding。
 */
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { logAt } from "../../log";
import {
  activePlugins,
  type InstalledPlugin,
} from "../../plugins/plugins";
import type { PluginManifest } from "../../plugins/manifest";
import {
  hostCapabilityToolName,
  pruneHostCapabilityToolRuntime,
  registerHostCapabilityToolRuntime,
  type HostCapabilityToolRuntime,
} from "../../plugins/host-capabilities";
import { loadedSkillPaths } from "../../secrets/secrets";
import { skillsSnapshot, type SkillsSnapshot } from "../../skills/discovery";
import type { SandboxPlan } from "pi-sandbox";
import { pluginWorkspaceAccess } from "../../plugins/permissions";
import type {
  HostCapabilityAdapter,
  HostCapabilityToolContext,
  WorkspaceToolMap,
} from "./types";
import { createBrowserHostAdapter } from "./browser";
import { createComputerHostAdapter } from "./computer";
import { createWebHostAdapter } from "./web";
import { createPanelHostAdapter } from "./panel";
import { createImageGenHostAdapter } from "./imagegen";
import { createWorkspaceHostAdapter } from "./workspace";

export { isHostCapabilityToolName } from "../../plugins/host-capabilities";

function buildAdapter(
  capabilityId: string,
  version: number,
  ctx: HostCapabilityToolContext,
): HostCapabilityAdapter | undefined {
  if (version !== 1) return undefined;
  switch (capabilityId) {
    case "browser.use":
      return createBrowserHostAdapter(ctx);
    case "computer.use":
      return createComputerHostAdapter(ctx);
    case "web.use":
      return createWebHostAdapter(ctx);
    case "panel.open":
      return createPanelHostAdapter(ctx);
    case "imagegen.use":
      return createImageGenHostAdapter(ctx);
    case "workspace.use":
      return createWorkspaceHostAdapter(ctx);
    default:
      return undefined;
  }
}

/** binding 的 requiredSkills 在技能快照里对应的插件技能文件绝对路径 */
function resolveRequiredSkillPaths(
  plugin: InstalledPlugin,
  requiredSkills: readonly string[],
  snapshot: SkillsSnapshot,
): string[] | undefined {
  const out: string[] = [];
  for (const required of requiredSkills) {
    const entry = snapshot.entries.find(
      (e) =>
        e.scope === "plugin" &&
        e.pluginId === plugin.pluginId &&
        (e.name === required || e.qualifiedName === required),
    );
    // 被停用/被遮蔽/不可模型调用的技能不可能经 use_skill 加载，也不能解锁
    // 宿主能力（否则停用技能后旧工具仍能解锁能力）。
    if (!entry || !entry.enabled || entry.shadowed || entry.disableModelInvocation) {
      return undefined;
    }
    out.push(entry.path);
  }
  return out;
}

function pluginDisplayName(plugin: InstalledPlugin): string {
  return plugin.manifest.displayName ?? plugin.name;
}

function bindingStillActive(
  plugin: InstalledPlugin,
  bindingId: string,
  capabilityId: string,
  version: number,
): boolean {
  return activePlugins().some(
    (p) =>
      p.pluginId === plugin.pluginId &&
      p.manifest.manifestKind === "kova" &&
      p.manifest.schemaVersion === 2 &&
      p.manifest.hostBindings?.some(
        (b) =>
          b.bindingId === bindingId &&
          b.hostCapability.id === capabilityId &&
          b.hostCapability.version === version,
      ),
  );
}

function skillsStillLoaded(paths: readonly string[], threadId: string): boolean {
  const loaded = new Set(loadedSkillPaths(threadId));
  return paths.every((path) => loaded.has(path));
}

/** 每次调用重新核对：技能仍在台账里，且当前快照中仍启用、未被遮蔽/禁用模型调用 */
function requiredSkillsStillActive(
  plugin: InstalledPlugin,
  requiredSkills: readonly string[],
  paths: readonly string[],
  cwd: string,
  threadId: string,
): boolean {
  if (!skillsStillLoaded(paths, threadId)) return false;
  let entries: SkillsSnapshot["entries"];
  try {
    entries = skillsSnapshot(cwd).entries;
  } catch {
    return false;
  }
  return requiredSkills.every((required, index) => {
    const path = paths[index];
    const entry = entries.find(
      (e) =>
        e.scope === "plugin" &&
        e.pluginId === plugin.pluginId &&
        e.path === path &&
        (e.name === required || e.qualifiedName === required),
    );
    return Boolean(
      entry && entry.enabled && !entry.shadowed && !entry.disableModelInvocation,
    );
  });
}

function errorText(message: string): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: message }],
    details: undefined,
  } as AgentToolResult<unknown>;
}

/** 构建当前线程可用的所有宿主能力工具（未启用/技能未加载的 binding 不出现） */
export function buildHostCapabilityTools(input: {
  cwd: string;
  threadId: string;
  interactive: boolean;
  imagesReadable: boolean;
  skillSnapshot: SkillsSnapshot;
  getSandbox?: () => Promise<SandboxPlan | null> | SandboxPlan | null;
  workspaceTools?: WorkspaceToolMap;
}): AgentTool[] {
  // 清理停机/卸载/改绑后残留的旧工具审批元数据（只保留当前启用插件仍声明的 binding）
  pruneHostCapabilityToolRuntime((meta) =>
    activePlugins().some(
      (p) =>
        p.pluginId === meta.pluginId &&
        p.manifest.manifestKind === "kova" &&
        p.manifest.schemaVersion === 2 &&
        p.manifest.hostBindings?.some(
          (b) =>
            b.bindingId === meta.bindingId &&
            b.hostCapability.id === meta.capabilityId &&
            b.hostCapability.version === meta.capabilityVersion,
        ),
    ),
  );
  if (!input.interactive) return [];
  const ctx: HostCapabilityToolContext = {
    threadId: input.threadId,
    imagesReadable: input.imagesReadable,
    cwd: input.cwd,
    ...(input.getSandbox ? { getSandbox: input.getSandbox } : {}),
  };
  const out: AgentTool[] = [];
  for (const plugin of activePlugins()) {
    if (plugin.manifest.manifestKind !== "kova" || plugin.manifest.schemaVersion !== 2) {
      continue;
    }
    const bindings = plugin.manifest.hostBindings;
    if (!bindings?.length) continue;
    for (const binding of bindings) {
      if (!binding.allowedSurfaces.includes("interactive")) continue;
      const skillPaths = resolveRequiredSkillPaths(
        plugin,
        binding.requiredSkills,
        input.skillSnapshot,
      );
      // 声明缺失或本线程尚未加载：工具不出现（use_skill 后会重建工具表）
      if (!skillPaths || !skillsStillLoaded(skillPaths, input.threadId)) continue;
      const pluginCtx: HostCapabilityToolContext = {
        ...ctx,
        workspaceAccess: pluginWorkspaceAccess(plugin.manifest),
        ...(input.workspaceTools ? { workspaceTools: input.workspaceTools } : {}),
      };
      const adapter = buildAdapter(
        binding.hostCapability.id,
        binding.hostCapability.version,
        pluginCtx,
      );
      if (!adapter) continue;
      if (!adapter.availability().ok) continue;
      const toolName = hostCapabilityToolName(plugin.name, binding.bindingId);
      const runtimeMeta: HostCapabilityToolRuntime = {
        toolName,
        pluginId: plugin.pluginId,
        pluginName: plugin.name,
        bindingId: binding.bindingId,
        capabilityId: binding.hostCapability.id,
        capabilityVersion: binding.hostCapability.version,
        requiresApproval: (args) => adapter.requiresApproval(args),
      };
      registerHostCapabilityToolRuntime(runtimeMeta);
      const description =
        `${pluginDisplayName(plugin)} 通过 Host Binding 请求的宿主能力 ` +
        `${binding.hostCapability.id}@v${binding.hostCapability.version}（binding "${binding.bindingId}"）。` +
        `调用格式 { action, input }；可用 action：${adapter.actions.join(" | ")}。` +
        `要求先加载技能：${binding.requiredSkills.join("、")}。` +
        `每次调用仍会执行宿主设置检查、权限检查与审计；不要用它访问未声明的能力。`;
      out.push({
        name: toolName,
        label: `Host Capability · ${plugin.name}/${binding.logicalToolName}`,
        description,
        parameters: obj({
          action: str({
            description: `Host action name (${adapter.actions.join(" | ")})`,
          }),
          input: opt(
            map(unknown(), {
              description:
                "Arguments object passed to the host action (same parameters as the underlying host tool)",
            }),
          ),
        }),
        execute: async (toolCallId, params, signal) => {
          const action = String((params as { action?: unknown })?.action ?? "").trim();
          const rawInput = (params as { input?: unknown })?.input;
          const inputObj =
            typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)
              ? (rawInput as Record<string, unknown>)
              : {};
          if (!bindingStillActive(plugin, binding.bindingId, binding.hostCapability.id, binding.hostCapability.version)) {
            logAt(
              "event",
              `[host-capability] denied ${toolName} ${action} (plugin/binding disabled)`,
            );
            return errorText(
              `Host binding "${binding.bindingId}" of plugin "${plugin.name}" is no longer enabled.`,
            );
          }
          if (
            !requiredSkillsStillActive(
              plugin,
              binding.requiredSkills,
              skillPaths,
              input.cwd,
              input.threadId,
            )
          ) {
            logAt(
              "event",
              `[host-capability] denied ${toolName} ${action} (required skill not loaded/active)`,
            );
            return errorText(
              `Host capability requires active loaded skill(s): ${binding.requiredSkills.join(", ")}. Load them with use_skill first.`,
            );
          }
          const check = adapter.availability();
          if (!check.ok) {
            logAt("event", `[host-capability] denied ${toolName} ${action} (${check.reason})`);
            return errorText(check.reason);
          }
          logAt(
            "event",
            `[host-capability] ${plugin.pluginId} binding=${binding.bindingId} capability=${binding.hostCapability.id}@${binding.hostCapability.version} action=${action}`,
          );
          return adapter.execute(action, inputObj, toolCallId, signal);
        },
      });
    }
  }
  return out;
}

/** 技能加载后是否需要重建工具表（命中任一启用插件 hostBinding 的 requiredSkills） */
export function hostCapabilityNeedsRebuildForSkill(info: {
  name?: string;
  qualifiedName?: string;
}): boolean {
  for (const plugin of activePlugins()) {
    if (plugin.manifest.manifestKind !== "kova" || plugin.manifest.schemaVersion !== 2) {
      continue;
    }
    const bindings = plugin.manifest.hostBindings;
    if (!bindings?.length) continue;
    for (const binding of bindings) {
      if (
        binding.requiredSkills.some(
          (skill) =>
            skill === info.name ||
            skill === info.qualifiedName ||
            `${plugin.name}:${skill}` === info.qualifiedName,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/** 是否有任何启用插件声明了 hostBindings（用于 reload 判断是否需要重建工具表） */
export function hasActiveHostBindings(): boolean {
  return activePlugins().some(
    (plugin) =>
      plugin.manifest.manifestKind === "kova" &&
      plugin.manifest.schemaVersion === 2 &&
      (plugin.manifest.hostBindings?.length ?? 0) > 0,
  );
}

export function pluginHostBindingCount(manifest: PluginManifest): number {
  return manifest.hostBindings?.length ?? 0;
}

export type { HostCapabilityToolContext };
