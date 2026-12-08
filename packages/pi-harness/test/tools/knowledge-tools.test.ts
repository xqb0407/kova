import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initLocalStorage,
  knowledgeRefsStats,
  resetStorageForTest,
} from "../../src/storage/hostdb";
import {
  resetProjectsForTest,
  seedProjectsForTest,
} from "../../src/agent/projects";
import {
  buildKnowledgeTools,
  frontmatterValue,
  isSafeRel,
  libraryCite,
  projectCite,
  sliceLines,
  splitFrontmatter,
  within,
} from "../../src/tools/knowledge-tools";

async function run(tool: { execute?: unknown }, params: unknown): Promise<string> {
  const result = await (tool.execute as (id: string, p: unknown) => Promise<{
    content: { type: string; text: string }[];
  }>)("call-1", params);
  return result.content.map((part) => part.text).join("\n");
}

describe("cite 格式", () => {
  it("资料库引用带编码 rel 与行号", () => {
    expect(libraryCite("项目/kova/a.md", "标题", 12)).toBe(
      `[资料库：标题](kova://library?rel=${encodeURIComponent("项目/kova/a.md")}&line=12)`,
    );
  });

  it("项目引用带编码 path 与会话 cwd", () => {
    expect(projectCite("docs/a b.md", 3, "/work/demo")).toBe(
      `[项目：docs/a b.md](kova://project?path=${encodeURIComponent("docs/a b.md")}&line=3&cwd=${encodeURIComponent("/work/demo")})`,
    );
  });

  it("标签里的 ] 不会截断链接", () => {
    expect(libraryCite("a.md", "a[b]")).toContain("[资料库：a b]");
  });
});

describe("路径安全", () => {
  it("允许库内相对路径", () => {
    expect(isSafeRel("a.md")).toBe(true);
    expect(isSafeRel("项目/kova/a.md")).toBe(true);
  });

  it("拒绝绝对、盘符、.. 与控制字符", () => {
    expect(isSafeRel("/a.md")).toBe(false);
    expect(isSafeRel("C:\\a.md")).toBe(false);
    // Windows 盘符相对路径（无分隔符）与 UNC 同样不能当库内相对路径
    expect(isSafeRel("C:a.md")).toBe(false);
    expect(isSafeRel("//server/share/a.md")).toBe(false);
    expect(isSafeRel("../a.md")).toBe(false);
    expect(isSafeRel("a/../b.md")).toBe(false);
    expect(isSafeRel("a\u0000b.md")).toBe(false);
  });

  it("within 只认根与子树", () => {
    expect(within("/lib", "/lib/a.md")).toBe(true);
    expect(within("/lib", "/lib2/a.md")).toBe(false);
    expect(within("/lib", "/etc/passwd")).toBe(false);
  });
});

describe("frontmatter 与切片", () => {
  const note = `---\ntitle: "He said \\"hi\\""\ntags: ["api"]\n---\n\n# 正文\n第二行\n`;

  it("剥出 frontmatter 正文", () => {
    const { front, text } = splitFrontmatter(note);
    expect(front).toContain("title:");
    expect(text.startsWith("\n# 正文")).toBe(true);
  });

  it("读取 YAML 双引号标量", () => {
    const { front } = splitFrontmatter(note);
    expect(frontmatterValue(front, "title")).toBe('He said "hi"');
    expect(frontmatterValue(front, "tags")).toBe('["api"]');
  });

  it("没有 frontmatter 时原样返回", () => {
    expect(splitFrontmatter("# 正文")).toEqual({ front: "", text: "# 正文" });
  });

  it("按 1-based 行号切片并夹取越界", () => {
    expect(sliceLines("a\nb\nc", 2, 3)).toBe("b\nc");
    expect(sliceLines("a\nb\nc", 2)).toBe("b");
    expect(sliceLines("a\nb", 9, 10)).toBe("");
  });
});

describe("kb 工具", () => {
  const tools = buildKnowledgeTools({ cwd: "/tmp/project" });
  const search = tools.find((tool) => tool.name === "kb_search")!;
  const read = tools.find((tool) => tool.name === "kb_read")!;

  it("注册 kb_search / kb_read / kb_write", () => {
    expect(tools.map((tool) => tool.name)).toEqual([
      "kb_search",
      "kb_read",
      "kb_write",
    ]);
  });

  it("空查询直接拒绝，不触发任何索引", async () => {
    expect(await run(search, { query: "  " })).toContain("query is required");
  });

  it("kb_read 库内路径越界直接拒绝", async () => {
    expect(await run(read, { source: "library", path: "../etc/passwd" })).toContain(
      "relative path",
    );
    expect(await run(read, { source: "library", path: "/etc/passwd" })).toContain(
      "relative path",
    );
  });

  it("kb_read 项目路径越界直接拒绝", async () => {
    expect(await run(read, { source: "project", path: "../../x" })).toContain(
      "relative path",
    );
  });

  it("未知 source 返回可操作说明", async () => {
    expect(await run(read, { source: "web", path: "a.md" })).toContain(
      "must be 'library', 'project' or 'memory'",
    );
  });
});

describe("kb 工具成功路径（local storage）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "kb-tools-ok-"));
  const library = join(tmp, "library");
  const project = join(tmp, "project");
  const external = join(tmp, "backend");
  const prevLibrary = process.env.PI_LIBRARY_ROOT;
  const prevTask = process.env.PI_TASK_CWD;

  beforeAll(() => {
    mkdirSync(join(library, "项目", "demo"), { recursive: true });
    writeFileSync(
      join(library, "项目", "demo", "部署.md"),
      '---\ntitle: "部署手册"\ntags: ["ops"]\n---\n\n# 部署手册\n\nsqlite 迁移步骤\n',
    );
    // 超过 64KB 的长笔记：验证 startLine 在截断区之后仍能读到
    const longLines = Array.from({ length: 2200 }, (_, i) =>
      i === 1799 ? "LINE-1800 长笔记目标行" : `line ${i} ${"x".repeat(40)}`,
    );
    writeFileSync(join(library, "项目", "demo", "长笔记.md"), longLines.join("\n"));
    // 知识库清单：用户级收件箱 + 工作区默认库 + 手建库 + 改名后的项目库
    writeFileSync(
      join(library, ".knowledge-bases.json"),
      JSON.stringify({
        version: 1,
        kbs: [
          {
            id: "kb-inbox",
            name: "收件箱",
            folder: "知识库/收件箱",
            scope: "user",
            workspaceIds: [],
            default: true,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          {
            id: "kb-ws-default",
            name: "默认知识库",
            folder: "项目/project/默认知识库",
            scope: "workspace",
            workspaceDir: "project",
            workspaceIds: [],
            default: true,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          {
            id: "kb-ws-custom",
            name: "工程手册",
            folder: "项目/project/工程手册",
            scope: "workspace",
            workspaceDir: "project",
            workspaceIds: [],
            createdAt: "2026-01-02T00:00:00.000Z",
          },
          {
            // 显式 path/dir 用例的「已知 KB」锚点：demo 在库页里也是一个库
            id: "kb-ws-demo",
            name: "部署资料",
            folder: "项目/demo",
            scope: "workspace",
            workspaceDir: "demo",
            workspaceIds: [],
            createdAt: "2026-01-02T00:00:00.000Z",
          },
          {
            // Windows 遗留清单可能用反斜杠写 folder：读入时归一成 POSIX
            id: "kb-ws-legacy-win",
            name: "Legacy Win",
            folder: "项目\\legacy-win",
            scope: "workspace",
            workspaceDir: "legacy-win",
            workspaceIds: [],
            createdAt: "2026-01-02T00:00:00.000Z",
          },
          {
            id: "kb-ws-renamed",
            name: "API 设计",
            folder: "项目/renamed/API 设计",
            scope: "workspace",
            workspaceDir: "renamed",
            workspaceIds: ["proj-a"],
            createdAt: "2026-01-03T00:00:00.000Z",
          },
        ],
      }),
    );
    mkdirSync(join(library, "项目", "project", "工程手册"), { recursive: true });
    mkdirSync(join(library, "项目", "renamed", "API 设计"), { recursive: true });
    writeFileSync(
      join(library, "项目", "demo", "原生笔记.knote"),
      JSON.stringify({
        format: "kova-note",
        version: 1,
        id: "note-native-1",
        title: "原生标题",
        tags: ["native"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        blocks: [{ type: "p", children: [{ text: "原生正文" }] }],
        markdown: "# 原生标题\n\n原生正文\n",
      }),
    );
    mkdirSync(join(project, "docs"), { recursive: true });
    writeFileSync(join(project, "docs", "arch.md"), "# Architecture\n\ncore modules\n");
    mkdirSync(join(external, "docs"), { recursive: true });
    writeFileSync(join(external, "docs", "external.md"), "# External\n\nbackend modules\n");
    process.env.PI_LIBRARY_ROOT = library;
    process.env.PI_TASK_CWD = join(tmp, "task-workspace");
    initLocalStorage(join(tmp, "state.db"));
  });

  afterAll(() => {
    resetStorageForTest();
    resetProjectsForTest();
    if (prevLibrary === undefined) delete process.env.PI_LIBRARY_ROOT;
    else process.env.PI_LIBRARY_ROOT = prevLibrary;
    if (prevTask === undefined) delete process.env.PI_TASK_CWD;
    else process.env.PI_TASK_CWD = prevTask;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("kb_read library：读正文、剥 frontmatter、给资料库 cite", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const read = tools.find((tool) => tool.name === "kb_read")!;
    const text = await run(read, {
      source: "library",
      path: "项目/demo/部署.md",
    });
    expect(text).toContain("title: 部署手册");
    expect(text).toContain("cite: [资料库：部署手册]");
    expect(text).toContain("sqlite 迁移步骤");
    expect(text).not.toContain("source_session");
  });

  it("kb_read library：原生笔记读 markdown 缓存与 envelope 标题", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const read = tools.find((tool) => tool.name === "kb_read")!;
    const text = await run(read, {
      source: "library",
      path: "项目/demo/原生笔记.knote",
    });
    expect(text).toContain("title: 原生标题");
    expect(text).toContain("tags: native");
    expect(text).toContain("原生正文");
    expect(text).not.toContain('"format"');
  });

  it("kb_read library：成功读取会记 knowledge_refs", async () => {
    const tools = buildKnowledgeTools({
      cwd: project,
      getSessionId: () => "sess-usage",
    });
    const read = tools.find((tool) => tool.name === "kb_read")!;
    await run(read, { source: "library", path: "项目/demo/部署.md" });
    // 统计是 fire-and-forget（不拖慢 kb_read），这里轮询等它落库
    let stat = { count: 0, lastTs: null as number | null };
    for (let attempt = 0; attempt < 40; attempt += 1) {
      stat = await knowledgeRefsStats({
        source: "library",
        scopeId: library,
        path: "项目/demo/部署.md",
      });
      if (stat.count > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(stat.count).toBe(1);
  });

  it("kb_read project：读正文并给带 cwd 的 cite", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const read = tools.find((tool) => tool.name === "kb_read")!;
    const text = await run(read, {
      source: "project",
      path: "docs/arch.md",
      startLine: 1,
      endLine: 1,
    });
    expect(text).toContain("# Architecture");
    expect(text).toContain("cite: [项目：docs/arch.md]");
    expect(text).toContain(`cwd=${encodeURIComponent(project)}`);
  });

  it("附加根：kb_search project 返回 root，kb_read 按 root 读取", async () => {
    const tools = buildKnowledgeTools({
      cwd: project,
      getExternalDirs: () => [{ path: external, label: "backend" }],
    });
    const search = tools.find((tool) => tool.name === "kb_search")!;
    const found = await run(search, { query: "external", scope: "project" });
    expect(found).toContain(`root=${external}`);
    expect(found).toContain("path=docs/external.md");

    // 非 git 目录：文件名不命中时补扫正文
    const byContent = await run(search, {
      query: "backend modules",
      scope: "project",
    });
    expect(byContent).toContain("path=docs/external.md:3");

    const read = tools.find((tool) => tool.name === "kb_read")!;
    const text = await run(read, {
      source: "project",
      root: external,
      path: "docs/external.md",
    });
    expect(text).toContain("backend modules");
    expect(text).toContain(`root: ${external}`);
    expect(text).toContain(`cwd=${encodeURIComponent(external)}`);

    // 文档地图里看到的是 [backend] 标签，kb_read 也接受标签
    const byLabel = await run(read, {
      source: "project",
      root: "backend",
      path: "docs/external.md",
    });
    expect(byLabel).toContain("backend modules");
  });

  it("kb_read project 拒绝不在项目根白名单里的 root", async () => {
    const tools = buildKnowledgeTools({
      cwd: project,
      getExternalDirs: () => [{ path: external, label: "backend" }],
    });
    const read = tools.find((tool) => tool.name === "kb_read")!;
    const text = await run(read, {
      source: "project",
      root: join(tmp, "elsewhere"),
      path: "docs/external.md",
    });
    expect(text).toContain("root is not part of this project");
  });

  it("kb_read library：超过 64KB 的行号仍能按 startLine 读到", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const read = tools.find((tool) => tool.name === "kb_read")!;
    const text = await run(read, {
      source: "library",
      path: "项目/demo/长笔记.md",
      startLine: 1800,
      endLine: 1800,
    });
    expect(text).toContain("LINE-1800");
    expect(text).not.toContain("line 1799");
  });

  it("kb_search library：命中刚存入的笔记", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const search = tools.find((tool) => tool.name === "kb_search")!;
    const text = await run(search, { query: "迁移", scope: "library" });
    expect(text).toContain("path=项目/demo/部署.md");
    expect(text).toContain("## library");
  });

  it("kb_write create：按标题生成唯一笔记 + frontmatter + cite", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const write = tools.find((tool) => tool.name === "kb_write")!;
    const text = await run(write, {
      mode: "create",
      title: "产品需求 PRD",
      dir: "项目/demo",
      tags: ["prd", "需求"],
      content: "# 需求\n\n第一版\n",
    });
    expect(text).toContain("saved: 项目/demo/产品需求 PRD.md");
    expect(text).toContain("mode: create");
    expect(text).toContain("cite: [资料库：产品需求 PRD]");
    const saved = readFileSync(
      join(library, "项目", "demo", "产品需求 PRD.md"),
      "utf8",
    );
    expect(saved.startsWith("---\n")).toBe(true);
    expect(saved).toContain('title: "产品需求 PRD"');
    expect(saved).toContain('tags: ["prd", "需求"]');
    expect(saved).toContain("第一版");

    // kb_read 能读回标题/标签（frontmatter 单行标量）
    const read = tools.find((tool) => tool.name === "kb_read")!;
    const readText = await run(read, {
      source: "library",
      path: "项目/demo/产品需求 PRD.md",
    });
    expect(readText).toContain('title: 产品需求 PRD');
    expect(readText).toContain('tags: ["prd", "需求"]');

    // 同名再建：自动加序号，不覆盖已有笔记
    const second = await run(write, {
      mode: "create",
      title: "产品需求 PRD",
      dir: "项目/demo",
      content: "第二版\n",
    });
    expect(second).toContain("产品需求 PRD (2).md");
    expect(
      readFileSync(join(library, "项目", "demo", "产品需求 PRD (2).md"), "utf8"),
    ).not.toContain("第一版");
  });

  it("kb_write append / overwrite：追加与整体替换", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const write = tools.find((tool) => tool.name === "kb_write")!;
    const rel = "项目/demo/更新测试.md";
    await run(write, { mode: "create", path: rel, content: "v1\n" });
    const file = join(library, "项目", "demo", "更新测试.md");
    expect(readFileSync(file, "utf8")).toBe("v1\n");

    await run(write, { mode: "append", path: rel, content: "v2\n" });
    expect(readFileSync(file, "utf8")).toBe("v1\n\nv2\n");

    await run(write, { mode: "overwrite", path: rel, content: "v3\n" });
    expect(readFileSync(file, "utf8")).toBe("v3\n");

    // 覆盖不存在的目标：明确报错而不是悄悄新建
    const missing = await run(write, {
      mode: "overwrite",
      path: "项目/demo/不存在.md",
      content: "x",
    });
    expect(missing).toContain("No such library note");
  });

  it("kb_write create 未指定目录：任务会话落用户级全局资料库", async () => {
    // 任务会话没有持久 cwd（run.cwd 只是会话任务目录）：不该建项目库
    const tools = buildKnowledgeTools({
      cwd: project,
      getPersistedCwd: () => "",
    });
    const write = tools.find((tool) => tool.name === "kb_write")!;
    const text = await run(write, {
      mode: "create",
      title: "收件箱笔记",
      content: "inbox\n",
    });
    expect(text).toContain("saved: 知识库/收件箱/收件箱笔记.md");
    expect(text).not.toContain("outside the library's knowledge bases");
    expect(
      existsSync(join(library, "知识库", "收件箱", "收件箱笔记.md")),
    ).toBe(true);
  });

  it("kb_write create：项目会话优先落项目里手建的知识库", async () => {
    const tools = buildKnowledgeTools({
      cwd: project,
      getPersistedCwd: () => project,
    });
    const write = tools.find((tool) => tool.name === "kb_write")!;
    const text = await run(write, {
      mode: "create",
      title: "项目决策记录",
      content: "project kb\n",
    });
    expect(text).toContain("saved: 项目/project/工程手册/项目决策记录.md");
    expect(text).not.toContain("outside the library's knowledge bases");
    expect(
      readFileSync(
        join(library, "项目", "project", "工程手册", "项目决策记录.md"),
        "utf8",
      ),
    ).toContain("project kb");
  });

  it("kb_write create：path/dir 在 KB 外时归位到项目 KB，不写库根", async () => {
    const tools = buildKnowledgeTools({
      cwd: project,
      getPersistedCwd: () => project,
    });
    const write = tools.find((tool) => tool.name === "kb_write")!;

    // AI 猜的库根文件名（最常见的根目录落点）：归位到项目手建 KB
    const rootText = await run(write, {
      mode: "create",
      path: "01-架构总览.md",
      content: "root\n",
    });
    expect(rootText).toContain(
      "saved: 项目/project/工程手册/01-架构总览.md",
    );
    expect(rootText).toContain("outside the library's knowledge bases");
    expect(existsSync(join(library, "01-架构总览.md"))).toBe(false);
    expect(
      existsSync(join(library, "项目", "project", "工程手册", "01-架构总览.md")),
    ).toBe(true);

    // 猜错的目录同样归位，不会在库根建一个平行目录
    const dirText = await run(write, {
      mode: "create",
      dir: "随便/子目录",
      title: "随便笔记",
      content: "x\n",
    });
    expect(dirText).toContain("saved: 项目/project/工程手册/随便笔记.md");
    expect(existsSync(join(library, "随便", "子目录", "随便笔记.md"))).toBe(false);
  });

  it("kb_write create：Windows 反斜杠清单文件夹也按 KB 内路径落盘", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const write = tools.find((tool) => tool.name === "kb_write")!;
    const text = await run(write, {
      mode: "create",
      path: "项目/legacy-win/legacy.md",
      content: "win\n",
    });
    expect(text).toContain("saved: 项目/legacy-win/legacy.md");
    expect(text).not.toContain("outside the library's knowledge bases");
    expect(
      existsSync(join(library, "项目", "legacy-win", "legacy.md")),
    ).toBe(true);
  });

  it("kb_write append：库根的存量笔记仍可按 path 更新", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const write = tools.find((tool) => tool.name === "kb_write")!;
    const legacy = join(library, "根目录旧笔记.md");
    writeFileSync(legacy, "v1\n");
    const text = await run(write, {
      mode: "append",
      path: "根目录旧笔记.md",
      content: "v2\n",
    });
    expect(text).toContain("saved: 根目录旧笔记.md");
    expect(readFileSync(legacy, "utf8")).toBe("v1\n\nv2\n");
  });

  it("kb_write create：项目 id 命中时目录名对不上也认（项目改名）", async () => {
    seedProjectsForTest([
      {
        id: "proj-a",
        displayName: "A 项目",
        nameIsCustom: true,
        appearanceJson: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        archived: false,
        showWhenEmpty: false,
        hiddenFromSidebar: false,
        folders: [{ path: join(tmp, "renamed"), sortOrder: 0, isPrimary: true }],
      },
    ]);
    try {
      const tools = buildKnowledgeTools({
        cwd: project,
        getProjectId: () => "proj-a",
        getPersistedCwd: () => project,
      });
      const write = tools.find((tool) => tool.name === "kb_write")!;
      const text = await run(write, {
        mode: "create",
        title: "改名后的项目笔记",
        content: "renamed\n",
      });
      expect(text).toContain("saved: 项目/renamed/API 设计/改名后的项目笔记.md");
    } finally {
      resetProjectsForTest();
    }
  });

  it("kb_write create：项目一个知识库都没有时懒创建默认库", async () => {
    const fresh = join(tmp, "fresh-project");
    const tools = buildKnowledgeTools({
      cwd: fresh,
      getPersistedCwd: () => fresh,
    });
    const write = tools.find((tool) => tool.name === "kb_write")!;
    const text = await run(write, {
      mode: "create",
      title: "新项目笔记",
      content: "fresh\n",
    });
    expect(text).toContain("saved: 项目/fresh-project/fresh-project/新项目笔记.md");
    expect(text).not.toContain("no knowledge base yet");
    const manifest = JSON.parse(
      readFileSync(join(library, ".knowledge-bases.json"), "utf8"),
    ) as {
      kbs: { folder: string; scope: string; default?: boolean; workspaceDir?: string }[];
    };
    expect(
      manifest.kbs.some(
        (kb) =>
          kb.folder === "项目/fresh-project/fresh-project" &&
          kb.scope === "workspace" &&
          kb.default === true &&
          kb.workspaceDir === "fresh-project",
      ),
    ).toBe(true);
  });

  it("kb_write create：并发未指定目录只懒创建一个默认库", async () => {
    const fresh = join(tmp, "parallel-project");
    const tools = buildKnowledgeTools({
      cwd: fresh,
      getPersistedCwd: () => fresh,
    });
    const write = tools.find((tool) => tool.name === "kb_write")!;
    // 同一轮里并行发起的两个 create：锁保证只读一次「没有 KB」、只建一个库
    await Promise.all([
      run(write, { mode: "create", title: "并发笔记一", content: "one\n" }),
      run(write, { mode: "create", title: "并发笔记二", content: "two\n" }),
    ]);
    const manifest = JSON.parse(
      readFileSync(join(library, ".knowledge-bases.json"), "utf8"),
    ) as { kbs: { folder: string }[] };
    expect(
      manifest.kbs.filter((kb) => kb.folder.startsWith("项目/parallel-project/")),
    ).toHaveLength(1);
    expect(
      existsSync(
        join(library, "项目", "parallel-project", "parallel-project", "并发笔记一.md"),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(library, "项目", "parallel-project", "parallel-project", "并发笔记二.md"),
      ),
    ).toBe(true);
  });

  it("kb_write 拒绝越界路径、.knote 与显式 create 撞名", async () => {
    const tools = buildKnowledgeTools({ cwd: project });
    const write = tools.find((tool) => tool.name === "kb_write")!;
    expect(
      await run(write, { mode: "create", path: "../etc/passwd.md", content: "x" }),
    ).toContain("relative path");
    expect(
      await run(write, { mode: "create", path: "/etc/passwd.md", content: "x" }),
    ).toContain("relative path");
    expect(
      await run(write, {
        mode: "create",
        path: "项目/demo/原生.knote",
        content: "x",
      }),
    ).toContain("only writes Markdown");
    expect(
      await run(write, {
        mode: "create",
        path: "项目/demo/部署.md",
        content: "x",
      }),
    ).toContain("already exists");
    expect(
      existsSync(join(library, "项目", "demo", "原生.knote")),
    ).toBe(false);
  });
});
