import { describe, expect, test } from "bun:test";
import {
  NETWORK_URL_MAX_CHARS,
  clearNetworkEntries,
  networkEntries,
  recordNetworkEvent,
} from "../main/browser-network";

/** 每个标签有独立的 guest（WebContents），桶按 guest 分：这里用两个空对象代表两个 tab。 */
const tabA = () => ({ name: "tab-a" });
const tabB = () => ({ name: "tab-b" });

const request = (host: object, requestId: string, url = `https://example.com/${requestId}`) => {
  recordNetworkEvent(host, "Network.requestWillBeSent", {
    requestId,
    type: "Fetch",
    request: { method: "GET", url },
  });
};

describe("browser-network 摘要缓冲", () => {
  test("超过上限丢最旧、留最新", () => {
    const host = tabA();
    for (let i = 0; i < 500; i += 1) request(host, `r${i}`);
    const entries = networkEntries(host);
    expect(entries.length).toBeGreaterThan(0);
    // 上限是 200 条（MAX_NETWORK_ENTRIES）：超出部分从头部滚掉
    expect(entries.length).toBeLessThanOrEqual(200);
    // 最新的一定还在，最早的一定已被丢弃
    expect(entries[entries.length - 1].requestId).toBe("r499");
    expect(entries.some((entry) => entry.requestId === "r0")).toBe(false);
  });

  test("按标签归属：各自的缓冲互不串", () => {
    const a = tabA();
    const b = tabB();
    request(a, "a1", "https://a.example.com/1");
    request(b, "b1", "https://b.example.com/1");
    request(b, "b2", "https://b.example.com/2");
    const fromA = networkEntries(a);
    const fromB = networkEntries(b);
    expect(fromA.map((entry) => entry.requestId)).toEqual(["a1"]);
    expect(fromB.map((entry) => entry.requestId)).toEqual(["b1", "b2"]);
  });

  test("clear 只清指定标签", () => {
    const a = tabA();
    const b = tabB();
    request(a, "a1");
    request(b, "b1");
    clearNetworkEntries(a);
    expect(networkEntries(a)).toEqual([]);
    // 别的标签不受影响，且清完后仍能继续记录
    expect(networkEntries(b).map((entry) => entry.requestId)).toEqual(["b1"]);
    request(a, "a2");
    expect(networkEntries(a).map((entry) => entry.requestId)).toEqual(["a2"]);
  });

  test("超长 URL 入库即截断：urlTruncated 标记 + 长度有界 + 保留 scheme+host", () => {
    const host = tabA();
    const shortUrl = "https://example.com/short";
    request(host, "short", shortUrl);
    const longUrl = `https://example.com/${"a".repeat(5_000)}`;
    request(host, "long", longUrl);
    const [short, long] = networkEntries(host);
    // 普通 URL 原样保留，不被无谓改写
    expect(short.url).toBe(shortUrl);
    expect(short.urlTruncated).toBe(false);
    // 超长 URL 必须截断（无条件断言：不截断本身就是缺陷）——长度有界、带标记、
    // 且 scheme+host 完整保留（否则看不出是哪个站）
    expect(long.urlTruncated).toBe(true);
    expect(long.url.length).toBeLessThan(longUrl.length);
    expect(long.url.length).toBeLessThanOrEqual(NETWORK_URL_MAX_CHARS);
    expect(long.url.startsWith("https://example.com/")).toBe(true);
    expect(long.url.endsWith("…")).toBe(true);
  });

  test("响应回填同一条记录，非 Network 事件忽略", () => {
    const host = tabA();
    request(host, "r1");
    recordNetworkEvent(host, "Page.javascriptDialogOpening", { requestId: "r1" });
    recordNetworkEvent(host, "Network.responseReceived", {
      requestId: "r1",
      response: { status: 204, mimeType: "application/json" },
    });
    const entries = networkEntries(host);
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe(204);
    expect(entries[0].mime).toBe("application/json");
  });
});
