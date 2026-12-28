import { beforeEach, describe, expect, test } from "bun:test";
import {
  buildChatAnnotationsBlock,
  chatAnnotationsFromContent,
  extractChatAnnotationsBlock,
  type ChatAnnotation,
} from "./chat-annotation";
import {
  addChatAnnotation,
  addChatAnnotations,
  clearChatAnnotations,
  listChatAnnotations,
  removeChatAnnotation,
  updateChatAnnotation,
} from "./chat-annotation-store";

const makeAnnotation = (
  overrides: Partial<ChatAnnotation> = {},
): ChatAnnotation => ({
  id: "ann-1",
  messageId: "pi-msg:12",
  text: "被选中的原文",
  comment: "这里再解释一下",
  startOffset: 8,
  endOffset: 15,
  createdAt: 0,
  ...overrides,
});

describe("chat-annotation 隐藏块编解码", () => {
  test("build → extract 往返保留原文、评论与偏移", () => {
    const annotation = makeAnnotation();
    const block = buildChatAnnotationsBlock([annotation], "b1");
    const body = `帮我改一下这段\n\n${block}`;
    const extracted = extractChatAnnotationsBlock(body);
    expect(extracted.text).toBe("帮我改一下这段");
    expect(extracted.annotations).toEqual([annotation]);
  });

  test("支持多条注释与空评论", () => {
    const first = makeAnnotation();
    const second = makeAnnotation({
      id: "ann-2",
      text: "另一段",
      comment: "",
      startOffset: 30,
      endOffset: 33,
    });
    const block = buildChatAnnotationsBlock([first, second], "b2");
    const extracted = extractChatAnnotationsBlock(`正文\n\n${block}`);
    expect(extracted.text).toBe("正文");
    expect(extracted.annotations.map((entry) => entry.id)).toEqual([
      "ann-1",
      "ann-2",
    ]);
    expect(extracted.annotations[1]?.comment).toBe("");
  });

  test("没有注释块时正文原样返回", () => {
    expect(extractChatAnnotationsBlock("普通消息")).toEqual({
      text: "普通消息",
      annotations: [],
    });
  });

  test("损坏或未闭合的块只剥离，不漏 JSON", () => {
    const broken = "正文\n\n[[chat-annotations:x]]\n{not json}\n[[/chat-annotations:x]]";
    expect(extractChatAnnotationsBlock(broken)).toEqual({
      text: "正文",
      annotations: [],
    });
    const unclosed = "正文\n\n[[chat-annotations:y]]\n{\"annotations\":[";
    expect(extractChatAnnotationsBlock(unclosed)).toEqual({
      text: "正文",
      annotations: [],
    });
  });

  test("从消息 content 的 data part 读取注释", () => {
    const annotation = makeAnnotation();
    const content = [
      { type: "text", text: "正文" },
      {
        type: "data",
        name: "chatAnnotations",
        data: { annotations: [annotation] },
      },
    ];
    expect(chatAnnotationsFromContent(content)).toEqual([annotation]);
    expect(chatAnnotationsFromContent([{ type: "text" }])).toEqual([]);
  });
});

describe("chat-annotation-store 草稿 store", () => {
  beforeEach(() => {
    clearChatAnnotations("thread-a");
    clearChatAnnotations("thread-b");
  });

  test("按线程隔离，增删改换引用", () => {
    const empty = listChatAnnotations("thread-a");
    const added = addChatAnnotation("thread-a", {
      messageId: "pi-msg:1",
      text: "原文",
      comment: "评论",
      startOffset: 0,
      endOffset: 2,
    });
    const afterAdd = listChatAnnotations("thread-a");
    expect(afterAdd).not.toBe(empty);
    expect(afterAdd).toHaveLength(1);
    expect(afterAdd[0]?.id).toBe(added.id);
    expect(listChatAnnotations("thread-b")).toEqual([]);

    removeChatAnnotation("thread-a", added.id);
    expect(listChatAnnotations("thread-a")).toEqual([]);
  });

  test("updateChatAnnotation 改评论并换引用，无变化返回 false", () => {
    const added = addChatAnnotation("thread-a", {
      messageId: "pi-msg:1",
      text: "原文",
      comment: "旧评论",
      startOffset: 0,
      endOffset: 2,
    });
    const before = listChatAnnotations("thread-a");
    expect(
      updateChatAnnotation("thread-a", added.id, { comment: "新评论" }),
    ).toBe(true);
    const after = listChatAnnotations("thread-a");
    expect(after).not.toBe(before);
    expect(after[0]?.comment).toBe("新评论");
    expect(
      updateChatAnnotation("thread-a", added.id, { comment: "新评论" }),
    ).toBe(false);
    expect(
      updateChatAnnotation("thread-a", "missing", { comment: "x" }),
    ).toBe(false);
  });

  test("addChatAnnotations 按 id 去重", () => {
    const annotation = makeAnnotation();
    addChatAnnotations("thread-a", [annotation]);
    addChatAnnotations("thread-a", [annotation]);
    expect(listChatAnnotations("thread-a")).toHaveLength(1);
    addChatAnnotations("thread-a", [
      makeAnnotation({ id: "ann-2", text: "第二段" }),
    ]);
    expect(listChatAnnotations("thread-a")).toHaveLength(2);
  });

  test("clearChatAnnotations 只清指定 id，不传则清空", () => {
    addChatAnnotations("thread-a", [
      makeAnnotation({ id: "ann-1" }),
      makeAnnotation({ id: "ann-2" }),
    ]);
    clearChatAnnotations("thread-a", ["ann-1"]);
    expect(listChatAnnotations("thread-a").map((entry) => entry.id)).toEqual([
      "ann-2",
    ]);
    clearChatAnnotations("thread-a");
    expect(listChatAnnotations("thread-a")).toEqual([]);
  });
});
