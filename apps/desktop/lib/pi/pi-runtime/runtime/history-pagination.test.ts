import { describe, expect, test } from "bun:test";
import { HISTORY_PAGE_SIZE, PiThreadController } from "./ThreadController";
import type { PiClient, PiThreadSnapshot } from "../types";

const userRow = (seq: number) => ({
  role: "user",
  content: `u-${seq}`,
  __seq: seq,
  timestamp: 1000 + seq,
});
const assistantRow = (seq: number) => ({
  role: "assistant",
  content: [{ type: "text", text: `a-${seq}` }],
  stopReason: "stop",
  timestamp: 1000 + seq,
  __seq: seq,
});

const range = (from: number, to: number) => {
  const rows: Array<ReturnType<typeof userRow> | ReturnType<typeof assistantRow>> = [];
  for (let seq = from; seq <= to; seq += 1) {
    rows.push(seq % 2 === 0 ? userRow(seq) : assistantRow(seq));
  }
  return rows;
};

const snap = (
  messages: unknown[],
  meta: { firstSeq?: number; lastSeq?: number; hasMore?: boolean; incremental?: boolean; afterSeq?: number; baseSeq?: number },
): PiThreadSnapshot =>
  ({
    metadata: { id: "t1", status: "idle" },
    messages,
    ...meta,
  }) as unknown as PiThreadSnapshot;

const makeClient = () => {
  const plans: Array<{ beforeSeq: number; tail?: number; snapshot: PiThreadSnapshot }> = [];
  let getThreadInput: { tail?: number } | undefined;
  const client = {
    getThread: async (_id: string, input?: { tail?: number }) => {
      getThreadInput = input;
      return snap(range(100, 119), {
        firstSeq: 100,
        lastSeq: 119,
        hasMore: true,
      });
    },
    getThreadPage: async (
      _id: string,
      input: { beforeSeq: number; tail?: number },
    ) => {
      const plan = plans.shift();
      if (!plan) throw new Error(`unexpected getThreadPage beforeSeq=${input.beforeSeq}`);
      expect(input.beforeSeq).toBe(plan.beforeSeq);
      expect(input.tail).toBe(plan.tail);
      return plan.snapshot;
    },
    subscribe: () => () => {},
  };
  return {
    client: client as unknown as PiClient,
    plans,
    getThreadInput: () => getThreadInput,
  };
};

describe("ThreadController 历史分页", () => {
  test("冷开只取尾窗；逐页上翻前置到 olderMessages；历史完整后不再提示", async () => {
    const stub = makeClient();
    const controller = new PiThreadController(stub.client, "t1");

    await controller.load();
    expect(stub.getThreadInput()).toEqual({ tail: HISTORY_PAGE_SIZE });
    expect(controller.getState().messages.map((m) => (m as { __seq?: number }).__seq)).toEqual(
      range(100, 119).map((m) => m.__seq),
    );
    expect(controller.getState().historyHasMore).toBe(true);
    expect(controller.getProjectedMessages()).toHaveLength(20);

    stub.plans.push({
      beforeSeq: 100,
      tail: HISTORY_PAGE_SIZE,
      snapshot: snap(range(80, 99), { firstSeq: 80, lastSeq: 99, hasMore: true }),
    });
    await controller.loadOlderHistory();
    expect(controller.getState().olderMessages.map((m) => (m as { __seq?: number }).__seq)).toEqual(
      range(80, 99).map((m) => m.__seq),
    );
    expect(controller.getState().historyHasMore).toBe(true);
    expect(controller.getState().historyLoading).toBe(false);
    const projected = controller.getProjectedMessages();
    expect(projected).toHaveLength(40);
    expect(projected[0]!.id).toBe("pi-msg:80");

    // 再翻一页：游标必须取 olderMessages 的最早行（80），而不是尾窗首行 100
    stub.plans.push({
      beforeSeq: 80,
      tail: HISTORY_PAGE_SIZE,
      snapshot: snap(range(0, 79), { firstSeq: 0, lastSeq: 79, hasMore: false }),
    });
    await controller.loadOlderHistory();
    expect(controller.getState().olderMessages).toHaveLength(100);
    expect(
      controller.getState().olderMessages.map((m) => (m as { __seq?: number }).__seq),
    ).toEqual(range(0, 99).map((m) => m.__seq));
    expect(controller.getState().historyHasMore).toBe(false);
    const allProjected = controller.getProjectedMessages();
    expect(allProjected).toHaveLength(120);
    expect(allProjected[0]!.id).toBe("pi-msg:0");
    expect(allProjected[100]!.id).toBe("pi-msg:100");

    // 尾窗刷新仍带 hasMore=true（服务端相对本窗），但本地已完整加载：不再提示
    await controller.refresh();
    expect(controller.getState().historyHasMore).toBe(false);
    expect(controller.getState().olderMessages).toHaveLength(100);
    expect(controller.getProjectedMessages()).toHaveLength(120);
  });

  test("分页后增量快照只并入新行，旧页保留；加载中重复调用不并发", async () => {
    const stub = makeClient();
    const controller = new PiThreadController(stub.client, "t1");
    await controller.load();

    let resolvePage: ((s: PiThreadSnapshot) => void) | undefined;
    const pagePromise = new Promise<PiThreadSnapshot>((r) => {
      resolvePage = r;
    });
    let pageCalls = 0;
    (stub.client as unknown as { getThreadPage: unknown }).getThreadPage = async (
      _id: string,
      input: { beforeSeq?: number; tail?: number },
    ) => {
      pageCalls += 1;
      expect(input.beforeSeq).toBe(100);
      return pagePromise;
    };
    const first = controller.loadOlderHistory();
    expect(controller.getState().historyLoading).toBe(true);
    await controller.loadOlderHistory(); // 在途 no-op
    expect(pageCalls).toBe(1);
    resolvePage!(
      snap(range(80, 99), { firstSeq: 80, lastSeq: 99, hasMore: true }),
    );
    await first;
    expect(controller.getState().historyLoading).toBe(false);

    // 增量快照：只带新行 120，旧页 (80..99) 与尾窗保留
    const incremental = snap([userRow(120)], {
      incremental: true,
      afterSeq: 119,
      baseSeq: 119,
      firstSeq: 120,
      lastSeq: 120,
      hasMore: false,
    });
    controller.connect({ includeSnapshot: false });
    // 直接走控制器事件入口验证合并（与客户端 dispatch 同形）
    (controller as unknown as { dispatch(e: unknown): void }).dispatch({
      type: "snapshot",
      threadId: "t1",
      seq: 120,
      snapshot: incremental,
    });
    expect(controller.getState().olderMessages).toHaveLength(20);
    expect(controller.getState().messages.map((m) => (m as { __seq?: number }).__seq)).toEqual([
      ...range(100, 119).map((m) => m.__seq),
      120,
    ]);
    expect(controller.getState().historyHasMore).toBe(true);
    expect(controller.getProjectedMessages()).toHaveLength(41);
    controller.dispose();
  });
});
