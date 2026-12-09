/**
 * 内置技能目录标记：syncBuiltinSkills 写入 managed 技能目录时放置。
 * 浏览器门控只认带此标记的系统技能，避免用户手工创建的同名技能被误当成
 * 内置 control-browser。
 */
export const BUILTIN_SKILL_MARKER = ".kova-builtin";
