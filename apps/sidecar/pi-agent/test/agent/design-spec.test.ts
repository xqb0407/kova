import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DESIGN_SPEC_FILES,
  designSpecPromptBlock,
  findDesignSpecPath,
} from "../../src/agent/design-spec";
import {
  SYSTEM_PROMPT_BLOCK_KEYS,
  composeModeSystemPromptParts,
} from "../../src/agent/modes";
import { composeSubagentSystemPrompt } from "../../src/subagent/run";
import type { SubagentDefinition } from "../../src/subagent/subagent-definitions";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-design-spec-"));
const ws = path.join(tmp, "ws");
const designPath = path.join(ws, "DESIGN.md");
const lowerPath = path.join(ws, "design.md");
const absentGlobal = path.join(tmp, "absent-AGENTS.md");
const absentGlobalClaude = path.join(tmp, "absent-CLAUDE.md");
const prevGlobal = process.env.PI_GLOBAL_AGENTS_MD;
const prevGlobalClaude = process.env.PI_GLOBAL_CLAUDE_MD;

/** 子代理定义的最小形状（工具集决定 canMutate，进而决定是否注入设计规范） */
const subDef = (over: Partial<SubagentDefinition> = {}): SubagentDefinition => ({
  name: "Builder",
  description: "d",
  tools: ["write"],
  prompt: "body",
  scope: "builtin",
  stateKey: "builtin:builder",
  ...over,
});

/** 探测文件系统是否大小写不敏感（macOS/Windows 默认是；Linux 通常不是） */
const caseInsensitive = (() => {
  const probe = path.join(tmp, "case-probe");
  writeFileSync(probe, "x");
  const insensitive = existsSync(path.join(tmp, "CASE-PROBE"));
  rmSync(probe, { force: true });
  return insensitive;
})();

beforeAll(() => {
  // 断言只关心 designSpec 段；把全局指令文件钉到不存在的路径，避免读到真实用户文件
  process.env.PI_GLOBAL_AGENTS_MD = absentGlobal;
  process.env.PI_GLOBAL_CLAUDE_MD = absentGlobalClaude;
  mkdirSync(ws, { recursive: true });
});

beforeEach(() => {
  rmSync(designPath, { recursive: true, force: true });
  rmSync(lowerPath, { recursive: true, force: true });
  mkdirSync(ws, { recursive: true });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (prevGlobal === undefined) delete process.env.PI_GLOBAL_AGENTS_MD;
  else process.env.PI_GLOBAL_AGENTS_MD = prevGlobal;
  if (prevGlobalClaude === undefined) delete process.env.PI_GLOBAL_CLAUDE_MD;
  else process.env.PI_GLOBAL_CLAUDE_MD = prevGlobalClaude;
});

describe("findDesignSpecPath", () => {
  test("没有文件 → null", () => {
    expect(findDesignSpecPath(ws)).toBeNull();
  });

  test("根级 DESIGN.md → 命中", () => {
    writeFileSync(designPath, "# Acme\n");
    expect(findDesignSpecPath(ws)).toBe(designPath);
  });

  test("小写 design.md → 命中", () => {
    writeFileSync(lowerPath, "# Acme\n");
    const hit = findDesignSpecPath(ws);
    expect(hit).not.toBeNull();
    // 大小写不敏感的文件系统上，DESIGN.md 候选会解析到同一个文件，返回首选名
    expect(hit).toBe(caseInsensitive ? designPath : lowerPath);
  });

  test("两份并存 → 优先 DESIGN.md", () => {
    writeFileSync(designPath, "# Upper\n");
    writeFileSync(lowerPath, "# Lower\n");
    expect(findDesignSpecPath(ws)).toBe(designPath);
    expect(DESIGN_SPEC_FILES[0]).toBe("DESIGN.md");
  });

  test("空文件 → 跳过", () => {
    writeFileSync(designPath, "");
    expect(findDesignSpecPath(ws)).toBeNull();
  });

  test("路径是目录 → 跳过", () => {
    mkdirSync(designPath, { recursive: true });
    expect(findDesignSpecPath(ws)).toBeNull();
  });

  test("符号链接 → 跳过（不把工作区外文件带进上下文）", () => {
    const outside = path.join(tmp, "outside-design.md");
    writeFileSync(outside, "# Outside\n");
    try {
      symlinkSync(outside, designPath);
    } catch {
      return; // Windows 无权限创建符号链接：跳过
    }
    expect(findDesignSpecPath(ws)).toBeNull();
  });

  test("configRoot 为空 → null", () => {
    expect(findDesignSpecPath("")).toBeNull();
    expect(findDesignSpecPath("   ")).toBeNull();
  });
});

describe("designSpecPromptBlock", () => {
  test("没有文件 → 空串（默认提示词不产生字节）", () => {
    expect(designSpecPromptBlock(ws)).toBe("");
  });

  test("有文件 → 指针块含路径、视觉任务触发与用户优先", () => {
    writeFileSync(designPath, "# Acme\n");
    const block = designSpecPromptBlock(ws);
    expect(block).toContain("## Design system");
    expect(block).toContain(designPath);
    expect(block).toContain("Before any visual or frontend work");
    expect(block).toContain("token source");
    expect(block).toContain("short plan");
    expect(block).toContain("The user's explicit style request wins");
  });
});

describe("composeModeSystemPromptParts", () => {
  test("designSpec 段在 instructions 之后、knowledge 之前", () => {
    const keys = [...SYSTEM_PROMPT_BLOCK_KEYS];
    const instructions = keys.indexOf("instructions");
    const designSpec = keys.indexOf("designSpec");
    const knowledge = keys.indexOf("knowledge");
    expect(instructions).toBeGreaterThan(-1);
    expect(designSpec).toBeGreaterThan(instructions);
    expect(knowledge).toBeGreaterThan(designSpec);
  });

  test("有 DESIGN.md 时 blocks.designSpec 出现；没有时为空", () => {
    const before = composeModeSystemPromptParts(
      "agent",
      ws,
      "code",
      null,
      null,
      null,
      [],
      undefined,
      false,
      ws,
    );
    expect(before.blocks.designSpec).toBe("");

    writeFileSync(designPath, "# Acme\n");
    const after = composeModeSystemPromptParts(
      "agent",
      ws,
      "code",
      null,
      null,
      null,
      [],
      undefined,
      false,
      ws,
    );
    expect(after.blocks.designSpec).toContain(designPath);
    expect(after.prompt).toContain("## Design system");
  });

  test("远程会话不读本地 DESIGN.md", () => {
    writeFileSync(designPath, "# Acme\n");
    const parts = composeModeSystemPromptParts(
      "agent",
      ws,
      "code",
      null,
      null,
      null,
      [],
      undefined,
      true,
      ws,
    );
    expect(parts.blocks.designSpec).toBe("");
  });
});

describe("composeSubagentSystemPrompt", () => {
  test("可写子代理 + DESIGN.md → 注入设计规范", () => {
    writeFileSync(designPath, "# Acme\n");
    const prompt = composeSubagentSystemPrompt({ definition: subDef(), cwd: ws });
    expect(prompt).toContain("## Design system");
    expect(prompt).toContain(designPath);
  });

  test("只读子代理 + DESIGN.md → 不注入", () => {
    writeFileSync(designPath, "# Acme\n");
    const prompt = composeSubagentSystemPrompt({
      definition: subDef({ tools: ["read"] }),
      cwd: ws,
    });
    expect(prompt).not.toContain("## Design system");
  });

  test("子代理用 configCwd 找项目根 DESIGN.md", () => {
    writeFileSync(designPath, "# Acme\n");
    const subdir = path.join(ws, "packages", "app");
    mkdirSync(subdir, { recursive: true });
    const prompt = composeSubagentSystemPrompt({
      definition: subDef(),
      cwd: subdir,
      configCwd: ws,
    });
    expect(prompt).toContain("## Design system");
    expect(prompt).toContain(designPath);
  });

  test("远程子代理不注入", () => {
    writeFileSync(designPath, "# Acme\n");
    const prompt = composeSubagentSystemPrompt({
      definition: subDef(),
      cwd: ws,
      remote: true,
    });
    expect(prompt).not.toContain("## Design system");
  });

  test("无 DESIGN.md → 不注入，既有提示词字节不变", () => {
    const prompt = composeSubagentSystemPrompt({ definition: subDef(), cwd: ws });
    expect(prompt).not.toContain("## Design system");
    expect(prompt.endsWith("body")).toBe(true);
  });
});
