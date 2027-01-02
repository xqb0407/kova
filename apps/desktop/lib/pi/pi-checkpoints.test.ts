import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  checkpointHasSessionEdits,
  checkpointScopePaths,
  clearRunCheckpoint,
  clearRunCheckpointAtAnchor,
  clearRunCheckpointsForSession,
  isAnchorlessCheckpointEntry,
  pruneRunCheckpoints,
  pushRunCheckpoint,
  resetRunCheckpointsForTest,
  runCheckpointsForTest,
  type RunCheckpoint,
} from "@/lib/pi/pi-checkpoints";

/**
 * pushRunCheckpoint 去重规则（锚点改双键后）：
 * - 带稳定 id（pi-msg:<seq>）：同 id 重结算替换；同轮老条目（仅 index）一并替换
 * - 仅 index（老数据/降级）：沿用旧规则，同 index 替换、null 清 null
 */

const cp = (files: number): RunCheckpoint => ({
  cwd: "/w",
  hash: `hash-${files}-${Math.random().toString(36).slice(2, 8)}`,
  files,
  added: files,
  removed: 0,
});

describe("pushRunCheckpoint 去重", () => {
  test("同 anchorMessageId 重结算替换旧条目", () => {
    pushRunCheckpoint(
      "t-dedup-id",
      { anchorIndex: 2, anchorMessageId: "pi-msg:7" },
      cp(1),
    );
    pushRunCheckpoint(
      "t-dedup-id",
      { anchorIndex: 2, anchorMessageId: "pi-msg:7" },
      cp(5),
    );
    const list = runCheckpointsForTest("t-dedup-id");
    expect(list).toHaveLength(1);
    expect(list[0]?.files).toBe(5);
    expect(list[0]?.anchorMessageId).toBe("pi-msg:7");
  });

  test("新条目带 id 时同轮老条目（仅 index）一并替换，防新老并存两张卡", () => {
    pushRunCheckpoint("t-dedup-mix", { anchorIndex: 3 }, cp(1));
    pushRunCheckpoint(
      "t-dedup-mix",
      { anchorIndex: 3, anchorMessageId: "pi-msg:9" },
      cp(2),
    );
    const list = runCheckpointsForTest("t-dedup-mix");
    expect(list).toHaveLength(1);
    expect(list[0]?.anchorMessageId).toBe("pi-msg:9");
  });

  test("不同轮（不同 id）互不影响", () => {
    pushRunCheckpoint(
      "t-dedup-multi",
      { anchorIndex: 0, anchorMessageId: "pi-msg:3" },
      cp(1),
    );
    pushRunCheckpoint(
      "t-dedup-multi",
      { anchorIndex: 4, anchorMessageId: "pi-msg:11" },
      cp(2),
    );
    expect(runCheckpointsForTest("t-dedup-multi")).toHaveLength(2);
  });

  test("锚点未知（null）清掉旧的未知锚点条目，避免末尾兜底堆叠", () => {
    pushRunCheckpoint("t-dedup-null", { anchorIndex: null }, cp(1));
    pushRunCheckpoint("t-dedup-null", { anchorIndex: null }, cp(2));
    const list = runCheckpointsForTest("t-dedup-null");
    expect(list).toHaveLength(1);
    expect(list[0]?.files).toBe(2);
  });
});

/**
 * 持久层口径（重启后卡片仍在的根因回归）：
 * - 已结算列表必须落 localStorage——sessionStorage 的命名空间每次应用启动
 *   都换新 GUID，重启后读不到（现场：重启后检查点卡整批消失）；
 * - 老版本落在 sessionStorage 的数据首次读取时迁移；
 * - 撤销要同时清掉两处键。
 */

type MemStorage = {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  key(i: number): string | null;
  readonly length: number;
};

function memoryStorage(): MemStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

describe("持久层：跨应用重启存活", () => {
  const local = memoryStorage();
  const session = memoryStorage();
  beforeAll(() => {
    // 只在本 describe 生命周期内提供 window（bun 测试环境没有 DOM）
    (globalThis as { window?: unknown }).window = {
      localStorage: local,
      sessionStorage: session,
    };
  });
  afterAll(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  test("已结算条目落 localStorage，模拟重启（清内存）后仍可读回", () => {
    const thread = "t-restart-cp";
    pushRunCheckpoint(
      thread,
      { anchorIndex: 1, anchorMessageId: "pi-msg:5" },
      cp(3),
    );
    expect(local.getItem(`pi-run-cp:${thread}`)).toBeTruthy();
    // 应用重启 = 渲染进程内存全丢，只剩持久层
    resetRunCheckpointsForTest();
    const list = runCheckpointsForTest(thread);
    expect(list).toHaveLength(1);
    expect(list[0]?.files).toBe(3);
    expect(list[0]?.anchorMessageId).toBe("pi-msg:5");
  });

  test("同一 turnId 出现在多个锚点（旧实例串轮污染）：读取时只保留最早一条", () => {
    const thread = "t-dup-turnid";
    const entry = (anchorIndex: number, anchorMessageId: string) => ({
      cwd: "/w",
      hash: "",
      files: 6,
      added: 528,
      removed: 0,
      turnId: "pi-turn-A",
      anchorIndex,
      anchorMessageId,
    });
    local.setItem(
      `pi-run-cp:${thread}`,
      JSON.stringify([
        entry(22, "pi-msg:126"),
        entry(24, "pi-msg:148"),
        entry(27, "pi-msg:154"),
      ]),
    );
    resetRunCheckpointsForTest();
    const list = runCheckpointsForTest(thread);
    expect(list).toHaveLength(1);
    expect(list[0]?.anchorMessageId).toBe("pi-msg:126");
  });

  test("非 git 目录的空 hash 归属卡：读取即保留（主根与附加根一视同仁）", () => {
    const thread = "t-legacy-nogit";
    // 非 git 工作目录落的卡：文件数等于主根归属路径数也算合法变更卡——
    // 卡片数据来自所有权层字节快照，展示与撤销都不依赖 git。
    const primaryOnly = {
      cwd: "/task",
      hash: "",
      files: 1,
      added: 864,
      removed: 0,
      turnId: "pi-turn-1",
      paths: ["index.html"],
      diffPaths: [],
      unattributedPaths: [],
      version: 2,
      anchorIndex: 3,
    };
    const withExternal = {
      ...primaryOnly,
      turnId: "pi-turn-2",
      files: 2,
      anchorIndex: 7,
    };
    local.setItem(`pi-run-cp:${thread}`, JSON.stringify([primaryOnly, withExternal]));
    resetRunCheckpointsForTest();
    const list = runCheckpointsForTest(thread);
    expect(list).toHaveLength(2);
    expect(list.map((e) => e.turnId)).toEqual(["pi-turn-1", "pi-turn-2"]);

    local.setItem(`pi-run-cp:${thread}`, JSON.stringify([primaryOnly]));
    resetRunCheckpointsForTest();
    expect(runCheckpointsForTest(thread)).toHaveLength(1);
  });

  test("v2 字段落盘/回读：afterHash、空 paths、diffPaths、unattributedPaths", () => {
    const thread = "t-v2-cp";
    pushRunCheckpoint(
      thread,
      { anchorIndex: 3, anchorMessageId: "pi-msg:9" },
      {
        cwd: "/w",
        hash: "base-hash",
        afterHash: "after-hash",
        files: 0,
        added: 0,
        removed: 0,
        paths: [],
        diffPaths: ["bash-only.ts"],
        unattributedPaths: ["bash-only.ts"],
        version: 2,
        degraded: true,
      },
    );
    resetRunCheckpointsForTest();
    const list = runCheckpointsForTest(thread);
    expect(list).toHaveLength(1);
    expect(list[0]?.version).toBe(2);
    expect(list[0]?.afterHash).toBe("after-hash");
    expect(list[0]?.paths).toEqual([]);
    expect(list[0]?.diffPaths).toEqual(["bash-only.ts"]);
    expect(list[0]?.unattributedPaths).toEqual(["bash-only.ts"]);
    expect(list[0]?.degraded).toBe(true);
  });

  test("同 base hash 多轮：带 afterHash 的 clear 只删指定轮", () => {
    const thread = "t-clear-after";
    const base = {
      cwd: "/w",
      hash: "same-base",
      files: 1,
      added: 1,
      removed: 0,
      version: 2 as const,
    };
    pushRunCheckpoint(
      thread,
      { anchorIndex: 0, anchorMessageId: "pi-msg:1" },
      { ...base, afterHash: "after-1" },
    );
    pushRunCheckpoint(
      thread,
      { anchorIndex: 10, anchorMessageId: "pi-msg:10" },
      { ...base, afterHash: "after-2" },
    );
    clearRunCheckpoint(thread, "same-base", "after-1");
    const list = runCheckpointsForTest(thread);
    expect(list).toHaveLength(1);
    expect(list[0]?.afterHash).toBe("after-2");
  });


  test("老 sessionStorage 数据首次读取即迁移到 localStorage", () => {
    const thread = "t-legacy-cp";
    const legacyEntry = {
      cwd: "/w",
      hash: "hash-legacy",
      files: 2,
      added: 4,
      removed: 1,
      anchorIndex: 0,
      anchorMessageId: "pi-msg:2",
    };
    session.setItem(`pi-run-cp:${thread}`, JSON.stringify([legacyEntry]));
    resetRunCheckpointsForTest();
    const list = runCheckpointsForTest(thread);
    expect(list).toHaveLength(1);
    expect(list[0]?.hash).toBe("hash-legacy");
    // 迁移完成：新键有值、老键已清（幂等，不会每次启动都迁）
    expect(local.getItem(`pi-run-cp:${thread}`)).toBeTruthy();
    expect(session.getItem(`pi-run-cp:${thread}`)).toBeNull();
  });

  test("新键是脏数据时回退老 sessionStorage，且只迁移可解析的数据", () => {
    const thread = "t-corrupt-cp";
    local.setItem(`pi-run-cp:${thread}`, "{bad json");
    session.setItem(
      `pi-run-cp:${thread}`,
      JSON.stringify([
        { cwd: "/w", hash: "hash-ok", files: 1, added: 1, removed: 0, anchorIndex: 0 },
      ]),
    );
    resetRunCheckpointsForTest();
    const list = runCheckpointsForTest(thread);
    expect(list).toHaveLength(1);
    expect(list[0]?.hash).toBe("hash-ok");
    // 损坏的新键被合法老数据覆盖，老键清掉
    expect(local.getItem(`pi-run-cp:${thread}`)).toContain("hash-ok");
    expect(session.getItem(`pi-run-cp:${thread}`)).toBeNull();
  });

  test("撤销同时清 localStorage 与遗留 sessionStorage 键", () => {
    const thread = "t-clear-cp";
    pushRunCheckpoint(
      thread,
      { anchorIndex: 2, anchorMessageId: "pi-msg:8" },
      { cwd: "/w", hash: "hash-clear", files: 1, added: 1, removed: 0 },
    );
    // 老版本遗留键（同 thread）不能在被撤销后又被迁移回来
    session.setItem(`pi-run-cp:${thread}`, "[]");
    clearRunCheckpoint(thread, "hash-clear");
    expect(local.getItem(`pi-run-cp:${thread}`)).toBeNull();
    expect(session.getItem(`pi-run-cp:${thread}`)).toBeNull();
    resetRunCheckpointsForTest();
    expect(runCheckpointsForTest(thread)).toHaveLength(0);
  });
});

describe("会话删除清理", () => {
  const local = memoryStorage();
  const session = memoryStorage();
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = {
      localStorage: local,
      sessionStorage: session,
    };
  });
  afterAll(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  test("会话删除清掉该会话在持久层的条目（含遗留 sessionStorage 键）", () => {
    const thread = "t-delete-cp";
    pushRunCheckpoint(
      thread,
      { anchorIndex: 0, anchorMessageId: "pi-msg:1" },
      cp(2),
    );
    session.setItem(`pi-run-cp:${thread}`, "[]");
    clearRunCheckpointsForSession(thread);
    expect(local.getItem(`pi-run-cp:${thread}`)).toBeNull();
    expect(session.getItem(`pi-run-cp:${thread}`)).toBeNull();
    resetRunCheckpointsForTest();
    expect(runCheckpointsForTest(thread)).toHaveLength(0);
  });
});

describe("持久层 GC（归档超期）", () => {
  const local = memoryStorage();
  const session = memoryStorage();
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = {
      localStorage: local,
      sessionStorage: session,
    };
  });
  afterAll(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  const writeCp = (sid: string) =>
    pushRunCheckpoint(
      sid,
      { anchorIndex: 0, anchorMessageId: "pi-msg:1" },
      { cwd: "/w", hash: `h-${sid}`, files: 1, added: 1, removed: 0 },
    );

  test("归档超期清掉；近活动、未归档、时间未知、列表外会话保留", () => {
    writeCp("t-gc-old-archived");
    writeCp("t-gc-recent-archived");
    writeCp("t-gc-active");
    writeCp("t-gc-outside");
    const now = Date.parse("2026-11-17T00:00:00.000Z");
    const old = new Date(now - 40 * 86_400_000).toISOString();
    const recent = new Date(now - 2 * 86_400_000).toISOString();
    pruneRunCheckpoints(
      [
        { sessionId: "t-gc-old-archived", archived: true, modified: old },
        { sessionId: "t-gc-recent-archived", archived: true, modified: recent },
        { sessionId: "t-gc-active", archived: false, modified: old },
      ],
      { now },
    );
    expect(local.getItem("pi-run-cp:t-gc-old-archived")).toBeNull();
    expect(local.getItem("pi-run-cp:t-gc-recent-archived")).toBeTruthy();
    expect(local.getItem("pi-run-cp:t-gc-active")).toBeTruthy();
    // 不在主列表（副屏 side_chat 不在 list_sessions 里）：保守保留，不能误删
    expect(local.getItem("pi-run-cp:t-gc-outside")).toBeTruthy();
  });

  test("归档但 modified 缺失：保守保留（不猜时间）", () => {
    writeCp("t-gc-no-time");
    pruneRunCheckpoints(
      [{ sessionId: "t-gc-no-time", archived: true }],
      { now: Date.now() },
    );
    expect(local.getItem("pi-run-cp:t-gc-no-time")).toBeTruthy();
  });
});

describe("内存缓存 LRU", () => {
  const local = memoryStorage();
  const session = memoryStorage();
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = {
      localStorage: local,
      sessionStorage: session,
    };
  });
  afterAll(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  test("超过上限淘汰最久未访问的键，数据仍在持久层可读回", () => {
    resetRunCheckpointsForTest();
    for (let i = 0; i < 70; i += 1) {
      pushRunCheckpoint(
        `t-lru-${i}`,
        { anchorIndex: 0, anchorMessageId: `pi-msg:${i}` },
        { cwd: "/w", hash: `h-t-lru-${i}`, files: 1, added: 1, removed: 0 },
      );
    }
    // 最早的键已被淘汰出内存缓存，冷读回落到 localStorage 仍完整
    const first = runCheckpointsForTest("t-lru-0");
    expect(first).toHaveLength(1);
    expect(first[0]?.hash).toBe("h-t-lru-0");
    // 最近的键仍在（内容稳定）
    expect(runCheckpointsForTest("t-lru-69")).toHaveLength(1);
  });
});

describe("GC 归档判据（archivedAt 优先）", () => {
  const local = memoryStorage();
  const session = memoryStorage();
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = {
      localStorage: local,
      sessionStorage: session,
    };
  });
  afterAll(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  const writeCp = (sid: string) =>
    pushRunCheckpoint(
      sid,
      { anchorIndex: 0, anchorMessageId: "pi-msg:1" },
      { cwd: "/w", hash: `h-${sid}`, files: 1, added: 1, removed: 0 },
    );

  test("刚归档但长期未用：按归档时刻保留（不再误清）", () => {
    writeCp("t-gc-fresh-archive");
    const now = Date.parse("2026-11-17T00:00:00.000Z");
    pruneRunCheckpoints(
      [
        {
          sessionId: "t-gc-fresh-archive",
          archived: true,
          // 上次使用一年前，但昨天才归档
          modified: new Date(now - 365 * 86_400_000).toISOString(),
          archivedAt: new Date(now - 1 * 86_400_000).toISOString(),
        },
      ],
      { now },
    );
    expect(local.getItem("pi-run-cp:t-gc-fresh-archive")).toBeTruthy();
  });

  test("归档已久但最近有活动：按归档时刻清理", () => {
    writeCp("t-gc-old-archive");
    const now = Date.parse("2026-11-17T00:00:00.000Z");
    pruneRunCheckpoints(
      [
        {
          sessionId: "t-gc-old-archive",
          archived: true,
          modified: new Date(now - 1 * 86_400_000).toISOString(),
          archivedAt: new Date(now - 40 * 86_400_000).toISOString(),
        },
      ],
      { now },
    );
    expect(local.getItem("pi-run-cp:t-gc-old-archive")).toBeNull();
  });

  test("旧数据无 archivedAt：回退 modified 判断（保持既有行为）", () => {
    writeCp("t-gc-legacy-archive");
    const now = Date.parse("2026-11-17T00:00:00.000Z");
    pruneRunCheckpoints(
      [
        {
          sessionId: "t-gc-legacy-archive",
          archived: true,
          modified: new Date(now - 40 * 86_400_000).toISOString(),
        },
      ],
      { now },
    );
    expect(local.getItem("pi-run-cp:t-gc-legacy-archive")).toBeNull();
  });
});

describe("检查点卡归属隔离（checkpointScopePaths / checkpointHasSessionEdits）", () => {
  const entry = (
    over: Partial<import("@/lib/pi/pi-checkpoints").CheckpointEntry>,
  ): import("@/lib/pi/pi-checkpoints").CheckpointEntry => ({
    cwd: "/w",
    hash: "base-hash",
    files: 1,
    added: 1,
    removed: 0,
    version: 2,
    anchorIndex: 0,
    ...over,
  });

  test("存量脏条目：files=0、paths=[] 但 diffPaths 有外部改动文件 → 不出卡、作用域为空", () => {
    // 现场复刻（2026-12-29）：本会话只读探索，外部来源改了 run-code-card.tsx 与 tool-row.aui.tsx
    const dirty = entry({
      files: 0,
      added: 0,
      removed: 0,
      afterHash: "after-hash",
      paths: [],
      diffPaths: [
        "apps/desktop/components/assistant-ui/elements/run-code-card.tsx",
        "apps/desktop/components/assistant-ui/elements/tool-row.aui.tsx",
      ],
      unattributedPaths: [
        "apps/desktop/components/assistant-ui/elements/run-code-card.tsx",
        "apps/desktop/components/assistant-ui/elements/tool-row.aui.tsx",
      ],
      anchorMessageId: "pi-msg:13",
    });
    expect(checkpointScopePaths(dirty)).toEqual([]);
    expect(checkpointHasSessionEdits(dirty)).toBe(false);
  });

  test("存量脏条目：paths 只含 .kova 运行期状态 → 作用域为空、不出卡", () => {
    const dirty = entry({
      files: 1,
      paths: [".kova/plan/runtime.json"],
      diffPaths: [".kova/plan/runtime.json"],
    });
    expect(checkpointScopePaths(dirty)).toEqual([]);
    expect(checkpointHasSessionEdits(dirty)).toBe(false);
  });

  test("存量 12/28 版非 shared 条目：paths 含 bash 文件且 unattributedPaths 标出它们 → 减掉只留证据文件", () => {
    const legacy = entry({
      files: 2,
      paths: ["src/mine.ts", "scripts/gen.ts"],
      diffPaths: ["src/mine.ts", "scripts/gen.ts"],
      unattributedPaths: ["scripts/gen.ts"],
    });
    expect(checkpointScopePaths(legacy)).toEqual(["src/mine.ts"]);
    expect(checkpointHasSessionEdits(legacy)).toBe(true);
    // 全是 bash 文件 → 减完为空 → 不出卡
    expect(
      checkpointHasSessionEdits(
        entry({ paths: ["scripts/gen.ts"], unattributedPaths: ["scripts/gen.ts"] }),
      ),
    ).toBe(false);
  });

  test("本会话有 write/edit 证据（paths 非空）：出卡且作用域严格等于 paths（忽略 diffPaths 里的别人文件）", () => {
    const mine = entry({
      files: 2,
      paths: ["src/mine.ts"],
      diffPaths: ["src/mine.ts", "src/other-session.ts"],
    });
    expect(checkpointScopePaths(mine)).toEqual(["src/mine.ts"]);
    expect(checkpointHasSessionEdits(mine)).toBe(true);
  });

  test("附加根专属卡（paths=[]、hash 为空）与降级/并发 ownership 回滚卡（paths=[]、files>0）：仍可出卡", () => {
    expect(checkpointHasSessionEdits(entry({ hash: "", paths: [], files: 1 }))).toBe(true);
    expect(
      checkpointHasSessionEdits(entry({ paths: [], files: 1, shared: true })),
    ).toBe(true);
    expect(
      checkpointHasSessionEdits(entry({ paths: [], files: 1, degraded: true })),
    ).toBe(true);
    // 非降级、非并发、非附加根卡、paths 空：即使是 files>0 的旧全仓口径条目也不出主根卡
    expect(
      checkpointHasSessionEdits(entry({ paths: [], files: 2, diffPaths: ["x.ts"] })),
    ).toBe(false);
  });
});

describe("clearRunCheckpointAtAnchor（重试同轮零改动清旧卡）", () => {
  const local = memoryStorage();
  const session = memoryStorage();
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = { localStorage: local, sessionStorage: session };
  });
  afterAll(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  test("同 anchorMessageId 精确清除；同 anchorIndex 无 id 老条目也一并清；不动其它轮", () => {
    pushRunCheckpoint("t-anchor-clear", { anchorIndex: 0, anchorMessageId: "pi-msg:1" }, cp(1));
    pushRunCheckpoint("t-anchor-clear", { anchorIndex: 4, anchorMessageId: "pi-msg:9" }, cp(2));
    // 手动塞入一条同 anchorIndex 但无 id 的历史老条目（模拟老版本残留）
    const raw = JSON.parse(local.getItem("pi-run-cp:t-anchor-clear")!) as unknown[];
    raw.push({ ...cp(5), anchorIndex: 4 });
    local.setItem("pi-run-cp:t-anchor-clear", JSON.stringify(raw));
    resetRunCheckpointsForTest();

    clearRunCheckpointAtAnchor("t-anchor-clear", { anchorIndex: 4, anchorMessageId: "pi-msg:9" });
    resetRunCheckpointsForTest();

    const list = runCheckpointsForTest("t-anchor-clear");
    expect(list).toHaveLength(1);
    expect(list[0]?.anchorMessageId).toBe("pi-msg:1");
  });

  test("无 anchorMessageId 时仅按 anchorIndex 匹配，不误清 null 锚点", () => {
    clearRunCheckpointsForSession("t-anchor-null");
    pushRunCheckpoint("t-anchor-null", { anchorIndex: null }, cp(1));
    pushRunCheckpoint("t-anchor-null", { anchorIndex: 2 }, cp(2));
    clearRunCheckpointAtAnchor("t-anchor-null", { anchorIndex: 2 });
    resetRunCheckpointsForTest();
    const list = runCheckpointsForTest("t-anchor-null");
    expect(list).toHaveLength(1);
    expect(list[0]?.anchorIndex).toBeNull();
  });
});


describe("CheckpointTail 孤儿判定（isAnchorlessCheckpointEntry）", () => {
  test("anchorIndex=null 但有稳定消息 id 的 v2 条目不算孤儿（不渲染到消息列表末尾）", () => {
    // settle 轻量 meta 路径：anchorIndex 恒 null，身份靠 pi-msg:<seq>
    expect(
      isAnchorlessCheckpointEntry({
        anchorIndex: null,
        anchorMessageId: "pi-msg:12",
      }),
    ).toBe(false);
    expect(
      isAnchorlessCheckpointEntry({
        anchorIndex: 3,
        anchorMessageId: "pi-msg:12",
      }),
    ).toBe(false);
    expect(isAnchorlessCheckpointEntry({ anchorIndex: 3 })).toBe(false);
  });

  test("既无下标又无 id 的才是孤儿", () => {
    expect(isAnchorlessCheckpointEntry({ anchorIndex: null })).toBe(true);
    expect(
      isAnchorlessCheckpointEntry({ anchorIndex: null, anchorMessageId: "" }),
    ).toBe(true);
  });
});
