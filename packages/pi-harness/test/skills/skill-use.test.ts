/**
 * 技能调用工具（use_skill）的行为测试：
 * 走真实存储层（tmp 目录 + 本地 SQLite kv），覆盖加载回执、磁盘现值、
 * 未知名/停用/遮蔽/不可模型调用的拒绝路径，以及目录段提示词的改道指引。
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { initLocalStorage, resetStorageForTest } from "../../src/storage/hostdb";
import {
  ensureSkillsLoaded,
  renderSkillDoc,
  resetSkillsForTest,
  setSkillsEnabled,
  skillsPromptBlock,
  workspaceSkillsDir,
} from "../../src/skills/skills";
import {
  MAX_SKILL_BODY_BYTES,
  SKILL_USE_TOOL_NAME,
  buildSkillUseTool,
  type SkillLoadedInfo,
} from "../../src/skills/skill-use-tool";

const tmp = mkdtempSync(join(tmpdir(), "pi-agent-skilluse-"));
const prevSkillsDir = process.env.PI_SKILLS_DIR;
const prevCompatDir = process.env.PI_COMPAT_SKILLS_DIR;
const sysDir = join(tmp, "system-skills");
const ws = join(tmp, "repo");

beforeAll(async () => {
  initLocalStorage(join(tmp, "state.db"));
  // 目录钉到 tmp：绝不碰真实 ~/.kova / ~/.agents
  process.env.PI_SKILLS_DIR = sysDir;
  process.env.PI_COMPAT_SKILLS_DIR = join(tmp, "compat-empty");
  mkdirSync(sysDir, { recursive: true });
  mkdirSync(process.env.PI_COMPAT_SKILLS_DIR, { recursive: true });
  mkdirSync(workspaceSkillsDir(ws), { recursive: true });
});

afterAll(() => {
  resetSkillsForTest();
  resetStorageForTest();
  if (prevSkillsDir === undefined) delete process.env.PI_SKILLS_DIR;
  else process.env.PI_SKILLS_DIR = prevSkillsDir;
  if (prevCompatDir === undefined) delete process.env.PI_COMPAT_SKILLS_DIR;
  else process.env.PI_COMPAT_SKILLS_DIR = prevCompatDir;
});

function writeSkill(dir: string, file: string, doc: Parameters<typeof renderSkillDoc>[0]) {
  writeFileSync(join(dir, file), renderSkillDoc(doc), "utf8");
}

async function call(
  tool: AgentTool,
  params: Record<string, unknown>,
): Promise<{ text: string; details?: unknown }> {
  const r = (await tool.execute("tc-1", params as never)) as {
    content: Array<{ type: string; text?: string }>;
    details?: unknown;
  };
  return {
    text: r.content.map((c) => c.text ?? "").join("\n"),
    details: r.details,
  };
}

describe("use_skill", () => {
  test("按名加载正文，回执带来源层与技能目录锚点", async () => {
    writeSkill(sysDir, "commit-style.md", {
      name: "commit-style",
      description: "写提交信息时使用",
      content: "遵循 Conventional Commits，参考 templates/example.txt。",
    });
    const tool = buildSkillUseTool(ws, "thread-test");
    const res = await call(tool, { name: "commit-style" });
    expect(res.text).toContain('已加载技能 "commit-style"（系统）');
    expect(res.text).toContain(join(sysDir, "commit-style.md"));
    expect(res.text).toContain(`技能目录：${sysDir}`);
    expect(res.text).toContain("遵循 Conventional Commits");
    expect(res.details).toMatchObject({ name: "commit-style", scope: "system" });
  });

  test("正文改动即时生效（磁盘现值，不等目录缓存）", async () => {
    writeSkill(sysDir, "commit-style.md", {
      name: "commit-style",
      description: "写提交信息时使用",
      content: "更新后的指令正文。",
    });
    const tool = buildSkillUseTool(ws, "thread-test");
    const res = await call(tool, { name: "commit-style" });
    expect(res.text).toContain("更新后的指令正文");
  });

  test("正文超字节上限时截断并带标记", async () => {
    writeSkill(sysDir, "huge.md", {
      name: "huge",
      description: "超大技能",
      content: "x".repeat(MAX_SKILL_BODY_BYTES + 128),
    });
    await ensureSkillsLoaded(ws);
    const tool = buildSkillUseTool(ws, "thread-test");
    const res = await call(tool, { name: "huge" });
    expect(res.text).toContain(`[skill content truncated: exceeds ${MAX_SKILL_BODY_BYTES} bytes]`);
    expect(res.details).toMatchObject({ name: "huge", truncated: true });
  });

  test("工作区同名技能遮蔽系统层", async () => {
    writeSkill(workspaceSkillsDir(ws), "commit-style.md", {
      name: "commit-style",
      description: "本仓库提交规范",
      content: "项目层指令。",
    });
    const tool = buildSkillUseTool(ws, "thread-test");
    const res = await call(tool, { name: "commit-style" });
    expect(res.text).toContain("项目层指令");
    expect(res.text).toContain("（项目）");
  });

  test("未知名报错并列出可用技能", async () => {
    const tool = buildSkillUseTool(ws, "thread-test");
    const res = await call(tool, { name: "no-such-skill" });
    expect(res.text).toMatch(/^错误：/);
    expect(res.text).toContain("commit-style");
  });

  test("开关关闭的技能不可加载", async () => {
    writeSkill(sysDir, "quiet-skill.md", {
      name: "quiet-skill",
      description: "临时停用",
      content: "不应被读到",
    });
    await ensureSkillsLoaded(ws);
    await setSkillsEnabled([{ scope: "system", name: "quiet-skill" }], false);
    const tool = buildSkillUseTool(ws, "thread-test");
    const res = await call(tool, { name: "quiet-skill" });
    expect(res.text).toMatch(/^错误：/);
    expect(res.text).toContain("没有名为 \"quiet-skill\" 的技能");
    expect(res.text).not.toContain("不应被读到");
    await setSkillsEnabled([{ scope: "system", name: "quiet-skill" }], true);
  });

  test("disable-model-invocation 技能不可经工具加载", async () => {
    writeSkill(sysDir, "manual-only.md", {
      name: "manual-only",
      description: "仅用户显式调用",
      content: "不应被模型读到",
      disableModelInvocation: true,
    });
    await ensureSkillsLoaded(ws);
    const tool = buildSkillUseTool(ws, "thread-test");
    const res = await call(tool, { name: "manual-only" });
    expect(res.text).toMatch(/^错误：/);
    expect(res.text).toContain("没有名为 \"manual-only\" 的技能");
    expect(res.text).not.toContain("不应被模型读到");
  });

  test("空名报错", async () => {
    const tool = buildSkillUseTool(ws, "thread-test");
    const res = await call(tool, { name: "  " });
    expect(res.text).toMatch(/^错误：/);
  });

  test("加载成功触发 onSkillLoaded；回调抛错不影响正文返回", async () => {
    writeSkill(sysDir, "callback-skill.md", {
      name: "callback-skill",
      description: "验证加载回调",
      content: "回调技能正文。",
    });
    await ensureSkillsLoaded(ws);

    const infos: SkillLoadedInfo[] = [];
    const tool = buildSkillUseTool(ws, "thread-callback", undefined, (info) => {
      infos.push(info);
    });
    const res = await call(tool, { name: "callback-skill" });
    expect(res.text).toContain('已加载技能 "callback-skill"');
    expect(infos).toEqual([{ name: "callback-skill" }]);

    const throwingTool = buildSkillUseTool(ws, "thread-callback-bad", undefined, () => {
      throw new Error("callback boom");
    });
    const throwingRes = await call(throwingTool, { name: "callback-skill" });
    expect(throwingRes.text).toContain('已加载技能 "callback-skill"');
    expect(throwingRes.text).toContain("工具表刷新失败");
    expect((throwingRes.details as { refreshWarning?: boolean }).refreshWarning).toBe(true);
  });
});

describe("skillsPromptBlock 指引改道", () => {
  test("目录段指向 use_skill 而非 read", async () => {
    await ensureSkillsLoaded(ws);
    const block = skillsPromptBlock(ws);
    expect(block).toContain("<available_skills>");
    expect(block).toContain("call the use_skill tool");
    expect(block).not.toContain("Read the full skill file");
  });
});
