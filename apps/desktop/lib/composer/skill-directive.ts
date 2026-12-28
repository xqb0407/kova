"use client";

import { defaultDirectiveFormatter } from "@assistant-ui/core";

/** 技能芯片文本 `:skill[名]{name=skill:id}`（插入/回放与 / 菜单同一格式） */
export function buildSkillDirective(name: string): string {
  const safe = name.replace(/[[\]\r\n]/gu, "").trim();
  if (!safe) return "";
  return defaultDirectiveFormatter.serialize({
    type: "skill",
    label: safe,
    id: `skill:${safe}`,
  });
}

/** 插件技能全名：`<plugin 清单 name>:<技能裸名>`，与 skillsPayload.qualifiedName、
 *  `/` 菜单与 use_skill 同一口径（裸名在 <available_skills> 里定位不到插件技能）。 */
export function pluginSkillDisplayName(pluginName: string, skillName: string): string {
  const plugin = pluginName.trim();
  const skill = skillName.trim();
  if (!plugin) return skill;
  if (!skill) return plugin;
  return skill.startsWith(`${plugin}:`) ? skill : `${plugin}:${skill}`;
}
