import { afterAll, describe, expect, test } from "bun:test";
import type { PiChannel, SubagentActivityItem } from "@/lib/pi/pi-channel";
import type { PiResponse } from "@/lib/pi/pi-bridge";
import { mockModule, restoreAllMocks } from "@/lib/testing/mock-module";

// openSubagentTab 用例直接覆写 globalThis.window（dispatchEvent 桩）→ 收尾还原，
// 避免把空壳 window 漏给同进程后续文件
const prevWindow = (globalThis as Record<string, unknown>).window;
afterAll(() => {
  restoreAllMocks();
  setPiChannel(null); // 通道单例不跨文件泄漏（同 pi-running.test.ts 收尾）
  (globalThis as Record<string, unknown>).window = prevWindow;
});

/**
 * 子智能体运行 store 测试（lib/subagent-runs.ts）：
 * - 绑定 chunk 立条目 / toolCallId 查询
 * - 活动流合并：thinking/text 增量并进开放块、delta 丢失兜底起块、
 *   工具起止配对与权威计数、status 终态覆盖
 * - id 解析：完整 id / ≥4 位唯一前缀 / 歧义与过短前缀不猜
 * - 快照水合：meta 权威覆盖、blocks 仅本地为空时回放、失败置 expired、幂等
 * - openSubagentTab：同委派复用激活、新委派开 tab
 * mock 桌面桥 API 与 panel-tabs（沿用 pi-running.test.ts 的桩风格）。
 */

type ActivityCb = (delegationId: string, item: SubagentActivityItem) => void;

let emitActivity: ActivityCb | null = null;
const snapshotResponses = new Map<string, unknown>();
const requestCounts = new Map<string, number>();

mockModule("@/desktop-bridge/core", () => ({
  invoke: () => Promise.reject(new Error("unused in store tests")),
}));
mockModule("@/desktop-bridge/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

// pi-bridge 边界自锚：全量跑时其他文件（app-mode/automations）对 pi-bridge 的
// mock.module 会泄漏进本文件（bun 1.3.14 的 restore() 对别名解析模块跨文件不可靠，
// 见 lib/testing/mock-module.ts），导致 hydrate 走到别人的假 piRequest（sidecar offline）。
// 这里显式接管，语义与真实 pi-bridge 一致：piRequest 委托当前注册通道。
mockModule("@/lib/pi/pi-bridge", () => {
  const { getPiChannel } = require("@/lib/pi/pi-channel") as typeof import("@/lib/pi/pi-channel");
  return {
    piRequest: (payload: Record<string, unknown>, timeoutMs?: number) =>
      getPiChannel().request(payload, timeoutMs),
  };
});

// panel-tabs 桩：localStorage 依赖换为内存数组，记录 open/activate 语义
type FakeTab = { id: string; type: string; delegationId?: string; title?: string };
const fakeTabs: FakeTab[] = [];
let fakeActiveId: string | null = null;
mockModule("@/lib/panels/panel-tabs", () => ({
  getPanelTabs: () => ({ tabs: fakeTabs, activeId: fakeActiveId }),
  openPanelTab: (type: string, extra?: { delegationId?: string; title?: string }) => {
    const id = `tab-${fakeTabs.length}`;
    fakeTabs.push({ id, type, ...extra });
    fakeActiveId = id;
    return id;
  },
  setActivePanelTab: (id: string) => {
    fakeActiveId = id;
  },
}));

const { setPiChannel } = await import("@/lib/pi/pi-channel");
const {
  applyDelegationChunk,
  countRunningDetachedRuns,
  getSubagentRun,
  getSubagentRunByToolCall,
  hydrateSubagentSnapshot,
  isPendingSentMessage,
  openSubagentTab,
  parseDelegationIdFromResult,
  resolveDelegationId,
  sendSubagentMessage,
  startSubagentRunsWatch,
  stopSubagent,
  subagentElapsedSeconds,
  subagentSessionRunsForTest,
  subagentSessionSummaryForTest,
} = await import("@/lib/subagent/subagent-runs");

/** stop_subagent 请求台账（急停命令的协议接线断言用） */
const stoppedRequests: string[] = [];

// 假通道：request 按 delegationId 应答快照；subscribeSubagentActivity 捕获广播回调
const channel: PiChannel = {
  kind: "desktop",
  request: async (payload): Promise<PiResponse> => {
    if (payload.type === "get_subagent_activity") {
      const id = String(payload.delegationId);
      requestCounts.set(id, (requestCounts.get(id) ?? 0) + 1);
      // 贴近 sidecar：完整 id 或 ≥4 位唯一前缀可查
      let res = snapshotResponses.get(id);
      if (!res && id.length >= 4) {
        for (const [k, v] of snapshotResponses) {
          if (k.startsWith(id)) {
            res = v;
            break;
          }
        }
      }
      if (!res) throw new Error(`delegation not found: ${id}`);
      return res as PiResponse;
    }
    if (payload.type === "send_subagent_message") {
      return {
        type: "subagent_message_sent",
        delegationId: String(payload.delegationId),
        ok: true,
        resumed: false,
      } as PiResponse;
    }
    if (payload.type === "stop_subagent") {
      stoppedRequests.push(String(payload.delegationId));
      return {
        type: "subagent_stop_result",
        delegationId: String(payload.delegationId),
        ok: true,
      } as PiResponse;
    }
    return { type: "sessions", sessions: [] } as unknown as PiResponse;
  },
  abort: async () => {},
  subscribeSubagentActivity: (cb) => {
    emitActivity = cb;
    return Promise.resolve(() => {
      emitActivity = null;
    });
  },
};
setPiChannel(channel);
startSubagentRunsWatch();
await new Promise((r) => setTimeout(r, 0)); // 让订阅登记完成

const snapshot = (
  delegationId: string,
  record: Record<string, unknown>,
  items: SubagentActivityItem[] = [],
) => ({ type: "subagent_activity_snapshot", record, items });

describe("绑定与条目", () => {
  test("data-subagentDelegation 绑定：立条目 + toolCallId 查询", () => {
    applyDelegationChunk({
      toolCallId: "tc-explore",
      delegationId: "11111111-2222-3333-4444-555555555555",
      agentName: "Explore",
      modelId: "anthropic/claude-sonnet-4",
      description: "探索消息与工具渲染管线",
    });
    const run = getSubagentRunByToolCall("tc-explore");
    expect(run?.agentName).toBe("Explore");
    expect(run?.modelId).toBe("anthropic/claude-sonnet-4");
    expect(run?.description).toBe("探索消息与工具渲染管线");
    expect(run?.status).toBe("running");
    expect(getSubagentRunByToolCall("tc-unknown")).toBeUndefined();
    // 坏载荷（缺字段）不炸不立条目
    applyDelegationChunk({ agentName: "x" });
    expect(getSubagentRun("x")).toBeUndefined();
  });

  test("结果文本兜底解析 8 位短 id", () => {
    expect(
      parseDelegationIdFromResult("Delegation abc12345 started, running in background."),
    ).toBe("abc12345");
    expect(parseDelegationIdFromResult("no delegation here")).toBeUndefined();
    // 短 id 经唯一前缀认领绑定条目
    expect(resolveDelegationId("abc12345")).toBeUndefined();
    expect(resolveDelegationId("11111111")).toBe(
      "11111111-2222-3333-4444-555555555555",
    );
    expect(getSubagentRun("11111111")?.agentName).toBe("Explore");
  });

  test("结构化结果里的 delegationId 也能兜底解析", () => {
    expect(
      parseDelegationIdFromResult(
        JSON.stringify({
          details: { delegationId: "33333333-4444-5555-6666-777777777777" },
        }),
      ),
    ).toBe("33333333-4444-5555-6666-777777777777");
    expect(parseDelegationIdFromResult('{"delegationId":"abc12345"}')).toBe(
      "abc12345",
    );
  });
});

describe("活动流合并", () => {
  const ID = "22222222-2222-2222-2222-222222222222";
  // startedAt 由 defaultState 用 Date.now 立；时间戳同基准才有意义
  const base = Date.now();
  const at = (sec: number) => base + sec * 1000;

  test("增量并块 / 工具配对 / status 权威覆盖", () => {
    applyDelegationChunk({
      toolCallId: "tc-a",
      delegationId: ID,
      agentName: "worker",
    });
    const emit = (item: SubagentActivityItem) => emitActivity!(ID, item);

    emit({ kind: "turn", n: 1, at: at(0) });
    emit({ kind: "thinking", op: "start", id: "c0", at: at(0) });
    emit({ kind: "thinking", op: "delta", id: "c0", delta: "先看", at: at(1) });
    emit({ kind: "thinking", op: "delta", id: "c0", delta: "结构", at: at(2) });
    emit({ kind: "thinking", op: "end", id: "c0", at: at(5) });
    emit({ kind: "text", op: "start", id: "c1", at: at(5) });
    emit({ kind: "text", op: "delta", id: "c1", delta: "结论", at: at(6) });
    emit({ kind: "text", op: "end", id: "c1", at: at(7) });
    // delta 找不到开放 start：兜底直接起块
    emit({ kind: "text", op: "delta", id: "c9", delta: "丢起点", at: at(7) });
    emit({
      kind: "tool",
      op: "start",
      toolCallId: "s1",
      toolName: "read",
      argsSummary: "a.ts",
      at: at(8),
    });
    emit({
      kind: "tool",
      op: "end",
      toolCallId: "s1",
      toolName: "read",
      resultSummary: "120 行",
      failed: false,
      at: at(9),
    });
    emit({
      kind: "status",
      status: "completed",
      turns: 3,
      toolCalls: 7,
      report: "## 完成",
      at: at(10),
    });

    const run = getSubagentRun(ID)!;
    const thinking = run.blocks.find((b) => b.kind === "thinking")!;
    expect(thinking.kind === "thinking" && thinking.text).toBe("先看结构");
    expect(thinking.kind === "thinking" && thinking.done).toBe(true);
    expect(thinking.kind === "thinking" && thinking.endedAt).toBe(at(5));
    const texts = run.blocks.filter((b) => b.kind === "text");
    expect(texts.length).toBe(2);
    const tool = run.blocks.find((b) => b.kind === "tool")!;
    expect(tool.kind === "tool" && tool.done && tool.resultSummary).toBe("120 行");
    expect(run.turns).toBe(3); // status 权威覆盖（live 计数只是中间态）
    expect(run.toolCalls).toBe(7);
    expect(run.status).toBe("completed");
    expect(run.report).toBe("## 完成");
    expect(run.completedAt).toBe(at(10));
  });

  test("应答先到、广播后到：同文本两次发送不重复插气泡", async () => {
    const id = "dedupe-1111-2222";
    applyDelegationChunk({ toolCallId: "tc-dedupe", delegationId: id, agentName: "E" });
    const messageCount = () =>
      getSubagentRun(id)!.blocks.filter((b) => b.kind === "message").length;

    await sendSubagentMessage(id, "same text");
    await sendSubagentMessage(id, "same text");
    expect(messageCount()).toBe(2);

    // 两条广播各认领一个占位（应答后占位仍在），不再追加气泡
    emitActivity!(id, { kind: "message", text: "same text", at: 1 });
    emitActivity!(id, { kind: "message", text: "same text", at: 2 });
    expect(messageCount()).toBe(2);
    expect(isPendingSentMessage(id, "same text")).toBe(false);
  });

  test("用时：running 取当下、结算取 completedAt；resume 轮从 activeSince 起算", () => {
    const run = getSubagentRun(ID)!;
    expect(subagentElapsedSeconds(run, at(30))).toBe(10); // 结算后不再随 now 增长
    expect(subagentElapsedSeconds(undefined)).toBe(0);
    expect(
      subagentElapsedSeconds(
        { ...run, status: "running", activeSince: at(20) },
        at(30),
      ),
    ).toBe(10); // 不把上一轮的 10 秒再算进来
  });
});

describe("id 解析", () => {
  test("歧义与过短前缀不猜", () => {
    applyDelegationChunk({
      toolCallId: "tc-p1",
      delegationId: "abcd1111-x",
      agentName: "a",
    });
    applyDelegationChunk({
      toolCallId: "tc-p2",
      delegationId: "abcd2222-x",
      agentName: "b",
    });
    expect(resolveDelegationId("abcd")).toBeUndefined(); // 双命中
    expect(resolveDelegationId("abc")).toBeUndefined(); // <4 位
    expect(resolveDelegationId("abcd1111")).toBe("abcd1111-x");
    expect(resolveDelegationId(undefined)).toBeUndefined();
  });
});

describe("快照水合", () => {
  const ID = "33333333-3333-3333-3333-333333333333";

  test("meta 权威 + 空 blocks 回放 items", async () => {
    snapshotResponses.set(
      ID,
      snapshot(
        ID,
        {
          delegationId: ID, // 规范全量 id：别名条目应被迁移到正式键下
          agentName: "Explore",
          modelId: "anthropic/claude-sonnet-4",
          description: "历史补水",
          status: "completed",
          startedAt: 500,
          completedAt: 9_500,
          turns: 2,
          toolCalls: 4,
          report: "done",
        },
        [
          { kind: "turn", n: 1, at: 500 },
          { kind: "text", op: "start", id: "c0", at: 500 },
          { kind: "text", op: "delta", id: "c0", delta: "回放正文", at: 600 },
          { kind: "text", op: "end", id: "c0", at: 700 },
        ] as SubagentActivityItem[],
      ),
    );
    await hydrateSubagentSnapshot(ID.slice(0, 8));
    const run = getSubagentRun(ID)!;
    expect(run.agentName).toBe("Explore");
    expect(run.modelId).toBe("anthropic/claude-sonnet-4");
    expect(run.status).toBe("completed");
    expect(run.hydrated).toBe(true);
    expect(run.blocks.filter((b) => b.kind === "text")[0]!.kind === "text").toBe(true);
    const textBlock = run.blocks.find((b) => b.kind === "text")!;
    expect(textBlock.kind === "text" && textBlock.text).toBe("回放正文");
    // 幂等：hydrated 后不再重复请求
    await hydrateSubagentSnapshot(ID);
    expect(requestCounts.get(ID.slice(0, 8))).toBe(1);
  });

  test("查无记录 ⇒ expired 空态，不再重试", async () => {
    const missing = "40404040-0000-0000-0000-000000000000";
    await hydrateSubagentSnapshot(missing);
    const run = getSubagentRun(missing)!;
    expect(run.expired).toBe(true);
    expect(run.hydrated).toBe(true);
    await hydrateSubagentSnapshot(missing);
    expect(requestCounts.get(missing)).toBe(1);
  });
});

describe("openSubagentTab", () => {
  test("新委派开 tab，同委派复用激活", () => {
    (globalThis as Record<string, unknown>).window = {
      dispatchEvent: () => {},
    };
    const ID = "11111111-2222-3333-4444-555555555555";
    openSubagentTab("11111111", "探索消息与工具渲染管线");
    const created = fakeTabs.find((t) => t.delegationId === ID);
    expect(created?.type).toBe("subagent");
    expect(created?.title).toBe("探索消息与工具渲染管线");
    // 前缀在 store 解析成完整 id 再落 tab，避免同委派双 tab
    fakeActiveId = "tab-xyz";
    openSubagentTab("11111111");
    expect(fakeActiveId).toBe(created!.id);
    expect(fakeTabs.filter((t) => t.delegationId === ID).length).toBe(1);
  });
});

describe("后台任务（detached）", () => {
  test("快照水合携带 mode（面板徽标/停止按钮的数据源）", async () => {
    const ID = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    snapshotResponses.set(
      ID,
      snapshot(ID, {
        delegationId: ID,
        agentName: "Explorer",
        status: "running",
        mode: "detached",
      }),
    );
    await hydrateSubagentSnapshot(ID);
    expect(getSubagentRun(ID)?.mode).toBe("detached");
    // 老快照缺 mode：不炸，回落 undefined（面板按 attached 渲染）
    const LEGACY = "77777777-8888-9999-aaaa-cccccccccccc";
    snapshotResponses.set(
      LEGACY,
      snapshot(LEGACY, { delegationId: LEGACY, agentName: "Explorer", status: "running" }),
    );
    await hydrateSubagentSnapshot(LEGACY);
    expect(getSubagentRun(LEGACY)?.mode).toBeUndefined();
  });

  test("stopSubagent 走 stop_subagent 协议命令并补拉快照", async () => {
    const ID = "88888888-9999-aaaa-bbbb-cccccccccccc";
    snapshotResponses.set(
      ID,
      snapshot(ID, {
        delegationId: ID,
        agentName: "Explorer",
        status: "running",
        mode: "detached",
      }),
    );
    await hydrateSubagentSnapshot(ID);
    const before = requestCounts.get(ID) ?? 0;
    await stopSubagent(ID);
    expect(stoppedRequests).toContain(ID);
    // 急停后补拉快照（结算帧经广播到达，这里是兜底）
    expect((requestCounts.get(ID) ?? 0)).toBeGreaterThan(before);
  });

  test("绑定 chunk 的 mode 落地；countRunningDetachedRuns 只计运行中的后台任务", () => {
    const before = countRunningDetachedRuns();
    const ID = "99999999-aaaa-bbbb-cccc-dddddddddddd";
    applyDelegationChunk({
      toolCallId: "tc-detached-count",
      delegationId: ID,
      agentName: "Test-runner",
      mode: "detached",
    });
    // 绑定即知后台身份（不用先打开面板水合）
    expect(getSubagentRun(ID)?.mode).toBe("detached");
    expect(countRunningDetachedRuns()).toBe(before + 1);

    // 终态后不再计入
    startSubagentRunsWatch();
    emitActivity!(ID, {
      kind: "status",
      status: "completed",
      turns: 1,
      toolCalls: 0,
      report: "done",
      canResume: true,
      at: Date.now(),
    });
    expect(countRunningDetachedRuns()).toBe(before);
  });
});

describe("会话归属（胶囊计数）", () => {
  const SESS_A = "sess-aaaaaaaa";
  const SESS_B = "sess-bbbbbbbb";

  test("chunk 带 sessionId 时记入会话索引；其他会话不串", () => {
    const ID_A = "aaaa0000-0000-0000-0000-000000000001";
    const ID_B = "bbbb0000-0000-0000-0000-000000000002";
    applyDelegationChunk(
      { toolCallId: "tc-sess-a", delegationId: ID_A, agentName: "A", mode: "detached" },
      SESS_A,
    );
    applyDelegationChunk(
      { toolCallId: "tc-sess-b", delegationId: ID_B, agentName: "B" },
      SESS_B,
    );

    const summaryA = subagentSessionSummaryForTest(SESS_A);
    expect(summaryA.total).toBe(1);
    expect(summaryA.running).toBe(1);
    expect(summaryA.detachedRunning).toBe(1);
    const summaryB = subagentSessionSummaryForTest(SESS_B);
    expect(summaryB.total).toBe(1);
    expect(summaryB.detachedRunning).toBe(0); // 未带 mode = attached

    // 未归属的委派（旧调用方不传 sid）不进任何会话
    const runsListA = subagentSessionRunsForTest(SESS_A);
    expect(runsListA.map((r) => r.delegationId)).toEqual([ID_A]);
    expect(runsListA[0]!.agentName).toBe("A");
  });

  test("结算帧翻转载态；汇总引用稳定（数值不变返回同一对象）", () => {
    const ID = "cccc0000-0000-0000-0000-000000000003";
    applyDelegationChunk(
      { toolCallId: "tc-sess-c", delegationId: ID, agentName: "C" },
      SESS_A,
    );
    expect(subagentSessionSummaryForTest(SESS_A).running).toBe(2);

    startSubagentRunsWatch();
    emitActivity!(ID, {
      kind: "status",
      status: "completed",
      turns: 1,
      toolCalls: 0,
      report: "done",
      at: Date.now(),
    });
    const settled = subagentSessionSummaryForTest(SESS_A);
    expect(settled.running).toBe(1);
    expect(settled.detachedRunning).toBe(1);
    // 引用稳定：同一数值返回缓存对象（胶囊不随无关批次重渲）
    expect(subagentSessionSummaryForTest(SESS_A)).toBe(settled);
  });

  test("别名条目迁移（前缀水合）后会话索引跟着搬到 canonical", async () => {
    const ALIAS = "dddd0000";
    const CANON = "dddd0000-0000-0000-0000-000000000004";
    applyDelegationChunk(
      { toolCallId: "tc-sess-d", delegationId: ALIAS, agentName: "D" },
      SESS_A,
    );
    snapshotResponses.set(
      ALIAS,
      snapshot(CANON, { delegationId: CANON, agentName: "D", status: "running" }),
    );
    await hydrateSubagentSnapshot(ALIAS);
    const runsList = subagentSessionRunsForTest(SESS_A);
    expect(runsList.some((r) => r.delegationId === CANON)).toBe(true);
    expect(runsList.some((r) => r.delegationId === ALIAS)).toBe(false);
  });
});
