import { describe, test, expect, beforeAll } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage, sessionPath } from "../../src/storage/storage";
import {
  sessionInsert,
  sessionRename,
  sessionTouch,
  getLocalDb,
} from "../../src/storage/hostdb";
import {
  readTranscript,
  removeTranscriptRow,
  toUiMessage,
  persist,
  historyToUiMessages,
  isTruncationStoppedRow,
  appendCompactionRow,
  appendTodoRow,
  appendTurnTimingRow,
  appendGoalVerificationRow,
  resolveTurnTimingRow,
  readCompaction,
  readAllCompactions,
  titleSummarizeHook,
  maybeSummarizeSessionTitle,
  scanTranscript,
  invalidateTranscriptScanCache,
  appendModelChangeRow,
  appendThinkingLevelChangeRow,
  appendSessionInfoRow,
  setSessionName,
  rewriteTranscriptHeaderCwd,
  appendTranscriptAsync,
  flushAllTranscriptAppends,
  flushPendingSessionTouches,
  withTranscriptFileIdle,
  appendTranscriptRow,
  appendRunStateDurable,
  STEER_PREFIX,
} from "../../src/sessions/transcript";
import { makeSummaryMessage, projectRestoreContext } from "../../src/agent/context";
import { SIDE_CHAT_BOUNDARY_TEXT } from "../../src/sessions/side-chat-boundary";
import {
  COMPACTION_SUMMARY_PREFIX,
  COMPACTION_SUMMARY_SUFFIX,
} from "../../src/vendor/pi-harness/compaction";
import { setFrameSink } from "../../src/protocol/stream";
import type { Message } from "@earendil-works/pi-ai";
import type { Running, SteerEntry } from "../../src/types";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-transcript-"));

beforeAll(() => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
});

const userMsg = (text: string): Message =>
  ({ role: "user", content: text }) as unknown as Message;
const assistantMsg = (
  parts: { type: string; text?: string; thinking?: string }[],
): Message =>
  ({ role: "assistant", content: parts }) as unknown as Message;
const toolCallMsg = (id: string, name: string, args: unknown): Message =>
  ({
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args }],
  }) as unknown as Message;
const toolResultMsg = (
  toolCallId: string,
  toolName: string,
  text: string,
): Message =>
  ({
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
  }) as unknown as Message;

describe("toUiMessage", () => {
  test("user string content", () => {
    const ui = toUiMessage(userMsg("hi"), 0)!;
    expect(ui.role).toBe("user");
    expect(ui.parts).toEqual([{ type: "text", text: "hi" }]);
    expect(ui.id).toBe("msg-0");
  });

  test("IM 群聊发言人哨兵只进模型上下文，不上屏", () => {
    const ui = toUiMessage(userMsg("[[im-group:张三]] 代码审查"), 6)!;
    expect(ui.parts).toEqual([{ type: "text", text: "代码审查" }]);
  });

  test("user content array: text 合并 + image 回显 file part（data URL）", () => {
    const m = {
      role: "user",
      content: [
        { type: "text", text: "a" },
        { type: "image", data: "xx", mimeType: "image/png" },
        { type: "text", text: "b" },
      ],
    } as unknown as Message;
    const ui = toUiMessage(m, 1)!;
    expect(ui.parts).toEqual([
      { type: "text", text: "a\nb" },
      {
        type: "file",
        mediaType: "image/png",
        filename: "image-1.png",
        url: "data:image/png;base64,xx",
      },
    ]);
  });

  test("纯图片无文字：仍产出消息（file part 兜底 mime）", () => {
    const m = {
      role: "user",
      content: [{ type: "image", data: "yy" }],
    } as unknown as Message;
    const ui = toUiMessage(m, 5)!;
    expect(ui.parts).toEqual([
      {
        type: "file",
        mediaType: "image/png",
        filename: "image-1.png",
        url: "data:image/png;base64,yy",
      },
    ]);
  });

  test("assistant text and thinking become text/reasoning parts", () => {
    const m = assistantMsg([
      { type: "thinking", thinking: "let me think" },
      { type: "text", text: "answer" },
    ]);
    const ui = toUiMessage(m, 2)!;
    expect(ui.role).toBe("assistant");
    expect(ui.parts).toEqual([
      { type: "reasoning", text: "let me think", state: "done" },
      { type: "text", text: "answer" },
    ]);
  });

  test("whitespace-only assistant content is dropped", () => {
    expect(toUiMessage(assistantMsg([{ type: "text", text: "  " }]), 3)).toBeNull();
  });

  test("toolResult messages are not rendered as their own UI message", () => {
    const m = toolResultMsg("call-1", "bash", "ok");
    expect(toUiMessage(m, 4)).toBeNull();
  });
});

describe("historyToUiMessages", () => {
  test("用户图片行重建为 file part（与直播 UIMessage 同构）", () => {
    const imageUser = {
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image", data: "zz", mimeType: "image/jpeg" },
      ],
    } as unknown as Message;
    const messages = historyToUiMessages([
      { agent: imageUser, seq: 0 },
      { agent: assistantMsg([{ type: "text", text: "好的" }]), seq: 1 },
    ]);
    expect(messages[0]!.role).toBe("user");
    expect(messages[0]!.parts).toEqual([
      { type: "text", text: "看图" },
      {
        type: "file",
        mediaType: "image/jpeg",
        filename: "image-1.jpg",
        url: "data:image/jpeg;base64,zz",
      },
    ]);
  });

  test("重建含工具部件的历史（toolCall + toolResult 配对回填）", () => {
    const rows = [
      { agent: userMsg("list files") },
      { agent: assistantMsg([{ type: "text", text: "let me check" }]) },
      { agent: toolCallMsg("c1", "bash", { cmd: "ls" }) },
      { agent: toolResultMsg("c1", "bash", "file-a\nfile-b") },
      { agent: assistantMsg([{ type: "text", text: "done" }]) },
    ];
    const messages = historyToUiMessages(rows);
    // user + assistant(text) + assistant(toolCall) + assistant(text) = 4 条
    expect(messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "assistant",
    ]);
    const toolMsg = messages[2];
    expect(toolMsg.parts).toEqual([
      {
        type: "tool-bash",
        toolCallId: "c1",
        state: "output-available",
        input: { cmd: "ls" },
        output: "file-a\nfile-b",
      },
    ]);
  });

  test("toolResult 匹配不到 toolCallId 时被忽略", () => {
    const rows = [
      { agent: toolCallMsg("c1", "bash", {}) },
      { agent: toolResultMsg("c-other", "bash", "orphan") },
    ];
    const messages = historyToUiMessages(rows);
    expect(messages.length).toBe(1);
    expect((messages[0].parts[0] as { state: string }).state).toBe(
      "input-available",
    );
  });

  test("isError 的 toolResult 回放为 output-error（与 live 流的 tool-output-error 同构）", () => {
    const rows = [
      { agent: toolCallMsg("c1", "write", { file_path: "a.html", content: "<h1/>" }) },
      {
        agent: {
          ...toolResultMsg("c1", "write", "User rejected this tool call. Ask how to proceed."),
          isError: true,
        },
      },
    ];
    const messages = historyToUiMessages(rows);
    expect(messages[0].parts).toEqual([
      {
        type: "tool-write",
        toolCallId: "c1",
        state: "output-error",
        input: { file_path: "a.html", content: "<h1/>" },
        errorText: "User rejected this tool call. Ask how to proceed.",
      },
    ]);
  });

  test("toolResult 的 image 块重建为 data-image part（与 live 流同构，紧跟 tool part）", () => {
    const rows = [
      { agent: toolCallMsg("c1", "generate_image", { prompt: "猫" }) },
      {
        agent: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "generate_image",
          content: [
            { type: "text", text: "已生成：cat.png" },
            { type: "image", data: "aGk=", mimeType: "image/png" },
          ],
          isError: false,
        } as unknown as Message,
      },
    ];
    const messages = historyToUiMessages(rows);
    expect(messages.length).toBe(1);
    const parts = messages[0].parts as Array<Record<string, unknown>>;
    expect(parts.length).toBe(2);
    // tool part：output 文本走与 stream.ts 同一拼装（image 块贡献空段）
    expect(parts[0].type).toBe("tool-generate_image");
    expect(parts[0].output).toBe("已生成：cat.png\n");
    // data-image part：id/data 形状与 live chunk 逐字段一致（共用 projectToolResult）
    expect(parts[1]).toEqual({
      type: "data-image",
      id: "img-c1-0",
      data: {
        src: "data:image/png;base64,aGk=",
        mimeType: "image/png",
        bytes: 3,
        toolCallId: "c1",
        toolName: "generate_image",
        alt: "已生成：cat.png",
      },
    });
  });

  test("同消息多工具：图插到各自 tool part 之后（结果乱序到达亦正确）", () => {
    const msgWithImage = (toolCallId: string, b64: string): Message =>
      ({
        role: "toolResult",
        toolCallId,
        content: [
          { type: "text", text: "t" },
          { type: "image", data: b64, mimeType: "image/png" },
        ],
        isError: false,
      }) as unknown as Message;
    const rows = [
      {
        agent: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c1", name: "t1", arguments: {} },
            { type: "toolCall", id: "c2", name: "t2", arguments: {} },
          ],
        } as unknown as Message,
      },
      // 完成顺序颠倒：c2 的结果先到
      { agent: msgWithImage("c2", "aGk=") },
      { agent: msgWithImage("c1", "aGk=") },
    ];
    const messages = historyToUiMessages(rows);
    expect(messages.length).toBe(1);
    expect(
      (messages[0].parts as Array<{ type: string; id?: string }>).map(
        (p) => p.id ?? p.type,
      ),
    ).toEqual(["tool-t1", "img-c1-0", "tool-t2", "img-c2-0"]);
  });

  test("简单 user 消息重建为 text part", () => {
    const messages = historyToUiMessages([{ agent: userMsg("hello") }]);
    expect(messages).toEqual([
      { id: "msg-0", role: "user", parts: [{ type: "text", text: "hello" }] },
    ]);
  });

  test("带 timestamp 的消息：id 用转录音 seq，时间戳落 metadata.createdAt", () => {
    const rows = [
      { seq: 7, agent: { ...userMsg("q"), timestamp: 1_700_000_000_000 } as Message },
      { seq: 8, agent: { ...assistantMsg([{ type: "text", text: "a" }]), timestamp: 1_700_000_012_000 } as Message },
    ];
    const messages = historyToUiMessages(rows);
    expect(messages.map((m) => m.id)).toEqual(["msg-7", "msg-8"]);
    expect(messages[0].metadata).toEqual({ createdAt: 1_700_000_000_000 });
    expect(messages[1].metadata).toEqual({ createdAt: 1_700_000_012_000 });
  });

  test("阈值/溢出压缩：分隔线落在边界后首条 assistant 消息顶部（与 live 一致）", () => {
    const rows = [
      { seq: 1, agent: userMsg("q1") },
      { seq: 2, agent: assistantMsg([{ type: "text", text: "a1" }]) },
      { seq: 3, agent: userMsg("q2") },
      { seq: 4, agent: assistantMsg([{ type: "text", text: "a2" }]) },
    ];
    const messages = historyToUiMessages(rows, [
      {
        seq: 5,
        summary: "S",
        tokensBefore: 1000,
        throughSeq: 2,
        createdAt: "t",
        details: { generation: 1, strategy: "summary" },
      },
    ]);
    // 边界 seq=2 之后首条 assistant 是 a2（seq=4 → msg-4；id 基准是转录行 seq
    // 而不是行下标——分页窗里两窗下标都从 0 起，下标 id 会撞号）
    expect(messages[3].id).toBe("msg-4");
    expect(messages[3].parts[0]).toEqual({
      type: "data-compaction",
      id: "cmp-5",
      data: { phase: "complete", generation: 1, tokensBefore: 1000, summarized: true, summary: "S" },
    });
    // 其余消息不带分隔线
    expect(messages[2].parts[0].type).toBe("text");
    expect(messages.filter((m) => m.parts[0].type === "data-compaction").length).toBe(1);
  });

  test("手动压缩：其后无 assistant 宿主，独立成分隔线消息落在边界之后", () => {
    const rows = [
      { seq: 1, agent: userMsg("q1") },
      { seq: 2, agent: assistantMsg([{ type: "text", text: "a1" }]) },
    ];
    const messages = historyToUiMessages(rows, [
      {
        seq: 3,
        summary: "S",
        tokensBefore: 800,
        throughSeq: 2,
        createdAt: "t",
        details: { generation: 1, strategy: "summary" },
      },
    ]);
    expect(messages.length).toBe(3);
    expect(messages[2]).toEqual({
      id: "cmp-3",
      role: "assistant",
      parts: [
        {
          type: "data-compaction",
          id: "cmp-3",
          data: { phase: "complete", generation: 1, tokensBefore: 800, summarized: true, summary: "S" },
        },
      ],
    });
  });

  test("压缩 checkpoint 落盘后用户发言：线插在它之前，不越过（live 同构）", () => {
    // q1,a1 已落盘（seq 1-2）→ 压缩 checkpoint 落盘（seq=3）→ 用户发 q2（seq=4）
    const rows = [
      { seq: 1, agent: userMsg("q1") },
      { seq: 2, agent: assistantMsg([{ type: "text", text: "a1" }]) },
      { seq: 4, agent: userMsg("q2") },
    ];
    const messages = historyToUiMessages(rows, [
      { seq: 3, summary: "S", tokensBefore: 900, throughSeq: 2, createdAt: "t", details: { generation: 1, strategy: "summary" } },
    ]);
    // 线独立成条，插在压缩后发言的 q2 之前（而非越过 q2 找宿主）
    expect(messages.map((m) => m.id)).toEqual(["msg-1", "msg-2", "cmp-3", "msg-4"]);
    expect(messages[2].parts[0]).toEqual({
      type: "data-compaction",
      id: "cmp-3",
      data: { phase: "complete", generation: 1, tokensBefore: 900, summarized: true, summary: "S" },
    });
  });

  test("多次压缩按 seq 升序落位，fresh_window 记 summarized:false", () => {
    const rows = [
      { seq: 1, agent: userMsg("q1") },
      { seq: 2, agent: assistantMsg([{ type: "text", text: "a1" }]) },
      { seq: 3, agent: userMsg("q2") },
      { seq: 4, agent: assistantMsg([{ type: "text", text: "a2" }]) },
    ];
    // 第二条 compaction 边界覆盖全部消息（seq throughSeq=4）→ 独立线；第一条落 a2 顶部
    const messages = historyToUiMessages(rows, [
      { seq: 10, summary: "S2", tokensBefore: 2000, throughSeq: 4, createdAt: "t", details: { generation: 2, strategy: "fresh_window" } },
      { seq: 5, summary: "S1", tokensBefore: 1000, throughSeq: 2, createdAt: "t", details: { generation: 1, strategy: "summary" } },
    ]);
    // a2 顶部带第一代分隔线
    expect(messages[3].parts[0].type).toBe("data-compaction");
    // 末尾独立第二代分隔线（fresh_window → summarized:false）
    expect(messages[4].id).toBe("cmp-10");
    expect((messages[4].parts[0] as { data: { summarized: boolean } }).data.summarized).toBe(false);
  });
});

describe("readTranscript", () => {
  test("reads message rows and skips torn tail lines", () => {
    const id = "torn-test";
    const rows = [
      JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: "now" }),
      JSON.stringify({ type: "message", seq: 0, ui: { id: "msg-0", role: "user", parts: [] }, agent: userMsg("q") }),
      JSON.stringify({ type: "message", seq: 1, ui: { id: "msg-1", role: "assistant", parts: [] }, agent: assistantMsg([{ type: "text", text: "a" }]) }),
      '{"type":"mess', // 撕裂尾行
    ].join("\n");
    writeFileSync(sessionPath(id), rows + "\n", "utf8");

    const out = readTranscript(id);
    expect(out.length).toBe(2);
    expect(out[0].agent).toEqual(userMsg("q"));
    expect(out[1].agent).toEqual(assistantMsg([{ type: "text", text: "a" }]));
  });

  test("returns empty for missing sessions", () => {
    expect(readTranscript("no-such-session")).toEqual([]);
  });

  test("live agent 接管扫描对象前摘缓存：原地改写不会污染后续扫描", () => {
    const id = "cache-ownership-test";
    const rows = [
      JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: "now" }),
      JSON.stringify({
        type: "message",
        seq: 0,
        ui: null,
        agent: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "read",
          content: [{ type: "text", text: "original" }],
        },
      }),
    ].join("\n");
    writeFileSync(sessionPath(id), rows + "\n", "utf8");
    const scan = scanTranscript(id);
    // 模拟 resolveSession：拿到 scan 后先摘缓存，再交给 live agent。
    invalidateTranscriptScanCache(id);
    const agent = scan.messages[0]!.agent as unknown as { content: unknown };
    agent.content = [{ type: "text", text: "[cleared]" }];
    // 缓存已摘：下一次扫描必须从文件重建原始内容，而不是命中被改脏的旧对象。
    const fresh = scanTranscript(id);
    expect(fresh.messages[0]!.agent.content).toEqual([
      { type: "text", text: "original" },
    ]);
  });

  test("append-only 增量续读：复用旧消息行、纳入新行与设定行、可见切换延迟结算", async () => {
    const id = "scan-incremental-test";
    await sessionInsert(id, tmp);
    const file = sessionPath(id);
    const msgLine = (seq: number, text: string) =>
      JSON.stringify({
        type: "message",
        seq,
        ui: null,
        agent: userMsg(text),
      }) + "\n";
    writeFileSync(file, msgLine(0, "u0"), "utf8");
    const first = scanTranscript(id);
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]!.seq).toBe(0);

    // 追加消息：旧的冻结行对象复用（不整份重建），新行进尾部
    writeFileSync(file, msgLine(1, "u1"), { flag: "a" });
    const second = scanTranscript(id);
    expect(second.messages.map((m) => m.seq)).toEqual([0, 1]);
    expect(second.messages[0]).toBe(first.messages[0]);
    expect(second.messages[1]).not.toBe(first.messages[0]);

    // 追加设定行（不占 seq）：模型 changed，但切换后还没发消息 → 不可见
    appendModelChangeRow(id, "anthropic", "claude-sonnet-4-5");
    const third = scanTranscript(id);
    expect(third.model).toEqual({ provider: "anthropic", modelId: "claude-sonnet-4-5" });
    expect(third.modelChanges).toEqual([]);
    expect(third.messages[0]).toBe(first.messages[0]);

    // 追加消息后切换可见（边界 = 新消息 seq）
    writeFileSync(file, msgLine(2, "u2"), { flag: "a" });
    const fourth = scanTranscript(id);
    expect(fourth.messages.map((m) => m.seq)).toEqual([0, 1, 2]);
    expect(fourth.messages[0]).toBe(first.messages[0]);
    expect(fourth.messages[1]).toBe(second.messages[1]);
    expect(fourth.modelChanges).toHaveLength(1);
    expect(fourth.modelChanges[0]).toMatchObject({ provider: "anthropic", modelId: "claude-sonnet-4-5", afterSeq: 1 });
  });

  test("增量续读覆盖 pending / turn_timing / todos，并对撕裂尾与重复 seq 回退全量", async () => {
    const id = "scan-incremental-mixed";
    await sessionInsert(id, tmp);
    const file = sessionPath(id);
    writeFileSync(
      file,
      JSON.stringify({
        type: "pending_interaction",
        ts: new Date().toISOString(),
        interaction: { interactionId: "i1", kind: "question" },
      }) + "\n",
      { flag: "a" },
    );
    expect(scanTranscript(id).pending.map((p) => p.interactionId)).toEqual(["i1"]);

    appendTurnTimingRow(id, { anchorSeq: 0, startedAt: 10, endedAt: 20 });
    expect(scanTranscript(id).turnTimings).toEqual([
      { anchorSeq: 0, startedAt: 10, endedAt: 20 },
    ]);

    appendTodoRow(id, {
      tasks: [{ id: 1, subject: "x", status: "pending", priority: "medium" }],
      nextId: 2,
    });
    expect(scanTranscript(id).todos?.tasks).toHaveLength(1);

    // 重复 seq（旧 bug）：不能把旧行弄丢/错位，回退全量保留最后一次出现
    const line = (seq: number, text: string) =>
      JSON.stringify({ type: "message", seq, ui: null, agent: userMsg(text) }) + "\n";
    writeFileSync(file, line(0, "first") + line(1, "second"), { flag: "a" });
    expect(scanTranscript(id).messages.map((m) => (m.agent as { content: string }).content)).toEqual([
      "first",
      "second",
    ]);
    writeFileSync(file, line(1, "second-replaced"), { flag: "a" });
    const replaced = scanTranscript(id);
    expect(replaced.messages.map((m) => m.seq)).toEqual([0, 1]);
    expect((replaced.messages[1]!.agent as { content: string }).content).toBe("second-replaced");

    // 撕裂尾行后正常追加：不能把坏行和新行粘在一起丢掉新行
    writeFileSync(file, '{"type":"message","seq":2,', { flag: "a" });
    const torn = scanTranscript(id);
    expect(torn.messages.map((m) => m.seq)).toEqual([0, 1]);
    writeFileSync(file, "\n" + line(2, "after-torn"), { flag: "a" });
    const recovered = scanTranscript(id);
    expect(recovered.messages.map((m) => m.seq)).toEqual([0, 1, 2]);
    expect((recovered.messages[2]!.agent as { content: string }).content).toBe("after-torn");

    // 截断/重写（体积变小）回退全量
    writeFileSync(file, line(0, "rewritten"), "utf8");
    const shrunk = scanTranscript(id);
    expect(shrunk.messages.map((m) => m.seq)).toEqual([0]);
    expect((shrunk.messages[0]!.agent as { content: string }).content).toBe("rewritten");
    expect(shrunk.pending).toEqual([]);
    expect(shrunk.todos).toBeNull();
  });

  test("run_state 只认本会话：跨会话账本行不得触发恢复建议", async () => {
    const id = "run-state-session-guard";
    await sessionInsert(id, tmp);
    const file = sessionPath(id);
    const userLine = JSON.stringify({
      type: "message",
      seq: 0,
      ui: null,
      agent: userMsg("hi"),
    });
    const runState = (sessionId: string) =>
      JSON.stringify({
        type: "run_state",
        v: 1,
        runId: "r1",
        sessionId,
        phase: "model_stream",
        step: 0,
        restarts: 0,
        startedAt: 1,
        updatedAt: 2,
      });
    writeFileSync(
      file,
      [userLine, runState("sess-OTHER")].join("\n") + "\n",
      "utf8",
    );
    // 复制/合并来的外会话账本行：不能被当成当前会话的崩溃轮
    expect(scanTranscript(id).runState).toBeNull();
    // 本会话的行照常回放（last-wins）
    writeFileSync(
      file,
      [userLine, runState("sess-OTHER"), runState(id)].join("\n") + "\n",
      "utf8",
    );
    expect(scanTranscript(id).runState?.runId).toBe("r1");
    expect(scanTranscript(id).runState?.sessionId).toBe(id);
  });

  test("异步追加队列：并发/同步混合写入严格保序且不丢行", async () => {
    const id = "async-append-order";
    await sessionInsert(id, tmp);
    const file = sessionPath(id);
    const p1 = appendTranscriptAsync(file, '{"n":1}\n');
    // 同步追加（如 run_state/turn_timing）与在飞异步写混合：必须排在队尾
    appendModelChangeRow(id, "p", "m");
    const p2 = appendTranscriptAsync(file, '{"n":2}\n');
    const p3 = appendTranscriptAsync(file, '{"n":3}\n');
    await Promise.all([p1, p2, p3]);
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { n?: number; type?: string });
    // 首行 header（sessionInsert 写入），随后保持 [异步1, 同步 model_change, 异步2, 异步3]
    expect(lines.filter((r) => r.n !== undefined).map((r) => r.n)).toEqual([1, 2, 3]);
    expect(lines.findIndex((r) => r.type === "model_change")).toBeGreaterThan(lines.findIndex((r) => r.n === 1));
    expect(lines.findIndex((r) => r.type === "model_change")).toBeLessThan(lines.findIndex((r) => r.n === 2));
  });

  test("appendRunStateDurable：先等异步追加排空再落终态行（崩溃恢复不丢）", async () => {
    const id = "run-state-durable";
    await sessionInsert(id, tmp);
    const file = sessionPath(id);
    writeFileSync(file, "", "utf8");
    // 队列里先压一笔在飞异步写：终态行必须排在它之后、且真正落盘
    const pending = appendTranscriptAsync(
      file,
      JSON.stringify({ type: "message", seq: 0 }) + "\n",
    );
    const ok = await appendRunStateDurable(id, {
      type: "run_state",
      v: 1,
      runId: "r1",
      sessionId: id,
      phase: "done",
      step: 0,
      restarts: 0,
      startedAt: 1,
      updatedAt: 2,
    } as never);
    expect(ok).toBe(true);
    await pending;
    const rows = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type?: string; phase?: string });
    expect(rows.at(-1)?.type).toBe("run_state");
    expect(rows.at(-1)?.phase).toBe("done");
  });

  test("整文件改写前排空异步追加队列，关停 flush 覆盖同步入队行", async () => {
    const id = "queue-idle-rewrite";
    await sessionInsert(id, tmp);
    const file = sessionPath(id);
    const p1 = appendTranscriptAsync(file, '{"n":1}\n');
    // 队列忙时同步追加经同一队列入队，不直接落盘
    appendTranscriptRow(id, { n: 2 });
    const seen = await withTranscriptFileIdle(id, () => {
      const text = readFileSync(file, "utf8");
      return text;
    });
    await p1;
    // 1 和 2 都必须在整文件改写前落盘
    const nums = seen
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { n?: number })
      .filter((r) => r.n !== undefined)
      .map((r) => r.n);
    expect(nums).toEqual([1, 2]);

    const p3 = appendTranscriptAsync(file, '{"n":3}\n');
    appendTranscriptRow(id, { n: 4 });
    await Promise.all([p3, flushAllTranscriptAppends()]);
    const after = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { n?: number })
      .filter((r) => r.n !== undefined)
      .map((r) => r.n);
    expect(after).toEqual([1, 2, 3, 4]);
  });

  test("重复 seq 行按 seq 去重（旧持久化 bug 兼容）且重建 id 唯一", () => {
    const id = "dup-seq-test";
    const line = (seq: number, text: string) =>
      JSON.stringify({
        type: "message",
        seq,
        ui: null,
        agent: assistantMsg([{ type: "text", text }]),
      });
    // 模拟旧 bug：同一批消息被重复 append（0..2 整段重复 + 尾部重复 0）
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: "now" }),
        line(0, "a"),
        line(1, "b"),
        line(2, "c"),
        line(0, "a"),
        line(1, "b"),
        line(2, "c"),
        line(0, "a"),
      ].join("\n") + "\n",
      "utf8",
    );

    const out = readTranscript(id);
    expect(out.length).toBe(3); // 去重后只剩 3 行
    expect(out.map((r) => (r.agent as { content: { text: string }[] }).content[0].text)).toEqual([
      "a",
      "b",
      "c",
    ]);

    // 重建出的前端历史 id 全部唯一（修复 relink 报错的根因）
    const ids = historyToUiMessages(out).map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("persist", () => {
  test("同一轮后续消息的 sessionTouch 合并到 flush，不逐条 UPDATE", async () => {
    const id = "persist-touch-batch";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const run = {
      agent: {
        state: {
          messages: [userMsg("q")],
        },
      },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
    } as unknown as Running;
    await persist(run, { earlyUser: true });
    const countOf = () =>
      getLocalDb()!
        .query<{ message_count: number }, [string]>(
          "SELECT message_count FROM sessions WHERE id = ?",
        )
        .get(id)!.message_count;
    expect(countOf()).toBe(1);
    // 已有手动标题：避免后续 persist 触发智能标题的模型调用
    await sessionRename(id, "手动标题");
    run.agent.state.messages.push(
      assistantMsg([{ type: "text", text: "a1" }]),
      assistantMsg([{ type: "text", text: "a2" }]),
    );
    await persist(run);
    expect(run.persistedSeq).toBe(3);
    // 同轮后续消息只入合并队列，等短窗口/flush 一次落库
    expect(countOf()).toBe(1);
    await flushPendingSessionTouches(id);
    expect(countOf()).toBe(3);
  });

  test("落盘失败完整回滚：persistedSeq/jsonlSeq/轮锚点复位，重试沿用原 seq", async () => {
    const id = "persist-rollback";
    await sessionInsert(id, tmp);
    const file = sessionPath(id);
    writeFileSync(file, "", "utf8");
    const run = {
      agent: { state: { messages: [userMsg("rollback")] } },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 7,
    } as unknown as Running;
    chmodSync(file, 0o444);
    try {
      await expect(persist(run)).rejects.toBeTruthy();
      // 只回 persistedSeq 不够：重试会拿新 seq，turn_timing 锚到未写入的行；
      // 轮锚点残留还会让 earlyUser 的即时落库/广播条件失真
      expect(run.persistedSeq).toBe(0);
      expect(run.jsonlSeq).toBe(7);
      expect(run.turnAnchorSeq).toBeUndefined();
    } finally {
      chmodSync(file, 0o644);
    }
    await persist(run);
    expect(run.persistedSeq).toBe(1);
    expect(run.jsonlSeq).toBe(8);
    expect(run.turnAnchorSeq).toBe(7);
    const row = JSON.parse(
      readFileSync(file, "utf8").trim().split("\n").at(-1)!,
    ) as { type?: string; seq?: number };
    expect(row.type).toBe("message");
    expect(row.seq).toBe(7);
  });

  test("appends new messages and updates the index row", async () => {
    const id = "persist-test";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");

    const run = {
      agent: {
        state: {
          messages: [userMsg("hello world"), assistantMsg([{ type: "text", text: "hi there" }])],
        },
      },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
    } as unknown as Running;

    await persist(run);
    expect(run.persistedSeq).toBe(2);

    const file = readFileSync(sessionPath(id), "utf8");
    const lines = file.trim().split("\n");
    expect(lines.length).toBe(2);
    for (const line of lines) {
      const row = JSON.parse(line);
      expect(row.type).toBe("message");
      expect(row.ui).toBeTruthy();
      expect(row.agent).toBeTruthy();
    }

    const row = getLocalDb()!
      .query<{ title: string; first_message: string; updated_at: string }, [string]>(
        "SELECT title, first_message, updated_at FROM sessions WHERE id = ?",
      )
      .get(id)!;
    expect(row.first_message).toBe("hello world");
    expect(row.title).toBe("hello world");

    // 第二次 persist 无新增消息时不追加
    const before = readFileSync(sessionPath(id), "utf8");
    await persist(run);
    expect(readFileSync(sessionPath(id), "utf8")).toBe(before);
  });

  test("内部注入 user 行不抢 first_message / 轮锚点", async () => {
    const id = "persist-injected-first";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const injected = userMsg(
      "[[capability-reminder]] <system-reminder>\nToday's date is 2026-10-31\n</system-reminder>",
    );
    const run = {
      agent: {
        state: {
          messages: [
            injected,
            userMsg("真正的问题"),
            assistantMsg([{ type: "text", text: "回答" }]),
          ],
        },
      },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
    } as unknown as Running;
    await persist(run);
    const row = getLocalDb()!
      .query<{ title: string; first_message: string }, [string]>(
        "SELECT title, first_message FROM sessions WHERE id = ?",
      )
      .get(id)!;
    expect(row.first_message).toBe("真正的问题");
    expect(row.title).toBe("真正的问题");
    // 轮锚点落在真实用户行（seq 1），不是注入行（seq 0）
    expect(run.turnAnchorSeq).toBe(1);
    // 注入行仍落盘（模型上下文需要），但 UI 投影为 null
    const rows = readFileSync(sessionPath(id), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows.length).toBe(3);
    expect(rows[0].ui).toBeNull();
  });

  test("兜底标题剥掉指令芯片标记（first_message 保持原文）", async () => {
    const id = "persist-chips";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const raw = ":skill[anxin-ppt]{name=skill:anxin-ppt}生成一下吧";
    const run = {
      agent: { state: { messages: [userMsg(raw)], model: {} } },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
    } as unknown as Running;
    await persist(run, { earlyUser: true });
    const row = getLocalDb()!
      .query<{ title: string; first_message: string }, [string]>(
        "SELECT title, first_message FROM sessions WHERE id = ?",
      )
      .get(id)!;
    expect(row.first_message).toBe(raw);
    expect(row.title).toBe("anxin-ppt生成一下吧");
  });

  test("IM 群聊发言人哨兵只进模型上下文，标题/首条消息按原文落库", async () => {
    const id = "persist-im-group";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const raw = "[[im-group:张三]] 代码审查";
    const run = {
      agent: { state: { messages: [userMsg(raw)], model: {} } },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
    } as unknown as Running;
    await persist(run, { earlyUser: true });
    const row = getLocalDb()!
      .query<{ title: string; first_message: string }, [string]>(
        "SELECT title, first_message FROM sessions WHERE id = ?",
      )
      .get(id)!;
    expect(row.first_message).toBe("代码审查");
    expect(row.title).toBe("代码审查");
    // 转录里的 agent 行仍保留哨兵：恢复上下文后模型还能区分发言人
    const rows = readFileSync(sessionPath(id), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows[0].agent.content).toBe(raw);
  });

  test("earlyUser 轮初补录：只落用户行、更新索引、跳过标题总结", async () => {
    const id = "persist-early";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    let titleTries = 0;
    titleSummarizeHook.fn = async () => {
      titleTries += 1;
      return "AI 标题";
    };
    try {
      const messages = [userMsg("早落盘测试")];
      const run = {
        agent: { state: { messages, model: {} } },
        sessionId: id,
        cwd: tmp,
        persistedSeq: 0,
        jsonlSeq: 0,
      } as unknown as Running;

      // 轮初（stream.ts message_end 用户分支的调用形态）：用户行进 JSONL、
      // 索引 title/first_message 就位，智能标题不得尝试（one-shot 防抖要留给轮末）
      await persist(run, { earlyUser: true });
      expect(run.persistedSeq).toBe(1);
      expect(readTranscript(id).length).toBe(1);
      expect(titleTries).toBe(0);

      // 轮末收尾：助手增量照常落盘，这一次才触发标题
      messages.push(assistantMsg([{ type: "text", text: "收到" }]));
      await persist(run);
      expect(readTranscript(id).length).toBe(2);
      // 标题总结为 fire-and-forget（不阻塞 agent_end）：让出事件循环等它完成
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(titleTries).toBe(1);
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("首条用户消息落盘即广播 updated（leading system 不再让 wasEmpty 误判）", async () => {
    const id = "persist-early-broadcast";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const messages = [
      // Agent 构造时会先 unshift 一条 leading system：旧 wasEmpty 用
      // persistedSeq === 0 判断，首条用户消息永远不广播，侧栏要等标题/聚焦
      { role: "system", content: "system prompt" } as unknown as Message,
      userMsg("首条用户消息"),
    ];
    const run = {
      agent: { state: { messages, model: {} } },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 1,
      jsonlSeq: 0,
    } as unknown as Running;
    const frames: unknown[] = [];
    try {
      setFrameSink((frame) => frames.push(frame));
      await persist(run, { earlyUser: true });
    } finally {
      setFrameSink(null);
    }
    expect(frames).toContainEqual({
      type: "sessions_changed",
      op: "updated",
      sessionId: id,
    });
  });

  test("已有会话的新一轮用户 prompt 也广播 updated", async () => {
    const id = "persist-next-turn-broadcast";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const messages = [
      { role: "system", content: "system prompt" } as unknown as Message,
      userMsg("第一轮"),
      userMsg("第二轮"),
    ];
    const run = {
      agent: { state: { messages, model: {} } },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 2,
      jsonlSeq: 0,
    } as unknown as Running;
    const frames: unknown[] = [];
    try {
      setFrameSink((frame) => frames.push(frame));
      await persist(run, { earlyUser: true });
    } finally {
      setFrameSink(null);
    }
    expect(frames).toContainEqual({
      type: "sessions_changed",
      op: "updated",
      sessionId: id,
    });
  });

  test("首条非 earlyUser 持久化也广播（wasEmpty 按非 system 前缀判定）", async () => {
    const id = "persist-first-assistant-broadcast";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const messages = [
      { role: "system", content: "system prompt" } as unknown as Message,
      assistantMsg([{ type: "text", text: "先回复" }]),
    ];
    const run = {
      agent: { state: { messages, model: {} } },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 1,
      jsonlSeq: 0,
    } as unknown as Running;
    const frames: unknown[] = [];
    try {
      setFrameSink((frame) => frames.push(frame));
      await persist(run);
    } finally {
      setFrameSink(null);
    }
    expect(frames).toContainEqual({
      type: "sessions_changed",
      op: "updated",
      sessionId: id,
    });
  });

  test("内部注入 user 的 earlyUser 不广播（避免一轮内多次 reload）", async () => {
    const id = "persist-injected-no-broadcast";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const messages = [
      { role: "system", content: "system prompt" } as unknown as Message,
      userMsg("真实首轮"),
      userMsg("[[auto-continue]] 继续"),
    ];
    const run = {
      agent: { state: { messages, model: {} } },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 2,
      jsonlSeq: 0,
    } as unknown as Running;
    const frames: unknown[] = [];
    try {
      setFrameSink((frame) => frames.push(frame));
      await persist(run, { earlyUser: true });
    } finally {
      setFrameSink(null);
    }
    expect(frames).not.toContainEqual({
      type: "sessions_changed",
      op: "updated",
      sessionId: id,
    });
  });

  test("toolCall 与 toolResult 消息也落盘（ui 为 null），历史可重建工具部件", async () => {
    const id = "persist-tools-test";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");

    const messages = [
      userMsg("run it"),
      toolCallMsg("t1", "bash", { cmd: "echo hi" }),
      toolResultMsg("t1", "bash", "hi"),
    ];
    const run = {
      agent: { state: { messages } },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
    } as unknown as Running;
    await persist(run);
    expect(run.persistedSeq).toBe(3);

    const rows = readTranscript(id);
    expect(rows.length).toBe(3);
    expect(rows[1].ui).toBeNull(); // 纯工具调用没有 ui 快照
    expect(rows[2].ui).toBeNull();

    const rebuilt = historyToUiMessages(rows);
    expect(rebuilt.length).toBe(2);
    expect(rebuilt[1].parts).toEqual([
      {
        type: "tool-bash",
        toolCallId: "t1",
        state: "output-available",
        input: { cmd: "echo hi" },
        output: "hi",
      },
    ]);
  });

  test("并入注入行登记 seq（回收时按它撤回转录行）", async () => {
    const id = "persist-steer-seq";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");

    const injected = userMsg(`${STEER_PREFIX}插话内容`);
    const steerEntry: SteerEntry = {
      reqId: "pi-steer-1",
      msg: { text: "插话内容" },
      message: injected,
      gen: 0,
    };
    const run = {
      agent: { state: { messages: [userMsg("首轮"), injected] } },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
      steerEntries: [steerEntry],
    } as unknown as Running;

    await persist(run);
    // 注入行是第 2 条 → seq = 1（身份登记，非文本匹配）
    expect(steerEntry.seq).toBe(1);

    const before = readTranscript(id);
    expect(before.length).toBe(2);
    expect(removeTranscriptRow(id, steerEntry.seq!)).toBe(1);
    const after = readTranscript(id);
    expect(after.length).toBe(1);
    expect((after[0].agent as { content?: unknown }).content).toBe("首轮");
    // 幂等：行不在（或已删）时返回 0，不误删别的行
    expect(removeTranscriptRow(id, steerEntry.seq!)).toBe(0);
    expect(readTranscript(id).length).toBe(1);
  });
});

describe("compaction rows", () => {
  test("appendCompactionRow / readCompaction 读最后一条，撕裂尾行容忍，消息读端不受影响", async () => {
    const id = "cp-row-test";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    appendCompactionRow(id, {
      seq: 2,
      summary: "S1",
      tokensBefore: 100,
      throughSeq: 1,
      createdAt: "t",
      details: { generation: 1, strategy: "summary" },
    });
    appendCompactionRow(id, {
      seq: 7,
      summary: "S2",
      tokensBefore: 200,
      throughSeq: 6,
      createdAt: "t",
      details: { generation: 2, strategy: "summary" },
    });
    const file = readFileSync(sessionPath(id), "utf8");
    writeFileSync(sessionPath(id), file + '{"type":"compact', "utf8"); // 撕裂尾行

    const cp = readCompaction(id)!;
    expect(cp.summary).toBe("S2");
    expect(cp.throughSeq).toBe(6);
    expect(cp.details).toEqual({ generation: 2, strategy: "summary" });
    // 全量读：两条检查点按文件序返回（撕裂尾行同样被跳过）
    expect(readAllCompactions(id).map((r) => r.summary)).toEqual(["S1", "S2"]);
    // 检查点行不是消息行：全量历史读端与 UI 重建完全不受影响
    expect(readTranscript(id).length).toBe(0);
    expect(historyToUiMessages(readTranscript(id)).length).toBe(0);
  });

  test("压缩后 persist：seq 共用单调编号不撞号，摘要头不回写，恢复投射正确", async () => {
    const id = "cp-persist-test";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");

    const run = {
      agent: {
        state: {
          messages: [
            userMsg("q1"),
            assistantMsg([{ type: "text", text: "a1" }]),
          ],
        },
      },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
    } as unknown as Running;
    await persist(run); // 消息行 0,1

    // 模拟 runCompaction 完成后的 run 状态：state 只剩合成摘要头 + 新一轮
    const checkpoint = {
      seq: run.jsonlSeq,
      summary: "COMPACTED",
      tokensBefore: 999,
      throughSeq: run.jsonlSeq - 1,
      createdAt: "t",
      details: { generation: 1, strategy: "summary" },
    };
    appendCompactionRow(id, checkpoint);
    run.jsonlSeq += 1;
    run.agent.state.messages = [
      makeSummaryMessage("COMPACTED") as unknown as Message,
      userMsg("q2"),
    ];
    run.persistedSeq = 1;

    await persist(run); // 只写 q2，seq 跳过检查点行占用的号

    const rows = readTranscript(id);
    expect(rows.map((r) => r.seq)).toEqual([0, 1, 3]);
    const cp = readCompaction(id)!;
    expect(cp.seq).toBe(2);
    const context = projectRestoreContext(rows, cp);
    expect(context.length).toBe(2); // 摘要头 + q2
    expect(
      (context[1] as { content: string }).content,
    ).toBe("q2");
  });
});

describe("turn timing rows", () => {
  test("resolveTurnTimingRow：正常轮用自己的锚点/起点", () => {
    expect(
      resolveTurnTimingRow({
        ownAnchorSeq: 3,
        ownStartedAt: 1_000,
        ownFirstResponseAt: 1_500,
        continuesPrior: false,
        endedAt: 9_000,
        interrupted: false,
      }),
    ).toEqual({
      anchorSeq: 3,
      startedAt: 1_000,
      firstResponseAt: 1_500,
      endedAt: 9_000,
    });
  });

  test("resolveTurnTimingRow：续跑段继承同一 UI 轮首段起点（聚合总跨度）", () => {
    expect(
      resolveTurnTimingRow({
        continuesPrior: true,
        priorTiming: {
          anchorSeq: 3,
          startedAt: 1_000,
          firstResponseAt: 1_500,
        },
        endedAt: 30_000,
        interrupted: true,
      }),
    ).toEqual({
      anchorSeq: 3,
      startedAt: 1_000,
      firstResponseAt: 1_500,
      endedAt: 30_000,
      interrupted: true,
    });
  });

  test("resolveTurnTimingRow：非续跑段且无自己的锚点时不写行", () => {
    expect(
      resolveTurnTimingRow({
        continuesPrior: false,
        priorTiming: { anchorSeq: 3, startedAt: 1_000 },
        endedAt: 5_000,
        interrupted: false,
      }),
    ).toBeNull();
    // 续跑段但不知道首段起点（重启后对不上最后一条可见 user 行）：同样不写，
    // 宁可不显示也不能把无关旧轮的时长算进来
    expect(
      resolveTurnTimingRow({
        continuesPrior: true,
        endedAt: 5_000,
        interrupted: false,
      }),
    ).toBeNull();
  });

  test("撕裂尾行后追加工时行：先补换行，不被粘进坏行", async () => {
    const id = "turn-timing-torn";
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      JSON.stringify({
        type: "message",
        seq: 0,
        ui: null,
        agent: { role: "user", content: "hi", timestamp: 100 },
      }) + "\n" + '{"type":"torn',
      "utf8",
    );
    appendTurnTimingRow(id, { anchorSeq: 0, startedAt: 1_000, endedAt: 5_000 });
    const text = readFileSync(sessionPath(id), "utf8");
    const lines = text.split("\n").filter(Boolean);
    // 撕裂行保留，但工时行必须独立成行、可解析
    expect(lines.at(-1)).toContain('"type":"turn_timing"');
    expect(() => JSON.parse(lines.at(-1)!)).not.toThrow();
    expect(scanTranscript(id).turnTimings).toEqual([
      { anchorSeq: 0, startedAt: 1_000, endedAt: 5_000 },
    ]);
  });

  test("同一 UI 轮多段续跑：last-wins 得到首段起点 → 末段收尾的总跨度", async () => {
    const id = "turn-timing-continued";
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({
          type: "message",
          seq: 0,
          ui: null,
          agent: { role: "user", content: "hi", timestamp: 100 },
        }),
        JSON.stringify({
          type: "message",
          seq: 1,
          ui: null,
          agent: {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            timestamp: 900,
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    // 首段 + 两次 goal 续跑段：续跑段继承首段锚点与起点，只推进 endedAt
    appendTurnTimingRow(id, {
      anchorSeq: 0,
      startedAt: 1_000,
      firstResponseAt: 1_500,
      endedAt: 20_000,
    });
    appendTurnTimingRow(id, {
      anchorSeq: 0,
      startedAt: 1_000,
      firstResponseAt: 1_500,
      endedAt: 40_000,
    });
    appendTurnTimingRow(id, {
      anchorSeq: 0,
      startedAt: 1_000,
      firstResponseAt: 1_500,
      endedAt: 60_000,
    });
    expect(scanTranscript(id).turnTimings).toEqual([
      {
        anchorSeq: 0,
        startedAt: 1_000,
        firstResponseAt: 1_500,
        endedAt: 60_000,
      },
    ]);
  });

  test("不占 seq、按 anchorSeq last-wins，坏形状跳过", async () => {
    const id = "turn-timing-scan";
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({
          type: "message",
          seq: 0,
          ui: null,
          agent: { role: "user", content: "hi", timestamp: 100 },
        }),
        JSON.stringify({
          type: "message",
          seq: 1,
          ui: null,
          agent: {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            timestamp: 900,
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    appendTurnTimingRow(id, { anchorSeq: 0, startedAt: 1_000, endedAt: 5_000 });
    // 同一轮重复写：last-wins（重跑前旧行未被截断的兜底）
    appendTurnTimingRow(id, {
      anchorSeq: 0,
      startedAt: 1_000,
      firstResponseAt: 1_500,
      endedAt: 6_000,
      interrupted: true,
    });
    appendTurnTimingRow(id, { anchorSeq: 2, startedAt: 7_000, endedAt: 8_000 });
    // 坏形状（anchorSeq 非数字）忽略
    appendTurnTimingRow(id, {
      anchorSeq: "bad" as unknown as number,
      startedAt: 1,
      endedAt: 2,
    });

    const scan = scanTranscript(id);
    // 工时行不占消息 seq 号段
    expect(scan.messages.map((m) => m.seq)).toEqual([0, 1]);
    expect(scan.turnTimings).toEqual([
      { anchorSeq: 0, startedAt: 1_000, firstResponseAt: 1_500, endedAt: 6_000, interrupted: true },
      { anchorSeq: 2, startedAt: 7_000, endedAt: 8_000 },
    ]);
  });

  test("persist 捕获本轮首条 user 行的 seq 作为锚点（assistant 行不抢锚）", async () => {
    const id = "turn-timing-anchor";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const run = {
      agent: {
        state: {
          messages: [
            assistantMsg([{ type: "text", text: "prelude" }]),
            userMsg("question"),
            assistantMsg([{ type: "text", text: "answer" }]),
          ],
        },
      },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 7,
    } as unknown as Running;

    await persist(run, { earlyUser: true });
    // 首条 user 行分到的 seq = 8（7 被开场的 assistant 占用）
    expect(run.turnAnchorSeq).toBe(8);
  });
});

describe("maybeSummarizeSessionTitle", () => {
  const fakeModel = { id: "m", provider: "p" } as Running["agent"]["state"]["model"];

  const makeRun = (id: string, prompt: string, reply?: string) =>
    ({
      agent: {
        state: {
          model: fakeModel,
          messages: reply
            ? [userMsg(prompt), assistantMsg([{ type: "text", text: reply }])]
            : [userMsg(prompt)],
        },
      },
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
    }) as unknown as Running;

  test("智能标题生成期间手动改名，落盘不覆盖人工标题", async () => {
    const id = "title-race-manual";
    await sessionInsert(id, tmp);
    await sessionTouch(id, "帮我重构用户认证模块", "帮我重构用户认证模块", 1);
    titleSummarizeHook.fn = async () => {
      // 模拟 summary LLM 在飞期间用户点了重命名
      await setSessionName(id, "我手动改的名字");
      return "AI 标题";
    };
    try {
      await maybeSummarizeSessionTitle(
        makeRun(id, "帮我重构用户认证模块", "已完成"),
      );
      const row = getLocalDb()!
        .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
        .get(id)!;
      expect(row.title).toBe("我手动改的名字");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("手动把辅助会话改名为「辅助会话」后，智能标题不得覆盖", async () => {
    const id = "title-side-chat-manual-placeholder";
    await sessionInsert(id, tmp, { kind: "side_chat", parentSession: "parent" });
    await setSessionName(id, "辅助会话");
    let summarizeCalls = 0;
    titleSummarizeHook.fn = async () => {
      summarizeCalls += 1;
      return "自动标题";
    };
    try {
      const run = {
        agent: {
          state: {
            model: fakeModel,
            messages: [
              userMsg(SIDE_CHAT_BOUNDARY_TEXT),
              userMsg("副屏追问"),
              assistantMsg([{ type: "text", text: "回答" }]),
            ],
          },
        },
        sessionId: id,
        sessionKind: "side_chat",
        cwd: tmp,
        persistedSeq: 0,
        jsonlSeq: 0,
      } as unknown as Running;
      await maybeSummarizeSessionTitle(run);
      expect(summarizeCalls).toBe(0);
      const row = getLocalDb()!
        .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
        .get(id)!;
      expect(row.title).toBe("辅助会话");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("辅助会话的智能标题只看边界之后的副屏消息", async () => {
    const id = "title-side-chat";
    await sessionInsert(id, tmp, { kind: "side_chat", parentSession: "parent" });
    // 模拟首条副屏消息落盘后的兜底标题
    await sessionTouch(id, "帮我看下这个 SVG 动画", "帮我看下这个 SVG 动画", 1);
    let capturedPrompt = "";
    titleSummarizeHook.fn = async (_stream, _model, prompt) => {
      capturedPrompt = prompt;
      return "SVG 动画调整";
    };
    try {
      const run = {
        agent: {
          state: {
            model: fakeModel,
            messages: [
              userMsg("父会话的任务：重构认证模块"),
              assistantMsg([{ type: "text", text: "父会话回复" }]),
              userMsg(SIDE_CHAT_BOUNDARY_TEXT),
              userMsg("帮我看下这个 SVG 动画"),
              assistantMsg([{ type: "text", text: "已调整" }]),
            ],
          },
        },
        sessionId: id,
        sessionKind: "side_chat",
        cwd: tmp,
        persistedSeq: 0,
        jsonlSeq: 0,
      } as unknown as Running;
      await maybeSummarizeSessionTitle(run);
      // 不能拿继承的父会话首条消息做标题
      expect(capturedPrompt).toBe("帮我看下这个 SVG 动画");
      const row = getLocalDb()!
        .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
        .get(id)!;
      expect(row.title).toBe("SVG 动画调整");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("辅助会话压缩后边界被摘要替换，标题取摘要之后的副屏消息", async () => {
    const id = "title-side-chat-compacted";
    await sessionInsert(id, tmp, { kind: "side_chat", parentSession: "parent" });
    await sessionTouch(id, "副屏追问", "副屏追问", 1);
    let capturedPrompt = "";
    titleSummarizeHook.fn = async (_stream, _model, prompt) => {
      capturedPrompt = prompt;
      return "副屏追问总结";
    };
    try {
      const run = {
        agent: {
          state: {
            model: fakeModel,
            messages: [
              userMsg(
                COMPACTION_SUMMARY_PREFIX +
                  " 父会话历史摘要 " +
                  COMPACTION_SUMMARY_SUFFIX,
              ),
              userMsg("副屏追问"),
              assistantMsg([{ type: "text", text: "回答" }]),
            ],
          },
        },
        sessionId: id,
        sessionKind: "side_chat",
        cwd: tmp,
        persistedSeq: 0,
        jsonlSeq: 0,
      } as unknown as Running;
      await maybeSummarizeSessionTitle(run);
      expect(capturedPrompt).toBe("副屏追问");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("辅助会话的首条消息/title 落盘取边界之后的副屏消息", async () => {
    const id = "persist-side-chat-title";
    await sessionInsert(id, tmp, { kind: "side_chat", parentSession: "parent" });
    writeFileSync(sessionPath(id), "", "utf8");
    const messages = [
      userMsg("父会话的任务：重构认证模块"),
      assistantMsg([{ type: "text", text: "父会话回复" }]),
      userMsg(SIDE_CHAT_BOUNDARY_TEXT),
      userMsg("副屏自己的问题"),
    ];
    const run = {
      agent: { state: { messages, model: {} } },
      sessionId: id,
      sessionKind: "side_chat",
      cwd: tmp,
      // 前三条是继承的父历史，已经在转录里；本轮只落最后一条副屏消息
      persistedSeq: 3,
      jsonlSeq: 3,
    } as unknown as Running;
    await persist(run, { earlyUser: true });
    const row = getLocalDb()!
      .query<{ title: string; first_message: string }, [string]>(
        "SELECT title, first_message FROM sessions WHERE id = ?",
      )
      .get(id)!;
    expect(row.title).toBe("副屏自己的问题");
    expect(row.first_message).toBe("副屏自己的问题");
  });

  test("提升为普通会话的辅助会话：kind 已清空，标题/首条消息仍只看边界之后", async () => {
    const id = "persist-side-chat-promoted";
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    const messages = [
      userMsg("父会话的任务：重构认证模块"),
      assistantMsg([{ type: "text", text: "父会话回复" }]),
      userMsg(SIDE_CHAT_BOUNDARY_TEXT),
      userMsg("副屏自己的问题"),
    ];
    const run = {
      agent: { state: { messages, model: {} } },
      sessionId: id,
      // 置顶到侧边栏之后：索引行 kind 为空，继承上下文按转录 hidden 行算出
      sessionKind: "",
      inheritedContext: true,
      cwd: tmp,
      persistedSeq: 3,
      jsonlSeq: 3,
    } as unknown as Running;
    await persist(run, { earlyUser: true });
    const row = getLocalDb()!
      .query<{ title: string; first_message: string }, [string]>(
        "SELECT title, first_message FROM sessions WHERE id = ?",
      )
      .get(id)!;
    // 不能退回全量消息、把父会话首条写进索引
    expect(row.title).toBe("副屏自己的问题");
    expect(row.first_message).toBe("副屏自己的问题");

    // 智能标题同样只拿副屏自己的消息
    let capturedPrompt = "";
    titleSummarizeHook.fn = async (_stream, _model, prompt) => {
      capturedPrompt = prompt;
      return "副屏问题总结";
    };
    try {
      await maybeSummarizeSessionTitle(run);
    } finally {
      titleSummarizeHook.fn = undefined;
    }
    expect(capturedPrompt).toBe("副屏自己的问题");
  });

  test("提升后的会话再开辅助会话：标题取最后一条边界之后", async () => {
    const id = "title-side-chat-of-promoted";
    await sessionInsert(id, tmp, { kind: "side_chat", parentSession: "promoted" });
    await sessionTouch(id, "新副屏的问题", "新副屏的问题", 1);
    let capturedPrompt = "";
    titleSummarizeHook.fn = async (_stream, _model, prompt) => {
      capturedPrompt = prompt;
      return "新副屏总结";
    };
    try {
      const run = {
        agent: {
          state: {
            model: fakeModel,
            messages: [
              // 上一层（已提升的会话）继承来的边界与它自己的消息
              userMsg(SIDE_CHAT_BOUNDARY_TEXT),
              userMsg("上一层会话自己的问题"),
              assistantMsg([{ type: "text", text: "回答" }]),
              // 本次创建的边界
              userMsg(SIDE_CHAT_BOUNDARY_TEXT),
              userMsg("新副屏的问题"),
              assistantMsg([{ type: "text", text: "回答" }]),
            ],
          },
        },
        sessionId: id,
        sessionKind: "side_chat",
        inheritedContext: true,
        cwd: tmp,
        persistedSeq: 0,
        jsonlSeq: 0,
      } as unknown as Running;
      await maybeSummarizeSessionTitle(run);
      expect(capturedPrompt).toBe("新副屏的问题");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("兜底标题被 AI 总结替换", async () => {
    const id = "title-auto";
    await sessionInsert(id, tmp);
    titleSummarizeHook.fn = async () => "重构认证模块";
    try {
      await maybeSummarizeSessionTitle(makeRun(id, "帮我重构用户认证模块", "已完成"));
      const row = getLocalDb()!
        .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
        .get(id)!;
      expect(row.title).toBe("重构认证模块");
      // §6 M4：AI 标题与手动改名共用 setSessionName 落盘面 → 转录 session_info 行同步落
      expect(scanTranscript(id).name).toBe("重构认证模块");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("首条是内部注入（日期提醒）时，标题取真实用户消息", async () => {    const id = "title-injected-first";
    await sessionInsert(id, tmp);
    // 模拟 persist 已用真实首条 user 消息写入兜底标题
    await sessionTouch(id, "帮我重构用户认证模块", "帮我重构用户认证模块", 1);
    let capturedPrompt = "";
    titleSummarizeHook.fn = async (_stream, _model, prompt) => {
      capturedPrompt = prompt;
      return "重构认证模块";
    };
    try {
      const run = {
        agent: {
          state: {
            model: fakeModel,
            messages: [
              userMsg(
                "[[capability-reminder]] <system-reminder>\nToday's date is 2026-10-31\n</system-reminder>",
              ),
              userMsg("帮我重构用户认证模块"),
              assistantMsg([{ type: "text", text: "已完成" }]),
            ],
          },
        },
        sessionId: id,
        cwd: tmp,
        persistedSeq: 0,
        jsonlSeq: 0,
      } as unknown as Running;
      await maybeSummarizeSessionTitle(run);
    } finally {
      titleSummarizeHook.fn = undefined;
    }
    expect(capturedPrompt).toBe("帮我重构用户认证模块");
    const row = getLocalDb()!
      .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
      .get(id)!;
    expect(row.title).toBe("重构认证模块");
  });

  test("智能标题落盘后广播 session_info_changed（前端实时改标题）", async () => {
    const id = "title-emit";
    await sessionInsert(id, tmp);
    const frames: Record<string, unknown>[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
      frames.push(JSON.parse(String(c).trim()) as Record<string, unknown>);
      return true;
    };
    titleSummarizeHook.fn = async () => "重构认证模块";
    try {
      await maybeSummarizeSessionTitle(makeRun(id, "帮我重构用户认证模块", "已完成"));
    } finally {
      titleSummarizeHook.fn = undefined;
      (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
        origWrite as unknown as (c: unknown) => boolean;
    }
    const frame = frames.find(
      (f) => f.type === "thread_event" && (f.event as { type?: string })?.type === "session_info_changed",
    );
    expect(frame?.sessionId).toBe(id);
    expect((frame?.event as { name?: string }).name).toBe("重构认证模块");
  });

  test("总结输入剥掉指令芯片标记", async () => {
    const id = "title-chips";
    await sessionInsert(id, tmp);
    let seenPrompt = "";
    titleSummarizeHook.fn = async (_s, _m, userPrompt) => {
      seenPrompt = userPrompt;
      return "用 anxin-ppt 生成 PPT";
    };
    try {
      await maybeSummarizeSessionTitle(
        makeRun(id, ":skill[anxin-ppt]{name=skill:anxin-ppt}生成一下吧svg 也放", "好的"),
      );
      expect(seenPrompt).toBe("anxin-ppt生成一下吧svg 也放");
      const row = getLocalDb()!
        .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
        .get(id)!;
      expect(row.title).toBe("用 anxin-ppt 生成 PPT");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("旧版未剥芯片的兜底标题仍可补总结（守卫兼容）", async () => {
    const id = "title-legacy-chips";
    await sessionInsert(id, tmp);
    const raw = ":skill[anxin-ppt]{name=skill:anxin-ppt}生成一下吧svg 也放";
    const { sessionTouch } = await import("../../src/storage/hostdb");
    await sessionTouch(id, raw.slice(0, 60), raw);
    titleSummarizeHook.fn = async () => "生成 PPT 与 SVG";
    try {
      await maybeSummarizeSessionTitle(makeRun(id, raw, "好的"));
      const row = getLocalDb()!
        .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
        .get(id)!;
      expect(row.title).toBe("生成 PPT 与 SVG");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("手动改名后不覆盖（标题 ≠ 兜底串）", async () => {
    const id = "title-manual";
    await sessionInsert(id, tmp);
    await sessionRename(id, "我的自定义标题");
    let called = false;
    titleSummarizeHook.fn = async () => {
      called = true;
      return "AI 标题";
    };
    try {
      await maybeSummarizeSessionTitle(makeRun(id, "随便聊点什么", "好的"));
      expect(called).toBe(false);
      const row = getLocalDb()!
        .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
        .get(id)!;
      expect(row.title).toBe("我的自定义标题");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("每会话只总结一次（防抖）", async () => {
    const id = "title-debounce";
    await sessionInsert(id, tmp);
    let calls = 0;
    titleSummarizeHook.fn = async () => {
      calls += 1;
      return "首次标题";
    };
    try {
      const run = makeRun(id, "防抖测试", "ok");
      await maybeSummarizeSessionTitle(run);
      await maybeSummarizeSessionTitle(run);
      expect(calls).toBe(1);
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });

  test("总结失败保留兜底标题", async () => {
    const id = "title-fallback";
    await sessionInsert(id, tmp);
    // 生产顺序：persist 先 sessionTouch 写入兜底标题，再触发总结
    const { sessionTouch } = await import("../../src/storage/hostdb");
    await sessionTouch(id, "会失败的标题".slice(0, 60), "会失败的标题");
    titleSummarizeHook.fn = async () => undefined;
    try {
      await maybeSummarizeSessionTitle(makeRun(id, "会失败的标题", "回复"));
      const row = getLocalDb()!
        .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
        .get(id)!;
      expect(row.title).toBe("会失败的标题");
    } finally {
      titleSummarizeHook.fn = undefined;
    }
  });
});

/* ---------------- 上下文设定行（§6 M4 上游对齐） ---------------- */

/**
 * 互测样例（M4 门禁方向 b）：vendored 自上游
 * pi-main packages/coding-agent/src/core/session-manager.ts 的
 * `getSessionContextSettings`——上游把 parseSessionEntries（JSON.parse
 * 不校验）解析出的条目序列回放成 thinking/model 设定。逻辑逐行保持原样，
 * 仅把入参类型放宽成 JSONL 直读的行对象。
 */
function upstreamGetSessionContextSettings(entries: {
  type: string;
  [k: string]: unknown;
}[]): { thinkingLevel: string; model: { provider: string; modelId: string } | null } {
  let thinkingLevel = "off";
  let model: { provider: string; modelId: string } | null = null;

  for (const entry of entries) {
    if (entry.type === "thinking_level_change") {
      thinkingLevel = entry.thinkingLevel as string;
    } else if (entry.type === "model_change") {
      model = { provider: entry.provider as string, modelId: entry.modelId as string };
    } else if (entry.type === "message") {
      const m = entry.message as
        | { role?: string; provider?: string; model?: string }
        | undefined;
      if (m?.role === "assistant") {
        model = { provider: m.provider as string, modelId: m.model as string };
      }
    }
  }

  return { thinkingLevel, model };
}

describe("上下文设定行落盘与回放（§6 M4）", () => {
  test("writer 三件套往返：逐行 JSONL、ISO timestamp、不占 seq；scan 回放 last-wins", async () => {
    const id = "m4-writers";
    await sessionInsert(id, tmp);
    appendModelChangeRow(id, "anthropic", "claude-sonnet-4-5");
    appendThinkingLevelChangeRow(id, "low");
    appendSessionInfoRow(id, "首次命名");
    appendModelChangeRow(id, "openai", "gpt-4o");
    appendThinkingLevelChangeRow(id, "high");
    appendSessionInfoRow(id, "改名后");
    const scan = scanTranscript(id);
    expect(scan.model).toEqual({ provider: "openai", modelId: "gpt-4o" });
    expect(scan.thinkingLevel).toBe("high");
    expect(scan.name).toBe("改名后");
    expect(scan.messages).toEqual([]);
    const rows = readFileSync(sessionPath(id), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows.map((r) => r.type)).toEqual([
      "model_change",
      "thinking_level_change",
      "session_info",
      "model_change",
      "thinking_level_change",
      "session_info",
    ]);
    // timestamp = 上游条目同名字段的 ISO 串（读端不用，纯溯源留档）
    expect(String(rows[0].timestamp)).toMatch(
      new RegExp(`^${new Date().getFullYear()}-\\d{2}-\\d{2}T`),
    );
    // 事件溯源行不占 seq 号段（queue_state/pending_interaction 同款）
    expect(rows.every((r) => !("seq" in r))).toBe(true);
    // 切换后还没有发过消息：不产生会话流分隔线（试模型不应留痕）
    expect(scan.modelChanges).toEqual([]);
  });

  test("modelChanges 锚点 = 切换时已存在的最大 seq；连续重复选择折叠", async () => {
    const id = "m4-modelchanges-anchor";
    await sessionInsert(id, tmp);
    const message = (seq: number) =>
      JSON.stringify({
        type: "message",
        seq,
        ui: null,
        agent: { role: "user", content: `m${seq}` },
      });
    const change = (provider: string, modelId: string, at: string) =>
      JSON.stringify({ type: "model_change", provider, modelId, timestamp: at });
    writeFileSync(
      sessionPath(id),
      [
        message(3),
        change("anthropic", "claude-sonnet", "2026-01-01T00:00:01.000Z"),
        message(4),
        // 同模型重选不产生新分隔线
        change("anthropic", "claude-sonnet", "2026-01-01T00:00:02.000Z"),
        change("openai", "gpt-4o", "2026-01-01T00:00:03.000Z"),
        message(5),
        // 切完还没发消息：尾部切换不渲染
        change("openai", "gpt-5", "2026-01-01T00:00:04.000Z"),
      ].join("\n") + "\n",
      "utf8",
    );
    const scan = scanTranscript(id);
    expect(scan.model).toEqual({ provider: "openai", modelId: "gpt-5" });
    expect(scan.modelChanges).toEqual([
      {
        provider: "anthropic",
        modelId: "claude-sonnet",
        timestamp: Date.parse("2026-01-01T00:00:01.000Z"),
        afterSeq: 3,
      },
      {
        provider: "openai",
        modelId: "gpt-4o",
        timestamp: Date.parse("2026-01-01T00:00:03.000Z"),
        afterSeq: 4,
      },
    ]);
  });

  test("同一消息边界前的多次切换只留最后一次", async () => {
    const id = "m4-modelchanges-coalesce";
    await sessionInsert(id, tmp);
    const change = (provider: string, modelId: string, at: string) =>
      JSON.stringify({ type: "model_change", provider, modelId, timestamp: at });
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({
          type: "message",
          seq: 0,
          ui: null,
          agent: { role: "user", content: "hi" },
        }),
        change("anthropic", "claude", "2026-01-01T00:00:01.000Z"),
        change("openai", "gpt-4o", "2026-01-01T00:00:02.000Z"),
        change("google", "gemini", "2026-01-01T00:00:03.000Z"),
        JSON.stringify({
          type: "message",
          seq: 1,
          ui: null,
          agent: { role: "user", content: "next" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const scan = scanTranscript(id);
    expect(scan.modelChanges).toEqual([
      {
        provider: "google",
        modelId: "gemini",
        timestamp: Date.parse("2026-01-01T00:00:03.000Z"),
        afterSeq: 0,
      },
    ]);
  });

  test("无设定行 = 三值全 null：旧会话恢复回落偏好行/全局的路径不受影响", async () => {
    const id = "m4-legacy";
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      JSON.stringify({
        type: "message",
        seq: 0,
        ui: null,
        agent: { role: "user", content: "hi" },
      }) + "\n",
    );
    const scan = scanTranscript(id);
    expect(scan).toMatchObject({ model: null, thinkingLevel: null, name: null });
    expect(scan.messages).toHaveLength(1);
  });

  test("形状不符的设定行与未知行忽略，不覆盖最后有效值", async () => {
    const id = "m4-malformed";
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({
          type: "model_change",
          provider: "openai",
          modelId: "gpt-4o",
          timestamp: "2026-01-01T00:00:00.000Z",
        }),
        JSON.stringify({ type: "model_change", provider: "缺modelId" }),
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: 42 }),
        JSON.stringify({ type: "session_info" }),
        // 上游树形态的未知行（label）：跳过不炸
        JSON.stringify({ type: "label", id: "x9y8z7w6", parentId: "d4e5f6g7", label: "标记" }),
        JSON.stringify({ type: "session_info", name: "有效名" }),
        "{ 撕裂的尾行",
      ].join("\n") + "\n",
    );
    const scan = scanTranscript(id);
    expect(scan.model).toEqual({ provider: "openai", modelId: "gpt-4o" }); // 坏行不覆盖好值
    expect(scan.thinkingLevel).toBeNull(); // 类型错的不进
    expect(scan.name).toBe("有效名"); // 最后一条有效行 wins
  });

  test("空串名 = 显式清名，与无行的 null 可区分", async () => {
    const id = "m4-clearname";
    await sessionInsert(id, tmp);
    appendSessionInfoRow(id, "A");
    expect(scanTranscript(id).name).toBe("A");
    appendSessionInfoRow(id, "");
    expect(scanTranscript(id).name).toBe("");
  });

  test("setSessionName：先落转录行（真值），再同步索引 title 列（投影）", async () => {
    const id = "m4-rename";
    await sessionInsert(id, tmp);
    await setSessionName(id, "交接命名");
    expect(scanTranscript(id).name).toBe("交接命名");
    const row = getLocalDb()!
      .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
      .get(id)!;
    expect(row.title).toBe("交接命名");
  });
});

describe("与上游 v3 解析器互测（§10 M4 门禁）", () => {
  test("方向 a：上游文档原版 v3 条目行（树形态）我们的回放读得出", async () => {
    const id = "m4-upstream-in";
    await sessionInsert(id, tmp);
    // 逐字取自 pi-main packages/coding-agent/docs/session-format.md 的示例条目
    writeFileSync(
      sessionPath(id),
      [
        '{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project","parentSession":"/path/to/original/session.jsonl"}',
        '{"type":"message","id":"a1b2c3d4","parentId":"prev1234","timestamp":"2024-12-03T14:00:01.000Z","message":{"role":"user","content":"Hello","timestamp":1733234401000}}',
        '{"type":"model_change","id":"d4e5f6g7","parentId":"c3d4e5f6","timestamp":"2024-12-03T14:05:00.000Z","provider":"openai","modelId":"gpt-4o"}',
        '{"type":"thinking_level_change","id":"e5f6g7h8","parentId":"d4e5f6g7","timestamp":"2024-12-03T14:06:00.000Z","thinkingLevel":"high"}',
        '{"type":"session_info","id":"k1l2m3n4","parentId":"j0k1l2m3","timestamp":"2024-12-03T14:35:00.000Z","name":"Refactor auth module"}',
      ].join("\n") + "\n",
    );
    const scan = scanTranscript(id);
    expect(scan.model).toEqual({ provider: "openai", modelId: "gpt-4o" });
    expect(scan.thinkingLevel).toBe("high");
    expect(scan.name).toBe("Refactor auth module");
    // 上游 message 行无 seq 字段 → 按未知行跳过：我们的消息重建不被外来格式污染
    // （线性子集的边界，§11 决策 4：字段名抄上游保证设定行互读，树语义不采纳）
    expect(scan.messages).toEqual([]);
  });

  test("方向 b：我们 writer 写的行，上游 getSessionContextSettings 回放读得出", async () => {
    const id = "m4-upstream-out";
    await sessionInsert(id, tmp);
    appendModelChangeRow(id, "anthropic", "claude-sonnet-4-5");
    appendThinkingLevelChangeRow(id, "medium");
    appendModelChangeRow(id, "openai", "gpt-4o");
    const entries = readFileSync(sessionPath(id), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; [k: string]: unknown });
    expect(upstreamGetSessionContextSettings(entries)).toEqual({
      thinkingLevel: "medium",
      model: { provider: "openai", modelId: "gpt-4o" },
    });
  });
});

describe("steer 哨兵前缀（并入当前轮的注入消息）", () => {
  test("historyToUiMessages：带前缀的用户行 → 文本剥前缀 + data-steeredNote 标记 part", () => {
    const messages = historyToUiMessages([
      { agent: userMsg(`${STEER_PREFIX}底部导航图标修一下`), seq: 7 },
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.parts).toEqual([
      { type: "data-steeredNote", id: "steered-7", data: {} },
      { type: "text", text: "底部导航图标修一下" },
    ]);
  });

  test("toUiMessage 同口径：标记 part 带上 seq 基准 id", () => {
    const ui = toUiMessage(userMsg(`${STEER_PREFIX}并入的追问`), 11)!;
    expect(ui.parts[0]).toEqual({
      type: "data-steeredNote",
      id: "steered-11",
      data: {},
    });
  });

  test("普通用户行不受影响：无标记 part，文本原样", () => {
    const messages = historyToUiMessages([{ agent: userMsg("普通提问"), seq: 3 }]);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.parts).toEqual([{ type: "text", text: "普通提问" }]);
  });

  test("auto-continue 注入行在历史重建中隐藏（与 toUiMessage 同口径）", () => {
    const messages = historyToUiMessages([
      {
        agent: userMsg("[[auto-continue]] 上一条回复因达到输出 token 上限被截断"),
        seq: 9,
      },
    ]);
    expect(messages).toEqual([]);
  });

  test("capability-reminder 注入行同口径隐藏（toUiMessage 与历史重建）", () => {
    const reminder = userMsg(
      "[[capability-reminder]] <system-reminder>\n别再重复同一个失败调用\n</system-reminder>",
    );
    expect(toUiMessage(reminder, 12)).toBeNull();
    expect(historyToUiMessages([{ agent: reminder, seq: 12 }])).toEqual([]);
  });

  test("subagent-report 注入行同口径隐藏（toUiMessage 与历史重建）", () => {
    const report = userMsg(
      "[[subagent-report]] Background subagents you started with Task have finished. Their reports follow.\n\n[explorer (delegation 11111111, completed)]\nreport body",
    );
    expect(toUiMessage(report, 13)).toBeNull();
    expect(historyToUiMessages([{ agent: report, seq: 13 }])).toEqual([]);
  });

  // 哨兵普及前落盘的裸导语：判定兼认旧文案，存量泄漏行（刷新后渲染成用户
  // 气泡的报告全文）不需要迁移脚本一并隐藏
  test("旧版裸导语的报告注入同样隐藏（存量行兜底）", () => {
    const legacy = userMsg(
      "Background subagents you started with Task have finished. Their reports follow.\n\n[explorer (delegation 11111111, completed)]\nreport body",
    );
    expect(toUiMessage(legacy, 14)).toBeNull();
    expect(historyToUiMessages([{ agent: legacy, seq: 14 }])).toEqual([]);
  });
});

describe("连续截断预算耗尽的最终中止标记", () => {
  const truncatedAssistant = (): Message =>
    ({
      role: "assistant",
      stopReason: "length",
      content: [{ type: "thinking", thinking: "把整轮输出预算烧在思考上……" }],
    }) as unknown as Message;
  const sentinelUser = (): Message =>
    userMsg("[[auto-continue]] 上一条回复因达到输出 token 上限被截断");

  describe("isTruncationStoppedRow", () => {
    test("截断无 toolCall 且下一行是哨兵续跑 → 中途截断，非中止", () => {
      expect(
        isTruncationStoppedRow(
          { agent: truncatedAssistant() },
          { agent: sentinelUser() },
        ),
      ).toBe(false);
    });
    test("下一行是能力收尾提醒哨兵 → 同口径视为循环继续，非中止", () => {
      expect(
        isTruncationStoppedRow(
          { agent: truncatedAssistant() },
          {
            agent: userMsg(
              "[[capability-reminder]] <system-reminder>\nstop repeating\n</system-reminder>",
            ),
          },
        ),
      ).toBe(false);
    });
    // subagent-report 不在续跑哨兵之列：截断轮的下一行必是 auto-continue
    // （续跑先于收敛），报告注入不紧跟截断行出现；若出现说明续跑确实没发生，
    // 本轮就该标「任务已中止」
    test("下一行是 subagent-report 注入 → 仍标最终中止（不属于续跑哨兵）", () => {
      expect(
        isTruncationStoppedRow(
          { agent: truncatedAssistant() },
          {
            agent: userMsg(
              "[[subagent-report]] Background subagents you started with Task have finished.",
            ),
          },
        ),
      ).toBe(true);
    });
    test("截断无 toolCall 且下一行是普通 user / EOF → 最终中止", () => {
      expect(
        isTruncationStoppedRow({ agent: truncatedAssistant() }, { agent: userMsg("继续") }),
      ).toBe(true);
      expect(isTruncationStoppedRow({ agent: truncatedAssistant() })).toBe(true);
    });
    test("带 toolCall 的截断轮 / 非 length 收尾 → 不是中止行", () => {
      expect(
        isTruncationStoppedRow({
          agent: {
            role: "assistant",
            stopReason: "length",
            content: [{ type: "toolCall", id: "t1", name: "write", arguments: {} }],
          } as unknown as Message,
        }),
      ).toBe(false);
      expect(
        isTruncationStoppedRow(
          { agent: { role: "assistant", stopReason: "stop", content: [] } as unknown as Message },
          { agent: userMsg("继续") },
        ),
      ).toBe(false);
    });
  });

  test("historyToUiMessages：预算耗尽的截断轮补 data-truncation-stopped part", () => {
    const rows = [
      { agent: userMsg("开始任务"), seq: 0 },
      { agent: truncatedAssistant(), seq: 1 },
      { agent: sentinelUser(), seq: 2 },
      { agent: truncatedAssistant(), seq: 3 },
      { agent: userMsg("继续吧"), seq: 4 },
    ];
    const messages = historyToUiMessages(rows);
    // 第 1 个截断轮后面跟哨兵（中途截断）不标；第 2 个后面是普通 user（预算耗尽）标
    const marked = messages
      .filter((m) =>
        m.parts.some((p) => (p as { type?: string }).type === "data-truncation-stopped"),
      )
      .map((m) => m.id);
    expect(marked).toEqual(["msg-3"]);
  });

  test("分页窗未触及会话末尾时，窗口末行不判中止（防误标）", () => {
    const messages = historyToUiMessages(
      [
        { agent: userMsg("开始任务"), seq: 0 },
        { agent: truncatedAssistant(), seq: 1 },
      ],
      [],
      { reachesSessionEnd: false },
    );
    expect(
      messages.some((m) =>
        m.parts.some((p) => (p as { type?: string }).type === "data-truncation-stopped"),
      ),
    ).toBe(false);
  });
});

describe("rewriteTranscriptHeaderCwd：换工作目录的原子 header 改写", () => {
  const headerOf = (id: string): Record<string, unknown> =>
    JSON.parse(readFileSync(sessionPath(id), "utf8").split("\n")[0]!) as Record<
      string,
      unknown
    >;

  test("只改 cwd：body 逐字节保留、parentSession 保留、末尾补换行", () => {
    const id = "hdr-rewrite";
    const body =
      '{"type":"message","seq":0,"agent":{"role":"user","content":"hi"}}';
    writeFileSync(
      sessionPath(id),
      JSON.stringify({
        type: "header",
        schema: 1,
        id,
        cwd: "/old",
        created_at: "2026-01-01T00:00:00.000Z",
        parentSession: "parent-id",
      }) +
        "\n" +
        body,
    );

    rewriteTranscriptHeaderCwd(id, "/new/repo");

    const text = readFileSync(sessionPath(id), "utf8");
    const lines = text.split("\n");
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: "header",
      schema: 1,
      id,
      cwd: "/new/repo",
      created_at: "2026-01-01T00:00:00.000Z",
      parentSession: "parent-id",
    });
    expect(lines[1]).toBe(body);
    // 撕裂尾行原样保留，但要补换行，保证下次 append 从行首开始
    expect(text.endsWith("\n")).toBe(true);
  });

  test("缺失/空文件补一行 header", () => {
    const missing = "hdr-missing";
    rewriteTranscriptHeaderCwd(missing, "/fresh");
    expect(headerOf(missing)).toMatchObject({
      type: "header",
      id: missing,
      cwd: "/fresh",
    });

    const empty = "hdr-empty";
    writeFileSync(sessionPath(empty), "");
    rewriteTranscriptHeaderCwd(empty, "/empty-cwd");
    expect(headerOf(empty)).toMatchObject({
      type: "header",
      id: empty,
      cwd: "/empty-cwd",
    });
  });

  test("损坏 header 抛错且源文件不动", () => {
    const notHeader = "hdr-not-header";
    const notHeaderText =
      '{"type":"message","seq":0}\n{"type":"message","seq":1}\n';
    writeFileSync(sessionPath(notHeader), notHeaderText);
    expect(() => rewriteTranscriptHeaderCwd(notHeader, "/x")).toThrow(
      /not a header/,
    );
    expect(readFileSync(sessionPath(notHeader), "utf8")).toBe(notHeaderText);

    const badJson = "hdr-bad-json";
    const badJsonText = "not-json\n";
    writeFileSync(sessionPath(badJson), badJsonText);
    expect(() => rewriteTranscriptHeaderCwd(badJson, "/x")).toThrow(
      /not valid JSON/,
    );
    expect(readFileSync(sessionPath(badJson), "utf8")).toBe(badJsonText);
  });

  test("写入失败不留 tmp 文件", () => {
    // Windows 的 chmod 不阻止创建文件，跳过只读目录模拟
    if (process.platform === "win32") return;
    const id = "hdr-readonly";
    writeFileSync(
      sessionPath(id),
      JSON.stringify({ type: "header", schema: 1, id, cwd: "/old" }) + "\n",
    );
    const sessionsDir = path.dirname(sessionPath(id));
    chmodSync(sessionsDir, 0o555);
    try {
      expect(() => rewriteTranscriptHeaderCwd(id, "/new")).toThrow();
    } finally {
      chmodSync(sessionsDir, 0o755);
    }
    expect(
      readdirSync(sessionsDir).filter(
        (f) => f.includes(".cwd-") && f.endsWith(".tmp"),
      ),
    ).toEqual([]);
  });
});

describe("目标完成验收时间线行（goal_verification）", () => {
  test("append 落盘 → scanTranscript 收回并按 seq 排序；增量续读能看到新行", async () => {
    const id = "goal-verification-scan";
    await sessionInsert(id, tmp);
    const verification = {
      seq: 3,
      goalId: "g1",
      iteration: 1,
      anchorSeq: 2,
      status: "notSatisfied" as const,
      passed: false,
      reason: "验收缺少测试结果",
      nextAction: "补跑 bun test",
      verifierModel: "anthropic/claude-sonnet",
      tokensUsed: 123,
      at: 1_700_000_000_000,
    };
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({ type: "message", seq: 0, ui: null, agent: userMsg("开始") }),
        JSON.stringify({
          type: "message",
          seq: 1,
          ui: null,
          agent: assistantMsg([{ type: "text", text: "done" }]),
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const before = scanTranscript(id);
    expect(before.goalVerifications).toEqual([]);

    appendGoalVerificationRow(id, verification);
    const after = scanTranscript(id);
    expect(after.goalVerifications).toEqual([verification]);
    // 旧消息行增量复用（append-only 路径仍成立）
    expect(after.messages[0]).toBe(before.messages[0]);
  });

  test("畸形行忽略；历史重建按 seq 生成 data-goal-verification part 与稳定 id", async () => {
    const id = "goal-verification-history";
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({ type: "message", seq: 0, ui: null, agent: userMsg("开始") }),
        JSON.stringify({
          type: "message",
          seq: 1,
          ui: null,
          agent: assistantMsg([{ type: "text", text: "done" }]),
        }),
        JSON.stringify({
          type: "goal_verification",
          seq: "bad",
          goalId: "g1",
          iteration: 1,
          anchorSeq: 1,
          status: "passed",
          passed: true,
          reason: "ok",
          at: 1,
        }),
        JSON.stringify({
          type: "goal_verification",
          seq: 2,
          goalId: "g1",
          iteration: 1,
          anchorSeq: 1,
          status: "notSatisfied",
          passed: false,
          reason: "少了 README 示例",
          nextAction: "补一段安装示例",
          at: 1_700_000_000_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const scan = scanTranscript(id);
    expect(scan.goalVerifications).toHaveLength(1);
    expect(scan.goalVerifications[0]).toMatchObject({
      seq: 2,
      iteration: 1,
      status: "notSatisfied",
      anchorSeq: 1,
    });
    const rows = [
      ...scan.messages.map((m) => ({ agent: m.agent, seq: m.seq })),
      ...scan.goalVerifications.map((v) => ({
        agent: { role: "goalVerification", ...v } as unknown as Message,
        seq: v.seq,
      })),
    ].sort((a, b) => a.seq - b.seq);
    const ui = historyToUiMessages(rows);
    expect(ui.map((m) => m.id)).toEqual(["msg-0", "msg-1", "msg-2"]);
    const divider = ui[2]!;
    expect(divider.parts).toEqual([
      {
        type: "data-goal-verification",
        id: "gv-2",
        data: {
          goalId: "g1",
          iteration: 1,
          status: "notSatisfied",
          passed: false,
          reason: "少了 README 示例",
          nextAction: "补一段安装示例",
        },
      },
    ]);
    expect((divider.metadata as { createdAt?: number } | undefined)?.createdAt).toBe(
      1_700_000_000_000,
    );
  });
});
