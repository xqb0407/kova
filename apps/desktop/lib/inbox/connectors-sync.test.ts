import { afterAll, afterEach, expect, test } from "bun:test";

/**
 * 收件箱手动刷新「真拉」：对启用连接器并发调 inbox_connectors_sync，
 * 停用的不拉；单个失败不影响其余，也不把异常抛给调用方。
 * 用真实 preload 形状的 window.kovaHost 垫片，不 mock desktop-bridge 别名模块
 * （别名模块 restore 跨文件不可靠，见 lib/testing/mock-module.ts 头注）。
 */

type InvokeResult = { ok: boolean; value?: unknown; error?: string };

const calls: Array<{ cmd: string; id?: string }> = [];

/** 首屏来源快照；用例按需改成「两个都启用」验证单点失败 */
let connectorList = [
  { id: "gh", provider: "github", enabled: true },
  { id: "gl-paused", provider: "gitlab", enabled: false },
];

const fakeInvoke = async (
  cmd: string,
  args?: Record<string, unknown>,
): Promise<InvokeResult> => {
  const id = typeof args?.id === "string" ? args.id : undefined;
  calls.push({ cmd, ...(id ? { id } : {}) });
  if (cmd === "inbox_connectors_list") {
    return { ok: true, value: { connectors: connectorList, statuses: [] } };
  }
  if (cmd === "inbox_connectors_sync") {
    if (id === "boom") return { ok: false, error: "sync failed" };
    return {
      ok: true,
      value: { status: { id, state: "idle" }, added: 1, items: 1 },
    };
  }
  return { ok: false, error: `unexpected cmd: ${cmd}` };
};

const fakeHost = { invoke: fakeInvoke, eventsOn: () => {}, channelsOn: () => {} };

// 垫 shim 期间替换全局 window：bun test 同进程跨文件，必须按原描述符还原，
// 否则假 host 会泄漏给后续测试文件（同 desktop-env.test.ts 的处理方式）
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
Object.defineProperty(globalThis, "window", {
  value: { __KOVA_DESKTOP__: {}, kovaHost: fakeHost },
  writable: true,
  configurable: true,
});

const connectors = await import("@/lib/inbox/connectors");

afterEach(() => {
  calls.length = 0;
  connectorList = [
    { id: "gh", provider: "github", enabled: true },
    { id: "gl-paused", provider: "gitlab", enabled: false },
  ];
  connectors.resetInboxConnectorsForTest();
});

afterAll(() => {
  if (originalWindow) {
    Object.defineProperty(globalThis, "window", originalWindow);
  } else {
    delete (globalThis as { window?: unknown }).window;
  }
});

test("手动刷新只同步启用中的连接器", async () => {
  await connectors.syncEnabledInboxConnectors();
  expect(calls[0]?.cmd).toBe("inbox_connectors_list");
  const synced = calls.filter((call) => call.cmd === "inbox_connectors_sync");
  expect(synced.map((call) => call.id)).toEqual(["gh"]);
});

test("单个连接器同步失败不抛出，也不挡其它连接器", async () => {
  connectors.resetInboxConnectorsForTest();
  connectorList = [
    { id: "gh", provider: "github", enabled: true },
    { id: "boom", provider: "gitlab", enabled: true },
  ];
  await expect(connectors.syncEnabledInboxConnectors()).resolves.toBeUndefined();
  const synced = calls
    .filter((call) => call.cmd === "inbox_connectors_sync")
    .map((call) => call.id);
  expect(synced.sort()).toEqual(["boom", "gh"]);
});

test("进行中的一轮被复用，连点不叠加请求", async () => {
  const first = connectors.syncEnabledInboxConnectors();
  const second = connectors.syncEnabledInboxConnectors();
  await Promise.all([first, second]);
  const synced = calls.filter((call) => call.cmd === "inbox_connectors_sync");
  expect(synced).toHaveLength(1);
});

test("冷却窗口内再点不再触发上游同步", async () => {
  await connectors.syncEnabledInboxConnectors();
  const afterFirst = calls.length;
  await connectors.syncEnabledInboxConnectors();
  expect(calls.length).toBe(afterFirst);
});

test("非桌面壳不发任何 IPC（浏览器预览走纯 list_inbox）", async () => {
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  const mark = win.__KOVA_DESKTOP__;
  delete win.__KOVA_DESKTOP__;
  try {
    await connectors.syncEnabledInboxConnectors();
    expect(calls).toHaveLength(0);
  } finally {
    win.__KOVA_DESKTOP__ = mark;
  }
});
