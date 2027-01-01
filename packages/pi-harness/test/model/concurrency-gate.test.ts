import { afterEach, describe, expect, test } from "bun:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createProviderRetryStream } from "../../src/model/provider-retry";
import {
  acquireModelRequestSlot,
  getMaxActiveModelRequests,
  modelRequestConcurrencySnapshot,
  modelRequestGateSnapshotForSession,
  resetModelRequestGateForTest,
  setMaxActiveModelRequestsForTest,
} from "../../src/model/concurrency-gate";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

afterEach(() => {
  resetModelRequestGateForTest();
  delete process.env.PI_MAX_ACTIVE_TURNS;
});

describe("模型请求并发闸门", () => {
  test("默认不限制并发（不排队）；仅显式设置 PI_MAX_ACTIVE_TURNS 正整数才启用闸门", () => {
    delete process.env.PI_MAX_ACTIVE_TURNS;
    expect(getMaxActiveModelRequests()).toBe(Number.POSITIVE_INFINITY);
    process.env.PI_MAX_ACTIVE_TURNS = "3";
    expect(getMaxActiveModelRequests()).toBe(3);
    process.env.PI_MAX_ACTIVE_TURNS = "off";
    expect(getMaxActiveModelRequests()).toBe(Number.POSITIVE_INFINITY);
    process.env.PI_MAX_ACTIVE_TURNS = "0";
    expect(getMaxActiveModelRequests()).toBe(Number.POSITIVE_INFINITY);
    process.env.PI_MAX_ACTIVE_TURNS = "garbage";
    expect(getMaxActiveModelRequests()).toBe(Number.POSITIVE_INFINITY);
    delete process.env.PI_MAX_ACTIVE_TURNS;
    expect(getMaxActiveModelRequests()).toBe(Number.POSITIVE_INFINITY);
  });

  test("默认状态下 acquire 直接放行且不占计数", async () => {
    delete process.env.PI_MAX_ACTIVE_TURNS;
    resetModelRequestGateForTest();
    const releases = await Promise.all(
      Array.from({ length: 64 }, () => acquireModelRequestSlot()),
    );
    expect(releases).toHaveLength(64);
    expect(modelRequestConcurrencySnapshot()).toEqual({
      active: 0,
      queued: 0,
      limit: Number.POSITIVE_INFINITY,
    });
    for (const r of releases) r();
  });

  test("超出上限排队，按 FIFO 放行，release 幂等", async () => {
    setMaxActiveModelRequestsForTest(2);
    const r1 = await acquireModelRequestSlot();
    const r2 = await acquireModelRequestSlot();
    expect(modelRequestConcurrencySnapshot()).toEqual({ active: 2, queued: 0, limit: 2 });

    let thirdGranted = false;
    const p3 = acquireModelRequestSlot().then((release) => {
      thirdGranted = true;
      return release;
    });
    const order: number[] = [];
    const p4 = acquireModelRequestSlot().then((release) => {
      order.push(4);
      return release;
    });
    await tick();
    expect(thirdGranted).toBe(false);

    r1();
    r1(); // 重复 release 不应多放行
    const r3 = await p3;
    await tick();
    expect(thirdGranted).toBe(true);
    expect(order).toEqual([]);
    expect(modelRequestConcurrencySnapshot().active).toBe(2);

    r2();
    const r4 = await p4;
    expect(order).toEqual([4]);
    r3();
    r4();
    expect(modelRequestConcurrencySnapshot()).toEqual({ active: 0, queued: 0, limit: 2 });
  });

  test("排队中 signal 中止：立即移出队列并 reject AbortError，不占槽", async () => {
    setMaxActiveModelRequestsForTest(1);
    const r1 = await acquireModelRequestSlot();
    const ac = new AbortController();
    const p2 = acquireModelRequestSlot(ac.signal);
    const p3 = acquireModelRequestSlot();
    ac.abort();
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    expect(modelRequestConcurrencySnapshot().queued).toBe(1);
    r1();
    const r3 = await p3;
    expect(modelRequestConcurrencySnapshot()).toEqual({ active: 1, queued: 0, limit: 1 });
    r3();
    expect(modelRequestConcurrencySnapshot().active).toBe(0);
  });

  test("已中止的 signal 立即拒绝；关闭闸门时不限流", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(acquireModelRequestSlot(ac.signal)).rejects.toMatchObject({ name: "AbortError" });
    setMaxActiveModelRequestsForTest(null);
    const releases: Array<() => void> = [];
    for (let i = 0; i < 20; i += 1) releases.push(await acquireModelRequestSlot());
    // 关闭闸门时直接放行、零计数（不占位/不排队）
    expect(modelRequestConcurrencySnapshot()).toEqual({
      active: 0,
      queued: 0,
      limit: Number.POSITIVE_INFINITY,
    });
    for (const r of releases) r();
    expect(modelRequestConcurrencySnapshot().active).toBe(0);
  });

  test("上限调大时立即唤醒排队者", async () => {
    setMaxActiveModelRequestsForTest(1);
    const r1 = await acquireModelRequestSlot();
    const p2 = acquireModelRequestSlot();
    setMaxActiveModelRequestsForTest(2);
    const r2 = await p2;
    expect(modelRequestConcurrencySnapshot()).toEqual({ active: 2, queued: 0, limit: 2 });
    r1();
    r2();
  });
});

describe("provider 重试流与全局闸门集成", () => {
  test("等待槽位后才发起 provider 流，流结束后释放槽", async () => {
    setMaxActiveModelRequestsForTest(1);
    const hold = await acquireModelRequestSlot();
    let createCalls = 0;
    const stream = createProviderRetryStream(
      { provider: "p", id: "m" } as never,
      { messages: [] } as never,
      {} as never,
      () => {
        createCalls += 1;
        const inner = createAssistantMessageEventStream();
        const message = {
          role: "assistant",
          api: "openai-completions",
          provider: "p",
          model: "m",
          content: [{ type: "text", text: "ok" }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        } as never;
        queueMicrotask(() => {
          inner.push({ type: "start", partial: message } as never);
          inner.push({ type: "done", reason: "stop", message } as never);
          inner.end(message as never);
        });
        return inner;
      },
      { claim: () => undefined, headers: () => undefined },
    );
    const events: string[] = [];
    const consuming = (async () => {
      for await (const event of stream) events.push(event.type);
    })();
    await tick();
    expect(createCalls).toBe(0);
    expect(modelRequestConcurrencySnapshot()).toEqual({ active: 1, queued: 1, limit: 1 });
    hold();
    await consuming;
    expect(createCalls).toBe(1);
    expect(events).toContain("start");
    expect(modelRequestConcurrencySnapshot().active).toBe(0);
  });
});

describe("模型请求闸门按会话观测", () => {
  test("入队/位置变化/放行/取消都回调，快照可按会话查询", async () => {
    setMaxActiveModelRequestsForTest(1);
    const events: Array<{ queued: boolean; position: number | null }> = [];
    const hold = await acquireModelRequestSlot(undefined, { sessionId: "s0" });
    const p1 = acquireModelRequestSlot(undefined, {
      sessionId: "s1",
      onQueuedChange: (info) =>
        events.push({ queued: info.queued, position: info.position }),
    });
    const p2 = acquireModelRequestSlot(undefined, { sessionId: "s2" });
    expect(modelRequestGateSnapshotForSession("s1")).toMatchObject({
      queued: true,
      position: 1,
      active: 1,
      queuedTotal: 2,
      limit: 1,
    });
    expect(modelRequestGateSnapshotForSession("s2")).toMatchObject({
      queued: true,
      position: 2,
    });

    // 取消一个排队者：从队列移除并回调 queued=false
    const ac = new AbortController();
    const abortEvents: Array<{ queued: boolean; position: number | null }> = [];
    const pAbort = acquireModelRequestSlot(ac.signal, {
      sessionId: "s3",
      onQueuedChange: (info) =>
        abortEvents.push({ queued: info.queued, position: info.position }),
    });
    ac.abort();
    await expect(pAbort).rejects.toMatchObject({ name: "AbortError" });
    expect(abortEvents[0]).toEqual({ queued: true, position: 3 });
    expect(abortEvents.at(-1)).toEqual({ queued: false, position: null });
    expect(modelRequestGateSnapshotForSession("s3").queued).toBe(false);
    expect(modelRequestGateSnapshotForSession("s2").position).toBe(2);

    // 放行 s1：s2 前进到第 1 位；s1 收到 queued=false
    hold();
    const release1 = await p1;
    expect(modelRequestGateSnapshotForSession("s1").queued).toBe(false);
    expect(modelRequestGateSnapshotForSession("s2")).toMatchObject({
      queued: true,
      position: 1,
    });
    release1();
    const release2 = await p2;
    expect(modelRequestGateSnapshotForSession("s2").queued).toBe(false);
    release2();
    expect(events[0]).toEqual({ queued: true, position: 1 });
    expect(events.at(-1)).toEqual({ queued: false, position: null });
  });
});
