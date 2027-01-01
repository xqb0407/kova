import { describe, expect, it } from "bun:test";
import { groupReviewFindingsByPath } from "./review-findings";
import { createReviewFindingsStore } from "./review-findings-store";

const userCommentMessage = (id: string, comment: string) => ({
  id,
  content: [
    {
      type: "data",
      name: "codeComments",
      data: {
        comments: [
          {
            id: "c1",
            path: "src/a.ts",
            startLine: 3,
            comment,
          },
        ],
      },
    },
  ],
});

const agentCommentMessage = (id: string, body = "补一下边界") => ({
  id,
  content: [
    {
      type: "tool-call",
      toolName: "code_comment",
      toolCallId: "tc-1",
      args: {
        file: "src/a.ts",
        title: "边界",
        body,
        startLine: 4,
        severity: 2,
      },
      status: { type: "complete" },
    },
  ],
});

describe("review-findings-store 增量派生", () => {
  it("首次派生与全量 collectReviewFindings 同序；同快照返回同引用", () => {
    const store = createReviewFindingsStore();
    const messages = [userCommentMessage("m1", "这里要改"), agentCommentMessage("m2")];
    const first = store.derive(messages);
    expect(first.map((f) => `${f.source}:${f.id}`)).toEqual([
      "user:c1",
      "agent:tc-1",
    ]);
    expect(store.derive(messages)).toBe(first);
  });

  it("纯文本 delta（仅一条消息内容变化且 findings 未变）保持结果引用", () => {
    const store = createReviewFindingsStore();
    const base = [userCommentMessage("m1", "这里要改"), agentCommentMessage("m2")];
    const first = store.derive(base);
    // 模拟流式：末条消息换成新对象，正文变化但 code_comment 参数不变
    const streamed = [
      base[0]!,
      {
        ...base[1]!,
        content: [
          ...base[1]!.content,
          { type: "text", text: "正在继续输出…" },
        ],
      },
    ];
    const second = store.derive(streamed);
    expect(second).toBe(first);
    expect(second[1]).toBe(first[1]);
  });

  it("无 findings 的消息内容更新返回稳定空数组", () => {
    const store = createReviewFindingsStore();
    const a = store.derive([{ id: "m1", content: [{ type: "text", text: "a" }] }]);
    expect(a).toEqual([]);
    const b = store.derive([{ id: "m1", content: [{ type: "text", text: "ab" }] }]);
    expect(b).toBe(a);
  });

  it("finding 内容变化才产出新结果；跨消息同 id 去重保留先出现项", () => {
    const store = createReviewFindingsStore();
    const one = store.derive([
      userCommentMessage("m1", "旧评论"),
      agentCommentMessage("m2", "旧正文"),
    ]);
    const changed = store.derive([
      userCommentMessage("m1", "旧评论"),
      agentCommentMessage("m2", "新正文"),
    ]);
    expect(changed).not.toBe(one);
    expect(changed[1]!.body).toBe("新正文");

    const dup = store.derive([
      userCommentMessage("m1", "第一条"),
      userCommentMessage("m2", "第二条"),
    ]);
    expect(dup).toHaveLength(1);
    expect(dup[0]!.body).toBe("第一条");
  });
});

describe("groupReviewFindingsByPath", () => {
  it("按工作区相对路径分桶，内容与单路径转换一致", () => {
    const grouped = groupReviewFindingsByPath(
      [
        {
          id: "c1",
          source: "user",
          path: "/repo/src/a.ts",
          startLine: 3,
          body: "a 评论",
        },
        {
          id: "c2",
          source: "agent",
          path: "./src/b.ts",
          startLine: 7,
          endLine: 9,
          title: "B",
          body: "b 评论",
          severity: 1,
        },
        { id: "no-line", source: "user", path: "src/a.ts", body: "无行号跳过" },
      ],
      "/repo",
    );
    expect(grouped.get("src/a.ts")?.map((c) => c.id)).toEqual(["c1"]);
    expect(grouped.get("src/b.ts")).toEqual([
      expect.objectContaining({
        id: "agent:c2",
        path: "src/b.ts",
        startLine: 7,
        endLine: 9,
        severity: 1,
        readOnly: true,
      }),
    ]);
    expect(grouped.has("no-line")).toBe(false);
  });
});
