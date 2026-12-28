/**
 * 技能调用工具（use_skill）：按名字加载一份生效技能的正文指令。
 *
 * 渐进披露的"加载"半环：系统提示词只注入技能目录（name/description/location），
 * 模型判断任务匹配后经本工具取正文——取代裸 read SKILL.md，一来回执带技能目录
 * 路径（正文里的相对引用有了锚点），二来前端能把它渲染成专属的「调用技能」行。
 *
 * 可见性与目录严格一致：只认 activeSkills（遮蔽裁决 + 开关过滤后的生效集），
 * disableModelInvocation 的技能不出现在目录里、也不可经本工具调用——那是留给
 * 用户显式命令的。正文每次从磁盘现值读取（与 read 语义对齐：目录缓存只管
 * frontmatter 签名，正文改动不需要失效）。
 *
 * 挂 baseTools（只读动作，不进审批集）；plan 模式经 CONTRACT_TOOL_NAMES 保留。
 */
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { map, obj, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  ensureSkillsLoaded,
  normalizeSkillName,
  parseSkillDoc,
  skillsSnapshot,
} from "./skills";
import { noteSkillLoaded } from "../secrets/secrets";
import type { ExternalDir } from "pi-protocol";
import { truncateUtf8 } from "../utils/text";
import { logErr } from "../log";
import { listInstalledPlugins, pluginDataRootFor } from "../plugins/plugins";
import { expandPluginScriptText } from "../plugins/expand";

export const SKILL_USE_TOOL_NAME = "use_skill";

/** use_skill 加载成功后的回调载荷：浏览器工具按技能加载重建工具表用。 */
export type SkillLoadedInfo = {
  name: string;
  qualifiedName?: string;
};

export type SkillLoadedCallback = (info: SkillLoadedInfo) => void | Promise<void>;


/** 技能正文的字节上限：超出截断并告知模型，防止一份超大技能撑爆上下文 */
export const MAX_SKILL_BODY_BYTES = 100_000;

/** 来源层中文标签（回执里标注技能出处，与 skills_list 口径一致） */
const SCOPE_ZH = {
  workspace: "项目",
  "compat-workspace": "生态·项目",
  external: "外部目录",
  system: "系统",
  compat: "生态·用户",
  plugin: "插件",
} as const;

function textResult(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text: `错误：${text}` }],
    details: { error: text },
  };
}

export function buildSkillUseTool(
  cwd: string,
  threadId: string,
  /** 会话外部目录（运行期读 run）：外部技能也出现在目录里，必须能按名加载 */
  getExternalDirs?: () => readonly ExternalDir[],
  /** 正文加载成功后的回调：用于按技能重建工具表（浏览器注册门控）。 */
  onSkillLoaded?: SkillLoadedCallback,
): AgentTool {
  return {
    name: SKILL_USE_TOOL_NAME,
    label: "调用技能",
    description: [
      "按名称加载一份技能（SKILL.md 指令文档）的完整正文并返回。",
      "任务与 <available_skills> 中某条技能的 description 匹配时调用它，参数用目录里的 <name> 原文；不要改用 read 去读 <location>——本工具的回执额外带来源层与技能目录（正文中的相对路径按该目录解析）。",
      "只能加载目录里可见的技能；被开关停用、被同名遮蔽或标注不可模型调用的技能不在目录中，按未找到处理。",
    ].join("\n"),
    parameters: obj({
      name: str({ description: "技能名称（<available_skills> 目录里的 <name> 原文）" }),
    }),
    execute: async (_toolCallId, params) => {
      const name = String((params as { name?: unknown })?.name ?? "").trim();
      if (!name) return errorResult("name 不能为空");
      try {
        // 签名缓存下无变化零 IO；外部（设置页/手工）改动后此处拿到的是磁盘现值
        await ensureSkillsLoaded(
          cwd,
          getExternalDirs?.()?.map((dir) => dir.path),
        );
      } catch {
        // 加载失败退化为读旧缓存快照，错误在下面的查找/读盘路径里体现
      }
      const { entries } = skillsSnapshot(
        cwd,
        getExternalDirs?.()?.map((dir) => dir.path),
      );
      // 与模型目录 / skills_list 同一可见集：关闭、被遮蔽、仅用户显式调用的
      // 技能在模型侧按不存在处理，不暴露“存在但关闭”的探测面。
      const visible = entries.filter(
        (e) => e.enabled && !e.shadowed && !e.disableModelInvocation,
      );
      const norm = normalizeSkillName(name);
      const displayName = (entry: (typeof entries)[number]) =>
        entry.qualifiedName ?? entry.name;

      // 1) 精确的 plugin:skill 全名优先（无论普通技能是否同名）
      let hit = visible.find(
        (e) => e.qualifiedName && normalizeSkillName(e.qualifiedName) === norm,
      );
      if (!hit) {
        const bareMatches = visible.filter((e) => normalizeSkillName(e.name) === norm);
        // 2) 裸名：普通技能优先；插件技能仅在全局唯一时兜底
        const regular = bareMatches.find((e) => e.scope !== "plugin");
        if (regular) {
          hit = regular;
        } else {
          const pluginMatches = bareMatches.filter((e) => e.scope === "plugin");
          if (pluginMatches.length === 1) {
            hit = pluginMatches[0];
          } else if (pluginMatches.length > 1) {
            return errorResult(
              `技能名 "${name}" 在多个插件中重名：${pluginMatches
                .map(displayName)
                .join("、")}；请使用 <plugin>:<skill> 全名`,
            );
          }
        }
      }
      if (!hit) {
        const names = visible.map(displayName).join("、") || "（当前没有可用技能）";
        return errorResult(`没有名为 "${name}" 的技能。当前可用：${names}`);
      }
      let raw: string;
      try {
        raw = readFileSync(hit.path, "utf8");
      } catch (err) {
        return errorResult(
          `读取技能文件失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const parsed = parseSkillDoc(raw, { fallbackName: hit.name });
      if (!parsed.ok) {
        return errorResult(`技能 "${hit.name}" 解析失败：${parsed.errors.join("；")}`);
      }
      const fullContent = parsed.draft.content;
      // 插件技能正文里的 $CODEX_PLUGIN_ROOT / ${CLAUDE_PLUGIN_ROOT} 等路径写法
      // 在交给模型前按所属插件根/数据目录展开（技能正文不是 shell，模型不会自己设 env）
      const expandedContent =
        hit.scope === "plugin" && hit.pluginId
          ? (() => {
              const plugin = listInstalledPlugins().find((p) => p.pluginId === hit.pluginId);
              return plugin
                ? expandPluginScriptText(fullContent, {
                    root: plugin.manifest.root,
                    dataRoot: pluginDataRootFor(hit.pluginId!),
                  })
                : fullContent;
            })()
          : fullContent;
      const content = truncateUtf8(expandedContent, MAX_SKILL_BODY_BYTES);
      const truncated = content.length < expandedContent.length;
      const text = [
        `已加载技能 "${hit.qualifiedName ?? parsed.draft.name}"（${SCOPE_ZH[hit.scope]}）`,
        `技能文件：${hit.path}`,
        `技能目录：${dirname(hit.path)}（正文中的相对路径以此解析）`,
        "",
        truncated
          ? `${content}\n\n[skill content truncated: exceeds ${MAX_SKILL_BODY_BYTES} bytes]`
          : content,
      ].join("\n");
      // 台账登记：本线程加载过哪些技能 = 密钥注入的另一半判定条件
      // （用户把密钥绑定给技能，只有该技能真的进了上下文才注入）；同时记
      // 文件路径，浏览器门控据此区分同名插件/工作区技能与系统内置技能。
      noteSkillLoaded(threadId, parsed.draft.name, hit.path);
      let callbackWarning: string | null = null;
      try {
        await onSkillLoaded?.({
          name: parsed.draft.name,
          ...(hit.qualifiedName ? { qualifiedName: hit.qualifiedName } : {}),
        });
      } catch (err) {
        // 回调失败不能让技能正文丢失：正文已经读到，下一次 use_skill 可重试。
        // 但必须让模型知道依赖工具可能没刷新，否则它会继续调用不存在的工具。
        logErr("skill-use: onSkillLoaded callback failed:", err);
        callbackWarning =
          "工具表刷新失败：技能正文已加载，但依赖该技能的工具（例如 browser_*）可能仍未出现；请重试 use_skill 或检查日志。";
      }
      const finalText = callbackWarning ? `${text}\n\n${callbackWarning}` : text;
      return textResult(finalText, {
        name: parsed.draft.name,
        ...(hit.qualifiedName ? { qualifiedName: hit.qualifiedName } : {}),
        path: hit.path,
        scope: hit.scope,
        ...(truncated ? { truncated: true } : {}),
        ...(callbackWarning ? { refreshWarning: true } : {}),
      });
    },
  };
}
