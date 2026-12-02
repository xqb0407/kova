import { describe, expect, it } from "bun:test";
import {
  displayNameFor,
  kbParentDir,
  legacyDefaultRename,
  parseManifest,
  pickNoteTarget,
  sanitizeKbName,
  uniqueFolderName,
  type KnowledgeBase,
} from "./knowledge-bases";

const kb = (over: Partial<KnowledgeBase> & { folder: string }): KnowledgeBase => ({
  id: over.id ?? "kb-1",
  name: over.name ?? "工程手册",
  folder: over.folder,
  scope: over.scope ?? "user",
  workspaceDir: over.workspaceDir,
  workspaceIds: over.workspaceIds ?? [],
  default: over.default,
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("parseManifest", () => {
  it("缺失/损坏回退空清单", () => {
    expect(parseManifest(null).kbs).toEqual([]);
    expect(parseManifest("").kbs).toEqual([]);
    expect(parseManifest("{oops").kbs).toEqual([]);
    expect(parseManifest('{"kbs": "nope"}').kbs).toEqual([]);
  });

  it("缺字段条目归一化：workspaceIds 兜底为空数组", () => {
    const raw = JSON.stringify({
      version: 1,
      kbs: [{ id: "a", name: "A", folder: "知识库/A", scope: "user" }],
    });
    const kb = parseManifest(raw).kbs[0]!;
    expect(kb.workspaceIds).toEqual([]);
    expect(kb.default).toBeUndefined();
    expect(typeof kb.createdAt).toBe("string");
  });

  it("非法条目逐条丢弃，合法条目保留", () => {
    const raw = JSON.stringify({
      version: 1,
      kbs: [
        { id: "a", name: "A", folder: "知识库/A", scope: "user" },
        { id: "b", name: "B", folder: "", scope: "user" },
        { id: "c", name: "C", folder: "项目/x/C", scope: "alien" },
        null,
      ],
    });
    const kbs = parseManifest(raw).kbs;
    expect(kbs).toHaveLength(1);
    expect(kbs[0]?.id).toBe("a");
  });
});

describe("sanitizeKbName / uniqueFolderName", () => {
  it("非法字符替换、空白折叠", () => {
    expect(sanitizeKbName(" a:b*c? ")).toBe("a-b-c-");
    expect(sanitizeKbName("工程  手册")).toBe("工程 手册");
  });

  it("大小写不敏感去重（Windows 文件系统）", () => {
    expect(uniqueFolderName(["docs"], "Docs")).toBe("Docs 2");
    // 输入已带尾号：剥掉续号（docs 2 撞 DOCS 2 → docs 3），不产生嵌套序号
    expect(uniqueFolderName(["DOCS 2"], "docs 2")).toBe("docs 3");
    expect(uniqueFolderName(["Docs"], "manuals")).toBe("manuals");
  });

  it("开头的点被去掉（点目录会被扫描当隐藏项跳过）", () => {
    expect(sanitizeKbName(".hidden")).toBe("hidden");
    expect(sanitizeKbName("...草稿")).toBe("草稿");
    expect(sanitizeKbName(".")).not.toBe(".");
  });

  it("同级重名加序号", () => {
    expect(uniqueFolderName(["工程手册"], "工程手册")).toBe("工程手册 2");
    expect(uniqueFolderName(["工程手册", "工程手册 2"], "工程手册")).toBe(
      "工程手册 3",
    );
    expect(uniqueFolderName([], "工程手册")).toBe("工程手册");
  });
});

describe("displayNameFor", () => {
  it("目录没重名时展示名不变", () => {
    expect(displayNameFor("工程手册", "工程手册", "工程手册")).toBe("工程手册");
  });

  it("目录加序号后展示名加同一序号（避免两个同名卡片）", () => {
    expect(displayNameFor("工程手册", "工程手册", "工程手册 2")).toBe(
      "工程手册 2",
    );
    expect(displayNameFor("A:B", "A-B", "A-B 3")).toBe("A:B 3");
  });
});

describe("kbParentDir", () => {
  it("用户级落知识库根，工作区级落项目目录", () => {
    expect(kbParentDir({ scope: "user" })).toBe("知识库");
    expect(kbParentDir({ scope: "workspace", workspaceDir: "demo" })).toBe(
      "项目/demo",
    );
    // 没有 workspaceDir 的工作区级兜底回用户级（不该发生，但不至于写坏盘）
    expect(kbParentDir({ scope: "workspace" })).toBe("知识库");
  });
});

describe("legacyDefaultRename", () => {
  const projects = [
    { id: "proj-1", primary: "/work/kova-electron", name: "扣瓦" },
  ];
  const userDefault = (name: string) =>
    kb({ scope: "user", default: true, name, folder: `知识库/${name}` });

  it("用户级默认库：收件箱/Inbox（含去重序号）→ 全局资料库", () => {
    expect(legacyDefaultRename(userDefault("收件箱"), [])).toBe("全局资料库");
    expect(legacyDefaultRename(userDefault("Inbox"), [])).toBe("全局资料库");
    expect(legacyDefaultRename(userDefault("收件箱 2"), [])).toBe(
      "全局资料库",
    );
  });

  it("工作区默认库：默认知识库 → 项目展示名；没有归属时用目录名", () => {
    const ws = kb({
      scope: "workspace",
      default: true,
      name: "默认知识库",
      workspaceDir: "kova-electron",
      workspaceIds: ["proj-1"],
      folder: "项目/kova-electron/默认知识库",
    });
    expect(legacyDefaultRename(ws, projects)).toBe("扣瓦");
    // 存量 KB 没记项目 id：按目录名反查项目，仍用展示名
    expect(legacyDefaultRename({ ...ws, workspaceIds: [] }, projects)).toBe(
      "扣瓦",
    );
    // 目录对不上任何项目：回退目录名
    expect(
      legacyDefaultRename({ ...ws, workspaceIds: [], workspaceDir: "other" }, projects),
    ).toBe("other");
    // 项目清单未就绪（refs 为空）：先别改名，等拿到项目展示名再改
    expect(legacyDefaultRename(ws, [])).toBeNull();
    // 清单未就绪时按目录名自动命名的默认库：清单就绪后对齐项目展示名
    expect(
      legacyDefaultRename({ ...ws, name: "kova-electron" }, projects),
    ).toBe("扣瓦");
  });

  it("用户改过名的默认库、非默认的同名库都不动", () => {
    expect(
      legacyDefaultRename(userDefault("我的笔记"), []),
    ).toBeNull();
    expect(
      legacyDefaultRename(
        kb({ scope: "user", name: "收件箱", folder: "知识库/收件箱" }),
        [],
      ),
    ).toBeNull();
  });
});

describe("pickNoteTarget", () => {
  const kbs: KnowledgeBase[] = [
    kb({ folder: "知识库/工程手册", scope: "user" }),
    kb({
      id: "kb-2",
      folder: "项目/demo/默认知识库",
      scope: "workspace",
      workspaceDir: "demo",
      default: true,
    }),
    kb({
      id: "kb-3",
      folder: "项目/demo/API 设计",
      scope: "workspace",
      workspaceDir: "demo",
    }),
  ];

  it("项目里已有手建知识库时优先落手建，不再用默认库", () => {
    expect(pickNoteTarget(kbs, "demo")).toEqual({
      folder: "项目/demo/API 设计",
      kbId: "kb-3",
      missing: null,
    });
  });

  it("只有懒创建的默认库时落默认库", () => {
    expect(pickNoteTarget([kbs[1]!], "demo")).toEqual({
      folder: "项目/demo/默认知识库",
      kbId: "kb-2",
      missing: null,
    });
  });

  it("多个手建知识库取最近创建的一个（清单尾部）", () => {
    const rows = [
      kbs[1]!,
      kb({
        id: "kb-3",
        folder: "项目/demo/API 设计",
        scope: "workspace",
        workspaceDir: "demo",
      }),
      kb({
        id: "kb-5",
        folder: "项目/demo/发布手册",
        scope: "workspace",
        workspaceDir: "demo",
      }),
    ];
    expect(pickNoteTarget(rows, "demo").kbId).toBe("kb-5");
  });

  it("项目 id 命中时目录名对不上也认（项目改名）", () => {
    const renamed = [
      kb({
        id: "kb-6",
        folder: "项目/demo-v2/工程手册",
        scope: "workspace",
        workspaceDir: "demo-v2",
        workspaceIds: ["proj-1"],
      }),
    ];
    expect(pickNoteTarget(renamed, "demo", "proj-1")).toEqual({
      folder: "项目/demo-v2/工程手册",
      kbId: "kb-6",
      missing: null,
    });
  });

  it("不同项目目录同名时按项目 id 认，不串库", () => {
    const rows = [
      kb({
        id: "kb-a",
        folder: "项目/demo/A",
        scope: "workspace",
        workspaceDir: "demo",
        workspaceIds: ["proj-1"],
      }),
      kb({
        id: "kb-b",
        folder: "项目/demo/B",
        scope: "workspace",
        workspaceDir: "demo",
        workspaceIds: ["proj-2"],
      }),
    ];
    expect(pickNoteTarget(rows, "demo", "proj-2").kbId).toBe("kb-b");
  });

  it("id 没命中时回退到未记归属的存量 KB（老数据回填 id）", () => {
    const legacy = kb({
      id: "kb-old",
      folder: "项目/demo/默认知识库",
      scope: "workspace",
      workspaceDir: "demo",
      default: true,
    });
    expect(pickNoteTarget([legacy], "demo", "proj-1").kbId).toBe("kb-old");
  });

  it("同目录 KB 已明确绑别的项目时不抢，宁可新建默认库", () => {
    const other = kb({
      id: "kb-other",
      folder: "项目/demo/工程手册",
      scope: "workspace",
      workspaceDir: "demo",
      workspaceIds: ["proj-2"],
    });
    expect(pickNoteTarget([other], "demo", "proj-1").missing).toBe(
      "workspace-default",
    );
  });

  it("项目里一个工作区 KB 都没有才懒创建默认库", () => {
    expect(pickNoteTarget(kbs, "other").missing).toBe("workspace-default");
  });

  it("无工作区（任务会话）回用户级默认（全局资料库）", () => {
    expect(pickNoteTarget([], null).missing).toBe("user-inbox");
    const withInbox = [
      ...kbs,
      kb({ id: "kb-4", folder: "知识库/收件箱", scope: "user", default: true }),
    ];
    expect(pickNoteTarget(withInbox, null)).toEqual({
      folder: "知识库/收件箱",
      kbId: "kb-4",
      missing: null,
    });
  });

  it("非默认的用户级 KB 不作为任务会话落点", () => {
    expect(pickNoteTarget([kbs[0]!], null).missing).toBe("user-inbox");
  });
});
