import { afterEach, expect, test } from "bun:test";
import { peekPiChannel, setPiChannel, type PiChannel } from "@/lib/pi/pi-channel";
import { getInboxSnapshot, loadInboxDetail, refreshInbox, resetInboxStoreForTest } from "./inbox-store";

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
