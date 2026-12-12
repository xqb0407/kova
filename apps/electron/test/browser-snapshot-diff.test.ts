/**
 * 快照增量（P2.3）纯逻辑测试：ref 稳定化之后才有意义，所以先钉住"同 ref 相比"的
 * 语义，再钉住文本输出不会把全量结构重复一遍。
 */
import { describe, expect, test } from "bun:test";
import {
  diffSnapshots,
  elementSignature,
  formatSnapshotDelta,
  snapshotTextLines,
  type SnapshotElementLike,
  type SnapshotFrame,
} from "../main/browser-snapshot-diff";

function frame(
  elements: SnapshotElementLike[],
  id = 1,
  url = "https://a.dev/",
  text?: string[],
): SnapshotFrame {
  return { id, url, title: "A", elements, ...(text ? { text } : {}) };
}

describe("元素状态签名", () => {
  test("只比状态字段，位置/视口变化不算变化", () => {
    const a: SnapshotElementLike = { ref: "e1", role: "button", name: "保存", inViewport: true };
    const b: SnapshotElementLike = { ref: "e1", role: "button", name: "保存", inViewport: false };
    expect(elementSignature(a)).toBe(elementSignature(b));
  });

  test("值/勾选/禁用/文本变化会改变签名", () => {
    const base: SnapshotElementLike = { ref: "e1", role: "textbox", name: "邮箱", value: "" };
    expect(elementSignature({ ...base, value: "a@b.com" })).not.toBe(elementSignature(base));
    expect(elementSignature({ ...base, checked: true })).not.toBe(elementSignature(base));
    expect(elementSignature({ ...base, disabled: true })).not.toBe(elementSignature(base));
    expect(elementSignature({ ...base, text: "x" })).not.toBe(elementSignature(base));
  });
});

describe("diffSnapshots", () => {
  test("新增 / 消失 / 变化 / 未变分别归类", () => {
    const prev = frame([
      { ref: "eaa", role: "textbox", name: "邮箱", value: "" },
      { ref: "ebb", role: "button", name: "登录" },
      { ref: "ecc", role: "link", name: "忘记密码" },
    ]);
    const next = frame([
      { ref: "eaa", role: "textbox", name: "邮箱", value: "a@b.com" },
      { ref: "ebb", role: "button", name: "登录" },
      { ref: "edd", role: "alert", name: "密码错误" },
    ]);
    const delta = diffSnapshots(prev, next);
    expect(delta.added.map((el) => el.ref)).toEqual(["edd"]);
    expect(delta.removed.map((el) => el.ref)).toEqual(["ecc"]);
    expect(delta.changed.map((c) => c.ref)).toEqual(["eaa"]);
    expect(delta.changed[0]!.from).toBe("(empty)");
    expect(delta.changed[0]!.to).toBe('value="a@b.com"');
    expect(delta.unchanged).toBe(1);
  });

  test("完全没动时三段皆空", () => {
    const same = [{ ref: "eaa", role: "button", name: "提交" }];
    const delta = diffSnapshots(frame(same), frame(same, 2));
    expect(delta.added).toHaveLength(0);
    expect(delta.removed).toHaveLength(0);
    expect(delta.changed).toHaveLength(0);
    expect(delta.unchanged).toBe(1);
  });

  test("同名不同 ref 视为一增一消（selector 变了就是不同元素）", () => {
    const delta = diffSnapshots(
      frame([{ ref: "eold", role: "button", name: "下一步" }]),
      frame([{ ref: "enew", role: "button", name: "下一步" }]),
    );
    expect(delta.added.map((el) => el.ref)).toEqual(["enew"]);
    expect(delta.removed.map((el) => el.ref)).toEqual(["eold"]);
  });
});

describe("增量文本", () => {
  test("只列变化项并提示可要全量", () => {
    const delta = diffSnapshots(
      frame([{ ref: "eaa", role: "textbox", name: "邮箱", value: "" }]),
      frame([
        { ref: "eaa", role: "textbox", name: "邮箱", value: "a@b.com" },
        { ref: "edd", role: "alert", name: "密码错误", selector: "#err" },
      ]),
    );
    const text = formatSnapshotDelta(delta, {
      id: 7,
      url: "https://a.dev/login",
      title: "登录",
      total: 2,
    });
    expect(text).toContain("#7");
    expect(text).toContain("新增 1");
    expect(text).toContain("变化 1");
    expect(text).toContain("full: true");
    expect(text).toContain("+ alert \"密码错误\" [ref=edd] sel=#err");
    expect(text).toContain("~ textbox \"邮箱\" [ref=eaa]");
    // 未变化的元素不该出现在增量里
    expect(text).not.toContain("[ref=other]");
  });

  test("没有变化时给一句明确结论", () => {
    const delta = diffSnapshots(
      frame([{ ref: "eaa", role: "button", name: "提交" }]),
      frame([{ ref: "eaa", role: "button", name: "提交" }], 2),
    );
    const text = formatSnapshotDelta(delta, { id: 2, url: "https://a.dev/", title: "", total: 1 });
    expect(text).toContain("页面没有变化");
  });
});

/**
 * 纯文本变化：元素集合不变、正文变了。早先只 diff 可交互元素，这种情况会
 * 回一句"页面没有变化"，把 browser_click / browser_wait_for 后的模型骗过去。
 */
describe("可见文本纳入增量", () => {
  const els: SnapshotElementLike[] = [{ ref: "eaa", role: "button", name: "刷新" }];

  test("元素未变但文本变了：如实列出文本行，不说没有变化", () => {
    const delta = diffSnapshots(
      frame(els, 1, "https://a.dev/", ['p "共 1 条结果"']),
      frame(els, 2, "https://a.dev/", ['p "共 2 条结果"', 'p "新增一行"']),
    );
    expect(delta.changed).toHaveLength(0);
    expect(delta.textAdded).toEqual(['p "共 2 条结果"', 'p "新增一行"']);
    expect(delta.textRemoved).toEqual(['p "共 1 条结果"']);
    const text = formatSnapshotDelta(delta, {
      id: 2,
      url: "https://a.dev/",
      title: "A",
      total: 1,
    });
    expect(text).not.toContain("页面没有变化");
    expect(text).toContain('+ 文本 p "新增一行"');
    expect(text).toContain('- 文本 p "共 1 条结果"');
  });

  test("文本行完全相同（含空白差异）算未变", () => {
    const delta = diffSnapshots(
      frame(els, 1, "https://a.dev/", ['p "共   1 条"']),
      frame(els, 2, "https://a.dev/", ['p "共 1 条" ']),
    );
    expect(delta.textAdded).toEqual([]);
    expect(delta.textRemoved).toEqual([]);
    expect(delta.textUnchanged).toBe(1);
    const text = formatSnapshotDelta(delta, { id: 2, url: "https://a.dev/", title: "", total: 1 });
    expect(text).toContain("页面没有变化");
  });

  test("snapshotTextLines：归一化空白、丢空行、去重", () => {
    expect(
      snapshotTextLines([
        { tag: "P", text: " 共  1 条 " },
        { tag: "p", text: "共 1 条" },
        { tag: "div", name: "" },
        { tag: "h1", text: "标题\n副行" },
      ]),
    ).toEqual(['p 共 1 条', 'h1 标题 副行']);
    expect(snapshotTextLines(undefined)).toEqual([]);
  });
});
