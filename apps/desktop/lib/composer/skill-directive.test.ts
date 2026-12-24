import { describe, expect, test } from "bun:test";
import { buildSkillDirective, pluginSkillDisplayName } from "./skill-directive";

describe("技能芯片 directive", () => {
  test("插件技能全名按 plugin:skill 归一，不重复加前缀", () => {
    expect(pluginSkillDisplayName("setup-pack", "setup-skill")).toBe(
      "setup-pack:setup-skill",
    );
    expect(pluginSkillDisplayName("setup-pack", "setup-pack:setup-skill")).toBe(
      "setup-pack:setup-skill",
    );
    expect(pluginSkillDisplayName("", "plain")).toBe("plain");
  });

  test("芯片文本与 / 菜单同格式；空名不产生芯片", () => {
    expect(buildSkillDirective("setup-pack:setup-skill")).toContain(
      ":skill[setup-pack:setup-skill]{name=skill:setup-pack:setup-skill}",
    );
    expect(buildSkillDirective("  ")).toBe("");
  });
});
