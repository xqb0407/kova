import { afterAll, describe, expect, test } from "bun:test";
import { piSessionCwdMap } from "./pi-thread-adapter";
import {
  listProjectDirectories,
  pruneFolderRelocations,
  sessionsForFolderRelocation,
} from "./pi-session-move";

const KEYS = ["move-a", "move-b", "move-c", "move-deleted", "move-empty"];

afterAll(() => {
  for (const key of KEYS) piSessionCwdMap.delete(key);
});

describe("listProjectDirectories", () => {
  test("只取存活会话的 cwd：去重、排除当前项目、忽略已删会话与任务会话", () => {
    piSessionCwdMap.set("move-a", "/proj/a");
    // 同一目录的另一种写法（尾斜杠）：规范化后与 a 是同一个项目
    piSessionCwdMap.set("move-b", "/proj/a/");
    piSessionCwdMap.set("move-c", "/proj/c");
    // 镜像里残留但会话已不在当前清单里（幽灵项目）
    piSessionCwdMap.set("move-deleted", "/proj/deleted");
    // 任务会话：没有项目目录
    piSessionCwdMap.set("move-empty", "");

    expect(
      listProjectDirectories(
        ["move-a", "move-b", "move-c", "move-empty", "move-ghost"],
        "/proj/a",
      ),
    ).toEqual(["/proj/c"]);
  });

  test("没有可排除的当前项目时，所有存活项目都返回", () => {
    piSessionCwdMap.set("move-a", "/proj/a");
    piSessionCwdMap.set("move-c", "/proj/c");
    expect(listProjectDirectories(["move-a", "move-c"])).toEqual([
      "/proj/a",
      "/proj/c",
    ]);
  });
});

describe("sessionsForFolderRelocation", () => {
  test("只迁移本项目、且 cwd 命中旧路径的会话；共享目录里别的项目不动", () => {
    const cwdBySession = new Map<string, string | undefined>([
      ["s-a", "/old/main"],
      // 尾斜杠写法也要命中
      ["s-b", "/old/main/"],
      // 同一个旧目录，但属于另一个项目：不迁移
      ["s-other", "/old/main"],
      // 已在别的目录
      ["s-unrelated", "/elsewhere"],
      // 任务会话没有 cwd
      ["s-task", ""],
    ]);
    const projectBySession = new Map<string, string | undefined>([
      ["s-a", "proj-1"],
      ["s-b", "proj-1"],
      ["s-other", "proj-2"],
      ["s-unrelated", "proj-1"],
      ["s-task", "proj-1"],
    ]);
    const moves = sessionsForFolderRelocation(
      "proj-1",
      new Map([["/old/main", "/new/main"]]),
      cwdBySession,
      projectBySession,
    );
    expect([...moves.entries()].sort()).toEqual([
      ["s-a", "/new/main"],
      ["s-b", "/new/main"],
    ]);
  });

  test("附加目录各自映射到自己的新位置；无映射/空项目返回空表", () => {
    const cwdBySession = new Map<string, string | undefined>([
      ["s-a", "/old/main"],
      ["s-b", "/old/lib"],
    ]);
    const projectBySession = new Map<string, string | undefined>([
      ["s-a", "proj-1"],
      ["s-b", "proj-1"],
    ]);
    expect(
      sessionsForFolderRelocation(
        "proj-1",
        new Map([
          ["/old/main", "/new/main"],
          ["/old/lib", "/new/lib"],
        ]),
        cwdBySession,
        projectBySession,
      ),
    ).toEqual(
      new Map([
        ["s-a", "/new/main"],
        ["s-b", "/new/lib"],
      ]),
    );
    expect(
      sessionsForFolderRelocation("proj-1", new Map(), cwdBySession, projectBySession),
    ).toEqual(new Map());
    expect(
      sessionsForFolderRelocation("", new Map([["/old/main", "/new/main"]])),
    ).toEqual(new Map());
  });
});

describe("pruneFolderRelocations", () => {
  test("目标仍在最终 folders 才保留；尾斜杠写法视为同一目录", () => {
    expect(
      pruneFolderRelocations(new Map([["/old/main", "/new/main"]]), [
        "/new/main/",
        "/other",
      ]),
    ).toEqual(new Map([["/old/main", "/new/main"]]));
  });

  test("目标已被再次替换（A→B 后 B→C）时，A→B 丢弃", () => {
    expect(
      pruneFolderRelocations(
        new Map([
          ["/old/main", "/mid"],
          ["/mid", "/new/main"],
        ]),
        ["/new/main"],
      ),
    ).toEqual(new Map([["/mid", "/new/main"]]));
  });

  test("旧路径又被加回项目时不再迁移", () => {
    expect(
      pruneFolderRelocations(new Map([["/old/main", "/new/main"]]), [
        "/old/main",
        "/new/main",
      ]),
    ).toEqual(new Map());
  });
});
