/**
 * 子智能体定义命令：清单/保存/删除/开关/设模型（保存类命令改完热重载再回清单）。
 * 定义三层发现与落盘在 subagent/subagent-definitions.ts，重载在 sessions。
 */
import { send } from "../stream";
import { logAt } from "../../log";
import { scopedCwd, scopedProjectId } from "./workspace-cwd";
import { reloadSubagents } from "../../sessions/sessions";
import {
  canonicalToolName,
  clearSubagentDefinitionOverride,
  deleteSubagentDefinition,
  loadSubagentDefinitions,
  parseSubagentDraftYaml,
  saveSubagentDefinition,
  setSubagentAvatarOverride,
  setSubagentDefinitionOverride,
  setSubagentEnabled,
  setSubagentModelOverride,
  type KnowledgeSource,
  type SubagentDraft,
  type SubagentScope,
} from "../../subagent/subagent-definitions";
import { subagentsPayload } from "../payloads";
import type { CommandHandler } from "../command";

/** 协议载荷 → 知识源列表。缺 name/path 的条目就地丢弃（validateDraft 会报错兜底） */
function normalizeKnowledgeDrafts(raw: unknown[]): KnowledgeSource[] {
  const out: KnowledgeSource[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const name = String(e.name ?? "").trim();
    const path = String(e.path ?? "").trim();
    if (name && path) out.push({ name, path });
  }
  return out;
}

export const handlers: Record<string, CommandHandler> = {
  list_subagents: async (reqId, msg) => {
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    send({ id: reqId, type: "subagents", ...(await subagentsPayload(cwd, scopedProjectId(msg.projectId))) });
  },

  save_subagent: async (reqId, msg) => {
    const scope: SubagentScope | null =
      msg.scope === "workspace"
        ? "workspace"
        : msg.scope === "system"
          ? "system"
          : msg.scope === "builtin"
            ? "builtin"
            : null;
    if (!scope) throw new Error('save_subagent: scope must be "system" | "workspace" | "builtin"');
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    if (scope === "workspace" && !cwd) {
      throw new Error("save_subagent: workspace scope requires cwd");
    }
    // 两种载荷：表单结构体（definition）或 YAML 原文（raw，走同一解析校验）
    let draft: SubagentDraft;
    if (typeof msg.raw === "string") {
      const parsed = parseSubagentDraftYaml(msg.raw, scope);
      if (!parsed.ok) throw new Error(parsed.errors.join("; "));
      draft = parsed.draft;
    } else {
      const d = (msg.definition ?? {}) as Record<string, unknown>;
      // 工具名归一走 canonicalToolName（解析器同一条路）：WebFetch 是 CamelCase
      // 注册名，无条件 toLowerCase 会让它永远匹配不上会话工具表
      const declaredTools = Array.isArray(d.tools)
        ? d.tools.map((t) => String(t))
        : [];
      // 声明了但不在 GRANTABLE_TOOLS 的工具（旧版 todo 等）不下发：
      // 子代理只拿被显式授予的能力，父线程的计划不在其中。留一条诊断，
      // 让用户知道声明被丢了（静默丢弃会让人以为「声明了但没生效」）。
      const droppedTools = declaredTools.filter((t) => !canonicalToolName(t));
      if (droppedTools.length) {
        logAt(
          "event",
          `subagents: drop ungranted tools from definition "${String(d.name ?? "")}": ${droppedTools.join(", ")}`,
        );
      }
      draft = {
        name: String(d.name ?? ""),
        description: String(d.description ?? ""),
        tools: declaredTools
          .map((t) => canonicalToolName(t))
          .filter((t): t is string => !!t),
        prompt: String(d.prompt ?? ""),
        ...(typeof d.maxTurns === "number" ? { maxTurns: d.maxTurns } : {}),
        ...(typeof d.model === "string" && d.model.trim() ? { model: d.model.trim() } : {}),
        // 能力授予维度：空数组/缺省一律不落到草稿上（"未声明"要真的未声明，
        // 否则保存一次就给定义糊上一层空壳，YAML 视图也会跟着变脏）
        ...(Array.isArray(d.skills) && d.skills.length
          ? { skills: d.skills.map((s) => String(s).trim()).filter(Boolean) }
          : {}),
        ...(Array.isArray(d.mcpServers) && d.mcpServers.length
          ? { mcpServers: d.mcpServers.map((s) => String(s).trim()).filter(Boolean) }
          : {}),
        ...(Array.isArray(d.knowledge) && d.knowledge.length
          ? { knowledge: normalizeKnowledgeDrafts(d.knowledge) }
          : {}),
        ...(d.memory === "private" || d.memory === "shared" || d.memory === "none"
          ? { memory: d.memory }
          : {}),
      };
    }
    // name = 编辑前的原名（改名时据此清掉旧文件；新建省略）
    const replaceName =
      typeof msg.name === "string" && msg.name.trim() ? msg.name.trim() : undefined;
    // 头像可选随保存一起落 kv（新建时就能选好）；老客户端不带该字段 = 不动头像
    const avatar = typeof msg.avatar === "string" ? msg.avatar : undefined;
    if (scope === "builtin") {
      // 内置没有定义文件：整份草稿写 kv 覆盖（必须带原名，且不允许改名）
      if (!replaceName) {
        throw new Error("save_subagent: builtin scope requires the original name");
      }
      await setSubagentDefinitionOverride(draft, {
        originalName: replaceName,
        ...(avatar !== undefined ? { avatar } : {}),
      });
    } else {
      await saveSubagentDefinition(scope, draft, {
        cwd,
        replaceName,
        ...(avatar !== undefined ? { avatar } : {}),
      });
    }
    await reloadSubagents();
    send({ id: reqId, type: "subagents", ...(await subagentsPayload(cwd, scopedProjectId(msg.projectId))) });
  },

  delete_subagent: async (reqId, msg) => {
    const scope: SubagentScope | null =
      msg.scope === "workspace"
        ? "workspace"
        : msg.scope === "system"
          ? "system"
          : msg.scope === "builtin"
            ? "builtin"
            : null;
    if (!scope) throw new Error('delete_subagent: scope must be "system" | "workspace" | "builtin"');
    const name = String(msg.name ?? "");
    if (!name) throw new Error("delete_subagent: name is required");
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    if (scope === "workspace" && !cwd) {
      throw new Error("delete_subagent: workspace scope requires cwd");
    }
    // 内置的「删除」= 清除 kv 覆盖、恢复出厂定义（没有文件可删）
    if (scope === "builtin") {
      await clearSubagentDefinitionOverride(name);
    } else {
      await deleteSubagentDefinition(scope, name, { cwd });
    }
    await reloadSubagents();
    send({ id: reqId, type: "subagents", ...(await subagentsPayload(cwd, scopedProjectId(msg.projectId))) });
  },

  set_subagent_enabled: async (reqId, msg) => {
    const scope: SubagentScope | null =
      msg.scope === "builtin" ||
      msg.scope === "system" ||
      msg.scope === "workspace" ||
      msg.scope === "plugin"
        ? msg.scope
        : null;
    if (!scope) throw new Error("set_subagent_enabled: invalid scope");
    const name = String(msg.name ?? "");
    if (!name) throw new Error("set_subagent_enabled: name is required");
    const pluginId =
      scope === "plugin" && typeof msg.pluginId === "string" ? msg.pluginId : undefined;
    if (scope === "plugin" && !pluginId) {
      throw new Error("set_subagent_enabled: plugin scope requires pluginId");
    }
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    const enabled = msg.enabled === true;
    await setSubagentEnabled(scope, name, enabled, cwd, pluginId);
    await reloadSubagents();
    send({ id: reqId, type: "subagents", ...(await subagentsPayload(cwd, scopedProjectId(msg.projectId))) });
  },

  // 模型覆盖走 kv 而不是定义文件：内置/插件两层永不落盘，只能这样选模型。
  // 重载是必需的——工具闭包捕获的是 definitions 数组，不重载当次会话仍拿着旧的 model。
  set_subagent_model: async (reqId, msg) => {
    const scope: SubagentScope | null =
      msg.scope === "builtin" ||
      msg.scope === "system" ||
      msg.scope === "workspace" ||
      msg.scope === "plugin"
        ? msg.scope
        : null;
    if (!scope) throw new Error("set_subagent_model: invalid scope");
    const name = String(msg.name ?? "");
    if (!name) throw new Error("set_subagent_model: name is required");
    const pluginId =
      scope === "plugin" && typeof msg.pluginId === "string" ? msg.pluginId : undefined;
    if (scope === "plugin" && !pluginId) {
      throw new Error("set_subagent_model: plugin scope requires pluginId");
    }
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    // 空串 = 清除覆盖，回落定义自带 model，再回落会话模型
    const model = typeof msg.model === "string" ? msg.model : "";
    await setSubagentModelOverride(scope, name, model, cwd, pluginId);
    await reloadSubagents();
    send({ id: reqId, type: "subagents", ...(await subagentsPayload(cwd, scopedProjectId(msg.projectId))) });
  },

  // 头像与模型覆盖同一条 kv 链路（四层都能设，定义文件不动）。头像只是展示层，
  // 不影响 Task 工具组，所以不必 reloadSubagents——直接回新清单即可。
  set_subagent_avatar: async (reqId, msg) => {
    const scope: SubagentScope | null =
      msg.scope === "builtin" ||
      msg.scope === "system" ||
      msg.scope === "workspace" ||
      msg.scope === "plugin"
        ? msg.scope
        : null;
    if (!scope) throw new Error("set_subagent_avatar: invalid scope");
    const name = String(msg.name ?? "");
    if (!name) throw new Error("set_subagent_avatar: name is required");
    const pluginId =
      scope === "plugin" && typeof msg.pluginId === "string" ? msg.pluginId : undefined;
    if (scope === "plugin" && !pluginId) {
      throw new Error("set_subagent_avatar: plugin scope requires pluginId");
    }
    const cwd = scopedCwd(msg.cwd, msg.projectId);
    // 空串 = 清除，回落前端默认图标
    const avatar = typeof msg.avatar === "string" ? msg.avatar : "";
    await setSubagentAvatarOverride(scope, name, avatar, cwd, pluginId);
    send({ id: reqId, type: "subagents", ...(await subagentsPayload(cwd, scopedProjectId(msg.projectId))) });
  },
};
