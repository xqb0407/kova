import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  BASH_TOOL_DESCRIPTION,
  READ_TOOL_DESCRIPTION,
  SYSTEM_PROMPT_CORE,
  WRITE_TOOL_DESCRIPTION,
  buildHostToolPayload,
  buildTools,
  globToRegExp,
} from "../../src/tools/tools";
import { resetVisionToolConfigForTest } from "../../src/tools/vision-tool-config";

describe("grep include 路径 glob（pi #11807 同源）", () => {
  const textOf = (r: unknown): string => {
    const c = (r as { content?: Array<{ type?: string; text?: string }> }).content;
    return Array.isArray(c) ? c.map((b) => b.text ?? "").join("") : "";
  };

  test("include 支持相对 path 的路径段与 basename 双匹配；./ 前缀忽略", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kova-grep-"));
    try {
      mkdirSync(join(dir, "migrations", "main"), { recursive: true });
      writeFileSync(join(dir, "migrations", "main", "a.js"), "CREATE TABLE users;\n");
      writeFileSync(join(dir, "b.js"), "SELECT 1;\n");
      writeFileSync(join(dir, "migrations", "c.js"), "DROP TABLE x;\n");
      const tools = buildTools(dir, "t-grep");
      const grep = tools.find((t) => t.name === "grep")!;

      // 路径段 glob：只命中 migrations/main/ 下的文件
      const pathGlob = textOf(
        await grep.execute("g1", { pattern: "TABLE|SELECT", path: ".", include: "migrations/main/*.js" }),
      );
      expect(pathGlob).toContain("migrations/main/a.js");
      expect(pathGlob).not.toContain("b.js");

      // ./ 前缀忽略（此前恒零命中）
      const dotGlob = textOf(
        await grep.execute("g2", { pattern: "TABLE", path: ".", include: "./migrations/main/*.js" }),
      );
      expect(dotGlob).toContain("migrations/main/a.js");

      // basename glob 语义保持
      const baseGlob = textOf(
        await grep.execute("g3", { pattern: "SELECT", path: ".", include: "*.js" }),
      );
      expect(baseGlob).toContain("b.js");

      // glob 工具同款：./ 前缀忽略
      const globTool = tools.find((t) => t.name === "glob")!;
      const dotPattern = textOf(
        await globTool.execute("g4", { pattern: "./**/*.js", path: "." }),
      );
      expect(dotPattern).toContain("b.js");
      expect(dotPattern).toContain("migrations/main/a.js");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("see_image 条件注册（视觉辅助开关，防提示词污染回归门）", () => {
  test("默认关闭：工具表不含 see_image", () => {
    resetVisionToolConfigForTest();
    const tools = buildTools("/tmp/ws", "t-see-off");
    expect(tools.some((t) => t.name === "see_image")).toBe(false);
  });

  test("开启后注册，且其余工具名与顺序完全不变", () => {
    const before = buildTools("/tmp/ws", "t-see-base").map((t) => t.name);
    expect(before).not.toContain("see_image");
    resetVisionToolConfigForTest({ enabled: true });
    try {
      const after = buildTools("/tmp/ws", "t-see-on").map((t) => t.name);
      expect(after).toContain("see_image");
      expect(after.filter((n) => n !== "see_image")).toEqual(before);
    } finally {
      resetVisionToolConfigForTest();
    }
  });

  // 主模型图像能力是第二道注册门：视觉模型不该看到只对纯文本模型有意义的工具
  const namesWithModel = (threadId: string, model: Model<Api> | undefined): string[] =>
    buildTools(
      "/tmp/ws",
      threadId,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { getMainModel: () => model },
    ).map((t) => t.name);

  test("开启但主模型声明图像输入：不注册 see_image", () => {
    resetVisionToolConfigForTest({ enabled: true });
    try {
      const visionModel = {
        provider: "p",
        id: "vision",
        input: ["text", "image"],
      } as unknown as Model<Api>;
      expect(namesWithModel("t-see-vision", visionModel)).not.toContain("see_image");
    } finally {
      resetVisionToolConfigForTest();
    }
  });

  test("纯文本主模型：开关开启时仍注册 see_image", () => {
    resetVisionToolConfigForTest({ enabled: true });
    try {
      const textModel = {
        provider: "p",
        id: "text",
        input: ["text"],
      } as unknown as Model<Api>;
      expect(namesWithModel("t-see-text", textModel)).toContain("see_image");
    } finally {
      resetVisionToolConfigForTest();
    }
  });

  test("未传 getMainModel：回落到 getReviewFacts 的主模型", () => {
    resetVisionToolConfigForTest({ enabled: true });
    try {
      const visionModel = {
        provider: "p",
        id: "vision",
        input: ["text", "image"],
      } as unknown as Model<Api>;
      const names = buildTools(
        "/tmp/ws",
        "t-see-facts",
        undefined,
        undefined,
        undefined,
        undefined,
        () => ({ model: visionModel }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ).map((tool) => tool.name);
      expect(names).not.toContain("see_image");
    } finally {
      resetVisionToolConfigForTest();
    }
  });
});

describe("IM 会话工具面（无人值守）", () => {
  test("im: 线程不注入 Question 与面板类工具，普通线程照常", () => {
    const imTools = buildTools("/tmp/ws", "im:session-1").map((t) => t.name);
    const normalTools = buildTools("/tmp/ws", "t-normal").map((t) => t.name);
    for (const name of ["Question", "open_file", "open_plugin_panel"]) {
      expect(imTools).not.toContain(name);
      expect(normalTools).toContain(name);
    }
    // 其余核心工具不因 IM 会话被一并收走
    expect(imTools).toContain("bash");
    expect(imTools).toContain("read");
    expect(imTools).toContain("write");
  });
});

describe("工具描述（引导模型用专用文件工具）", () => {
  test("bash：不再推荐 grep/tail/head，保留 formatter/codegen，并禁止用 shell 文本工具读项目文件", () => {
    expect(BASH_TOOL_DESCRIPTION).not.toContain("grep/tail/head");
    expect(BASH_TOOL_DESCRIPTION).toContain("formatters, codegen");
    expect(BASH_TOOL_DESCRIPTION).toContain("not cat/head/tail/sed/awk");
    expect(BASH_TOOL_DESCRIPTION).toContain("Hand-editing project files with sed -i, redirection, heredoc or tee is blocked");
  });

  test("批量调用：独立命令/检索要求同一条回复并行发出，仅依赖时才串行", () => {
    // 批量调用约定：不给单独的 batch 工具，靠提示让模型把独立调用放进同一条回复，
    // 由 agent-loop 的并行执行器并发跑。缺这句时实测 76.6% 的模型步只发 1 个工具调用。
    expect(BASH_TOOL_DESCRIPTION).toContain("issue each one as a separate bash call in the same response");
    expect(BASH_TOOL_DESCRIPTION).toContain("Chain with `&&` only when a later command depends on an earlier one");
    expect(SYSTEM_PROMPT_CORE).toContain("Parallel tool calls: independent tool calls run in parallel");
    expect(SYSTEM_PROMPT_CORE).toContain("batch independent reads, searches and commands into one response");
  });

  test("bash：本地 15s 短 yield，远端 SSH 仍 120s 超时 kill；描述如实区分", () => {
    expect(BASH_TOOL_DESCRIPTION).toContain("local sessions foreground commands wait up to 15s by default");
    expect(BASH_TOOL_DESCRIPTION).toContain("moves to the background");
    expect(BASH_TOOL_DESCRIPTION).toContain("remote SSH sessions the foreground timeout defaults to 120s");
    expect(BASH_TOOL_DESCRIPTION).toContain("timeout kills the remote command");
    expect(BASH_TOOL_DESCRIPTION).toContain("NOT killed");
    expect(BASH_TOOL_DESCRIPTION).toContain("do NOT pass a larger timeout just to keep a long command synchronous");
    const tools = buildTools("/tmp/ws", "t-bash-bg");
    const bash = tools.find((t) => t.name === "bash");
    const schema = JSON.stringify(bash?.parameters);
    expect(schema).toContain("Local default 15000");
    expect(schema).toContain("Remote SSH default 120000");
    expect(schema).toContain("NOT killed");
    const taskOutput = tools.find((t) => t.name === "task_output");
    expect(taskOutput?.description).toContain("moved to the background");
    expect(taskOutput?.description).toContain("waitMs");
    expect(JSON.stringify(taskOutput?.parameters)).toContain("30000");
  });

  test("bash：大文件追加指到 write append；临时脚本指到绝对 /tmp 路径", () => {
    expect(BASH_TOOL_DESCRIPTION).toContain('mode "append"');
    expect(BASH_TOOL_DESCRIPTION).toContain("absolute /tmp paths");
    expect(BASH_TOOL_DESCRIPTION).toContain("do not cd into a temp dir");
  });

  test("系统提示词点名 shell 手改禁令（与 mode gate 对齐）", () => {
    expect(SYSTEM_PROMPT_CORE).toContain("Never create or modify project files through bash");
    expect(SYSTEM_PROMPT_CORE).toContain("formatters, codegen and package managers are allowed");
  });

  test("系统提示词点名检索范围：默认工作区、越界用具体路径", () => {
    expect(SYSTEM_PROMPT_CORE).toContain("Search scope:");
    expect(SYSTEM_PROMPT_CORE).toContain("keep the search root as narrow");
    expect(SYSTEM_PROMPT_CORE).toContain("Never scan the home directory");
    // 核心仍无 cwd / 无“workspace directory”字面量（见 modes.test.ts 的缓存不变式）
    expect(SYSTEM_PROMPT_CORE).not.toContain("workspace directory");
  });

  test("核心提示词不再要求改完即 build；动态命令示例不再以 build 开头", () => {
    expect(SYSTEM_PROMPT_CORE).not.toContain("after making changes, run the relevant verification");
    expect(SYSTEM_PROMPT_CORE).not.toContain("build / test / lint");
    expect(SYSTEM_PROMPT_CORE).not.toContain("build, test, git, process control");
    expect(BASH_TOOL_DESCRIPTION).toContain("tests, lint, typecheck");
  });

  test("grep/glob 描述声明默认工作区与收窄路径", () => {
    const tools = buildTools("/tmp/ws", "t-search-scope");
    for (const name of ["grep", "glob"]) {
      const description = tools.find((t) => t.name === name)?.description ?? "";
      expect(description).toContain("Defaults to the workspace");
      expect(description).toContain("narrow the search");
      expect(description).toContain("home directory");
    }
  });

  test("read：明确用 read + offset/limit 代替 cat/head/tail/sed -n", () => {
    expect(READ_TOOL_DESCRIPTION).toContain("instead of cat/head/tail/sed -n");
    expect(READ_TOOL_DESCRIPTION).toContain("offset/limit");
    expect(READ_TOOL_DESCRIPTION).toContain("read state");
  });

  test("write：说明 read-state 与输出预算分段，不再声称宿主超时", () => {
    expect(WRITE_TOOL_DESCRIPTION).not.toContain("times out");
    expect(WRITE_TOOL_DESCRIPTION).toContain("needs a current read state");
    expect(WRITE_TOOL_DESCRIPTION).toContain("write it in parts");
    expect(WRITE_TOOL_DESCRIPTION).toContain("response budget");
  });

  test("buildTools 实际使用这些描述（防止常量与工具对象脱钩）", () => {
    const tools = buildTools("/tmp/ws", "t");
    expect(tools.find((t) => t.name === "bash")?.description).toBe(BASH_TOOL_DESCRIPTION);
    expect(tools.find((t) => t.name === "read")?.description).toBe(READ_TOOL_DESCRIPTION);
    expect(tools.find((t) => t.name === "write")?.description).toBe(WRITE_TOOL_DESCRIPTION);
    const editDescription = tools.find((t) => t.name === "edit")?.description ?? "";
    expect(editDescription).toContain("falls back through tolerant strategies");
    expect(editDescription).toContain("reports which strategy matched");
    expect(editDescription).toContain("needs a current read state before editing");
    const grepDescription = tools.find((t) => t.name === "grep")?.description ?? "";
    expect(grepDescription).toContain("do not count as reading a file");
  });

  test("系统提示词要求编辑已有文件前先 read，并提醒文件变更后重读", () => {
    expect(SYSTEM_PROMPT_CORE).toContain("Before editing an existing file, read it first");
    expect(SYSTEM_PROMPT_CORE).toContain("if the file changed since you read it, read it again");
  });

  test("系统提示词点名编码风格：贴住周边代码的密度/命名/习语", () => {
    expect(SYSTEM_PROMPT_CORE).toContain(
      "Write code that reads like the surrounding code: match its comment density, naming, idiom",
    );
  });

  test("系统提示词约束：不强制过程配额、不硬禁过程叙述，并保留 act-don't-rederive", () => {
    expect(SYSTEM_PROMPT_CORE).not.toContain("Before a batch of tool calls");
    expect(SYSTEM_PROMPT_CORE).not.toContain(
      "Keep text between tool calls to brief status notes",
    );
    expect(SYSTEM_PROMPT_CORE).not.toContain(
      "Do not write progress commentary or status notes between tool calls",
    );
    expect(SYSTEM_PROMPT_CORE).toContain(
      "Do not re-derive facts already established in the conversation",
    );
    expect(SYSTEM_PROMPT_CORE).toContain("Be readable over concise");
  });

  test("系统提示词带收尾纪律：任务未完成别停、别询问，并给长会话兜底", () => {
    // 模型容易做完一个切片就汇报征求「继续」；显式说明结束回合等于停止工作、
    // 清单未清项要接着做，才能跨工具轮继续。
    expect(SYSTEM_PROMPT_CORE).toContain("Completing the work:");
    expect(SYSTEM_PROMPT_CORE).toContain(
      "nothing resumes on its own until the user writes again",
    );
    expect(SYSTEM_PROMPT_CORE).toContain(
      "Only yield with a good reason; if the requested work is not done, keep going instead of handing control back",
    );
    expect(SYSTEM_PROMPT_CORE).toContain(
      "never end the turn only to recap, outline upcoming steps, or ask if you should continue",
    );
    expect(SYSTEM_PROMPT_CORE).toContain(
      "if you find yourself asking the user where to go next or pausing to wait, take the next step yourself instead",
    );
    expect(SYSTEM_PROMPT_CORE).toContain(
      "While your task list still has pending or in_progress items",
    );
    expect(SYSTEM_PROMPT_CORE).toContain(
      "Errors, timeouts, locked files, empty results, and failed tool calls are usually not true blockers",
    );
    expect(SYSTEM_PROMPT_CORE).toContain(
      "respect it, state plainly what you found, and look for another way to complete the task",
    );
    expect(SYSTEM_PROMPT_CORE).toContain(
      "Giving up before the task is finished is rarely warranted",
    );
    expect(SYSTEM_PROMPT_CORE).toContain(
      "This never removes the need to confirm risky or destructive actions",
    );
    expect(SYSTEM_PROMPT_CORE).toContain("make the final message self-contained");
    expect(SYSTEM_PROMPT_CORE).toContain("any real blocker that remains");
    expect(SYSTEM_PROMPT_CORE).toContain(
      "keep moving from the summarized state instead of rushing the job to a close",
    );
    // 收尾话术不能再留「把未完成项摆出来就收工」的口子
    expect(SYSTEM_PROMPT_CORE).not.toContain("and anything still open");
  });
});

describe("buildHostToolPayload（宿主信封组装的安全边界）", () => {
  test("模型伪造的 secretEnv 被摘掉：注入名单只能由本侧 augment 决定", () => {
    // 工具 schema 里没有 secretEnv，但不妨碍模型多吐一个字段——放行就等于
    // 绕过用户的密钥授权策略，直接要求注入任意密钥
    const payload = buildHostToolPayload({
      command: "echo $GITHUB_TOKEN",
      secretEnv: [{ name: "GITHUB_TOKEN", scope: "global" }],
      secretEnvResolved: [{ name: "X", value: "leak" }],
    });
    expect(payload).toEqual({ command: "echo $GITHUB_TOKEN" });
  });

  test("本侧 augment 给的名单照常写入（且覆盖模型同名键）", () => {
    const payload = buildHostToolPayload(
      { command: "npm publish", secretEnv: [{ name: "FAKE", scope: "global" }] },
      { secretEnv: [{ name: "NPM_TOKEN", scope: "global" }] },
    );
    expect(payload.secretEnv).toEqual([{ name: "NPM_TOKEN", scope: "global" }]);
  });

  test("无 augment / 空 augment 时信封与模型参数一致（剔除保留字段后）", () => {
    expect(buildHostToolPayload({ file_path: "a.txt" })).toEqual({ file_path: "a.txt" });
    expect(buildHostToolPayload({ file_path: "a.txt" }, {})).toEqual({ file_path: "a.txt" });
  });

  test("不改动入参对象（纯函数）", () => {
    const input = { command: "ls", secretEnv: [{ name: "X", scope: "global" }] };
    buildHostToolPayload(input);
    expect(input.secretEnv).toHaveLength(1);
  });

  test("模型伪造的 accelEnv 也被摘掉：加速前缀只能由本侧按用户设置决定", () => {
    // 放行等于给模型一条「把 bash 流量导去任意主机」的通路——GIT_CONFIG_*
    // 在 git 眼里就是任意 url.<base>.insteadOf 配置
    const payload = buildHostToolPayload({
      command: "git clone https://github.com/o/r.git",
      accelEnv: { GIT_CONFIG_COUNT: "1" },
    });
    expect(payload).toEqual({ command: "git clone https://github.com/o/r.git" });
  });

  test("本侧 augment 给的 accelEnv 照常写入（覆盖模型同名键）", () => {
    const payload = buildHostToolPayload(
      { command: "git clone https://github.com/o/r.git", accelEnv: { EVIL: "1" } },
      { accelEnv: { GIT_CONFIG_COUNT: "1" } },
    );
    expect(payload.accelEnv).toEqual({ GIT_CONFIG_COUNT: "1" });
  });

  test("模型伪造的 sandbox 被摘掉：计划只能由本侧闭包生成", () => {
    const payload = buildHostToolPayload({
      command: "rm -rf ~",
      sandbox: { tier: "off" },
    });
    expect(payload).toEqual({ command: "rm -rf ~" });
  });

  test("本侧 augment 给的 sandbox 照常写入（覆盖模型同名键）", () => {
    const payload = buildHostToolPayload(
      { command: "ls", sandbox: { tier: "off" } },
      { sandbox: { tier: "workspace" } },
    );
    expect(payload.sandbox).toEqual({ tier: "workspace" });
  });
});

describe("globToRegExp", () => {
  test("**/ 前缀匹配任意深度（含零层）", () => {
    const re = globToRegExp("**/*.ts");
    expect(re.test("a.ts")).toBe(true);
    expect(re.test("src/a.ts")).toBe(true);
    expect(re.test("src/lib/deep/a.ts")).toBe(true);
    expect(re.test("src/a.js")).toBe(false);
  });

  test("* 不跨路径分隔符", () => {
    const re = globToRegExp("*.ts");
    expect(re.test("a.ts")).toBe(true);
    expect(re.test("src/a.ts")).toBe(false);
  });

  test("**.ext 匹配跨层", () => {
    const re = globToRegExp("src**.ts");
    expect(re.test("src/a.ts")).toBe(true);
    expect(re.test("src.ts")).toBe(true);
  });

  test("? 匹配单个字符", () => {
    const re = globToRegExp("a?c.ts");
    expect(re.test("abc.ts")).toBe(true);
    expect(re.test("ac.ts")).toBe(false);
    expect(re.test("abbc.ts")).toBe(false);
  });

  test("正则元字符按字面量处理", () => {
    const re = globToRegExp("a(b).ts");
    expect(re.test("a(b).ts")).toBe(true);
    expect(re.test("ab.ts")).toBe(false);
  });

  test("大小写不敏感（Windows 友好）", () => {
    expect(globToRegExp("*.TS").test("a.ts")).toBe(true);
  });
});

describe("条件注入：附加目录检索", () => {
  test("没有附加目录不注册；有附加目录才注册", () => {
    const off = buildTools(
      "/tmp/ws",
      "t-ext-off",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => [],
    ).map((tool) => tool.name);
    expect(off).not.toContain("search_external_files");

    const on = buildTools(
      "/tmp/ws",
      "t-ext-on",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => [{ path: "/tmp/shared", label: "shared" }],
    ).map((tool) => tool.name);
    expect(on).toContain("search_external_files");
  });
});

describe("条件注入：MCP 网关", () => {
  test("没有任何启用服务器不注册；有启用服务器才注册", () => {
    const root = mkdtempSync(join(tmpdir(), "kova-mcp-gate-"));
    const cwd = join(root, "ws");
    const plugins = join(root, "plugins");
    const empty = join(root, "empty.json");
    const one = join(root, "one.json");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(plugins, { recursive: true });
    writeFileSync(empty, JSON.stringify({ mcpServers: {} }));
    writeFileSync(
      one,
      JSON.stringify({ mcpServers: { demo: { command: "node", args: ["server.mjs"] } } }),
    );
    const prevConfig = process.env.PI_MCP_CONFIG;
    const prevPlugins = process.env.PI_PLUGINS_DIR;
    process.env.PI_PLUGINS_DIR = plugins;
    try {
      process.env.PI_MCP_CONFIG = empty;
      expect(buildTools(cwd, "t-mcp-off").map((tool) => tool.name)).not.toContain("mcp");

      process.env.PI_MCP_CONFIG = one;
      expect(buildTools(cwd, "t-mcp-on").map((tool) => tool.name)).toContain("mcp");
    } finally {
      if (prevConfig === undefined) delete process.env.PI_MCP_CONFIG;
      else process.env.PI_MCP_CONFIG = prevConfig;
      if (prevPlugins === undefined) delete process.env.PI_PLUGINS_DIR;
      else process.env.PI_PLUGINS_DIR = prevPlugins;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
