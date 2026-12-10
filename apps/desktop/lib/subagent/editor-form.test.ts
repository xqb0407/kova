/**
 * 子智能体编辑器纯逻辑测试。
 *
 * 重点是守卫一类真实发生过的事故：formToYaml / formToDraft 静默丢字段。
 * 那类缺陷渲染截图看不出来（被丢的字段本来就不显示），只有断言能挡。
 */
import { describe, expect, test } from "bun:test";
import {
  dirToWorkspaceGlob,
  editorScope,
  EMPTY_FORM,
  entryToForm,
  fileToWorkspaceRel,
  formToDraft,
  formToYaml,
  isKnowledgeFileSupported,
  knowledgeNameFromPath,
  libraryPathForRel,
  uniqueNameOptions,
  type FormDraft,
} from "./editor-form";
import type { SubagentEntry } from "./subagents";

const entry = (over: Partial<SubagentEntry> = {}): SubagentEntry => ({
  name: "cs",
  description: "客服",
  tools: ["read", "grep"],
  prompt: "你是售后",
  scope: "system",
  enabled: true,
  editable: true,
  ...over,
});

const fullForm = (): FormDraft => ({
  name: "cs",
  description: "客服",
  tools: ["read", "WebFetch"],
  maxTurns: "60",
  model: "anthropic/claude-sonnet-4",
  prompt: "你是售后",
  skills: ["refund-policy", "tone-guide"],
  mcpServers: ["crm", "notion"],
  knowledge: [
    { name: "产品手册", path: "./docs/**/*.md" },
    { name: "政策库", path: "./policies/*.md" },
  ],
  memory: "private",
});

describe("entryToForm / formToDraft 往返", () => {
  test("五维度全量往返无损", () => {
    const form = fullForm();
    const draft = formToDraft(form);
    expect(draft.skills).toEqual(["refund-policy", "tone-guide"]);
    expect(draft.mcpServers).toEqual(["crm", "notion"]);
    expect(draft.knowledge).toEqual(form.knowledge);
    expect(draft.memory).toBe("private");
    expect(draft.tools).toEqual(["read", "WebFetch"]);
    expect(draft.maxTurns).toBe(60);
    expect(draft.model).toBe("anthropic/claude-sonnet-4");
  });

  test("entryToForm 把未声明的维度回落成空（控件统一按空值渲染）", () => {
    const form = entryToForm(entry());
    expect(form.skills).toEqual([]);
    expect(form.mcpServers).toEqual([]);
    expect(form.knowledge).toEqual([]);
    expect(form.memory).toBe("none");
    expect(form.maxTurns).toBe("");
    expect(form.model).toBe("");
  });

  test("entryToForm → formToDraft 不凭空造出维度", () => {
    // 未声明的定义编辑后保存，不该冒出一堆空字段（YAML 视图会因此变脏）
    const draft = formToDraft(entryToForm(entry()));
    expect(draft.skills).toBeUndefined();
    expect(draft.mcpServers).toBeUndefined();
    expect(draft.knowledge).toBeUndefined();
    expect(draft.memory).toBeUndefined();
  });

  test("WebFetch 大小写原样保留（后端按规范注册名匹配）", () => {
    const draft = formToDraft({ ...EMPTY_FORM, name: "x", tools: ["read", "WebFetch"] });
    expect(draft.tools).toContain("WebFetch");
  });

  test("backend=uhp 不把隐藏的本地配置带进 UHP 草稿", () => {
    const draft = formToDraft({
      ...fullForm(),
      backend: "uhp",
      uhpServer: "local",
      uhpModel: "test/model",
    });
    expect(draft.backend).toBe("uhp");
    expect(draft.uhp).toEqual({ server: "local", model: "test/model" });
    expect(draft.model).toBeUndefined();
    expect(draft.maxTurns).toBeUndefined();
    expect(draft.skills).toBeUndefined();
    expect(draft.mcpServers).toBeUndefined();
    expect(draft.knowledge).toBeUndefined();
    expect(draft.memory).toBeUndefined();
    expect(draft.tools).toEqual([]);
  });

  test("编辑 UHP 定义时顶层 model 归一到 uhp.model", () => {
    const form = entryToForm(
      entry({ backend: "uhp", uhp: { server: "local" }, model: "bare-model" }),
    );
    expect(form.uhpModel).toBe("bare-model");
    expect(form.model).toBe("");
  });
});

describe("formToYaml 不丢字段", () => {
  test("五个维度全部出现在 YAML 里", () => {
    const yaml = formToYaml(fullForm());
    expect(yaml).toContain("skills: [refund-policy, tone-guide]");
    expect(yaml).toContain("mcp:");
    expect(yaml).toContain("servers: [crm, notion]");
    expect(yaml).toContain("knowledge:");
    expect(yaml).toContain('name: "产品手册"');
    expect(yaml).toContain('path: "./docs/**/*.md"');
    expect(yaml).toContain("memory: private");
  });

  test("多个知识源共用一个 knowledge 键（重复顶层键会让解析器报错）", () => {
    const yaml = formToYaml(fullForm());
    expect(yaml.match(/^knowledge:/gm)).toHaveLength(1);
    expect(yaml).toContain('name: "政策库"');
    expect(yaml).toContain('path: "./policies/*.md"');
  });

  test("backend=uhp 的 YAML 不写本地模型与能力字段", () => {
    const yaml = formToYaml({
      ...fullForm(),
      backend: "uhp",
      uhpServer: "local",
      uhpModel: "test/model",
    });
    expect(yaml).toContain("backend: uhp");
    expect(yaml).toContain("  model: \"test/model\"");
    expect(yaml).not.toMatch(/^model:/m);
    expect(yaml).not.toContain("maxTurns:");
    expect(yaml).not.toContain("skills:");
    expect(yaml).not.toContain("mcp:");
    expect(yaml).not.toContain("knowledge:");
    expect(yaml).not.toContain("memory:");
  });

  test("空维度不写出（不给未声明的维度留空壳）", () => {
    const yaml = formToYaml({ ...EMPTY_FORM, name: "x", prompt: "p" });
    expect(yaml).not.toContain("skills:");
    expect(yaml).not.toContain("mcp:");
    expect(yaml).not.toContain("knowledge:");
    expect(yaml).not.toContain("memory:");
  });

  test("memory: none 不写 memory 行", () => {
    const yaml = formToYaml({ ...fullForm(), memory: "none" });
    expect(yaml).not.toContain("memory:");
  });

  test("prompt 正文缩进正确且以换行结尾", () => {
    const yaml = formToYaml({ ...EMPTY_FORM, name: "x", prompt: "第一行\n第二行" });
    expect(yaml).toContain("prompt: |");
    expect(yaml).toContain("  第一行");
    expect(yaml).toContain("  第二行");
    expect(yaml.endsWith("\n")).toBe(true);
  });

  test("name 含特殊字符时被 JSON 转义（不破 YAML 结构）", () => {
    const yaml = formToYaml({ ...EMPTY_FORM, name: 'a "quoted" name', prompt: "p" });
    expect(yaml).toContain('name: "a \\"quoted\\" name"');
  });

  test("maxTurns 非数字/零/负数都不写出", () => {
    for (const bad of ["", "abc", "0", "-3"]) {
      const yaml = formToYaml({ ...EMPTY_FORM, name: "x", maxTurns: bad, prompt: "p" });
      expect(yaml).not.toContain("maxTurns");
    }
  });
});

describe("editorScope", () => {
  test("create 用指定作用域", () => {
    expect(editorScope({ mode: "create", scope: "system" })).toBe("system");
    expect(editorScope({ mode: "create", scope: "workspace" })).toBe("workspace");
  });

  test("edit 沿定义自身（内置保存为 kv 覆盖），copy 落到系统级", () => {
    expect(editorScope({ mode: "edit", entry: entry({ scope: "workspace" }) })).toBe("workspace");
    expect(editorScope({ mode: "edit", entry: entry({ scope: "builtin" }) })).toBe("builtin");
    expect(editorScope({ mode: "copy", entry: entry({ scope: "plugin" }) })).toBe("system");
  });
});

describe("dirToWorkspaceGlob", () => {
  test("工作区内的子目录 → 相对 glob", () => {
    expect(dirToWorkspaceGlob("/ws/acme/docs", "/ws/acme")).toEqual({
      ok: true,
      glob: "./docs/**/*",
    });
  });

  test("嵌套多层", () => {
    expect(dirToWorkspaceGlob("/ws/acme/a/b/c", "/ws/acme")).toEqual({
      ok: true,
      glob: "./a/b/c/**/*",
    });
  });

  test("目录就是工作区本身", () => {
    expect(dirToWorkspaceGlob("/ws/acme", "/ws/acme")).toEqual({
      ok: true,
      glob: "./**/*",
    });
  });

  test("尾斜杠与反斜杠都归一", () => {
    expect(dirToWorkspaceGlob("/ws/acme/docs/", "/ws/acme/")).toEqual({
      ok: true,
      glob: "./docs/**/*",
    });
    expect(dirToWorkspaceGlob("C:\\ws\\docs", "C:\\ws")).toEqual({
      ok: true,
      glob: "./docs/**/*",
    });
  });

  test("大小写差异仍判定为工作区内（macOS/Windows 文件系统不敏感）", () => {
    expect(dirToWorkspaceGlob("/WS/Acme/Docs", "/ws/acme")).toEqual({
      ok: true,
      glob: "./Docs/**/*",
    });
  });

  test("工作区之外被拒（绝对路径会被拼成 cwd+abs，静默搜不到）", () => {
    expect(dirToWorkspaceGlob("/elsewhere/docs", "/ws/acme")).toEqual({
      ok: false,
      reason: "outside",
    });
  });

  test("前缀相同但不同级不算内部（/ws/acme-other 不在 /ws/acme 里）", () => {
    expect(dirToWorkspaceGlob("/ws/acme-other", "/ws/acme")).toEqual({
      ok: false,
      reason: "outside",
    });
  });

  test("空输入被拒", () => {
    expect(dirToWorkspaceGlob("", "/ws")).toEqual({ ok: false, reason: "invalid" });
    expect(dirToWorkspaceGlob("/ws", "")).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("fileToWorkspaceRel", () => {
  test("工作区内文件 → 单文件相对路径（不带 glob 后缀）", () => {
    expect(fileToWorkspaceRel("/ws/acme/docs/手册.md", "/ws/acme")).toEqual({
      ok: true,
      glob: "./docs/手册.md",
    });
  });

  test("反斜杠归一 + 大小写不敏感判界", () => {
    expect(fileToWorkspaceRel("C:\\ws\\docs\\a.csv", "C:\\ws")).toEqual({
      ok: true,
      glob: "./docs/a.csv",
    });
    expect(fileToWorkspaceRel("/WS/Acme/Docs/B.MD", "/ws/acme")).toEqual({
      ok: true,
      glob: "./Docs/B.MD",
    });
  });

  test("工作区之外被拒", () => {
    expect(fileToWorkspaceRel("/elsewhere/a.txt", "/ws/acme")).toEqual({
      ok: false,
      reason: "outside",
    });
  });

  test("路径恰好等于工作区根（给的是目录不是文件）判 invalid", () => {
    expect(fileToWorkspaceRel("/ws/acme", "/ws/acme")).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("knowledgeNameFromPath", () => {
  test("取末段去扩展名", () => {
    expect(knowledgeNameFromPath("/ws/docs/产品手册.pdf")).toBe("产品手册");
    expect(knowledgeNameFromPath("pricing.csv")).toBe("pricing");
  });

  test("无扩展名保留原名；纯点开头文件不被剥成空串", () => {
    expect(knowledgeNameFromPath("/ws/docs/README")).toBe("README");
    expect(knowledgeNameFromPath("/ws/docs/.gitkeep")).toBe(".gitkeep");
  });
});

describe("资料库知识源路径（library: 前缀）", () => {
  test("库内 rel → library:<rel>（文件/目录同一构造）", () => {
    expect(libraryPathForRel("知识库/手册.md")).toBe("library:知识库/手册.md");
    expect(libraryPathForRel("/项目/acme/手册/")).toBe(
      "library:项目/acme/手册",
    );
  });

  test("资料库路径的空/尾斜杠归一", () => {
    expect(libraryPathForRel("知识库/产品手册")).toBe(
      "library:知识库/产品手册",
    );
    expect(libraryPathForRel("")).toBe("library:");
  });

  test("知识源只收文本：图片 / SVG / PDF 等不可选", () => {
    expect(isKnowledgeFileSupported("手册.md")).toBe(true);
    expect(isKnowledgeFileSupported("价格表.csv")).toBe(true);
    expect(isKnowledgeFileSupported("notes.knote")).toBe(true);
    expect(isKnowledgeFileSupported("logo.svg")).toBe(false);
    expect(isKnowledgeFileSupported("hero.PNG")).toBe(false);
    expect(isKnowledgeFileSupported("年报.pdf")).toBe(false);
    expect(isKnowledgeFileSupported("demo.mp4")).toBe(false);
  });
});

describe("uniqueNameOptions（能力多选框按名去重）", () => {
  test("同名技能跨层出现多次只产出一个选项（否则 React 重复 key）", () => {
    const options = uniqueNameOptions([
      { name: "docx", description: "插件版", enabled: true, shadowed: true },
      { name: "pdf", description: "PDF 工具", enabled: true, shadowed: false },
      { name: "docx", description: "用户版（生效）", enabled: true, shadowed: false },
    ]);
    expect(options.map((o) => o.value)).toEqual(["docx", "pdf"]);
    expect(new Set(options.map((o) => o.value)).size).toBe(options.length);
  });

  test("提示取生效那条（未遮蔽且启用）的描述，但位置保持首次出现处", () => {
    const options = uniqueNameOptions([
      { name: "docx", description: "被遮蔽的", enabled: true, shadowed: true },
      { name: "pdf", description: "PDF", enabled: true, shadowed: false },
      { name: "docx", description: "生效的", enabled: true, shadowed: false },
    ]);
    expect(options[0]).toEqual({ value: "docx", label: "docx", hint: "生效的" });
    expect(options[1]?.value).toBe("pdf");
  });

  test("全都不生效（都被遮蔽/关闭）时取第一条；无描述不带 hint 键", () => {
    const options = uniqueNameOptions([
      { name: "x", description: "first", enabled: false },
      { name: "x", description: "second", shadowed: true },
      { name: "plain" },
    ]);
    expect(options).toEqual([
      { value: "x", label: "x", hint: "first" },
      { value: "plain", label: "plain" },
    ]);
  });

  test("MCP 这类没有 enabled/shadowed 字段的清单同样可用", () => {
    expect(uniqueNameOptions([{ name: "notion" }, { name: "notion" }, { name: "feishu" }])).toEqual([
      { value: "notion", label: "notion" },
      { value: "feishu", label: "feishu" },
    ]);
  });
});
