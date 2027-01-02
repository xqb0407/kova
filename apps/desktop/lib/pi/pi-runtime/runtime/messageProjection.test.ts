import { describe, expect, it } from "bun:test";
import { toMessagePartStatus } from "@assistant-ui/core/internal";
import type { ToolCallMessagePartStatus } from "@assistant-ui/core";
import {
  projectPiThreadMessages,
  projectPiThreadRepository,
  type PiProjectionInput,
} from "./messageProjection";
import { isCompleteTranscriptMessage } from "../client/validation";
import {
  buildCodeCommentChip,
  buildCodeCommentsBlock,
} from "@/lib/composer/code-comment";
import { createCodeCommentEntry } from "@/lib/composer/code-comment-store";
import { buildChatAnnotationsBlock } from "@/lib/composer/chat-annotation";
import type {
  PiAgentMessage,
  PiAssistantMessage,
  PiHostUiRequest,
  PiToolCall,
} from "../types";
import {
  AUTO_CONTINUE_PREFIX,
  CAPABILITY_REMINDER_PREFIX,
  GOAL_CONTINUE_PREFIX,
  SUBAGENT_ALERT_PREFIX,
  SUBAGENT_REPORT_PREFIX,
} from "pi-protocol";

const assistant = (
  content: PiAssistantMessage["content"],
  overrides: Partial<PiAssistantMessage> = {},
): PiAssistantMessage => ({
  role: "assistant",
  content,
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude",
  usage: {
    input: 10,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 30,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: 100,
  ...overrides,
});

const toolCall = (id: string, name: string, args: object): PiToolCall => ({
  type: "toolCall",
  id,
  name,
  arguments: args as Record<string, unknown>,
});

const input = (
  messages: PiAgentMessage[],
  extra: Partial<PiProjectionInput> = {},
): PiProjectionInput => ({
  messages,
  toolExecutions: {},
  runStatus: "idle",
  hostUiRequests: [],
  ...extra,
});

const contentParts = (m: { content: unknown }) =>
  m.content as ReadonlyArray<Record<string, unknown>>;

describe("messageProjection", () => {
  it("projects a user text message", () => {
    const out = projectPiThreadMessages(
      input([{ role: "user", content: "hello", timestamp: 1 }]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.role).toBe("user");
    expect(out[0]!.content).toEqual([{ type: "text", text: "hello" }]);
  });

  it("extracts code comments into a data part; chip stays for edit, block is hidden", () => {
    const entry = createCodeCommentEntry(
      { path: "src/foo.ts", startLine: 11, endLine: 16 },
      "这段为什么要这样写？",
    );
    const chip = buildCodeCommentChip(entry);
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: `看下 ${chip}\n\n${buildCodeCommentsBlock([entry], "b")}`,
          timestamp: 1,
        },
      ]),
    );
    expect(out[0]!.content).toEqual([
      { type: "text", text: `看下 ${chip}` },
      {
        type: "data",
        name: "codeComments",
        data: {
          comments: [
            expect.objectContaining({
              id: entry.id,
              path: "src/foo.ts",
              startLine: 11,
              endLine: 16,
              comment: "这段为什么要这样写？",
            }),
          ],
        },
      },
    ]);
  });

  it("extracts chat annotations into a data part; block is hidden from the bubble", () => {
    const annotation = {
      id: "ann-1",
      messageId: "pi-msg:3",
      text: "被选中的原文",
      comment: "这里再解释一下",
      startOffset: 4,
      endOffset: 11,
      createdAt: 0,
    };
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: `追问\n\n${buildChatAnnotationsBlock([annotation], "b")}`,
          timestamp: 1,
        },
      ]),
    );
    expect(out[0]!.content).toEqual([
      { type: "text", text: "追问" },
      {
        type: "data",
        name: "chatAnnotations",
        data: { annotations: [annotation] },
      },
    ]);
  });

  it("strips the IM group speaker sentinel from user bubbles", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: "[[im-group:wooEpV…boDw]] 代码审查",
          timestamp: 1,
        },
      ]),
    );
    expect(out[0]!.content).toEqual([{ type: "text", text: "代码审查" }]);
  });

  // 并入哨兵前缀（steer 注入）：直播 message_start 与快照直出走同一投影出口，
  // 剥前缀 + 徽标标记 part（user-message.tsx 渲染「已并入当前回复」）——
  // 刷新前后一致，前缀绝不裸显（「已并入 html 随便写番茄时钟」事故回归钉）
  it("strips the steer sentinel and prepends the steeredNote badge part", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: "[[queued-steer]] 随便写番茄时钟。",
          timestamp: 1,
        },
      ]),
    );
    expect(out[0]!.content).toEqual([
      { type: "data", name: "steeredNote", data: {} },
      { type: "text", text: "随便写番茄时钟。" },
    ]);
  });

  it("confirms identical steered messages by their own request ids", () => {
    const out = projectPiThreadMessages(input(["a", "b"].map((steerRequestId, timestamp) => ({
      role: "user" as const,
      content: "[[queued-steer]] 同一段文字",
      timestamp,
      steerRequestId,
    }))));
    expect(out.map((message) => message.content[0])).toEqual(["a", "b"].map((requestId) => ({
      type: "data", name: "steeredNote", data: { requestId },
    })));
  });

  // 尾随空格被裁（空正文/注记剥离后的注入行）：哨兵仍要剥净、徽标仍要出，
  // 不能裸显 `[[queued-steer]]`（此前按带空格字符串精确比对，两类症状同时出现）
  it("strips a sentinel whose trailing space was trimmed", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: "[[queued-steer]]\n删除成功。重新编译验证。",
          timestamp: 1,
        },
      ]),
    );
    expect(out[0]!.content).toEqual([
      { type: "data", name: "steeredNote", data: {} },
      { type: "text", text: "删除成功。重新编译验证。" },
    ]);
    expect(JSON.stringify(out)).not.toContain("queued-steer");
  });

  // 前缀被展示层吃掉（资料库隐藏块剥离后正文为空）、但注入时随行落盘的
  // steerRequestId 还在：徽标不能丢（纯图/纯引用并入都属于这一类）
  it("adds the steeredNote badge from steerRequestId alone", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: "纯文字正文",
          timestamp: 1,
          steerRequestId: "pi-steer-9",
        },
      ]),
    );
    expect(out[0]!.content).toEqual([
      { type: "data", name: "steeredNote", data: { requestId: "pi-steer-9" } },
      { type: "text", text: "纯文字正文" },
    ]);
  });

  // 目标模式续跑注入（[[goal-continue]]）：跨轮自动续跑以 user 角色落转录，
  // 与 auto-continue / capability-reminder 同口径隐藏。此前这里逐项枚举哨兵
  // 漏了 goal，整段 <goal_objective> 直接渲染成用户自己的提问（「目标模式下
  // 用户气泡为啥出现这个」回归钉）
  it("hides goal-continue sentinel rows entirely (no user bubble)", () => {
    const out = projectPiThreadMessages(
      input([
        { role: "user", content: "把排版改成 1:1", timestamp: 1 },
        assistant([{ type: "text", text: "改到一半" }], { timestamp: 2 }),
        {
          role: "user",
          content:
            "[[goal-continue]] Continuing the active goal (turn 2).\n\nThe goal is not done yet.\n\n<goal_objective>\n把排版改成 1:1\n</goal_objective>",
          timestamp: 3,
        },
        assistant([{ type: "text", text: "继续收尾" }], { timestamp: 4 }),
      ]),
    );
    const users = out.filter((m) => m.role === "user");
    // 只剩用户真实发的那条：续跑注入不得变成第二个用户气泡
    expect(users).toHaveLength(1);
    expect(users[0]!.content).toEqual([{ type: "text", text: "把排版改成 1:1" }]);
    // 哨兵与目标原文都不泄漏到任何 parts
    expect(JSON.stringify(out)).not.toContain("[[goal-continue]]");
    expect(JSON.stringify(out)).not.toContain("<goal_objective>");
    // 注入行两侧的 assistant 轮并入同组（跳过不 flush）
    expect(JSON.stringify(out)).toContain("继续收尾");
  });

  // 门禁：契约层的每个隐藏注入哨兵都必须被投影层吃掉——新增哨兵只在
  // pi-protocol 登记、调用点不补枚举时，这条会逐项点名漏掉的那个。
  // 前缀从协议层取，别在测试里抄字面量
  it("hides every hidden-injection sentinel (guard against a missed prefix)", () => {
    for (const sentinel of [
      AUTO_CONTINUE_PREFIX,
      GOAL_CONTINUE_PREFIX,
      CAPABILITY_REMINDER_PREFIX,
      SUBAGENT_REPORT_PREFIX,
      SUBAGENT_ALERT_PREFIX,
    ]) {
      const out = projectPiThreadMessages(
        input([
          { role: "user", content: `${sentinel}注入正文`, timestamp: 1 },
          assistant([{ type: "text", text: "继续干活" }], { timestamp: 2 }),
        ]),
      );
      expect(out.filter((m) => m.role === "user")).toHaveLength(0);
      expect(JSON.stringify(out)).not.toContain(sentinel.trim());
      expect(JSON.stringify(out)).toContain("继续干活");
    }
  });

  // 能力收尾提醒哨兵（[[capability-reminder]]）：系统注入、非用户发言——
  // 与 sidecar toUiMessage/thread_snapshot 同口径隐藏，绝不出用户气泡；
  // 跳过不 flush，前后 assistant 并入同组（与 auto-continue 同款语义）
  it("hides capability-reminder sentinel rows entirely (no user bubble)", () => {
    const out = projectPiThreadMessages(
      input([
        { role: "user", content: "继续修", timestamp: 1 },
        assistant([{ type: "text", text: "改到一半" }], { timestamp: 2 }),
        {
          role: "user",
          content:
            "[[capability-reminder]] <system-reminder>\nstop repeating the failing call\n</system-reminder>",
          timestamp: 3,
        },
        assistant([{ type: "text", text: "换了个思路" }], { timestamp: 4 }),
      ]),
    );
    const users = out.filter((m) => m.role === "user");
    expect(users).toHaveLength(1);
    expect(users[0]!.content).toEqual([{ type: "text", text: "继续修" }]);
    // 哨兵文本不泄漏到任何 parts / 附件
    expect(JSON.stringify(out)).not.toContain("[[capability-reminder]]");
    expect(JSON.stringify(out)).not.toContain("system-reminder");
  });

  // 子代理后台报告注入（[[subagent-report]]）：收敛循环以 user 角色落转录，
  // 与 capability-reminder 同口径隐藏——否则刷新后渲染成用户气泡（报告全文泄漏）
  it("hides subagent-report sentinel rows entirely (no user bubble)", () => {
    const out = projectPiThreadMessages(
      input([
        { role: "user", content: "帮我看看", timestamp: 1 },
        assistant([{ type: "text", text: "正在探索" }], { timestamp: 2 }),
        {
          role: "user",
          content:
            "[[subagent-report]] Background subagents you started with Task have finished. Their reports follow.\n\n[explorer (delegation 11111111, completed)]\nreport body",
          timestamp: 3,
        },
        assistant([{ type: "text", text: "根据报告继续" }], { timestamp: 4 }),
      ]),
    );
    const users = out.filter((m) => m.role === "user");
    expect(users).toHaveLength(1);
    expect(users[0]!.content).toEqual([{ type: "text", text: "帮我看看" }]);
    // 哨兵与报告正文都不泄漏到任何 parts
    expect(JSON.stringify(out)).not.toContain("[[subagent-report]]");
    expect(JSON.stringify(out)).not.toContain("report body");
    // 注入行两侧的 assistant 轮并入同组（跳过不 flush）
    expect(JSON.stringify(out)).toContain("根据报告继续");
  });

  // 旧版裸导语（哨兵普及前落盘）：判定兼认旧文案，存量泄漏行一并隐藏
  it("hides legacy bare-prefix subagent-report rows too", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([{ type: "text", text: "改到一半" }], { timestamp: 1 }),
        {
          role: "user",
          content:
            "Background subagents you started with Task have finished. Their reports follow.\n\n[explorer (delegation 22222222, failed)]\nreport body",
          timestamp: 2,
        },
        assistant([{ type: "text", text: "继续收尾" }], { timestamp: 3 }),
      ]),
    );
    expect(out.filter((m) => m.role === "user")).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain("report body");
  });

  // 后台任务完成报告（[[task-report]]）：投递通道以 user 角色落转录，空闲时
  // 自动续一轮——与 subagent-report 同口径隐藏，刷新后不能渲染成用户气泡
  it("hides task-report sentinel rows entirely (no user bubble)", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([{ type: "text", text: "已派后台任务" }], { timestamp: 1 }),
        {
          role: "user",
          content:
            '[[task-report]] Background task "修复登录" (abc12345) finished with status completed.\n\nfixed auth.ts:42',
          timestamp: 2,
        },
        assistant([{ type: "text", text: "任务完成了，改动如下" }], { timestamp: 3 }),
      ]),
    );
    // 报告轮边界投影成一条只有 data part 的 user 消息（渲染成分隔线），
    // 不是用户气泡、不含哨兵正文
    const users = out.filter((m) => m.role === "user");
    expect(users).toHaveLength(1);
    const content = users[0]!.content;
    expect(
      Array.isArray(content) &&
        content.some(
          (p) =>
            typeof p === "object" &&
            (p as { type?: string; name?: string }).type === "data" &&
            (p as { name?: string }).name === "taskReport",
        ),
    ).toBe(true);
    expect(JSON.stringify(out)).not.toContain("[[task-report]]");
    expect(JSON.stringify(out)).not.toContain("fixed auth.ts:42");
    // 报告是父轮结束后的新一轮：两轮 assistant 必须分开（不能粘成一段）
    const assistants = out.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(2);
    const [parent, report] = assistants.map((m) => JSON.stringify(m));
    expect(parent).toContain("已派后台任务");
    expect(parent).not.toContain("任务完成了");
    expect(report).toContain("任务完成了，改动如下");
  });

  it("strips the steer sentinel on array content, keeping following images", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: [
            { type: "text", text: "[[queued-steer]] 看图" },
            { type: "image", data: "abc", mimeType: "image/png" },
          ],
          timestamp: 1,
        },
      ]),
    );
    expect(out[0]!.content).toEqual([
      { type: "data", name: "steeredNote", data: {} },
      { type: "text", text: "看图" },
    ]);
    // 图片投成 attachments（气泡外附件卡），不再留在 content
    expect(out[0]!.attachments).toEqual([
      {
        id: "pi-msg-idx:0-att-1",
        type: "image",
        name: "image-1.png",
        contentType: "image/png",
        status: { type: "complete" },
        content: [
          {
            type: "image",
            image: "data:image/png;base64,abc",
            filename: "image-1.png",
          },
        ],
      },
    ]);
  });

  it("hides document attachment notice lines and projects document attachment cards", () => {
    const docA =
      "[用户附件：AgentChatMessageDO.java（Java 源码，3KB）位于 C:\\tmp\\a.java，请用文件工具读取处理]";
    const docB =
      "[用户附件：AgentChatMessageMongoService.java（Java 源码，1KB）位于 C:\\tmp\\b.java，请用文件工具读取处理]";
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: `看看这两个文件\n${docA}\n${docB}`,
          timestamp: 1,
        },
      ]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.content).toEqual([{ type: "text", text: "看看这两个文件" }]);
    expect(out[0]!.attachments).toEqual([
      {
        id: "pi-msg-idx:0-doc-1",
        type: "document",
        name: "AgentChatMessageDO.java",
        contentType: "text/x-java",
        status: { type: "complete" },
        content: [
          {
            type: "file",
            data: "C:\\tmp\\a.java",
            mimeType: "text/x-java",
            filename: "AgentChatMessageDO.java",
          },
        ],
      },
      {
        id: "pi-msg-idx:0-doc-2",
        type: "document",
        name: "AgentChatMessageMongoService.java",
        contentType: "text/x-java",
        status: { type: "complete" },
        content: [
          {
            type: "file",
            data: "C:\\tmp\\b.java",
            mimeType: "text/x-java",
            filename: "AgentChatMessageMongoService.java",
          },
        ],
      },
    ]);
    // 路径文本不出现在投影结果里
    expect(JSON.stringify(out)).not.toContain("C:\\tmp\\a.java");
  });

  it("pure document message has no text part but still shows its document card", () => {
    const doc =
      "[用户附件：AgentChatTurnDO.java（Java 源码，2KB）位于 C:\\tmp\\turn.java，请用文件工具读取处理]";
    const out = projectPiThreadMessages(
      input([{ role: "user", content: doc, timestamp: 1 }]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.content).toEqual([]);
    expect(out[0]!.attachments).toEqual([
      {
        id: "pi-msg-idx:0-doc-1",
        type: "document",
        name: "AgentChatTurnDO.java",
        contentType: "text/x-java",
        status: { type: "complete" },
        content: [
          {
            type: "file",
            data: "C:\\tmp\\turn.java",
            mimeType: "text/x-java",
            filename: "AgentChatTurnDO.java",
          },
        ],
      },
    ]);
  });

  it("does not touch text that merely contains the steer sentinel later on", () => {
    const out = projectPiThreadMessages(
      input([
        { role: "user", content: "说说 [[queued-steer]] 前缀是什么", timestamp: 1 },
      ]),
    );
    expect(out[0]!.content).toEqual([
      { type: "text", text: "说说 [[queued-steer]] 前缀是什么" },
    ]);
  });

  it("projects user image content as an attachment with a data URL", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: [{ type: "image", data: "abc", mimeType: "image/png" }],
          timestamp: 1,
        },
      ]),
    );
    // UI 格式回归：图片进 attachments（气泡外附件卡），content 不再内联 image
    expect(out[0]!.content).toEqual([]);
    expect(out[0]!.attachments).toEqual([
      {
        id: "pi-msg-idx:0-att-1",
        type: "image",
        name: "image-1.png",
        contentType: "image/png",
        status: { type: "complete" },
        content: [
          {
            type: "image",
            image: "data:image/png;base64,abc",
            filename: "image-1.png",
          },
        ],
      },
    ]);
  });

  it("does not re-wrap image data that is already an uppercase-scheme data URL", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: [
            {
              type: "image",
              data: "DATA:image/png;base64,abc",
              mimeType: "image/png",
            },
          ],
          timestamp: 1,
        },
      ]),
    );
    expect(out[0]!.attachments?.[0]?.content).toEqual([
      {
        type: "image",
        image: "DATA:image/png;base64,abc",
        filename: "image-1.png",
      },
    ]);
  });

  it("names user image attachments image-N with jpeg normalized to jpg", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: [
            { type: "image", data: "aaa", mimeType: "image/jpeg" },
            { type: "image", data: "bbb", mimeType: "image/webp" },
          ],
          timestamp: 1,
        },
      ]),
    );
    expect(out[0]!.attachments?.map((a) => a.name)).toEqual([
      "image-1.jpg",
      "image-2.webp",
    ]);
  });

  it("drops user content parts of a type it does not project", () => {
    const message = {
      role: "user",
      content: [
        { type: "text", text: "hello" },
        { type: "audio", data: "abc", mimeType: "audio/wav" },
      ],
      timestamp: 1,
    } as unknown as PiAgentMessage;
    expect(isCompleteTranscriptMessage(message)).toBe(true);

    const out = projectPiThreadMessages(input([message]));
    expect(out[0]!.content).toEqual([{ type: "text", text: "hello" }]);
  });

  it("projects assistant text vs thinking vs tool-call distinctly with parentId", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([
          { type: "thinking", thinking: "let me think" },
          { type: "text", text: "the answer" },
          toolCall("tc1", "bash", { command: "ls" }),
        ]),
      ]),
    );
    expect(out).toHaveLength(1);
    const parts = contentParts(out[0]!);
    expect(parts[0]).toMatchObject({ type: "reasoning", text: "let me think" });
    expect(parts[1]).toMatchObject({ type: "text", text: "the answer" });
    expect(parts[2]).toMatchObject({ type: "tool-call", toolName: "bash" });
    // all parts grouped under the same turn step（fixture 无 __seq → 独立前缀下标回退）
    expect(parts[0]!.parentId).toBe("pi-step-idx:0");
    expect(parts[1]!.parentId).toBe("pi-step-idx:0");
    expect(parts[2]!.parentId).toBe("pi-step-idx:0");
    // step recorded with usage
    expect(out[0]!.metadata?.steps).toEqual([
      {
        messageId: "pi-step-idx:0",
        usage: { inputTokens: 10, outputTokens: 20 },
      },
    ]);
  });

  it("renders redacted thinking with an affordance", () => {
    const out = projectPiThreadMessages(
      input([assistant([{ type: "thinking", thinking: "", redacted: true }])]),
    );
    expect(contentParts(out[0]!)[0]).toMatchObject({
      type: "reasoning",
      text: "[reasoning redacted]",
    });
  });

  it("pairs a tool result into the tool-call by toolCallId", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("tc1", "bash", { command: "ls" })]),
        {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "bash",
          content: [{ type: "text", text: "file1\nfile2" }],
          isError: false,
          timestamp: 2,
        },
      ]),
    );
    // merged into one assistant message
    expect(out).toHaveLength(1);
    const part = contentParts(out[0]!)[0]!;
    expect(part).toMatchObject({
      type: "tool-call",
      toolCallId: "tc1",
      result: "file1\nfile2",
    });
    // 纯文本结果不产生图片 data part
    expect(contentParts(out[0]!)).toHaveLength(1);
  });

  it("carries sandbox details into artifact for the tool row badge", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("tc-sb", "bash", { command: "ls" })]),
        {
          role: "toolResult",
          toolCallId: "tc-sb",
          toolName: "bash",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 2,
          details: {
            sandbox: {
              tier: "workspace",
              backend: "seatbelt",
              network: "allow",
            },
          },
        },
      ]),
    );
    expect(contentParts(out[0]!)[0]).toMatchObject({
      type: "tool-call",
      artifact: {
        sandbox: {
          tier: "workspace",
          backend: "seatbelt",
          network: "allow",
        },
      },
    });
  });

  it("carries PTC details into artifact for the run_code card", () => {
    const ptc = {
      calls: [
        { id: "tc-ptc/1", name: "read", args: '{"path":"a"}', status: "ok", durationMs: 3 },
        { id: "tc-ptc/2", name: "grep", args: '{"pattern":"x"}', status: "error", error: "boom" },
      ],
      wallTimeMs: 12,
      description: "read two files",
      timeoutMs: 120000,
    };
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("tc-ptc", "run_code", { code: "return 1" })]),
        {
          role: "toolResult",
          toolCallId: "tc-ptc",
          toolName: "run_code",
          content: [{ type: "text", text: "Script completed\nWall time 0.0 seconds\nOutput:\n1" }],
          isError: false,
          timestamp: 2,
          details: { ptc },
        },
      ]),
    );
    expect(contentParts(out[0]!)[0]).toMatchObject({
      type: "tool-call",
      artifact: { ptc },
    });
  });

  it("carries MCP App details into artifact for the tool row", () => {
    const mcpApp = {
      server: "weather",
      tool: "get_weather",
      resourceUri: "ui://weather-server/dashboard",
      arguments: { location: "SF" },
      content: [{ type: "text", text: "Sunny" }],
      structuredContent: { temperature: 72 },
    };
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("tc-app", "mcp", { action: "call", tool: "weather__get_weather" })]),
        {
          role: "toolResult",
          toolCallId: "tc-app",
          toolName: "mcp",
          content: [{ type: "text", text: "Sunny" }],
          isError: false,
          timestamp: 2,
          details: { mcpApp },
        },
      ]),
    );
    expect(contentParts(out[0]!)[0]).toMatchObject({
      type: "tool-call",
      artifact: { mcpApp },
    });
  });

  it("dedupes a repeated toolCallId within one merged assistant group", () => {
    // 上游快照/直播合并漏出同一在飞 assistant 的两份相邻拷贝（历史缺陷：
    // @assistant-ui part 查找表按 toolCallId 键控，重复即 Duplicate key 崩溃）。
    // 同组合并后同 toolCallId 只留一份 part，后到状态胜出；不同 id 不误并。
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("call-1", "bash", { command: "ls" })]),
        assistant([
          toolCall("call-1", "bash", { command: "pwd" }),
          toolCall("call-2", "read", { path: "a" }),
        ]),
      ]),
    );
    expect(out).toHaveLength(1);
    const parts = contentParts(out[0]!);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({
      type: "tool-call",
      toolCallId: "call-1",
      args: { command: "pwd" },
    });
    expect(parts[1]).toMatchObject({ type: "tool-call", toolCallId: "call-2" });
  });

  it("keeps a single tool-result image when a repeated toolCallId merges in", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("call-1", "screenshot", {})]),
        assistant([toolCall("call-1", "screenshot", {})]),
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "screenshot",
          content: [
            { type: "image" as const, data: "AAAA", mimeType: "image/png" },
          ],
          isError: false,
          timestamp: 2,
        },
      ]),
    );
    const parts = contentParts(out[0]!);
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(1);
    // 旧拷贝挂的成图被替换清理，按新状态补回恰一张
    expect(parts.filter((p) => p.type === "data")).toHaveLength(1);
  });

  it("projects image tool result content as an image data part（sidecar 闸门镜像）", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("tc1", "screenshot", {})]),
        {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "screenshot",
          content: [{ type: "image" as const, data: "AAAA", mimeType: "image/png" }],
          isError: false,
          timestamp: 2,
        },
      ]),
    );

    // 结果行 + 紧随其后的成图 data part（顺序契约：相邻，图廊按 toolCallId 认亲）
    const parts = contentParts(out[0]!);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({
      type: "tool-call",
      toolCallId: "tc1",
      result: "",
    });
    expect(parts[1]).toEqual({
      type: "data",
      name: "image",
      data: {
        src: "data:image/png;base64,AAAA",
        mimeType: "image/png",
        bytes: 3, // floor(4*3/4)
        toolCallId: "tc1",
        toolName: "screenshot",
      },
    });
  });

  it("applies sidecar gate semantics: alt / mime 归一 / 超限与降级占位", () => {
    const oversizeB64 = "A".repeat(4 * 1024 * 1024); // ≈3MiB 解码字节 > 2MiB 上限
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("tc1", "screenshot", {})]),
        {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "screenshot",
          content: [
            { type: "text" as const, text: "headline line\nmore" },
            // image/jpg 非规范拼写 → 归一 jpeg，正常上屏
            { type: "image" as const, data: "AAAA", mimeType: "image/jpg" },
            // 数据为空 → 占位提示
            { type: "image" as const, data: "", mimeType: "image/png" },
            // 白名单外（svg 可含外链）→ 占位提示
            { type: "image" as const, data: "<svg/>", mimeType: "image/svg+xml" },
          ],
          isError: false,
          timestamp: 2,
        },
        assistant([toolCall("tc2", "read", {})]),
        {
          role: "toolResult",
          toolCallId: "tc2",
          toolName: "read",
          content: [{ type: "image" as const, data: oversizeB64, mimeType: "image/png" }],
          isError: false,
          timestamp: 3,
        },
      ]),
    );

    const parts = contentParts(out[0]!);
    // tc1：1 张上屏（归一 jpeg）+ 2 行占位；tc2：0 张上屏 + 1 行占位
    const dataParts = parts.filter((p) => p.type === "data");
    expect(dataParts).toHaveLength(1);
    expect(dataParts[0]).toMatchObject({
      name: "image",
      data: {
        src: "data:image/jpeg;base64,AAAA",
        mimeType: "image/jpeg",
        toolCallId: "tc1",
        alt: "headline line",
      },
    });
    const tc1 = parts.find((p) => p.type === "tool-call" && p.toolCallId === "tc1")!;
    // 非文本块贡献空段（join 出空行）+ 占位行追加在尾部——与 sidecar output 逐字一致
    expect(tc1.result).toBe(
      "headline line\nmore\n\n\n\n" +
        "[图片未展示：image/png 数据为空]\n" +
        "[图片未展示：不支持的类型 image/svg+xml（仅 png/jpeg/gif/webp）]",
    );
    const tc2 = parts.find((p) => p.type === "tool-call" && p.toolCallId === "tc2")!;
    expect(tc2.result).toBe("[图片未展示：约 3.0 MiB，超过 2.0 MiB 内联上限]");
  });

  it("accepts snapshot-canonicalized image data URLs without double-prefixing", () => {
    // 快照入口（lib/pi/snapshot-images.ts）已把 image 块 base64 规范成共享 data URL；
    // 投影必须识别 data URL 并原样复用（再拼一层前缀会得到 data:image/png;base64,data:...）。
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("tc1", "screenshot", {})]),
        {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "screenshot",
          content: [
            {
              type: "image" as const,
              data: "data:image/png;base64,AAAA",
              mimeType: "image/png",
            },
          ],
          isError: false,
          timestamp: 2,
        },
      ]),
    );

    expect(contentParts(out[0]!)[1]).toMatchObject({
      type: "data",
      name: "image",
      data: { src: "data:image/png;base64,AAAA" },
    });
  });

  it("still prefixes raw base64 image data from the sidecar wire format", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("tc1", "screenshot", {})]),
        {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "screenshot",
          content: [
            {
              type: "image" as const,
              data: "AAAA",
              mimeType: "image/png",
            },
          ],
          isError: false,
          timestamp: 2,
        },
      ]),
    );

    expect(contentParts(out[0]!)[1]).toMatchObject({
      type: "data",
      name: "image",
      data: { src: "data:image/png;base64,AAAA" },
    });
  });

  it("pairs out-of-order parallel tool results by id", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("a", "bash", {}), toolCall("b", "read", {})]),
        {
          role: "toolResult",
          toolCallId: "b",
          toolName: "read",
          content: [{ type: "text", text: "B" }],
          isError: false,
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "a",
          toolName: "bash",
          content: [{ type: "text", text: "A" }],
          isError: true,
          timestamp: 3,
        },
      ]),
    );
    const parts = contentParts(out[0]!);
    expect(parts[0]).toMatchObject({
      toolCallId: "a",
      result: "A",
      isError: true,
    });
    expect(parts[1]).toMatchObject({ toolCallId: "b", result: "B" });
  });

  it("fills tool result from live streaming output before the result message lands", () => {
    const out = projectPiThreadMessages(
      input([assistant([toolCall("tc1", "bash", {})])], {
        toolExecutions: {
          tc1: {
            toolCallId: "tc1",
            status: "running",
            partialResult: { content: [{ type: "text", text: "partial..." }] },
          },
        },
        runStatus: "running",
      }),
    );
    expect(contentParts(out[0]!)[0]).toMatchObject({
      toolCallId: "tc1",
      result: "partial...",
      isPreliminary: true,
    });
  });

  it.each([
    [
      "the execution ended",
      {
        toolExecutions: {
          tc1: {
            toolCallId: "tc1",
            status: "complete" as const,
            partialResult: {
              content: [{ type: "text" as const, text: "done" }],
            },
          },
        },
      },
    ],
    [
      "the result message landed",
      {
        toolExecutions: {
          tc1: {
            toolCallId: "tc1",
            status: "running" as const,
            partialResult: {
              content: [{ type: "text" as const, text: "partial..." }],
            },
          },
        },
        messages: [
          assistant([toolCall("tc1", "bash", {})]),
          {
            role: "toolResult" as const,
            toolCallId: "tc1",
            toolName: "bash",
            content: [{ type: "text" as const, text: "done" }],
            isError: false,
            timestamp: 101,
          },
        ],
      },
    ],
  ])("settles the streamed result once %s", (_label, extra) => {
    const out = projectPiThreadMessages(
      input([assistant([toolCall("tc1", "bash", {})])], {
        runStatus: "running",
        ...extra,
      }),
    );
    const part = contentParts(out[0]!)[0]!;
    expect(part.result).toBe("done");
    expect(part.isPreliminary).toBeUndefined();
  });

  it("projects live image tool result content as an image data part", () => {
    const out = projectPiThreadMessages(
      input([assistant([toolCall("tc1", "screenshot", {})])], {
        toolExecutions: {
          tc1: {
            toolCallId: "tc1",
            status: "running",
            partialResult: {
              content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
            },
          },
        },
        runStatus: "running",
      }),
    );

    // 直播路径同构：partialResult 的 image 块同样投影为 data part
    const parts = contentParts(out[0]!);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ toolCallId: "tc1", result: "" });
    expect(parts[1]).toMatchObject({
      type: "data",
      name: "image",
      data: {
        src: "data:image/png;base64,AAAA",
        mimeType: "image/png",
        toolCallId: "tc1",
        toolName: "screenshot",
      },
    });
  });

  it("ignores unsupported tool result parts while preserving recognized content", () => {
    const out = projectPiThreadMessages(
      input(
        [
          assistant([
            toolCall("final", "search", {}),
            toolCall("live", "search", {}),
          ]),
          {
            role: "toolResult",
            toolCallId: "final",
            toolName: "search",
            content: [
              { type: "text", text: "final text" },
              { type: "resource", uri: "resource://result" },
            ],
            isError: false,
            timestamp: 2,
          } as PiAgentMessage,
        ],
        {
          toolExecutions: {
            live: {
              toolCallId: "live",
              status: "running",
              partialResult: {
                content: [
                  { type: "text", text: "live text" },
                  { type: "resource", uri: "resource://partial" },
                ],
              },
            },
          },
          runStatus: "running",
        },
      ),
    );

    expect(contentParts(out[0]!)).toEqual([
      expect.objectContaining({
        toolCallId: "final",
        result: "final text",
      }),
      expect.objectContaining({ toolCallId: "live", result: "live text" }),
    ]);
    // resource 块被过滤，也不产生图片 data part（精确长度由 toEqual 保证）
  });

  it("merges multiple assistant turns into one message with a step each", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([toolCall("tc1", "bash", {})]),
        {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "bash",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 2,
        },
        assistant([{ type: "text", text: "done" }], { timestamp: 200 }),
      ]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.metadata?.steps).toHaveLength(2);
    const parts = contentParts(out[0]!);
    expect(parts[0]!.parentId).toBe("pi-step-idx:0"); // tool-call from turn 1
    expect(parts[1]).toMatchObject({
      type: "text",
      text: "done",
      parentId: "pi-step-idx:2",
    });
  });

  it("breaks the assistant group on a user message", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([{ type: "text", text: "a1" }]),
        { role: "user", content: "u2", timestamp: 5 },
        assistant([{ type: "text", text: "a2" }], { timestamp: 6 }),
      ]),
    );
    expect(out.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
  });

  it("projects non-LLM roles to data parts", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "bashExecution",
          command: "ls",
          output: "x",
          exitCode: 0,
          cancelled: false,
          truncated: false,
          timestamp: 1,
        },
        {
          role: "branchSummary",
          summary: "branched",
          fromId: "e1",
          timestamp: 2,
        },
        {
          role: "compactionSummary",
          summary: "compacted",
          tokensBefore: 1000,
          generation: 2,
          summarized: true,
          timestamp: 3,
        },
      ]),
    );
    expect(contentParts(out[0]!)[0]).toMatchObject({
      type: "data",
      name: "pi-bash-execution",
      data: { command: "ls", exitCode: 0 },
    });
    expect(contentParts(out[1]!)[0]).toMatchObject({
      name: "pi-branch-summary",
    });
    expect(contentParts(out[2]!)[0]).toMatchObject({
      name: "compaction",
      data: {
        phase: "complete",
        generation: 2,
        tokensBefore: 1000,
        summarized: true,
        summary: "compacted",
      },
    });
  });

  it("projects handoff compaction with strategy + source title", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "compactionSummary",
          summary: "HANDOFF BRIEF",
          tokensBefore: 1234,
          generation: 1,
          summarized: true,
          strategy: "handoff",
          handoffFrom: { sessionId: "src-1", title: "Long task" },
          timestamp: 1,
        },
      ]),
    );
    expect(contentParts(out[0]!)[0]).toMatchObject({
      type: "data",
      name: "compaction",
      data: {
        phase: "complete",
        summary: "HANDOFF BRIEF",
        strategy: "handoff",
        handoffFrom: { sessionId: "src-1", title: "Long task" },
      },
    });
  });

  // 压缩状态行归过程：并入所在 assistant 消息的内容流（与相邻工具行同一套
  // 间距、同一个折叠面板），不再独占比一条只含 data part 的消息
  it("merges compactionSummary into the open assistant message", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([{ type: "text", text: "a1" }], { timestamp: 1 }),
        {
          role: "compactionSummary",
          summary: "compacted",
          tokensBefore: 1000,
          generation: 2,
          summarized: true,
          timestamp: 2,
        } as PiAgentMessage,
        assistant([{ type: "text", text: "a2" }], { timestamp: 3 }),
      ]),
    );
    expect(out).toHaveLength(1);
    const parts = contentParts(out[0]!);
    expect(parts.map((p) => p.name ?? p.type)).toEqual([
      "text",
      "compaction",
      "text",
    ]);
    expect(parts[1]).toMatchObject({
      type: "data",
      name: "compaction",
      data: { phase: "complete", generation: 2, summary: "compacted" },
    });
  });

  // 模型切换分隔线：sidecar 快照重建的 modelChange 设定行 → 独立 data part。
  // 设定行不占 seq，稳定 id 由 sidecar 的文件序 __stableId 提供（不能退回下标）
  it("projects modelChange as a standalone divider with a stable id", () => {
    const out = projectPiThreadMessages(
      input([
        { role: "user", content: "hi", timestamp: 1, __seq: 1 },
        {
          role: "modelChange",
          provider: "anthropic",
          modelId: "claude-sonnet",
          name: "Claude Sonnet",
          timestamp: 2,
          __stableId: "pi-model-change:0",
        },
      ]),
    );
    expect(out).toHaveLength(2);
    expect(out[1]!.id).toBe("pi-model-change:0");
    expect(contentParts(out[1]!)[0]).toMatchObject({
      type: "data",
      name: "model-change",
      data: {
        provider: "anthropic",
        modelId: "claude-sonnet",
        name: "Claude Sonnet",
      },
    });
  });

  // 目标完成验收分隔线：独立消息，先 flush 收口当前轮，载荷与 get_history
  // 的 data-goal-verification part 同构；稳定 id 用验收行占用的 __seq
  it("projects goalVerification as a standalone divider with stable seq id", () => {
    const out = projectPiThreadMessages(
      input([
        { role: "user", content: "开始", timestamp: 1, __seq: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "做完了" }],
          api: "x",
          provider: "p",
          model: "m",
          stopReason: "stop",
          timestamp: 2,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          __seq: 2,
        },
        {
          role: "goalVerification",
          goalId: "g1",
          iteration: 2,
          status: "notSatisfied",
          passed: false,
          reason: "测试没跑",
          nextAction: "运行 bun test",
          verifierModel: "p/m",
          tokensUsed: 42,
          timestamp: 3,
          __seq: 3,
        },
        { role: "user", content: "继续", timestamp: 4, __seq: 4 },
      ]),
    );
    expect(out).toHaveLength(4);
    expect(out[1]!.id).toBe("pi-msg:2");
    expect(out[2]!.id).toBe("pi-msg:3");
    expect(out[2]!.role).toBe("assistant");
    expect(out[2]!.content).toHaveLength(1);
    expect(contentParts(out[2]!)[0]).toMatchObject({
      type: "data",
      name: "goal-verification",
      data: {
        goalId: "g1",
        iteration: 2,
        status: "notSatisfied",
        passed: false,
        reason: "测试没跑",
        nextAction: "运行 bun test",
        verifierModel: "p/m",
        tokensUsed: 42,
      },
    });
  });

  it("renders display:true custom messages and hides display:false", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "custom",
          customType: "note",
          content: "visible note",
          display: true,
          timestamp: 1,
        },
        {
          role: "custom",
          customType: "hidden",
          content: "secret",
          display: false,
          timestamp: 2,
        },
      ]),
    );
    expect(out).toHaveLength(1);
    const parts = contentParts(out[0]!);
    expect(parts[0]).toMatchObject({ type: "data", name: "pi-custom-message" });
    expect(parts[1]).toMatchObject({ type: "text", text: "visible note" });
  });

  it("projects unknown roles to a pi-unsupported-message data part", () => {
    const out = projectPiThreadMessages(
      input([{ role: "futuristic_role", foo: "bar" } as PiAgentMessage]),
    );
    expect(contentParts(out[0]!)[0]).toMatchObject({
      type: "data",
      name: "pi-unsupported-message",
      data: { role: "futuristic_role" },
    });
  });

  it("sets running status on the trailing assistant message while running", () => {
    const out = projectPiThreadMessages(
      input([assistant([{ type: "text", text: "typing" }])], {
        runStatus: "running",
      }),
    );
    expect(out[0]!.status).toEqual({ type: "running" });
  });

  it("maps stop reasons to status + carries error metadata", () => {
    const err = projectPiThreadMessages(
      input([
        assistant([{ type: "text", text: "" }], {
          stopReason: "error",
          errorMessage: "rate limited",
        }),
      ]),
    );
    expect(err[0]!.status).toMatchObject({
      type: "incomplete",
      reason: "error",
      error: "rate limited",
    });
    const piCustom = err[0]!.metadata?.custom?.pi as
      | { errorMessage?: string }
      | undefined;
    expect(piCustom?.errorMessage).toBe("rate limited");

    const aborted = projectPiThreadMessages(
      input([assistant([], { stopReason: "aborted" })]),
    );
    expect(aborted[0]!.status).toEqual({
      type: "incomplete",
      reason: "cancelled",
    });
  });

  it("projects a tool-associated confirm request as a pending approval", () => {
    const request: PiHostUiRequest = {
      id: "r1",
      kind: "confirm",
      title: "Run?",
      message: "ok?",
      toolCallId: "tc1",
    };
    const out = projectPiThreadMessages(
      input([assistant([toolCall("tc1", "bash", {})])], {
        hostUiRequests: [request],
      }),
    );
    const part = contentParts(out[0]!)[0]!;
    expect(part.approval).toEqual({ id: "r1", prompt: "Run?\nok?" });
    expect(out[0]!.status).toEqual({
      type: "requires-action",
      reason: "interrupt",
    });
  });

  it("projects a tool-associated select request as a question with one option per choice", () => {
    const request: PiHostUiRequest = {
      id: "r2",
      kind: "select",
      title: "Deploy where?",
      options: ["staging", "production"],
      toolCallId: "tc1",
    };
    const out = projectPiThreadMessages(
      input([assistant([toolCall("tc1", "deploy", {})])], {
        hostUiRequests: [request],
      }),
    );
    const part = contentParts(out[0]!)[0]!;
    expect(part.approval).toEqual({
      id: "r2",
      prompt: "Deploy where?",
      display: "select",
      dismissible: true,
      options: [
        { id: "0", kind: "_0", label: "staging" },
        { id: "1", kind: "_1", label: "production" },
      ],
    });
    expect(part.interrupt).toBeUndefined();
    expect(out[0]!.status).toEqual({
      type: "requires-action",
      reason: "interrupt",
    });
  });

  it("projects tool-associated input and editor requests as text questions", () => {
    const requests: PiHostUiRequest[] = [
      { id: "r3", kind: "input", title: "Name?", toolCallId: "tc1" },
      {
        id: "r4",
        kind: "editor",
        title: "Edit the plan",
        prefill: "step one",
        toolCallId: "tc2",
      },
    ];
    const out = projectPiThreadMessages(
      input(
        [assistant([toolCall("tc1", "ask", {}), toolCall("tc2", "plan", {})])],
        { hostUiRequests: requests },
      ),
    );
    const [inputPart, editorPart] = contentParts(out[0]!);
    expect(inputPart!.approval).toEqual({
      id: "r3",
      prompt: "Name?",
      display: "text",
      dismissible: true,
    });
    expect(editorPart!.approval).toEqual({
      id: "r4",
      prompt: "Edit the plan",
      display: "text",
      dismissible: true,
    });
    expect(out[0]!.status).toEqual({
      type: "requires-action",
      reason: "interrupt",
    });
  });

  it("leaves a sibling tool call that has not started without an answer to give", () => {
    const request: PiHostUiRequest = {
      id: "r2",
      kind: "select",
      title: "Deploy where?",
      options: ["staging", "production"],
      toolCallId: "tc1",
    };
    const out = projectPiThreadMessages(
      input(
        [
          assistant([
            toolCall("tc1", "deploy", {}),
            toolCall("tc2", "notify", {}),
          ]),
        ],
        { hostUiRequests: [request], runStatus: "running" },
      ),
    );
    const [gated, sibling] = contentParts(out[0]!);
    expect(gated!.approval).toMatchObject({ id: "r2" });
    expect(sibling!.approval).toBeUndefined();
    expect(sibling!.result).toBeUndefined();
    expect(out[0]!.status).toEqual({
      type: "requires-action",
      reason: "interrupt",
    });
  });

  it.each<PiHostUiRequest>([
    {
      id: "r1",
      kind: "confirm",
      title: "Run?",
      message: "ok?",
      toolCallId: "tc1",
    },
    {
      id: "r2",
      kind: "select",
      title: "Deploy where?",
      options: ["staging", "production"],
      toolCallId: "tc1",
    },
    { id: "r3", kind: "input", title: "Name?", toolCallId: "tc1" },
    { id: "r4", kind: "editor", title: "Edit", toolCallId: "tc1" },
  ])(
    "keeps the $kind request answerable on a tool that already streamed output",
    (request) => {
      const repository = projectPiThreadRepository(
        input([assistant([toolCall("tc1", "bash", {})])], {
          toolExecutions: {
            tc1: {
              toolCallId: "tc1",
              status: "running",
              partialResult: {
                content: [{ type: "text", text: "partial..." }],
              },
            },
          },
          hostUiRequests: [request],
          runStatus: "running",
        }),
      );
      const message = repository.messages[0]!.message;
      const part = message.content[0]!;
      expect(part).toMatchObject({
        type: "tool-call",
        result: "partial...",
        approval: { id: request.id },
      });
      expect(message.status).toEqual({
        type: "requires-action",
        reason: "interrupt",
      });
      expect(toMessagePartStatus(message, 0, part)).toEqual(
        // 改动：bun:test 的 toEqual 形参类型较 vitest 严格，需显式收窄
        message.status as ToolCallMessagePartStatus,
      );
    },
  );

  it("projects the request the side channel leaves to the tool-call when one tool raised two", () => {
    const requests: PiHostUiRequest[] = [
      {
        id: "r7",
        kind: "select",
        title: "Pick one",
        options: [],
        toolCallId: "tc1",
      },
      {
        id: "r8",
        kind: "confirm",
        title: "Run?",
        message: "ok?",
        toolCallId: "tc1",
      },
    ];
    const out = projectPiThreadMessages(
      input([assistant([toolCall("tc1", "bash", {})])], {
        hostUiRequests: requests,
      }),
    );
    expect(contentParts(out[0]!)[0]!.approval).toEqual({
      id: "r8",
      prompt: "Run?\nok?",
    });
  });

  it("leaves requests the approval cannot answer off the tool-call", () => {
    const requests = [
      {
        id: "r5",
        kind: "multiselect",
        title: "Pick any",
        toolCallId: "tc1",
      } as unknown as PiHostUiRequest,
      {
        id: "r6",
        kind: "select",
        title: "Pick one",
        options: [],
        toolCallId: "tc2",
      } satisfies PiHostUiRequest,
    ];
    const out = projectPiThreadMessages(
      input(
        [assistant([toolCall("tc1", "pick", {}), toolCall("tc2", "pick", {})])],
        { hostUiRequests: requests },
      ),
    );
    for (const part of contentParts(out[0]!)) {
      expect(part.approval).toBeUndefined();
      expect(part.interrupt).toBeUndefined();
    }
    expect(out[0]!.status).toEqual({ type: "complete", reason: "stop" });
  });

  it("does not attach free-standing host-ui requests to tool-calls", () => {
    const request: PiHostUiRequest = {
      id: "r3",
      kind: "confirm",
      title: "x",
      message: "y",
      // no toolCallId → side channel only
    };
    const out = projectPiThreadMessages(
      input([assistant([toolCall("tc1", "bash", {})])], {
        hostUiRequests: [request],
      }),
    );
    expect(contentParts(out[0]!)[0]!.approval).toBeUndefined();
    expect(out[0]!.status).toEqual({ type: "complete", reason: "stop" });
  });

  it("merges adjacent text blocks into a single text part", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([
          { type: "text", text: "你" },
          { type: "text", text: "好" },
          { type: "text", text: "，世界" },
        ]),
      ]),
    );

    const parts = contentParts(out[0]!);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      type: "text",
      text: "你好，世界",
      parentId: "pi-step-idx:0",
    });
  });

  it("does not merge text parts separated by a tool-call", () => {
    const out = projectPiThreadMessages(
      input([
        assistant([
          { type: "text", text: "先说一句" },
          toolCall("tc1", "bash", {}),
          { type: "text", text: "再说一句" },
        ]),
      ]),
    );

    const parts = contentParts(out[0]!);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toMatchObject({ type: "text", text: "先说一句" });
    expect(parts[1]).toMatchObject({ type: "tool-call", toolCallId: "tc1" });
    expect(parts[2]).toMatchObject({ type: "text", text: "再说一句" });
  });

  // 稳定消息 id（闪没修复）：seq 空间优先、乐观 id 最优先、无 seq 走独立前缀回退
  describe("stable message ids", () => {
    it("projects user id from transcript seq", () => {
      const out = projectPiThreadMessages(
        input([{ role: "user", content: "hello", timestamp: 1, __seq: 5 }]),
      );
      expect(out[0]!.id).toBe("pi-msg:5");
    });

    it("anchors merged assistant id and step parentId on the first assistant seq", () => {
      const out = projectPiThreadMessages(
        input([
          assistant([{ type: "text", text: "answer" }], { __seq: 7 }),
          {
            role: "toolResult",
            toolCallId: "tc1",
            toolName: "bash",
            content: [{ type: "text", text: "ok" }],
            isError: false,
            timestamp: 2,
            __seq: 8,
          } as unknown as PiAgentMessage,
        ]),
      );
      expect(out).toHaveLength(1);
      expect(out[0]!.id).toBe("pi-msg:7");
      expect(contentParts(out[0]!)[0]!.parentId).toBe("pi-step:7");
      expect(out[0]!.metadata?.steps?.[0]?.messageId).toBe("pi-step:7");
    });

    it("keeps optimistic id and prefers it over seq", () => {
      const out = projectPiThreadMessages(
        input([
          {
            role: "user",
            content: "hi",
            timestamp: 1,
            __optimisticId: "pi-optimistic:1",
            __seq: 3,
          },
        ]),
      );
      expect(out[0]!.id).toBe("pi-optimistic:1");
    });

    it("never collides fallback ids with seq ids in the same number range", () => {
      // 落盘 user 行 seq=1 与在飞 assistant（无 seq，下标 1）同号段：
      // 独立前缀保证 pi-msg:1 与 pi-msg-idx:1 不撞。
      const out = projectPiThreadMessages(
        input([
          { role: "user", content: "q", timestamp: 1, __seq: 1 },
          assistant([{ type: "text", text: "streaming" }]),
        ]),
      );
      expect(out).toHaveLength(2);
      expect(out[0]!.id).toBe("pi-msg:1");
      expect(out[1]!.id).toBe("pi-msg-idx:1");
    });
  });
});

// 长度截断续跑哨兵（[[auto-continue]]，sidecar 自动续跑注入）：thread_snapshot
// 直出原生行不过 sidecar 的 UI 投影，投影层必须与 toUiMessage 同口径隐藏——
// 此前漏成用户提问气泡上屏（2026-10-02 气泡泄漏事故回归钉）。
describe("auto-continue 哨兵过滤与最终中止标记", () => {
  const truncatedAssistant = () =>
    assistant([{ type: "thinking", thinking: "整轮输出预算烧在思考上" }], {
      stopReason: "length",
    });
  const sentinel: PiAgentMessage = {
    role: "user",
    content: "[[auto-continue]] 上一条回复因达到输出 token 上限被截断",
    timestamp: 2,
  };

  it("跳过哨兵 user 行且不打断 assistant 合并（刷新=直播同构）", () => {
    const out = projectPiThreadMessages(
      input([
        { role: "user", content: "开始任务", timestamp: 1 },
        truncatedAssistant(),
        sentinel,
        assistant([{ type: "text", text: "接着写" }]),
      ]),
    );
    // user(开始任务) + 合并后的 assistant 组（截断轮→续跑轮）——哨兵不成泡
    expect(out).toHaveLength(2);
    expect(out[1]!.role).toBe("assistant");
    // 中途截断（后面跟的是哨兵续跑）不标中止
    expect(
      contentParts(out[1]!).some(
        (p) => p.type === "data" && p.name === "truncation-stopped",
      ),
    ).toBe(false);
  });

  it("正文仅包含（而非以哨兵开头）的普通用户行不受影响", () => {
    const out = projectPiThreadMessages(
      input([
        {
          role: "user",
          content: "为什么会有 [[auto-continue]] 这种前缀",
          timestamp: 1,
        },
      ]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.content).toEqual([
      { type: "text", text: "为什么会有 [[auto-continue]] 这种前缀" },
    ]);
  });

  it("__truncationStopped 行转成 data-truncation-stopped part", () => {
    const out = projectPiThreadMessages(
      input([
        { role: "user", content: "开始任务", timestamp: 1 },
        {
          ...truncatedAssistant(),
          __truncationStopped: true,
        } as PiAgentMessage,
        { role: "user", content: "换个思路重试", timestamp: 3 },
      ]),
    );
    expect(out[1]!.role).toBe("assistant");
    expect(
      contentParts(out[1]!).some(
        (p) => p.type === "data" && p.name === "truncation-stopped",
      ),
    ).toBe(true);
  });

  it("无标注的普通截断轮不产生中止标记", () => {
    const out = projectPiThreadMessages(input([truncatedAssistant()]));
    expect(
      contentParts(out[0]!).some(
        (p) => p.type === "data" && p.name === "truncation-stopped",
      ),
    ).toBe(false);
  });
});


describe("引用块回投（「询问」）", () => {
  const user = (content: string): PiAgentMessage =>
    ({ role: "user", content, timestamp: 1 }) as PiAgentMessage;
  const quoteOf = (m: { metadata?: unknown }) =>
    (m.metadata as { custom?: { quote?: { text: string } } } | undefined)?.custom
      ?.quote?.text;

  it("前导引用块还原成 metadata.custom.quote，正文里剥掉", () => {
    const [msg] = projectPiThreadMessages(
      input([user("> 引用的原文\n\n问题是什么？")]),
    );
    expect(msg!.role).toBe("user");
    expect(quoteOf(msg!)).toBe("引用的原文");
    expect(contentParts(msg!)).toEqual([{ type: "text", text: "问题是什么？" }]);
  });

  it("纯引用消息：正文为空，只剩引用块", () => {
    const [msg] = projectPiThreadMessages(input([user("> 引用的原文")]));
    expect(quoteOf(msg!)).toBe("引用的原文");
    expect(contentParts(msg!)).toEqual([]);
  });

  it("多行引用逐行还原（空行保留）", () => {
    const [msg] = projectPiThreadMessages(
      input([user("> 第一行\n>\n> 第三行\n\n正文")]),
    );
    expect(quoteOf(msg!)).toBe("第一行\n\n第三行");
    expect(contentParts(msg!)).toEqual([{ type: "text", text: "正文" }]);
  });

  it("普通消息不带 quote（一字不动）", () => {
    const [msg] = projectPiThreadMessages(input([user("你好\n> 这行不是引用块开头")]));
    expect(quoteOf(msg!)).toBeUndefined();
    expect(contentParts(msg!)).toEqual([
      { type: "text", text: "你好\n> 这行不是引用块开头" },
    ]);
  });
});

describe("分页 oldCount：在飞尾部消息 id 不随旧页前置漂移", () => {
  it("同一在飞消息在 olderCount 变化后 id 保持一致，且与旧页持久行不撞号", () => {
    const oldRows = Array.from({ length: 3 }, (_, i) => ({
      role: "user",
      content: `old-${i}`,
      timestamp: i,
      __seq: i,
    })) as PiAgentMessage[];
    const persisted = {
      role: "user",
      content: "tail",
      timestamp: 10,
      __seq: 10,
    } as PiAgentMessage;
    const inFlight = {
      ...assistant([{ type: "text", text: "streaming..." }]),
      timestamp: 11,
    } as PiAssistantMessage;
    const input = (olderCount: number): PiProjectionInput => ({
      messages: [...(olderCount > 0 ? oldRows : []), persisted, inFlight],
      olderCount,
      toolExecutions: {},
      runStatus: "running",
      hostUiRequests: [],
    });
    const before = projectPiThreadMessages(input(0));
    const after = projectPiThreadMessages(input(3));
    // 在飞 assistant 对应输出尾条；旧页前置后 id 不应变化
    expect(before.at(-1)?.id).toBe("pi-msg-idx:1");
    expect(after.at(-1)?.id).toBe(before.at(-1)?.id);
    // 旧页三条仍用 seq id，数量对齐
    expect(after.length).toBe(before.length + 3);
    expect(after[0]?.id).toBe("pi-msg:0");
  });
});
