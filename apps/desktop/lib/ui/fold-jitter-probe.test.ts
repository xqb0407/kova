import { afterEach, describe, expect, it } from "bun:test";

import {
  beginFoldProbe,
  endFoldProbe,
  noteFoldWrite,
  setFoldProbeSink,
} from "./fold-jitter-probe";

/** 手动驱动的 rAF：逐帧推进，测试里能精确控制"哪一帧谁动了 scrollTop"。 */
const queue: FrameRequestCallback[] = [];
const origRaf = globalThis.requestAnimationFrame;
const origCancel = globalThis.cancelAnimationFrame;

const installRaf = () => {
  queue.length = 0;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    queue.push(cb);
    return queue.length;
  }) as typeof globalThis.requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof globalThis.cancelAnimationFrame;
};
const flush = () => {
  const pending = queue.splice(0, queue.length);
  for (const cb of pending) cb(0);
};

/** 假视口：scrollTop/scrollHeight 可写（真 HTMLElement 上是只读，
 *  但测试要模拟"内容变矮 → 可滚动上限跟着变"） */
type FakeViewport = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  getBoundingClientRect: () => { top: number; bottom: number };
};

const fakeViewport = (
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): FakeViewport => ({
  scrollTop,
  scrollHeight,
  clientHeight,
  getBoundingClientRect: () => ({ top: 0, bottom: clientHeight }),
});

const asElement = (v: FakeViewport) => v as unknown as HTMLElement;

afterEach(() => {
  endFoldProbe();
  setFoldProbeSink(null);
  globalThis.requestAnimationFrame = origRaf;
  globalThis.cancelAnimationFrame = origCancel;
});

describe("折叠抖动逐帧探针", () => {
  it("归因：内容变矮导致的 scrollTop 回收 = 浏览器夹取", () => {
    installRaf();
    const lines: string[] = [];
    setFoldProbeSink((line) => lines.push(line));

    const viewport = fakeViewport(100, 1000, 500);
    beginFoldProbe({
      label: "测试",
      viewport: asElement(viewport),
      animated: null,
      reading: null,
      durationMs: 0,
    });
    flush(); // 第 1 帧：静止

    // 浏览器收缩夹取：内容变矮 → scrollTop 被压低
    viewport.scrollTop = 96;
    viewport.scrollHeight = 996;
    flush(); // 第 2 帧

    endFoldProbe();
    expect(lines.join("\n")).toContain("clamp:1");
  });

  it("归因：写入方打标记的滚动 = 贴尾写/钉顶写/折叠锁（位置变大变小都认）", () => {
    installRaf();
    const lines: string[] = [];
    setFoldProbeSink((line) => lines.push(line));

    const viewport = fakeViewport(100, 1000, 500);
    beginFoldProbe({
      label: "测试",
      viewport: asElement(viewport),
      animated: null,
      reading: null,
      durationMs: 0,
    });
    flush();

    noteFoldWrite("follow");
    viewport.scrollTop = 140;
    flush();

    noteFoldWrite("pin");
    viewport.scrollTop = 180;
    flush();

    // 回钉会把位置改小：同样要认领标记，不能误判成夹取
    noteFoldWrite("lock");
    viewport.scrollTop = 160;
    flush();

    endFoldProbe();
    const summary = lines.join("\n");
    expect(summary).toContain("follow:1");
    expect(summary).toContain("pin:1");
    expect(summary).toContain("lock:1");
    expect(summary).not.toContain("clamp:1");
  });

  it("归因：没有标记的滚动 = 外部写入", () => {
    installRaf();
    const lines: string[] = [];
    setFoldProbeSink((line) => lines.push(line));

    const viewport = fakeViewport(100, 1000, 500);
    beginFoldProbe({
      label: "测试",
      viewport: asElement(viewport),
      animated: null,
      reading: null,
      durationMs: 0,
    });
    flush();

    viewport.scrollTop = 130;
    flush();

    endFoldProbe();
    expect(lines.join("\n")).toContain("external:1");
  });

  it("抖动特征：位置先下去再回来 = 1 次方向反转", () => {
    installRaf();
    const lines: string[] = [];
    setFoldProbeSink((line) => lines.push(line));

    const viewport = fakeViewport(100, 1000, 500);
    beginFoldProbe({
      label: "测试",
      viewport: asElement(viewport),
      animated: null,
      reading: null,
      durationMs: 0,
    });
    flush();

    // 浏览器夹取把位置收上去
    viewport.scrollTop = 96;
    viewport.scrollHeight = 996;
    flush();
    // 随后贴尾写又把它拽回底部
    noteFoldWrite("follow");
    viewport.scrollTop = 140;
    flush();

    endFoldProbe();
    const summary = lines[0] ?? "";
    expect(summary).toContain("rev=1");
    expect(summary).toContain("clamp:1");
    expect(summary).toContain("follow:1");
  });

  it("多层折叠：后开的采样不截断先开的（各留一份完整数据）", () => {
    installRaf();
    const lines: string[] = [];
    setFoldProbeSink((line) => lines.push(line));

    const viewport = fakeViewport(100, 1000, 500) as unknown as HTMLElement;
    // 外层：工作块展开
    beginFoldProbe({
      label: "工作块",
      viewport,
      animated: null,
      reading: null,
      durationMs: 0,
    });
    flush();
    // 内层：紧接着展开里面的工具行
    beginFoldProbe({
      label: "工具行",
      viewport,
      animated: null,
      reading: null,
      durationMs: 0,
    });
    flush();
    viewport.scrollTop = 140;
    flush();

    endFoldProbe();

    // 采样 id 是模块级递增的（前面的用例已经用过），按标签匹配即可
    const outer = lines.find((l) => l.includes("工作块#"));
    const inner = lines.find((l) => l.includes("工具行#"));
    expect(outer).toBeDefined();
    expect(inner).toBeDefined();
    // 两份都采到了位移那一帧（截断会丢掉先开的那份的后半段）
    expect(outer).toContain("st=[100,140]");
    expect(inner).toContain("st=[100,140]");
  });

  it("摘要里带首尾位置与位移量，便于直接读日志", () => {
    installRaf();
    const lines: string[] = [];
    setFoldProbeSink((line) => lines.push(line));

    const viewport = fakeViewport(100, 1000, 500);
    beginFoldProbe({
      label: "工作块",
      viewport: asElement(viewport),
      animated: null,
      reading: null,
      durationMs: 0,
    });
    flush();
    viewport.scrollTop = 120;
    flush();
    endFoldProbe();

    const summary = lines[0] ?? "";
    expect(summary).toContain("[fold-probe] 工作块");
    expect(summary).toContain("st=[100,120]");
    expect(summary).toContain("Δst=[0,20]");
  });
});
