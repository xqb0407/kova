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
