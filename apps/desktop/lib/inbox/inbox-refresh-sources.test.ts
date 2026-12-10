import { afterAll, afterEach, expect, test } from "bun:test";
import { peekPiChannel, setPiChannel, type PiChannel } from "@/lib/pi/pi-channel";

/**
 * 手动刷新顺序回归：列表重读必须先发，不能被慢的上游同步阻塞。
 * 用真实 preload 形状的 window.kovaHost 垫片 + 挂起的 inbox_connectors_sync；
 * 全局 window/channel 都按原值还原（bun test 同进程跨文件）。
 */

const EMPTY_COUNTS = {
  needsAction: 0,
  unread: 0,
  attention: 0,
  unreadAttention: 0,
  history: 0,
  open: 0,
  done: 0,
  archived: 0,
};

type InvokeResult = { ok: boolean; value?: unknown; error?: string };

/** 放行挂起的同步；null = 同步尚未走到 invoke */
let syncRelease: (() => void) | null = null;

const fakeInvoke = async (
  cmd: string,
  args?: Record<string, unknown>,
): Promise<InvokeResult> => {
  if (cmd === "inbox_connectors_list") {
    return {
      ok: true,
      value: {
        connectors: [{ id: "gh", provider: "github", enabled: true }],
        statuses: [],
      },
    };
  }
  if (cmd === "inbox_connectors_sync") {
    return new Promise<InvokeResult>((resolve) => {
      syncRelease = () =>
        resolve({
          ok: true,
          value: {
            status: { id: args?.id, state: "idle" },
            added: 0,
            items: 0,
          },
        });
    });
  }
  return { ok: false, error: `unexpected cmd: ${cmd}` };
};

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
Object.defineProperty(globalThis, "window", {
  value: {
    __KOVA_DESKTOP__: {},
    kovaHost: {
      invoke: fakeInvoke,
      eventsOn: () => {},
      channelsOn: () => {},
    },
  },
  writable: true,
  configurable: true,
});

const listRequests: string[] = [];
const previousChannel = peekPiChannel();
setPiChannel({
  request: async (payload: unknown) => {
    const type = (payload as { type?: string } | null)?.type ?? "";
    if (type === "list_inbox") {
      listRequests.push(type);
      return { type: "inbox", items: [], counts: EMPTY_COUNTS };
    }
    return { type: "error", errorText: `unexpected request: ${type}` };
  },
} as unknown as PiChannel);

const store = await import("@/lib/inbox/inbox-store");
const connectors = await import("@/lib/inbox/connectors");

afterEach(() => {
  // 同步结束会写冷却时间戳（模块级单例）：不清会让后续文件的用例被冷却吞掉
  store.resetInboxStoreForTest();
  connectors.resetInboxConnectorsForTest();
  syncRelease = null;
  listRequests.length = 0;
});

afterAll(() => {
  setPiChannel(previousChannel);
  if (originalWindow) {
    Object.defineProperty(globalThis, "window", originalWindow);
  } else {
    delete (globalThis as { window?: unknown }).window;
  }
});

test("列表重读先发，慢同步不阻塞", async () => {
  store.resetInboxStoreForTest();
  connectors.resetInboxConnectorsForTest();
  syncRelease = null;
  listRequests.length = 0;

  const pending = store.refreshInboxWithSources();

  // 上游同步还挂在 invoke 上：list_inbox 已经先发出去了
  expect(listRequests).toHaveLength(1);
  expect(syncRelease).toBeNull();

  // 等连接器首屏快照 + 同步 invoke 走到挂起点
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(syncRelease).not.toBeNull();

  syncRelease!();
  await pending;
});
