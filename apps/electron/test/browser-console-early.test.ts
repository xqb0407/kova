import { describe, expect, test } from "bun:test";
import { EarlyConsoleStore } from "../main/browser-console-early";

const detail = (message: string, level = "info") => ({
  level,
  message,
  sourceId: "https://ex.com/app.js",
  lineNumber: 7,
});

describe("EarlyConsoleStore", () => {
  test("attach 期日志攒住，绑定时按序交出并结清", () => {
    const store = new EarlyConsoleStore();
    store.begin(1);
    store.push(1, detail("首屏 warn", "warning"), 1_000);
    store.push(1, detail("首屏 log"), 1_001);
    const taken = store.take(1);
    expect(taken.map((e) => e.message)).toEqual(["首屏 warn", "首屏 log"]);
    expect(taken[0]).toEqual({
      level: "warning",
      message: "首屏 warn",
      source: "https://ex.com/app.js",
      line: 7,
      ts: 1_000,
    });
    // 结清：再取为空，页面侧监听已接管
    expect(store.take(1)).toEqual([]);
  });

  test("未 begin 的 guest 不落桶（不会攒下无主流日志）", () => {
    const store = new EarlyConsoleStore();
    store.push(9, detail("没人认领"));
    expect(store.take(9)).toEqual([]);
  });

  test("take 之后不再攒", () => {
    const store = new EarlyConsoleStore();
    store.begin(1);
    store.take(1);
    store.push(1, detail("绑定后才打的，该走页面缓冲"));
    expect(store.take(1)).toEqual([]);
  });

  test("宿主 CSP 安全提示与空消息不入桶，其余告警原样保留", () => {
    const store = new EarlyConsoleStore();
    store.begin(1);
    store.push(1, detail("Electron Security Warning (Insecure Content-Security-Policy)"));
    store.push(1, detail(""));
    store.push(1, detail("Electron Security Warning (Insecure Resources)"));
    expect(store.take(1).map((e) => e.message)).toEqual([
      "Electron Security Warning (Insecure Resources)",
    ]);
  });

  test("超长截断到 2000 字符加省略号", () => {
    const store = new EarlyConsoleStore();
    store.begin(1);
    store.push(1, detail("x".repeat(2001)));
    const [entry] = store.take(1);
    expect(entry!.message.length).toBe(2001);
    expect(entry!.message.endsWith("…")).toBe(true);
    expect(entry!.message.startsWith("x".repeat(2000))).toBe(true);
  });

  test("到量封顶：刷屏页最多攒 200 条", () => {
    const store = new EarlyConsoleStore();
    store.begin(1);
    for (let i = 0; i < 500; i++) store.push(1, detail(`m${i}`));
    const taken = store.take(1);
    expect(taken.length).toBe(200);
    expect(taken[0]!.message).toBe("m0");
    expect(taken[199]!.message).toBe("m199");
  });

  test("按 guest 分桶，标签之间不串日志", () => {
    const store = new EarlyConsoleStore();
    store.begin(1);
    store.begin(2);
    store.push(1, detail("A 页"));
    store.push(2, detail("B 页"));
    expect(store.take(1).map((e) => e.message)).toEqual(["A 页"]);
    expect(store.take(2).map((e) => e.message)).toEqual(["B 页"]);
  });

  test("drop（guest 销毁）即释放", () => {
    const store = new EarlyConsoleStore();
    store.begin(1);
    store.push(1, detail("待销毁"));
    store.drop(1);
    expect(store.take(1)).toEqual([]);
  });
});
