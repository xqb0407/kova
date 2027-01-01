import { describe, expect, test } from "bun:test";
import {
  editsSummaryOf,
  renderedIndexOfLastUser,
  renderedIndexOfUserAt,
  TurnCheckpointTracker,
  type ThreadCheckpointMeta,
  type TurnCheckpointDeps,
} from "./turn-checkpoints";
import type { PiAgentMessage, PiThreadSnapshot } from "./types";
import type { TurnEdit, TurnEditStatus } from "@/lib/pi/pi-edits";

/**
 * 检查点卡观察者（缺口2）单测：全依赖注入，不碰桌面桥/git——
 * 锚点换算（投影前缀口径）、begin/settle 台账生命周期、刷新重挂桥复用、
 * settle 锚点重算（agent_start 早于 user 行落盘的错锚修复）。
 */

const tick = () => new Promise((r) => setTimeout(r, 0));

/** 默认所有权层应答：本会话写了 a.ts；测试未显式配置 turnStatus 时用它，
 *  让「主路径」测试始终代表正常的 write/edit 轮，而不是无证据的 bash 轮。 */
const DEFAULT_TURN_STATUS: TurnEditStatus = {
  edits: new Map([
    [
      "a",
      {
        root: "/w",
        rel: "a.ts",
        primary: true,
        status: "modified",
        additions: 3,
        deletions: 1,
        exact: true,
        undoable: true,
      },
    ],
  ]),
  shared: false,
};

const user = (text: string): PiAgentMessage =>
  ({ role: "user", content: text, timestamp: 1 }) as PiAgentMessage;
const assistant = (): PiAgentMessage =>
  ({
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    stopReason: "stop",
    timestamp: 2,
  }) as PiAgentMessage;
const toolResult = (id: string): PiAgentMessage =>
  ({
    role: "toolResult",
    toolCallId: id,
    content: [{ type: "text", text: "r" }],
    isError: false,
    timestamp: 3,
  }) as PiAgentMessage;

const snapshotAt = (
  messages: readonly PiAgentMessage[],
  cwd: string | null = "/w",
): PiThreadSnapshot =>
  ({
    metadata: {
      id: "s1",
      status: "idle",
      ...(cwd ? { workspacePath: cwd } : {}),
    },
    messages,
  }) as unknown as PiThreadSnapshot;

/** 记录型假依赖：log 按调用顺序记行，供时序断言 */
function makeTracker(
  snapshot: PiThreadSnapshot | undefined,
  patch: {
    create?: (cwd: string, tag: string) => Promise<string | null>;
    diffFiles?:
      | { path?: string; oldPath?: string | null; added: number; removed: number }[]
      | null;
    edits?: { files: number; added: number; removed: number } | null;
    /** 条目所有权层应答：本轮编辑 + shared（数组 = 按 settle 次数依次返回；
     *  函数 = 按 turnId 动态返回，模拟多段 goal 续跑各自独立的 requestId 桶） */
    turnStatus?:
      | TurnEditStatus
      | TurnEditStatus[]
      | ((
          sessionId: string,
          cwd: string,
          turnId: string | null,
        ) => TurnEditStatus | Promise<TurnEditStatus>);
    persisted?: {
      cwd: string;
      hash: string;
      anchorIndex?: number | null;
      anchorMessageId?: string | null;
      turnId?: string | null;
    } | null;
    /** 逐次 fetch 的快照队列：begin 取第 0 个、settle 取第 1 个；缺省恒返回 snapshot */
    snapshots?: readonly (PiThreadSnapshot | undefined)[];
    /** 轻量 meta 队列：begin 取第 0 个、settle 取第 1 个；设置后走 meta 路径 */
    metas?: readonly (ThreadCheckpointMeta | undefined)[];
    /** settle 尾检：true = diff 完成后才发现并发 */
    recheckShared?: boolean | (() => Promise<boolean>);
  } = {},
) {
  const log: string[] = [];
  /** settle 的 diff 调用参数（paths 作用域断言用） */
  const diffCalls: {
    cwd: string;
    hash: string;
    opts?: { paths?: readonly string[]; snapshot?: boolean; toHash?: string };
  }[] = [];
  /** 落卡条目（paths/shared 断言用） */
  const pushes: { anchor: unknown; cp: Record<string, unknown> }[] = [];
  const turnStatusCalls: (string | null)[] = [];
  let fetchIndex = 0;
  let metaIndex = 0;
  let turnStatusIndex = 0;
  const deps: TurnCheckpointDeps = {
    now: () => 42,
    create: async (cwd, tag) => {
      // 日志在包装层记（patch.create 只决定返回值），供 create 次数断言
      log.push(`create:${cwd}:${tag}`);
      return patch.create ? patch.create(cwd, tag) : "hash-1";
    },
    diff: async (cwd, hash, opts) => {
      diffCalls.push({ cwd, hash, opts });
      log.push(`diff:${cwd}:${hash}`);
      const all =
        patch.diffFiles === undefined
          ? [{ path: "a.ts", added: 3, removed: 1 }]
          : patch.diffFiles;
      if (all === null) return null;
      // 模拟 electron 侧作用域过滤：paths 有值时只回清单内文件
      const files = opts?.paths
        ? all.filter((f) => f.path && opts.paths!.includes(f.path))
        : all;
      return { files };
    },
    refreshStatus: (cwd) => log.push(`refresh:${cwd}`),
    resolveCwd: (s) => s.metadata.workspacePath ?? null,
    fetchSnapshot: async (sid) => {
      log.push(`fetch:${sid}`);
      if (patch.snapshots) {
        const next = patch.snapshots[fetchIndex];
        fetchIndex += 1;
        return next;
      }
      return snapshot;
    },
    ...(patch.metas
      ? {
          fetchMeta: async (sid: string) => {
            log.push(`meta:${sid}`);
            const next = patch.metas![metaIndex];
            metaIndex += 1;
            return next;
          },
        }
      : {}),
    saveHash: (tid, v) =>
      log.push(`save:${tid}:${v === null ? "null" : JSON.stringify(v)}`),
    loadHash: (tid) => {
      log.push(`load:${tid}`);
      return patch.persisted ?? null;
    },
    clearAtAnchor: (tid, anchor) => {
      log.push(`clearAtAnchor:${tid}:${anchor.anchorMessageId ?? anchor.anchorIndex}`);
    },
    push: (tid, anchor, cp) => {
      pushes.push({ anchor, cp: cp as unknown as Record<string, unknown> });
      log.push(
        `push:${tid}:${anchor.anchorMessageId ?? anchor.anchorIndex}:${cp.files}:${cp.added}:${cp.removed}`,
      );
    },
    turnStatus: async (sessionId, cwd, turnId) => {
      turnStatusCalls.push(turnId);
      const configured = patch.turnStatus;
      if (!configured) return DEFAULT_TURN_STATUS;
      if (typeof configured === "function") {
        return configured(sessionId, cwd, turnId);
      }
      if (Array.isArray(configured)) {
        return (
          configured[turnStatusIndex++] ?? {
            edits: new Map<string, TurnEdit>(),
            shared: true,
          }
        );
      }
      return configured;
    },
    editsSummary: async () => {
      log.push("edits");
      return patch.edits ?? null;
    },
    recheckShared:
      patch.recheckShared !== undefined
        ? async () =>
            typeof patch.recheckShared === "function"
              ? await patch.recheckShared()
              : patch.recheckShared === true
        : async () => false,
  };
  return {
    tracker: new TurnCheckpointTracker(deps),
    log,
    diffCalls,
    pushes,
    turnStatusCalls,
  };
}

describe("renderedIndexOfLastUser", () => {
  test("简单两消息：锚 0", () => {
    expect(renderedIndexOfLastUser([user("hi"), assistant()])).toBe(0);
  });

  test("assistant+toolResult 合并压缩下标", () => {
    // 转录 [u0, a1, tr, a2, u3] → 渲染 [u0, 合并组, u3] → u3 锚 2
    expect(
      renderedIndexOfLastUser([
        user("q1"),
        assistant(),
        toolResult("t1"),
        assistant(),
        user("q2"),
      ]),
    ).toBe(2);
  });

  test("压缩分隔线占一个渲染位", () => {
    expect(
      renderedIndexOfLastUser([
        { role: "compactionSummary", summary: "s", tokensBefore: 10, timestamp: 0 } as PiAgentMessage,
        user("q"),
        assistant(),
      ]),
    ).toBe(1);
  });

  test("隐藏 custom 不占渲染位", () => {
    expect(
      renderedIndexOfLastUser([
        user("q1"),
        { role: "custom", display: false, customType: "x", content: "", details: null } as PiAgentMessage,
        user("q2"),
      ]),
    ).toBe(1);
  });

  test("无 user 消息 → null（列表末尾兜底）", () => {
    expect(renderedIndexOfLastUser([assistant(), assistant()])).toBe(null);
    expect(renderedIndexOfLastUser([])).toBe(null);
  });
});

describe("renderedIndexOfUserAt", () => {
  test("目标非 user 行/越界返回 null", () => {
    expect(renderedIndexOfUserAt([user("q1"), assistant()], 1)).toBe(null);
    expect(renderedIndexOfUserAt([user("q1")], 5)).toBe(null);
    expect(renderedIndexOfUserAt([user("q1"), assistant()], -1)).toBe(null);
  });

  test("前缀投影口径与 renderedIndexOfLastUser 一致", () => {
    const messages = [
      user("q1"),
      assistant(),
      toolResult("t1"),
      assistant(),
      user("q2"),
    ];
    expect(renderedIndexOfUserAt(messages, 4)).toBe(
      renderedIndexOfLastUser(messages),
    );
  });
});

describe("TurnCheckpointTracker", () => {
  test("begin→settle 主路径：打快照→落桥→diff→按锚点落卡", async () => {
    const { tracker, log } = makeTracker(snapshotAt([user("hi"), assistant()]));
    tracker.begin("s1", "turn-1");
    await tick();
    expect(log).toEqual([
      "fetch:s1",
      "save:s1:null", // 先作废桥上残留
      "create:/w:agent:s1:42",
      'save:s1:{"cwd":"/w","hash":"hash-1","anchorIndex":0,"turnId":"turn-1"}',
    ]);
    tracker.settle("s1");
    await tick();
    expect(log.slice(4)).toEqual([
      "save:s1:null", // 结算清桥（settle 同步先做）
      "fetch:s1", // settle 重算锚点：再拉一次最新快照
      "refresh:/w",
      "create:/w:settle:s1:42", // v2：结算刻 after 快照
      "diff:/w:hash-1",
      "push:s1:0:1:3:1",
    ]);
  });

  test("轻量 meta：begin/settle 不拉整份快照，锚点用 pi-msg seq", async () => {
    const { tracker, log, pushes } = makeTracker(undefined, {
      metas: [
        // begin：agent_start 时触发行还没落盘
        { cwd: "/w", maxSeq: 1, lastVisibleUserSeq: null, lastVisibleRole: "assistant" },
        // settle：本轮 user（seq 2）+ assistant（seq 3）已落盘
        { cwd: "/w", maxSeq: 3, lastVisibleUserSeq: 2, lastVisibleRole: "assistant" },
      ],
    });
    tracker.begin("s1", "turn-1");
    await tick();
    expect(log).toEqual([
      "meta:s1",
      "save:s1:null",
      "create:/w:agent:s1:42",
      'save:s1:{"cwd":"/w","hash":"hash-1","anchorIndex":null,"turnId":"turn-1"}',
    ]);
    tracker.settle("s1");
    await tick();
    await tick();
    // 整条路径不应出现 fetch:s1（旧路径的整份快照）
    expect(log.some((line) => line.startsWith("fetch:"))).toBe(false);
    expect(log.at(-1)).toBe("push:s1:pi-msg:2:1:3:1");
    expect(pushes[0]?.anchor).toEqual({
      anchorIndex: null,
      anchorMessageId: "pi-msg:2",
    });
  });

  test("影子快照失败但附加根有编辑：仍落空 hash 卡（只保留逐文件回滚）", async () => {
    const edits = new Map<string, TurnEdit>([
      [
        "e",
        {
          root: "/ext",
          rel: "z.ts",
          primary: false,
          status: "modified",
          additions: 2,
          deletions: 0,
          exact: true,
          undoable: true,
        },
      ],
    ]);
    const { tracker, log } = makeTracker(snapshotAt([user("hi"), assistant()]), {
      create: async () => null,
      turnStatus: { edits, shared: false },
      edits: { files: 1, added: 2, removed: 0 },
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();
    expect(log.at(-1)).toBe("push:s1:0:1:2:0");
  });

  test("影子快照失败但主根有编辑（非 git 主目录）：仍落空 hash 变更卡", async () => {
    // 非 git 目录同样要出变更卡：卡片数据全部来自所有权层字节快照，
    // 展示/逐文件撤销/整轮撤销都不依赖 git。默认 turnStatus 是主根 /w 的 a.ts。
    const { tracker, pushes } = makeTracker(snapshotAt([user("hi"), assistant()]), {
      create: async () => null,
      edits: { files: 1, added: 3, removed: 1 },
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.cp).toMatchObject({
      hash: "",
      paths: ["a.ts"],
      files: 1,
      added: 3,
      removed: 1,
      version: 2,
    });
    expect(pushes[0]?.cp.degraded).toBeUndefined();
  });

  test("影子快照失败但主根与附加根都有编辑：仍落卡，附加根回滚入口保留", async () => {
    const edits = new Map<string, TurnEdit>([
      [
        "p",
        {
          root: "/w",
          rel: "a.ts",
          primary: true,
          status: "modified",
          additions: 3,
          deletions: 1,
          exact: true,
          undoable: true,
        },
      ],
      [
        "e",
        {
          root: "/ext",
          rel: "z.ts",
          primary: false,
          status: "modified",
          additions: 2,
          deletions: 0,
          exact: true,
          undoable: true,
        },
      ],
    ]);
    const { tracker, pushes } = makeTracker(snapshotAt([user("hi")]), {
      create: async () => null,
      turnStatus: { edits, shared: false },
      edits: { files: 2, added: 5, removed: 0 },
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.cp).toMatchObject({
      hash: "",
      paths: ["a.ts"],
      // files 含附加根文件，大于主根路径数——读侧据此把这张卡与「只有主根」的
      // 历史空卡（读取即丢弃）区分开
      files: 2,
    });
  });

  test("cwd 无改动但附加根有编辑：仍落卡，聚合来自所有权层", async () => {
    const { tracker, log } = makeTracker(snapshotAt([user("hi"), assistant()]), {
      diffFiles: [],
      edits: { files: 2, added: 5, removed: 1 },
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    expect(log).toContain("edits");
    expect(log.at(-1)).toBe("push:s1:0:2:5:1");
  });

  test("cwd 无改动且无附加根编辑：不出空卡", async () => {
    const { tracker, log } = makeTracker(snapshotAt([user("hi"), assistant()]), {
      diffFiles: [],
      edits: null,
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    expect(log).toContain("edits");
    expect(log.at(-1)).toContain("clearAtAnchor:"); // 零改动无新增卡，同时清理同锚旧残留
    expect(log.some((l) => l.startsWith("push:"))).toBe(false);
  });

  test("无 cwd（非 git/未定工作区）：begin 保留 run，settle 补解析失败后干净退出", async () => {
    const { tracker, log } = makeTracker(snapshotAt([user("hi")], null));
    tracker.begin("s1", "turn-1");
    await tick();
    expect(log).toEqual(["fetch:s1"]);
    tracker.settle("s1");
    await tick();
    // begin 时 workspacePath 未绑定不再摘除 run：settle 无条件补拉快照重解析
    // cwd（仍无）→ ownership 查询（cwd 缺失 = 空结果）→ 无附加根编辑 → 干净退出，不落卡
    expect(log).toEqual(["fetch:s1", "save:s1:null", "fetch:s1"]);
  });

  test("同 run 重复 agent_start 只打一次快照", async () => {
    let gate: ((v: string | null) => void) | undefined;
    let creates = 0;
    const { tracker } = makeTracker(snapshotAt([user("hi")]), {
      create: () =>
        new Promise<string | null>((res) => {
          creates += 1;
          gate = res;
        }),
    });
    tracker.begin("s1", "turn-1");
    tracker.begin("s1", "turn-1"); // 重试重放/合帧重复帧
    await tick();
    expect(creates).toBe(1);
    gate?.("hash-1");
    await tick();
  });

  test("create 失败：不落桥、settle 无 push、台账摘除可再 begin", async () => {
    let calls = 0;
    const { tracker, log } = makeTracker(snapshotAt([user("hi")]), {
      create: async () => {
        calls += 1;
        throw new Error("no git");
      },
    });
    tracker.begin("s1", "turn-1");
    await tick();
    expect(calls).toBe(1);
    expect(log.some((l) => l.startsWith("save:s1:{"))).toBe(false);
    tracker.settle("s1");
    await tick();
    expect(log.some((l) => l.startsWith("push:"))).toBe(false);
    tracker.begin("s1", "turn-1"); // 台账已摘除，下一轮正常重打
    await tick();
    expect(calls).toBe(2);
  });

  test("刷新重挂：settle 无台账条目时从桥上复用 hash+锚点补结算", async () => {
    const { tracker, log, pushes } = makeTracker(undefined, {
      persisted: {
        cwd: "/w",
        hash: "persisted",
        anchorIndex: 7,
        turnId: "turn-1",
      },
      edits: { files: 1, added: 3, removed: 1 },
    });
    tracker.settle("s1");
    await tick();
    // 刷新重挂不再打 after/现算整仓 diff：只信 ownership，条目降级
    expect(log).toEqual([
      "load:s1",
      "save:s1:null",
      "edits",
      "push:s1:7:1:3:1",
    ]);
    expect(pushes.at(-1)?.cp.degraded).toBe(true);
    expect(pushes.at(-1)?.cp.afterHash).toBeUndefined();
    expect(pushes.at(-1)?.cp.diffPaths).toEqual([]);
    expect(pushes.at(-1)?.cp.paths).toEqual(["a.ts"]);
  });

  test("刷新重挂且桥上无残留：仅清桥，无 diff", async () => {
    const { tracker, log } = makeTracker(undefined, { persisted: null });
    tracker.settle("s1");
    await tick();
    expect(log).toEqual(["load:s1", "save:s1:null"]);
  });

  test("diff 无文件变更：不落卡（改动为零的轮不渲染）", async () => {
    const { tracker, log } = makeTracker(snapshotAt([user("hi")]), {
      diffFiles: [],
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    expect(log.some((l) => l.startsWith("push:"))).toBe(false);
    expect(log.some((l) => l.startsWith("diff:"))).toBe(true);
  });
});

describe("settle 锚点重算（agent_start 早于 user 行落盘）", () => {
  /** 带转录 seq 的行（sidecar 快照透传形状） */
  const userAt = (text: string, seq: number): PiAgentMessage =>
    ({ role: "user", content: text, timestamp: 1, __seq: seq }) as PiAgentMessage;
  const assistantAt = (seq: number): PiAgentMessage =>
    ({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stopReason: "stop",
      timestamp: 2,
      __seq: seq,
    }) as PiAgentMessage;
  const compactionAt = (seq: number): PiAgentMessage =>
    ({
      role: "compactionSummary",
      summary: "s",
      tokensBefore: 1,
      timestamp: 0,
      __seq: seq,
    }) as PiAgentMessage;

  test("begin 快照缺触发行：settle 取 baseline 后第一条 user，steer 不抢锚", async () => {
    // begin（agent_start）：本轮 user 行（q2）还没落盘——旧实现这里会锚到 q1
    const beginSnap = snapshotAt([userAt("q1", 3), assistantAt(4)]);
    // settle：q2（seq 7）已落盘；steer 注入行（seq 9）晚于触发行
    const settleSnap = snapshotAt([
      userAt("q1", 3),
      assistantAt(4),
      userAt("q2", 7),
      userAt("steer", 9),
    ]);
    const { tracker, log } = makeTracker(beginSnap, {
      snapshots: [beginSnap, settleSnap],
      diffFiles: [{ path: "a.ts", added: 1, removed: 0 }],
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    // 重算锚到 q2（渲染下标 2），并带稳定 id；旧行为会错误地推 anchorIndex 0
    expect(log.at(-1)).toBe("push:s1:pi-msg:7:1:1:0");
  });

  test("begin 快照末条就是触发行：settle 按 seq 重定位，分隔线插入不漂移", async () => {
    // begin：触发行 q2 已落盘且是快照末条（快照晚于 persist 的常见时序）
    const beginSnap = snapshotAt([userAt("q1", 3), userAt("q2", 7)]);
    // settle：q2 之前插入了 compaction 分隔线——纯下标匹配会漂移，按 seq 重定位
    const settleSnap = snapshotAt([userAt("q1", 3), compactionAt(5), userAt("q2", 7)]);
    const { tracker, log } = makeTracker(beginSnap, {
      snapshots: [beginSnap, settleSnap],
      diffFiles: [{ path: "a.ts", added: 1, removed: 0 }],
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    expect(log.at(-1)).toBe("push:s1:pi-msg:7:1:1:0");
  });

  test("settle 快照拉不到：回落 begin 锚点（行为不回归）", async () => {
    const beginSnap = snapshotAt([userAt("q1", 3), assistantAt(4)]);
    const { tracker, log } = makeTracker(beginSnap, {
      snapshots: [beginSnap, undefined],
      diffFiles: [{ path: "a.ts", added: 1, removed: 0 }],
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    expect(log.at(-1)).toBe("push:s1:0:1:1:0");
  });
});

describe("turnBase：同渲染轮续段累计 diff", () => {
  const userAt = (text: string, seq: number): PiAgentMessage =>
    ({ role: "user", content: text, timestamp: 1, __seq: seq }) as PiAgentMessage;
  const assistantAt = (seq: number): PiAgentMessage =>
    ({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stopReason: "stop",
      timestamp: 2,
      __seq: seq,
    }) as PiAgentMessage;
  const compactionAt = (seq: number): PiAgentMessage =>
    ({
      role: "compactionSummary",
      summary: "s",
      tokensBefore: 1,
      timestamp: 0,
      __seq: seq,
    }) as PiAgentMessage;

  test("goal 续跑：同锚续段复用首段基线（累计），分隔线插入按 id 重定位", async () => {
    let creates = 0;
    const begin1 = snapshotAt([userAt("目标P", 10), assistantAt(11)]);
    const settle1 = snapshotAt([userAt("目标P", 10), assistantAt(11), assistantAt(12)]);
    // 段间插入了 compaction 分隔线（seq 5 < 10）——纯下标匹配会把锚漂到错误位置
    const begin2 = snapshotAt([
      compactionAt(5),
      userAt("目标P", 10),
      assistantAt(11),
      assistantAt(12),
    ]);
    const settle2 = snapshotAt([
      compactionAt(5),
      userAt("目标P", 10),
      assistantAt(11),
      assistantAt(12),
      assistantAt(13),
    ]);
    const { tracker, log } = makeTracker(begin1, {
      snapshots: [begin1, settle1, begin2, settle2],
      diffFiles: [{ path: "a.ts", added: 1, removed: 0 }],
      create: async () => `hash-${++creates}`,
    });
    // 段 1：begin → settle
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    // 段 2（同渲染轮续段）：begin → settle
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();

    // 每段 begin 打一次 base 快照，settle 再打一次 after 快照
    expect(log.filter((l) => l.startsWith("create:"))).toHaveLength(4);
    // 两次 diff 都用段 1 的基线 hash → 卡片内容相对本轮起点累计，不丢失
    expect(log.filter((l) => l.startsWith("diff:"))).toEqual([
      "diff:/w:hash-1",
      "diff:/w:hash-1",
    ]);
    // 两次落卡同锚 id（pi-msg:10 → 同 id 替换）；段 2 的下标按 id 重定位修正
    // 分隔线插入的漂移（P 从 0 漂到 1）
    expect(log.filter((l) => l.startsWith("push:"))).toEqual([
      "push:s1:pi-msg:10:1:1:0",
      "push:s1:pi-msg:10:1:1:0",
    ]);
  });

  test("委派 resume：可见 user 行开新渲染轮 → 覆写基线，各轮各卡", async () => {
    let creates = 0;
    const begin1 = snapshotAt([userAt("q1", 10), assistantAt(11)]);
    const settle1 = snapshotAt([userAt("q1", 10), assistantAt(11)]);
    const begin2 = snapshotAt([userAt("q1", 10), assistantAt(11), assistantAt(12)]);
    const settle2 = snapshotAt([
      userAt("q1", 10),
      assistantAt(11),
      assistantAt(12),
      userAt("resume", 20),
      assistantAt(21),
    ]);
    const { tracker, log } = makeTracker(begin1, {
      snapshots: [begin1, settle1, begin2, settle2],
      diffFiles: [{ path: "a.ts", added: 1, removed: 0 }],
      create: async () => `hash-${++creates}`,
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();

    // 段 1 卡锚 q1；resume 行开新渲染轮 → 段 2 卡锚 resume 行、diff 用自己的基线
    expect(log.filter((l) => l.startsWith("diff:"))).toEqual([
      "diff:/w:hash-1",
      "diff:/w:hash-3",
    ]);
    expect(log.filter((l) => l.startsWith("push:"))).toEqual([
      "push:s1:pi-msg:10:1:1:0",
      "push:s1:pi-msg:20:1:1:0",
    ]);
  });
});

describe("settle 会话隔离（shared 工作区）", () => {
  const turnEdit = (over: Partial<TurnEdit>): TurnEdit => ({
    root: "/w",
    rel: "a.ts",
    primary: true,
    status: "modified",
    additions: 1,
    deletions: 0,
    exact: true,
    undoable: true,
    ...over,
  });

  test("shared：diff 只按本会话主根编辑路径，条目标记 shared 且禁用整轮撤销", async () => {
    const edits = new Map<string, TurnEdit>([
      ["a", turnEdit({ rel: "a.ts" })],
      // 附加根记录不进影子仓库 diff，但要保留在条目里供逐文件回滚
      ["e", turnEdit({ root: "/ext", primary: false, rel: "z.ts" })],
    ]);
    const { tracker, diffCalls, pushes } = makeTracker(
      snapshotAt([user("hi")]),
      {
        turnStatus: { edits, shared: true },
        // 全仓 diff 里同时有本会话 a.ts 和别的会话 b.ts
        diffFiles: [
          { path: "a.ts", added: 2, removed: 0 },
          { path: "b.ts", added: 9, removed: 9 },
        ],
      },
    );
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(diffCalls[0]?.opts).toEqual({
      paths: ["a.ts"],
      snapshot: true,
      toHash: "hash-1",
    });
    const cp = pushes.at(-1)?.cp;
    expect(cp?.shared).toBe(true);
    expect(cp?.paths).toEqual(["a.ts"]);
    expect(cp?.diffPaths).toEqual(["a.ts"]);
    expect(cp?.unattributedPaths).toBeUndefined();
    // 别的会话的 b.ts 不进入本轮统计
    expect(cp?.files).toBe(1);
    expect(cp?.added).toBe(2);
  });

  test("settle 尾检命中并发：diff 本就按本会话证据作用域，尾检只补标 shared（禁整轮撤销）", async () => {
    const edits = new Map<string, TurnEdit>([["a", turnEdit({ rel: "a.ts" })]]);
    const { tracker, pushes, diffCalls } = makeTracker(
      snapshotAt([user("hi")]),
      {
        turnStatus: { edits, shared: false },
        recheckShared: true,
        diffFiles: [
          { path: "a.ts", added: 2, removed: 0 },
          { path: "b.ts", added: 9, removed: 9 },
        ],
      },
    );
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(diffCalls).toHaveLength(1);
    expect(diffCalls[0]?.opts).toEqual({
      paths: ["a.ts"],
      snapshot: true,
      toHash: "hash-1",
    });
    const cp = pushes.at(-1)?.cp;
    expect(cp?.shared).toBe(true);
    expect(cp?.paths).toEqual(["a.ts"]);
    expect(cp?.files).toBe(1);
    expect(cp?.unattributedPaths).toBeUndefined();
  });

  test("shared + 同渲染轮续段：作用域累计前序段的归属路径", async () => {
    const u = (seq: number): PiAgentMessage =>
      ({ role: "user", content: "q", timestamp: 1, __seq: seq }) as PiAgentMessage;
    const a = (seq: number): PiAgentMessage =>
      ({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
        timestamp: 2,
        __seq: seq,
      }) as PiAgentMessage;
    let creates = 0;
    const begin1 = snapshotAt([u(10), a(11)]);
    const settle1 = snapshotAt([u(10), a(11)]);
    // 同锚（seq 10）续段：goal 续跑，不产生新的可见 user 行
    const begin2 = snapshotAt([u(10), a(11), a(12)]);
    const settle2 = snapshotAt([u(10), a(11), a(12)]);
    const { tracker, diffCalls, pushes } = makeTracker(begin1, {
      snapshots: [begin1, settle1, begin2, settle2],
      create: async () => `hash-${++creates}`,
      // 段 1 编辑 a.ts，段 2 编辑 b.ts（diff 同一累计基线）
      turnStatus: [
        {
          edits: new Map([["a", turnEdit({ rel: "a.ts" })]]),
          shared: true,
        },
        {
          edits: new Map([["b", turnEdit({ rel: "b.ts" })]]),
          shared: true,
        },
      ],
      diffFiles: [
        { path: "a.ts", added: 1, removed: 0 },
        { path: "b.ts", added: 1, removed: 0 },
      ],
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    tracker.begin("s1", "turn-2");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(diffCalls[0]?.opts?.paths).toEqual(["a.ts"]);
    // 段 2 复用段 1 的累计基线，作用域必须带上段 1 的 a.ts，否则卡片少文件
    expect(diffCalls[1]?.opts?.paths).toEqual(["a.ts", "b.ts"]);
    expect(pushes.at(-1)?.cp.paths).toEqual(["a.ts", "b.ts"]);
    expect(pushes.at(-1)?.cp.files).toBe(2);
  });

  test("shared 且影子快照失败：只有附加根编辑也显式 paths=[]", async () => {
    const edits = new Map<string, TurnEdit>([
      ["e", turnEdit({ root: "/ext", primary: false, rel: "z.ts" })],
    ]);
    const { tracker, pushes } = makeTracker(snapshotAt([user("hi")]), {
      create: async () => null,
      turnStatus: [{ edits, shared: true }],
      edits: { files: 1, added: 2, removed: 0 },
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.cp).toMatchObject({
      hash: "",
      paths: [],
      shared: true,
      files: 1,
    });
  });

  test("非 shared 也只认本会话归属证据：bash/外部改动不进卡，diff 限定 paths", async () => {
    const edits = new Map<string, TurnEdit>([
      ["x", turnEdit({ rel: "x.ts" })],
      ["y", turnEdit({ rel: "new-y.ts" })],
    ]);
    const { tracker, pushes, diffCalls } = makeTracker(
      snapshotAt([user("hi")]),
      {
        turnStatus: { edits, shared: false },
        diffFiles: [
          { path: "x.ts", added: 1, removed: 0 },
          { path: "new-y.ts", oldPath: "old-y.ts", added: 1, removed: 1 },
          { path: "scripts/gen.ts", added: 20, removed: 0 }, // bash 脚本新建，无所有权记录
          { path: "other-session.ts", added: 50, removed: 0 }, // 别的会话改的
        ],
      },
    );
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(diffCalls[0]?.opts).toEqual({
      paths: ["x.ts", "new-y.ts"],
      snapshot: true,
      toHash: "hash-1",
    });
    const cp = pushes.at(-1)?.cp;
    expect(cp?.paths).toEqual(["x.ts", "new-y.ts"]);
    expect(cp?.diffPaths).toEqual(["x.ts", "new-y.ts", "old-y.ts"]);
    expect(cp?.unattributedPaths).toBeUndefined();
    expect(cp?.files).toBe(2);
    expect(cp?.added).toBe(2);
    expect(cp?.removed).toBe(1);
    expect(cp?.shared).toBeUndefined();
    expect(cp?.version).toBe(2);
  });

  test("shared 且没有任何编辑证据：不出卡（宁缺勿串会话）", async () => {
    const { tracker, pushes, log } = makeTracker(
      snapshotAt([user("hi")]),
      {
        turnStatus: { edits: new Map(), shared: true },
        edits: null,
      },
    );
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(pushes).toHaveLength(0);
  });

  test("shared 且只有附加根编辑：落空 hash 卡，paths=[] 不展示全仓 diff", async () => {
    const edits = new Map<string, TurnEdit>([
      ["e", turnEdit({ root: "/ext", primary: false, rel: "z.ts" })],
    ]);
    const { tracker, pushes } = makeTracker(snapshotAt([user("hi")]), {
      turnStatus: { edits, shared: true },
      edits: { files: 1, added: 2, removed: 0 },
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.cp.hash).toBe("");
    expect(pushes[0]?.cp.paths).toEqual([]);
    expect(pushes[0]?.cp.shared).toBe(true);
  });

  test("无 turnId（无所有权证据）：即使工作区快照有改动也不出卡（非本会话证据不归属）", async () => {
    const { tracker, diffCalls, pushes } = makeTracker(
      snapshotAt([user("hi")]),
      {
        turnStatus: { edits: new Map(), shared: false },
        diffFiles: [{ path: "b.ts", added: 1, removed: 0 }],
        edits: null,
      },
    );
    tracker.begin("s1"); // turnId=null
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(diffCalls).toHaveLength(0);
    expect(pushes).toHaveLength(0);
  });

  test("非 git / 快照失败（无 hash）且主根 write/edit：落空 hash 变更卡", async () => {
    const edits = new Map<string, TurnEdit>([["a", turnEdit({ rel: "a.ts" })]]);
    const { tracker, pushes } = makeTracker(snapshotAt([user("hi")]), {
      create: async () => null,
      turnStatus: { edits, shared: false },
      edits: { files: 1, added: 3, removed: 1 },
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.cp).toMatchObject({
      hash: "",
      paths: ["a.ts"],
      files: 1,
      added: 3,
      removed: 1,
    });
  });
});

describe("editsSummaryOf", () => {
  const edit = (over: Record<string, unknown>) =>
    ({ rel: "a.ts", status: "modified", additions: 1, deletions: 0, exact: true, undoable: true, ...over }) as never;

  test("主根与附加根都计入（gitignored 主根文件也能出卡）", () => {
    const edits = new Map<string, never>([
      ["p", edit({ root: "/w", primary: true, rel: "p.ts", additions: 9 })],
      ["e1", edit({ root: "/ext", primary: false, rel: "a.ts", additions: 3, deletions: 1 })],
      ["e2", edit({ root: "/ext", primary: false, rel: "b.ts", additions: 2, deletions: 4 })],
    ]);
    expect(editsSummaryOf(edits)).toEqual({
      files: 3,
      added: 14,
      removed: 5,
    });
  });

  test("旧载荷（无 primary/root）同样计入；空表返回 null", () => {
    const edits = new Map<string, never>([["a", edit({ rel: "a.ts" })]]);
    expect(editsSummaryOf(edits)).toEqual({ files: 1, added: 1, removed: 0 });
    expect(editsSummaryOf(new Map())).toBeNull();
  });
});

describe("归属隔离口径（只认本会话证据，.kova 与外部改动不进卡）", () => {
  const editRel = (rel: string): TurnEdit => ({
    root: "/w",
    rel,
    primary: true,
    status: "modified",
    additions: 2,
    deletions: 1,
    exact: true,
    undoable: true,
  });

  test("纯 bash/脚手架写文件（无 write/edit 证据）：不出检查点卡", async () => {
    const { tracker, pushes } = makeTracker(
      snapshotAt([user("生成项目"), assistant()]),
      {
        turnStatus: { edits: new Map(), shared: false },
        diffFiles: [
          { path: "src/a.ts", added: 12, removed: 0 },
          { path: "src/b.ts", added: 30, removed: 0 },
        ],
        edits: null,
      },
    );
    tracker.begin("s1", "turn-bash");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(pushes).toHaveLength(0);
  });

  test("外部来源改了 run-code-card.tsx 但本会话只读探索：不出卡（复现现场）", async () => {
    const { tracker, pushes } = makeTracker(
      snapshotAt([user("继续"), assistant()]),
      {
        turnStatus: { edits: new Map(), shared: false },
        diffFiles: [
          { path: "apps/desktop/components/assistant-ui/elements/run-code-card.tsx", added: 5, removed: 2 },
          { path: "apps/desktop/components/assistant-ui/elements/tool-row.aui.tsx", added: 8, removed: 1 },
        ],
        edits: null,
      },
    );
    tracker.begin("s1", "pi-3b75ed5e");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(pushes).toHaveLength(0);
  });

  test(".kova 运行期状态（runtime.json / goal 文档）不进卡、不进归属路径", async () => {
    const edits = new Map<string, TurnEdit>([
      ["k1", editRel(".kova/plan/runtime.json")],
      ["k2", editRel(".kova/goals/g.md")],
    ]);
    const { tracker, diffCalls, pushes } = makeTracker(
      snapshotAt([user("规划一下"), assistant()]),
      {
        turnStatus: { edits, shared: false },
        diffFiles: [
          { path: ".kova/plan/runtime.json", added: 1, removed: 1 },
        ],
      },
    );
    tracker.begin("s1", "turn-kova");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(diffCalls).toHaveLength(0);
    expect(pushes).toHaveLength(0);
  });

  test("本会话改了 a.ts 且 .kova 也在 ownership 中：只保留 a.ts，.kova 不混入", async () => {
    const edits = new Map<string, TurnEdit>([
      ["a", editRel("a.ts")],
      ["k1", editRel(".kova/plan/runtime.json")],
    ]);
    const { tracker, diffCalls, pushes } = makeTracker(
      snapshotAt([user("改代码"), assistant()]),
      {
        turnStatus: { edits, shared: false },
        diffFiles: [
          { path: "a.ts", added: 2, removed: 1 },
          { path: ".kova/plan/runtime.json", added: 1, removed: 1 },
        ],
      },
    );
    tracker.begin("s1", "turn-mix");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(diffCalls[0]?.opts?.paths).toEqual(["a.ts"]);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.cp.paths).toEqual(["a.ts"]);
    expect(pushes[0]!.cp.files).toBe(1);
  });

  test("work/edit 改了未被 .gitignore 排除的文件但快照 diff 查空（净零/未跟踪异常）→ 走 ownership 兜底，无 ownership 统计不出空卡", async () => {
    // ownership 有编辑记录（additions>0）但快照里净零（改了又改回）：diff 0 行且 fallbackSummary>0
    // 注意：净零改动时 ownership 的 additions/deletions 也会为 0 吗？不一定（TurnEdit 统计的是 before→after）。
    // 这里验证 fallbackSummary 返回 null 时不落空卡：
    const edits = new Map<string, TurnEdit>([editRel("a.ts")].map((e) => [e.rel, e] as const));
    const { tracker, pushes } = makeTracker(
      snapshotAt([user("改"), assistant()]),
      {
        turnStatus: { edits, shared: false },
        diffFiles: [],
        edits: null,
      },
    );
    tracker.begin("s1", "turn-zero");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    expect(pushes).toHaveLength(0);
  });
});

describe("同渲染轮跨段 turnId 所有权合并（goal 续跑）", () => {
  const u = (seq: number): PiAgentMessage =>
    ({ role: "user", content: "q", timestamp: 1, __seq: seq }) as PiAgentMessage;
  const a = (seq: number): PiAgentMessage =>
    ({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stopReason: "stop",
      timestamp: 2,
      __seq: seq,
    }) as PiAgentMessage;
  const editOf = (rel: string): TurnEdit => ({
    root: "/w",
    rel,
    primary: true,
    status: "added",
    additions: 5,
    deletions: 0,
    exact: true,
    undoable: true,
  });

  test("段 1（turn-1）建 a.ts、段 2（turn-2）建 b.ts：段 2 落卡合并两段证据与 turnIds", async () => {
    const byTurn: Record<string, TurnEdit[]> = {
      "turn-1": [editOf("a.ts")],
      "turn-2": [editOf("b.ts")],
    };
    let creates = 0;
    const begin1 = snapshotAt([u(10), a(11)]);
    const settle1 = snapshotAt([u(10), a(11)]);
    const begin2 = snapshotAt([u(10), a(11), a(12)]);
    const settle2 = snapshotAt([u(10), a(11), a(12)]);
    const { tracker, pushes, turnStatusCalls } = makeTracker(begin1, {
      snapshots: [begin1, settle1, begin2, settle2],
      create: async () => `hash-${++creates}`,
      turnStatus: (_sid, _cwd, turnId) => ({
        edits: new Map((byTurn[turnId ?? ""] ?? []).map((e) => [e.rel, e])),
        shared: false,
      }),
      diffFiles: [
        { path: "a.ts", added: 5, removed: 0 },
        { path: "b.ts", added: 5, removed: 0 },
      ],
    });

    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    // 段 2 是 goal 续跑（新 requestId，锚点仍解析到 pi-msg:10）
    tracker.begin("s1", "turn-2");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    // 两段各自的 turnId 都查过所有权
    expect(turnStatusCalls).toContain("turn-1");
    expect(turnStatusCalls).toContain("turn-2");
    const cp = pushes.at(-1)!.cp;
    expect(cp.files).toBe(2);
    expect(cp.paths).toEqual(["a.ts", "b.ts"]);
    expect(cp.turnId).toBe("turn-2");
    expect(cp.turnIds).toEqual(["turn-1", "turn-2"]);
    expect(cp.unattributedPaths).toBeUndefined();
  });

  test("某一段 turnStatus 查询超时（queryFailed）不误判为 shared：其余段证据照常保留", async () => {
    const { mergeOwnershipForTurns } = await import("./turn-checkpoints");
    const merged = await mergeOwnershipForTurns(
      (_s, _c, id) =>
        id === "turn-2"
          ? { edits: new Map(), shared: true, queryFailed: true }
          : { edits: new Map([["a.ts", editOf("a.ts")]]), shared: false },
      "s1",
      "/w",
      ["turn-1", "turn-2"],
    );
    expect(merged.shared).toBe(false);
    expect(merged.edits.has("a.ts")).toBe(true);

    // 真实并发（shared=true 且无 queryFailed）仍应被聚合为 shared
    const concurrent = await mergeOwnershipForTurns(
      (_s, _c, id) =>
        id === "turn-2"
          ? { edits: new Map(), shared: true }
          : { edits: new Map([["a.ts", editOf("a.ts")]]), shared: false },
      "s1",
      "/w",
      ["turn-1", "turn-2"],
    );
    expect(concurrent.shared).toBe(true);
  });

  test("段 2 只输出总结无新写入：仍保留累计快照的全部文件与统计，不出空卡", async () => {
    const byTurn: Record<string, TurnEdit[]> = {
      "turn-1": [editOf("a.ts"), editOf("b.ts")],
      "turn-2": [],
    };
    let creates = 0;
    const begin1 = snapshotAt([u(10), a(11)]);
    const settle1 = snapshotAt([u(10), a(11)]);
    const begin2 = snapshotAt([u(10), a(11), a(12)]);
    const settle2 = snapshotAt([u(10), a(11), a(12)]);
    const { tracker, pushes } = makeTracker(begin1, {
      snapshots: [begin1, settle1, begin2, settle2],
      create: async () => `hash-${++creates}`,
      turnStatus: (_sid, _cwd, turnId) => ({
        edits: new Map((byTurn[turnId ?? ""] ?? []).map((e) => [e.rel, e])),
        shared: false,
      }),
      diffFiles: [
        { path: "a.ts", added: 5, removed: 0 },
        { path: "b.ts", added: 6, removed: 0 },
      ],
    });

    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    tracker.begin("s1", "turn-2");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();

    const cp = pushes.at(-1)!.cp;
    expect(cp.files).toBe(2);
    expect(cp.added).toBe(11);
    expect(cp.paths).toEqual(["a.ts", "b.ts"]);
  });
});

describe("同锚点重试零改动清理旧卡（clearAtAnchor）", () => {
  test("同一 tracker 内：先落卡后同锚重跑无改动 → clearAtAnchor 被调用，且不 push 空卡", async () => {
    const { tracker, log, pushes } = makeTracker(snapshotAt([user("hi")]), {
      turnStatus: [
        // 第一次 settle 有编辑证据
        {
          edits: new Map([
            ["a", { root: "/w", rel: "a.ts", primary: true, status: "modified", additions: 2, deletions: 1, exact: true, undoable: true }],
          ]),
          shared: false,
        },
        // 重试 settle 无编辑证据
        { edits: new Map(), shared: false },
      ],
      diffFiles: [{ path: "a.ts", added: 2, removed: 1 }],
    });
    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();
    expect(pushes).toHaveLength(1);
    expect(log.some((l) => l.startsWith("clearAtAnchor:"))).toBe(false);

    // 重跑同一渲染轮：ownership 空、快照内 a.ts 也不再 diff（模拟外部环境变化或纯问答重跑）
    // 用显式 patch 构造纯无证据轮：
    const t2 = makeTracker(snapshotAt([user("hi")]), {
      turnStatus: { edits: new Map(), shared: false },
      edits: null,
      diffFiles: [],
    });
    let cleared: unknown[] = [];
    const depsHolder = t2.tracker as unknown as { deps: { clearAtAnchor?: (tid: string, a: unknown) => void } };
    depsHolder.deps.clearAtAnchor = (tid, a) => cleared.push([tid, a]);
    t2.tracker.begin("s1", "turn-retry");
    await tick();
    t2.tracker.settle("s1");
    await tick();
    await tick();
    expect(t2.pushes).toHaveLength(0);
    expect(cleared).toHaveLength(1);
  });

  test("首次尝试就无改动：也调用 clearAtAnchor（清理可能存在的同锚残留），不误伤别的轮", async () => {
    const { tracker } = makeTracker(snapshotAt([user("hi")]), {
      turnStatus: { edits: new Map(), shared: false },
      edits: null,
      diffFiles: [],
    });
    const cleared: Array<{ tid: string; anchor: unknown }> = [];
    const internal = tracker as unknown as { deps: { clearAtAnchor?: (tid: string, a: { anchorMessageId?: string; anchorIndex: number | null }) => void } };
    internal.deps.clearAtAnchor = (tid, anchor) => cleared.push({ tid, anchor });
    tracker.begin("s1", "turn-empty");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();
    expect(cleared).toHaveLength(1);
  });
});

describe("重试清旧卡防误删回归（审查 P1 场景）", () => {
  const userAtSeq = (text: string, seq: number): PiAgentMessage =>
    ({ role: "user", content: text, timestamp: 1, __seq: seq }) as PiAgentMessage;
  const asstAtSeq = (seq: number): PiAgentMessage =>
    ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 2, __seq: seq }) as PiAgentMessage;

  test("P1-1：settle 拉不到快照、begin 早于 user 落盘（锚回落到上一轮下标）→ 绝不清旧卡", async () => {
    // begin 时只有上一轮 user+assistant（本轮 user 还没落盘）：anchor=0（上一轮的位置）
    const beginSnap = snapshotAt([userAtSeq("上一轮", 5), asstAtSeq(6)]);
    const { tracker } = makeTracker(beginSnap, {
      turnStatus: { edits: new Map(), shared: false },
      edits: null,
      diffFiles: [],
      snapshots: [beginSnap, undefined], // settle fetchSnapshot 返回 undefined（拉快照失败）
    });
    const cleared: unknown[] = [];
    (tracker as unknown as { deps: { clearAtAnchor?: (t: string, a: unknown) => void } }).deps.clearAtAnchor = (_t, a) => cleared.push(a);

    tracker.begin("s1", "turn-fail-snap");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();
    expect(cleared).toHaveLength(0); // 未确认锚点属于本轮，禁止清卡
  });

  test("P1-2：同渲染轮多段续跑，前段有写入（priorTurnIds/cumulativePaths 非空）→ 后段无写入不清前段的卡", async () => {
    const u1 = userAtSeq("目标", 10);
    const beginSnap = snapshotAt([u1, asstAtSeq(11)]);
    const { tracker, pushes } = makeTracker(beginSnap, {
      snapshots: [beginSnap, beginSnap, beginSnap, beginSnap],
      turnStatus: [
        { edits: new Map([["a", { root: "/w", rel: "a.ts", primary: true, status: "modified", additions: 2, deletions: 1, exact: true, undoable: true }]]), shared: false },
        { edits: new Map(), shared: false }, // 段 2 没写文件
      ],
      diffFiles: [{ path: "a.ts", added: 2, removed: 1 }],
    });
    const cleared: unknown[] = [];
    (tracker as unknown as { deps: { clearAtAnchor?: (t: string, a: unknown) => void } }).deps.clearAtAnchor = (_t, a) => cleared.push(a);

    tracker.begin("s1", "turn-1");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();
    expect(pushes).toHaveLength(1);

    // 段 2：新 turnId（turn-2），锚点同一段（pi-msg:10）
    tracker.begin("s1", "turn-2");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();
    // 段 2 若复用了累计基线 diff 查到 a.ts，只会「同锚覆盖」更新同一张卡（新落一条同锚条目），
    // 不会多出不同轮次的新卡；关键是绝不能调 clearAtAnchor 把前序段的卡删掉。
    const anchors = new Set(pushes.map((p) => JSON.stringify(p.anchor)));
    expect(anchors.size).toBe(1);
    expect(cleared).toHaveLength(0);
  });

  test("P1-3：本轮 ownership RPC 全部失败（allFailed）→ 不把「查不到」当「没写」，不清旧卡", async () => {
    const snap = snapshotAt([user("hi")]);
    const { tracker } = makeTracker(snap, {
      turnStatus: () => { throw new Error("RPC timeout"); },
      edits: null,
      diffFiles: [],
    });
    const cleared: unknown[] = [];
    (tracker as unknown as { deps: { clearAtAnchor?: (t: string, a: unknown) => void } }).deps.clearAtAnchor = (_t, a) => cleared.push(a);
    tracker.begin("s1", "turn-rpc-fail");
    await tick();
    tracker.settle("s1");
    await tick();
    await tick();
    expect(cleared).toHaveLength(0);
  });
});
