import { describe, expect, test } from "bun:test";
import {
  collectGeneratedImageCandidates,
  collectPreviewCandidates,
  extractFileCitationDirectives,
  finalizePreviewCards,
  mergePreviewCandidates,
  PREVIEW_CANDIDATE_LIMIT,
  PREVIEW_KIND_LABEL,
  PREVIEW_VISIBLE_LIMIT,
  parseLocalFileHref,
  projectMarkdownForCitations,
  type PreviewCandidate,
} from "./preview-cards";

const CWD = "/ws";
const withChanged = (...paths: string[]) => new Set(paths);
const collect = (text: string, changed: string[] = []) =>
  collectPreviewCandidates(text, {
    cwd: CWD,
    homeDir: null,
    changedPaths: withChanged(...changed),
  });

describe("引用指令解析", () => {
  test("1/2/3 个冒号与弯引号都能识别，path 必填", () => {
    for (const colons of [":", "::", ":::"]) {
      const [directive] = extractFileCitationDirectives(
        `${colons}file-citation{path="out/report.docx"}`,
      );
      expect(directive?.path).toBe("out/report.docx");
    }
    const [smart] = extractFileCitationDirectives(
      '::file-citation{path=“out/报告.docx” purpose="output"}',
    );
    expect(smart?.path).toBe("out/报告.docx");
    expect(smart?.purpose).toBe("output");
    expect(extractFileCitationDirectives("::file-citation{purpose=output}")).toEqual([]);
  });

  test("代码围栏与行内代码里的示例不算引用", () => {
    const text = [
      "```md",
      '::file-citation{path="a.docx"}',
      "```",
      "示例 `::file-citation{path=\"b.docx\"}` 结束",
    ].join("\n");
    expect(extractFileCitationDirectives(text)).toEqual([]);
  });

  test("正文投影把完整指令换成链接，流式末尾未闭合前缀暂隐", () => {
    expect(
      projectMarkdownForCitations('已生成 ::file-citation{path="out/a.docx"}。', false),
    ).toBe("已生成 [a.docx](out/a.docx)。");

    const streaming = '已生成 ::file-citation{path="out/a.doc';
    const projected = projectMarkdownForCitations(streaming, true);
    expect(projected.includes(":file-citation")).toBe(false);
    expect(projected.startsWith("已生成 ")).toBe(true);

    // 普通文本里的冒号不触发暂隐
    expect(projectMarkdownForCitations("时间 10:code", true)).toBe("时间 10:code");
  });
});

describe("预览卡候选与门禁", () => {
  test("Markdown / HTML 必须匹配本轮归属路径才出候选", () => {
    const link = "[guide](docs/guide.md)";
    expect(collect(link)).toEqual([]);
    expect(collect(link, ["docs/guide.md"]).map((c) => c.kind)).toEqual(["markdown"]);
    expect(collect("[首页](site/index.html)", ["site/index.html"]).map((c) => c.kind)).toEqual([
      "html",
    ]);
    expect(collect("[首页](site/index.html)", [])).toEqual([]);
  });

  test("办公文档 / PDF / 音视频按引用即可（无归属门禁），源码与配置永不出卡", () => {
    expect(collect("[报告](out/report.docx)").map((c) => c.kind)).toEqual(["docx"]);
    // 倒序：正文里靠后的 book.xlsx 排在前面
    expect(collect("见 out/deck.pptx 与 out/book.xlsx").map((c) => c.kind)).toEqual([
      "xlsx",
      "pptx",
    ]);
    expect(collect("[说明](out/manual.pdf)").map((c) => c.kind)).toEqual(["pdf"]);
    for (const text of ["[脚本](tool.py)", "[配置](cfg.yaml)", "[数据](x.json)"]) {
      expect(collect(text)).toEqual([]);
    }
  });

  test("图片：按引用 + 存在性出卡（不要求本轮归属，脚本产出也能显示）", () => {
    expect(collect("[趋势图](out/chart.png)").map((c) => c.kind)).toEqual(["image"]);
    // 裸路径同样识别
    expect(collect("见 out/chart.png 与 out/photo.jpg")).toHaveLength(2);
    // 只收文件查看器支持的图片类型（SVG 走矢量预览；HEIC 查看器不支持）
    expect(collect("[图](out/logo.svg)").map((c) => c.kind)).toEqual(["image"]);
    expect(collect("[图](out/anim.heic)")).toEqual([]);
  });

  test("artifact_kind 与扩展名不兼容时只抑制卡片", () => {
    expect(
      collect('::file-citation{path="out/deck.pptx" artifact_kind="workbook"}'),
    ).toEqual([]);
    expect(
      collect('::file-citation{path="out/deck.pptx" artifact_kind="presentation"}').map(
        (c) => c.kind,
      ),
    ).toEqual(["pptx"]);
  });

  test("localhost 地址出网站卡，假域名与中英文标点边界正确", () => {
    expect(collect("打开 http://localhost:3000/app 看看").map((c) => c.kind)).toEqual([
      "website",
    ]);
    expect(collect("打开 http://localhost.example.com/x 看看")).toEqual([]);
    // 后面紧跟中文标点：地址被截断，不带标点
    const [card] = collect("访问 http://localhost:8080/demo，看看效果");
    expect(card?.url).toBe("http://localhost:8080/demo");
    // 已有网站卡时，冗余的本地 HTML 文件卡被抑制
    expect(
      collect("[页面](site/index.html)\nhttp://localhost:3000", ["site/index.html"]).map(
        (c) => c.kind,
      ),
    ).toEqual(["website"]);
  });

  test("倒序排列（最后交付的在前）、去重、候选上限 15", () => {
    const lines: string[] = [];
    for (let i = 0; i < 20; i += 1) lines.push(`[文档${i}](out/f${i}.pdf)`);
    const candidates = collect(lines.join("\n"));
    expect(candidates).toHaveLength(PREVIEW_CANDIDATE_LIMIT);
    expect(candidates[0]?.absPath?.endsWith("f19.pdf")).toBe(true);
    // 同路径重复只保留最后一次出现
    const dup = collect("[a](out/a.pdf)\n[a 再次](out/a.pdf)");
    expect(dup).toHaveLength(1);
  });

  test("相对路径越出工作区被丢弃，绝对路径保留", () => {
    expect(collect("[逃逸](../../etc/passwd.pdf)")).toEqual([]);
    const abs = collect("[报告](/tmp/report.pdf)");
    expect(abs[0]?.absPath).toBe("/tmp/report.pdf");
    expect(abs[0]?.relPath).toBeNull();
  });

  test("副标题文案与界面一致", () => {
    expect(PREVIEW_KIND_LABEL).toEqual({
      website: "网站",
      html: "网站 · HTML",
      markdown: "文档 · MD",
      docx: "文档 · DOCX",
      xlsx: "表格 · XLSX",
      pptx: "演示文稿 · PPTX",
      pdf: "文档 · PDF",
      video: "视频",
      audio: "音频",
      image: "图片",
    });
  });
});

describe("存在性收口", () => {
  const candidate = (path: string): PreviewCandidate => ({
    kind: "pdf",
    absPath: path,
    relPath: path.slice(CWD.length + 1),
    title: path.split("/").at(-1) ?? path,
    position: 0,
  });

  test("文件不存在被过滤；网站卡不需要磁盘校验", () => {
    const website: PreviewCandidate = {
      kind: "website",
      url: "http://localhost:3000",
      title: "localhost:3000",
      position: 0,
    };
    const cards = finalizePreviewCards(
      [candidate(`${CWD}/a.pdf`), candidate(`${CWD}/b.pdf`), website],
      new Set([`${CWD}/a.pdf`]),
    );
    expect(cards.map((c) => c.kind)).toEqual(["pdf", "website"]);
  });

  test("没有 Host stat（null）时一张都不出；最多 10 张", () => {
    expect(finalizePreviewCards([candidate(`${CWD}/a.pdf`)], null)).toEqual([]);
    const many = Array.from({ length: 15 }, (_, i) => candidate(`${CWD}/${i}.pdf`));
    const exists = new Set(many.map((c) => c.absPath!));
    expect(finalizePreviewCards(many, exists)).toHaveLength(PREVIEW_VISIBLE_LIMIT);
  });
});

describe("正文本地文件链接识别", () => {
  test("已知交付物扩展名才转本地链接，站点相对路由不被劫持", () => {
    expect(parseLocalFileHref("out/report.docx", CWD)).toEqual({
      path: "out/report.docx",
      open: "system",
    });
    expect(parseLocalFileHref("./src/readme.md", CWD)).toEqual({
      path: "src/readme.md",
      open: "panel",
    });
    // 无扩展名的站点路由：保持普通链接
    expect(parseLocalFileHref("/pricing", CWD)).toBeNull();
    expect(parseLocalFileHref("docs/guide", CWD)).toBeNull();
    // 普通源码文件链接也保持原样（工具行/文件树负责打开）
    expect(parseLocalFileHref("src/index.ts", CWD)).toBeNull();
  });

  test("file:// 链接总是按本地文件处理；出工作区的相对/绝对路径交系统打开", () => {
    expect(parseLocalFileHref("file:///ws/docs/a.md", CWD)).toEqual({
      path: "docs/a.md",
      open: "panel",
    });
    expect(parseLocalFileHref("../outside/manual.pdf", CWD)).toEqual({
      path: "/outside/manual.pdf",
      open: "system",
    });
    expect(parseLocalFileHref("https://example.com/a.pdf", CWD)).toBeNull();
  });
});

describe("生图成图进产物卡（generate_image 落盘）", () => {
  const imagePart = (path: string, overrides: Record<string, unknown> = {}) => ({
    type: "data",
    name: "image",
    data: {
      src: "data:image/png;base64,AAA",
      mimeType: "image/png",
      bytes: 3,
      toolCallId: "call-1",
      toolName: "generate_image",
      path,
      ...overrides,
    },
  });

  test("按 data-image 的落盘路径出图片卡，相对路径归一", () => {
    const cards = collectGeneratedImageCandidates(
      [imagePart("/ws/.kova/imagegen/1700000000-flux.png")],
      CWD,
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      kind: "image",
      absPath: "/ws/.kova/imagegen/1700000000-flux.png",
      relPath: ".kova/imagegen/1700000000-flux.png",
      title: "1700000000-flux.png",
    });
  });

  test("只认生成工具：read 读图 / 无落盘路径 / 非图片一律不出卡", () => {
    expect(
      collectGeneratedImageCandidates(
        [
          imagePart("/ws/.kova/imagegen/a.png", { toolName: "read" }),
          imagePart(""),
          imagePart("/ws/.kova/imagegen/b.txt"),
        ],
        CWD,
      ),
    ).toEqual([]);
  });

  test("合并正文引用时按绝对路径去重，生图卡在前", () => {
    const image = collectGeneratedImageCandidates(
      [imagePart("/ws/.kova/imagegen/a.png")],
      CWD,
    );
    const text = collect(".kova/imagegen/a.png 与 out/report.pdf");
    const merged = mergePreviewCandidates(image, text);
    expect(merged.map((c) => c.absPath)).toEqual([
      "/ws/.kova/imagegen/a.png",
      "/ws/out/report.pdf",
    ]);
  });
});
