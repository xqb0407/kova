import { afterEach, expect, test } from "bun:test";
import { peekPiChannel, setPiChannel, type PiChannel } from "@/lib/pi/pi-channel";
import {
  getInboxSnapshot,
  loadInboxDetail,
  refreshInbox,
  resetInboxStoreForTest,
  updateInboxItems,
} from "./inbox-store";

const previous = peekPiChannel();
afterEach(() => { resetInboxStoreForTest(); setPiChannel(previous); });

for (const staleFails of [false, true]) {
  test(`A → B → A ignores the first A's late ${staleFails ? "error" : "success"}`, async () => {
    const waits: Array<(value: unknown) => void> = [];
    setPiChannel({ request: () => new Promise((resolve) => waits.push(resolve)) } as unknown as PiChannel);
    const loads = [loadInboxDetail("A"), loadInboxDetail("B"), loadInboxDetail("A")];
    const answer = (version: string) => ({ type: "inbox_item", item: { id: "A" }, detail: { version } });
    waits[2]!(answer("current"));
    await loads[2];
    waits[0]!(staleFails ? { type: "error", errorText: "stale failure" } : answer("obsolete"));
    waits[1]!(answer("other"));
    await Promise.all(loads);
    expect(getInboxSnapshot().detail).toMatchObject({ version: "current" } as never);
    expect(getInboxSnapshot().detailError).toBeNull();
  });
}

test("opening a cached item keeps an independent list refresh error visible", async () => {
  setPiChannel({ request: async (p: { type: string }) => p.type === "list_inbox"
    ? { type: "error", errorText: "list offline" }
    : { type: "inbox_item", item: { id: "A" }, detail: null } } as unknown as PiChannel);
  await refreshInbox();
  await loadInboxDetail("A");
  expect(getInboxSnapshot().error).toBe("list offline");
});

test("批量更新超过协议上限时按 100 条分批", async () => {
  const chunks: number[] = [];
  const counts = {
    needsAction: 0,
    unread: 0,
    attention: 0,
    unreadAttention: 0,
    history: 0,
    open: 0,
    done: 0,
    archived: 0,
  };
  setPiChannel({
    request: async (p: { type: string; itemIds?: string[] }) => {
      if (p.type === "inbox_update") {
        chunks.push(p.itemIds?.length ?? 0);
        return { type: "inbox_updated", itemIds: p.itemIds ?? [], counts };
      }
      if (p.type === "list_inbox") {
        return { type: "inbox", items: [], counts };
      }
      return { type: "error", errorText: "unexpected request" };
    },
  } as unknown as PiChannel);

  const ids = Array.from({ length: 250 }, (_, index) => `item:${index}`);
  await updateInboxItems(ids, { read: true });
  expect(chunks).toEqual([100, 100, 50]);
});
