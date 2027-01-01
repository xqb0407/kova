import { afterEach, describe, expect, test } from "bun:test";
import {
  acquireModelRequestSlot,
  modelRequestGateSnapshotForSession,
  resetModelRequestGateForTest,
  setMaxActiveModelRequestsForTest,
  tryAcquireModelRequestSlot,
} from "../../src/model/concurrency-gate";
import { optimizeDraftPrompt } from "../../src/sessions/prompt-optimize";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

afterEach(() => {
  resetModelRequestGateForTest();
  delete process.env.PI_MAX_ACTIVE_TURNS;
});

describe("模型请求闸门优先级与缓存保活入口", () => {
  test("high 插到普通请求之前、low 排到最后，同优先级保持 FIFO", async () => {
    setMaxActiveModelRequestsForTest(1);
    const hold = await acquireModelRequestSlot(undefined, {
      sessionId: "s0",
      priority: "normal",
    });
    const order: string[] = [];
    const track = (label: string, priority?: "high" | "normal" | "low") =>
      acquireModelRequestSlot(undefined, { sessionId: label, priority }).then(
        (release) => {
          order.push(label);
          return release;
        },
      );
    const pLow = track("low", "low");
    const pNormal = track("normal", "normal");
    const pHigh1 = track("high1", "high");
    const pHigh2 = track("high2", "high");
    await tick();
    // 排队位置按实际队列顺序现算
    expect(modelRequestGateSnapshotForSession("high1").position).toBe(1);
    expect(modelRequestGateSnapshotForSession("high2").position).toBe(2);
    expect(modelRequestGateSnapshotForSession("normal").position).toBe(3);
    expect(modelRequestGateSnapshotForSession("low").position).toBe(4);

    hold();
    const r1 = await pHigh1;
    expect(order).toEqual(["high1"]);
    r1();
    const r2 = await pHigh2;
    expect(order).toEqual(["high1", "high2"]);
    r2();
    const r3 = await pNormal;
    expect(order).toEqual(["high1", "high2", "normal"]);
    r3();
    const r4 = await pLow;
    expect(order).toEqual(["high1", "high2", "normal", "low"]);
    r4();
    expect(modelRequestGateSnapshotForSession("s0").active).toBe(0);
  });

  test("tryAcquire 只在闸门空闲时立即放行，忙时返回 null 不排队", async () => {
    setMaxActiveModelRequestsForTest(1);
    const idle = tryAcquireModelRequestSlot();
    expect(idle).not.toBeNull();
    expect(tryAcquireModelRequestSlot()).toBeNull();
    // 有排队者时即使有空位也不能插队（空闲判断含 waiters.length === 0）
    idle!();
    const hold = await acquireModelRequestSlot(undefined, { sessionId: "s0" });
    const queued = acquireModelRequestSlot(undefined, { sessionId: "s1" });
    await tick();
    expect(tryAcquireModelRequestSlot()).toBeNull();
    hold();
    const rQueued = await queued;
    expect(tryAcquireModelRequestSlot()).toBeNull();
    rQueued();
    const after = tryAcquireModelRequestSlot();
    expect(after).not.toBeNull();
    after!();
    const ac = new AbortController();
    ac.abort();
    expect(tryAcquireModelRequestSlot(ac.signal)).toBeNull();
  });

  test("放行/取消前面的请求后，后面等待者的队列位置会合并刷新", async () => {
    setMaxActiveModelRequestsForTest(1);
    const hold = await acquireModelRequestSlot(undefined, { sessionId: "s0" });
    const s1Events: Array<{ queued: boolean; position: number | null }> = [];
    const s2Events: Array<{ queued: boolean; position: number | null }> = [];
    const p1 = acquireModelRequestSlot(undefined, {
      sessionId: "s1",
      onQueuedChange: (info) =>
        s1Events.push({ queued: info.queued, position: info.position }),
    });
    const p2 = acquireModelRequestSlot(undefined, {
      sessionId: "s2",
      onQueuedChange: (info) =>
        s2Events.push({ queued: info.queued, position: info.position }),
    });
    expect(s2Events.at(-1)).toEqual({ queued: true, position: 2 });
    hold();
    const r1 = await p1;
    await delay(60);
    // s1 放行后 s2 的排位从第 2 位刷新到第 1 位
    expect(s2Events.at(-1)).toEqual({ queued: true, position: 1 });
    r1();
    const r2 = await p2;
    expect(s2Events.at(-1)).toEqual({ queued: false, position: null });
    r2();
  });

  test("优化请求走闸门：排队期间不发起流，释放后完成并归还槽位", async () => {
    setMaxActiveModelRequestsForTest(1);
    const hold = await acquireModelRequestSlot(undefined, { sessionId: "other" });
    let streamCalls = 0;
    const p = optimizeDraftPrompt(
      (_model, _ctx, options) => {
        streamCalls += 1;
        return (async function* () {
          yield { type: "text_delta", delta: "优化后的指令" };
          yield { type: "done", reason: "stop" };
          options?.signal?.throwIfAborted?.();
        })();
      },
      { provider: "p", id: "m" } as never,
      "帮我检查这个项目",
    );
    await tick();
    expect(streamCalls).toBe(0);
    hold();
    const outcome = await p;
    expect(streamCalls).toBe(1);
    expect(outcome).toEqual({ ok: true, text: "优化后的指令", chipCount: 0 });
    expect(modelRequestGateSnapshotForSession("other").active).toBe(0);
  });
});

/**
 * 模拟 prompt cache TTL 的后端：每次请求读取该会话前缀缓存的最后写入时刻，
 * 超过 TTL 则 cacheRead=0（全价重算），未超则整段命中并刷新写入时刻。
 * 并发请求经过真实全局闸门排队，用来验证「队列等待 > TTL 时命中率归零」。
 */
async function simulateCacheTtlQueue(opts: {
  limit: number;
  ttlMs: number;
  sessions?: number;
  streamMs?: number;
}) {
  const { limit, ttlMs, sessions = 4, streamMs = 80 } = opts;
  process.env.PI_MAX_ACTIVE_TURNS = String(limit);
  resetModelRequestGateForTest();
  const promptTokens = 1000;
  const warmAt = Date.now();
  const lastWriteAt = new Map<number, number>(
    Array.from({ length: sessions }, (_, i) => [i, warmAt]),
  );
  let active = 0;
  let maxActive = 0;
  const cacheReads: number[] = new Array(sessions).fill(0);

  await Promise.all(
    Array.from({ length: sessions }, async (_, session) => {
      const release = await acquireModelRequestSlot(undefined, {
        sessionId: `s-${session}`,
      });
      active += 1;
      maxActive = Math.max(maxActive, active);
      const startedAt = Date.now();
      const hit = startedAt - (lastWriteAt.get(session) ?? 0) <= ttlMs;
      cacheReads[session] = hit ? promptTokens : 0;
      await delay(streamMs);
      lastWriteAt.set(session, Date.now());
      active -= 1;
      release();
    }),
  );

  return {
    maxActive,
    cacheReads,
    hits: cacheReads.filter((n) => n > 0).length,
    misses: cacheReads.filter((n) => n === 0).length,
  };
}

describe("闸门排队与 prompt cache TTL（mock 验证）", () => {
  test("PI_MAX_ACTIVE_TURNS=2 时：排队超过 TTL 的两个会话缓存 miss，先跑的命中", async () => {
    const out = await simulateCacheTtlQueue({ limit: 2, ttlMs: 30 });
    expect(out.maxActive).toBe(2);
    expect(out.cacheReads).toEqual([1000, 1000, 0, 0]);
    expect(out.hits).toBe(2);
    expect(out.misses).toBe(2);
  });

  test("same TTL 下上限=4 不排队：四个会话全部命中", async () => {
    const out = await simulateCacheTtlQueue({ limit: 4, ttlMs: 30 });
    expect(out.maxActive).toBe(4);
    expect(out.cacheReads).toEqual([1000, 1000, 1000, 1000]);
  });

  test("TTL 足够长时排队也不 miss（说明 miss 来自等待超过 TTL，不是闸门本身）", async () => {
    const out = await simulateCacheTtlQueue({ limit: 2, ttlMs: 1000 });
    expect(out.maxActive).toBe(2);
    expect(out.cacheReads).toEqual([1000, 1000, 1000, 1000]);
  });

  test("PI_MAX_ACTIVE_TURNS=4 环境变量：8 个请求最多 4 个同时活跃", async () => {
    process.env.PI_MAX_ACTIVE_TURNS = "4";
    resetModelRequestGateForTest();
    let active = 0;
    let maxActive = 0;
    const jobs = Array.from({ length: 8 }, async () => {
      const release = await acquireModelRequestSlot();
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(20);
      active -= 1;
      release();
    });
    await Promise.all(jobs);
    expect(maxActive).toBe(4);
    expect(modelRequestGateSnapshotForSession("x").active).toBe(0);
  });
});
