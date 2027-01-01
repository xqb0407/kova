import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import {
  onAgentEvent,
  setActiveReqId,
  beginRun,
  send,
  sendThreadSnapshotFrame,
} from "../../src/protocol/stream";
import { writeStdoutLine } from "../../src/protocol/stdout-writer";
import { initStorage, sessionPath } from "../../src/storage/storage";
import { sessionInsert } from "../../src/storage/hostdb";
import type { Running } from "../../src/types";

/** 捕获协议流（stream.send 写 process.stdout） */
const lines: string[] = [];
let origWrite: typeof process.stdout.write;

beforeAll(() => {
  origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write = (
    c: unknown,
  ) => {
    lines.push(String(c));
    return true;
  };
});

afterAll(() => {
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
    origWrite as unknown as (c: unknown) => boolean;
});

const run = {
  agent: { state: { messages: [] } },
  threadId: "th-stream",
  sessionId: "s",
  cwd: ".",
  persistedSeq: 0,
} as unknown as Running;

const ev = (e: Record<string, unknown>) => e as unknown as AgentEvent;
const last = () => JSON.parse(lines[lines.length - 1]);

describe("onAgentEvent", () => {
  let textId = "";
  let reasoningId = "";

  beforeAll(() => {
    setActiveReqId("th-stream", "r1");
    beginRun("th-stream");
  });

  afterAll(() => {
    setActiveReqId("th-stream", null);
  });

  test("text_start allocates a stable content id", () => {
    onAgentEvent(
      ev({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } }),
      run,
    );
    const chunk = last().chunk as { type: string; id: string };
    expect(last().id).toBe("r1");
    expect(chunk.type).toBe("text-start");
    expect(chunk.id).toMatch(/^text-\d+-0$/);
    textId = chunk.id;
  });

  test("text_delta reuses the same content id", () => {
    onAgentEvent(
      ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" } }),
      run,
    );
    expect(last()).toEqual({ id: "r1", chunk: { type: "text-delta", id: textId, delta: "hi" } });
  });

  test("text_end closes the content", () => {
    onAgentEvent(
      ev({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0 } }),
      run,
    );
    expect(last()).toEqual({ id: "r1", chunk: { type: "text-end", id: textId } });
  });

  test("thinking events use reasoning ids", () => {
    onAgentEvent(
      ev({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 1 } }),
      run,
    );
    const chunk = last().chunk as { type: string; id: string };
    expect(chunk.type).toBe("reasoning-start");
    expect(chunk.id).toMatch(/^reasoning-\d+-1$/);
    reasoningId = chunk.id;
    onAgentEvent(
      ev({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 1 } }),
      run,
    );
    expect(last()).toEqual({ id: "r1", chunk: { type: "reasoning-end", id: reasoningId } });
  });

  test("message_end with error stopReason emits an error chunk", async () => {
    // message_end 现在先 await persist 再发 chunk（落盘在 reqId 短路之前），断言需等 settle
    await onAgentEvent(
      ev({ type: "message_end", message: { stopReason: "error", errorMessage: "boom" } }),
      run,
    );
    expect(last()).toEqual({
      id: "r1",
      chunk: {
        type: "error",
        errorText: "boom",
        // §8：provider 流出路的含糊串按供应商兜底归因
        error: { code: "PROVIDER_ERROR", source: "provider", retryable: true },
      },
    });
  });

  test("tool events carry call id and output", async () => {
    onAgentEvent(
      ev({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { file_path: "a" } }),
      run,
    );
    expect(last()).toEqual({
      id: "r1",
      chunk: { type: "tool-input-available", toolCallId: "call-1", toolName: "read", input: { file_path: "a" } },
    });
    // 图片归一化是 async（解码/缩放），tool_execution_end 需要等 settle
    await onAgentEvent(
      ev({ type: "tool_execution_end", toolCallId: "call-1", result: { content: [{ type: "text", text: "out" }] } }),
      run,
    );
    expect(last()).toEqual({
      id: "r1",
      chunk: { type: "tool-output-available", toolCallId: "call-1", output: "out" },
    });
  });

  test("error tool results emit tool-output-error (isError 透传)", async () => {
    await onAgentEvent(
      ev({
        type: "tool_execution_end",
        toolCallId: "call-err",
        toolName: "write",
        isError: true,
        result: { content: [{ type: "text", text: "User rejected this tool call. Ask how to proceed." }] },
      }),
      run,
    );
    expect(last()).toEqual({
      id: "r1",
      chunk: {
        type: "tool-output-error",
        toolCallId: "call-err",
        errorText: "User rejected this tool call. Ask how to proceed.",
      },
    });
  });

  test("tool result image blocks emit data-image chunks after output", async () => {
    const png1x1 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await onAgentEvent(
      ev({
        type: "tool_execution_end",
        toolCallId: "call-img",
        toolName: "generate_image",
        result: {
          content: [
            { type: "text", text: "画好了" },
            { type: "image", data: png1x1, mimeType: "image/png" },
          ],
        },
      }),
      run,
    );
    const out = JSON.parse(lines[lines.length - 2]);
    const img = JSON.parse(lines[lines.length - 1]);
    expect(out).toEqual({
      id: "r1",
      chunk: { type: "tool-output-available", toolCallId: "call-img", output: "画好了\n" },
    });
    expect(img.id).toBe("r1");
    expect(img.chunk.type).toBe("data-image");
    expect(img.chunk.id).toBe("img-call-img-0");
    expect(img.chunk.data).toEqual({
      src: `data:image/png;base64,${png1x1}`,
      mimeType: "image/png",
      bytes: Math.floor((png1x1.length * 3) / 4),
      toolCallId: "call-img",
      toolName: "generate_image",
      alt: "画好了",
    });
  });

  test("tool result images follow the model inputLimits.images.resize before the wire", async () => {
    const png4x4 =
      "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGP4z8DwHxkzkC4AADxAH+HggXe0AAAAAElFTkSuQmCC";
    const state = run.agent.state as unknown as Record<string, unknown>;
    state.model = { inputLimits: { images: { resize: { maxWidth: 2, maxHeight: 2 } } } };
    const before = lines.length;
    try {
      await onAgentEvent(
        ev({
          type: "tool_execution_end",
          toolCallId: "call-resize",
          toolName: "generate_image",
          result: { content: [{ type: "image", data: png4x4, mimeType: "image/png" }] },
        }),
        run,
      );
    } finally {
      delete state.model;
    }
    const emitted = lines.slice(before);
    const out = JSON.parse(emitted[emitted.length - 2]!);
    const img = JSON.parse(emitted[emitted.length - 1]!);
    // 图被缩到 2x2（base64 变了），output 里带坐标映射说明
    expect(img.chunk.type).toBe("data-image");
    expect(img.chunk.data.src).not.toBe(`data:image/png;base64,${png4x4}`);
    expect(out.chunk.output).toContain("缩放");
  });

  test("oversized image blocks are downscaled or downgraded before the wire", async () => {
    const big = "A".repeat(4 * 1024 * 1024); // ≈3 MiB 原始，不是可解码图片
    const before = lines.length;
    await onAgentEvent(
      ev({
        type: "tool_execution_end",
        toolCallId: "call-big",
        toolName: "screenshot",
        result: {
          content: [
            { type: "text", text: "shot" },
            { type: "image", data: big, mimeType: "image/png" },
          ],
        },
      }),
      run,
    );
    // 处理不了 → 降级成一行 text 说明；不会再上 data-image
    const emitted = lines.slice(before);
    const out = JSON.parse(emitted[emitted.length - 1]!);
    expect(out.chunk.type).toBe("tool-output-available");
    expect(out.chunk.output).toContain("图片未能展示");
    expect(emitted.some((line) => line.includes("data-image"))).toBe(false);
  });

  test("no output when no active request", () => {
    setActiveReqId("th-stream", null);
    const before = lines.length;
    onAgentEvent(
      ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } }),
      run,
    );
    expect(lines.length).toBe(before);
    setActiveReqId("th-stream", "r1");
  });
});

// L0-1 回归：assistant/toolResult 在 message_end 即落盘，不再只有 agent_end 一个提交点
describe("onAgentEvent message_end persistence", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-stream-persist-"));

  beforeAll(() => {
    initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
  });

  async function mkRun(id: string): Promise<Running> {
    await sessionInsert(id, tmp);
    writeFileSync(sessionPath(id), "", "utf8");
    beginRun("th-" + id);
    return {
      agent: { state: { messages: [] as unknown[] } },
      threadId: "th-" + id,
      sessionId: id,
      cwd: tmp,
      persistedSeq: 0,
      jsonlSeq: 0,
    } as unknown as Running;
  }
  const msgs = (r: Running) => r.agent.state.messages as unknown[];
  const rows = (id: string) =>
    readFileSync(sessionPath(id), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; agent: { role: string } });

  test("assistant message_end 落盘即使没有 agent_end（旁路 run 无 reqId 也覆盖）", async () => {
    const id = "stream-persist-bypass";
    const r = await mkRun(id);
    // 模拟 agent-core 时序：消息先 push 进 state.messages，监听器才收到 message_end
    const user = { role: "user", content: "写个小游戏" };
    const assistant = { role: "assistant", content: [{ type: "text", text: "好的" }], stopReason: "stop" };
    setActiveReqId(r.threadId, null); // 旁路/automation run：无协议 reqId
    msgs(r).push(user);
    await onAgentEvent(ev({ type: "message_end", message: user }), r);
    const before = lines.length;
    msgs(r).push(assistant);
    await onAgentEvent(ev({ type: "message_end", message: assistant }), r);
    expect(lines.length).toBe(before); // 无 reqId → 不上协议流，但落盘必须发生
    expect(rows(id).map((x) => x.agent.role)).toEqual(["user", "assistant"]);
    expect(r.persistedSeq).toBe(2);
  });

  test("多条消息按 message_end 增量追加，已落盘行不重写", async () => {
    const id = "stream-persist-inc";
    const r = await mkRun(id);
    setActiveReqId(r.threadId, "r-inc");
    const assistant = {
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "read", arguments: { file_path: "a" } }],
      stopReason: "toolUse",
    };
    const toolResult = {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "read",
      content: [{ type: "text", text: "out" }],
      isError: false,
    };
    msgs(r).push(assistant);
    await onAgentEvent(ev({ type: "message_end", message: assistant }), r);
    const first = readFileSync(sessionPath(id), "utf8");
    msgs(r).push(toolResult);
    await onAgentEvent(ev({ type: "message_end", message: toolResult }), r);
    const after = readFileSync(sessionPath(id), "utf8");
    expect(after.startsWith(first)).toBe(true);
    expect(rows(id).map((x) => x.agent.role)).toEqual(["assistant", "toolResult"]);
    // 再次 message_end（persist 增量视图无新消息）文件不变
    await onAgentEvent(ev({ type: "message_end", message: toolResult }), r);
    expect(readFileSync(sessionPath(id), "utf8")).toBe(after);
    setActiveReqId(r.threadId, null);
  });
});

describe("大帧 stdout 背压", () => {
  test("写缓冲满时等待 drain，期间小帧排队且不与大帧交错", async () => {
    const chunks: string[] = [];
    const previousWrite = process.stdout.write;
    let sawBackpressure = false;
    (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (
      chunk: unknown,
    ) => {
      chunks.push(String(chunk));
      if (!sawBackpressure) {
        sawBackpressure = true;
        setTimeout(() => {
          (process.stdout as unknown as { emit: (event: string) => boolean }).emit(
            "drain",
          );
        }, 0);
        return false;
      }
      return true;
    };
    try {
      const framePromise = sendThreadSnapshotFrame(
        "r-bp",
        { metadata: { id: "s-bp" } },
        [{ role: "user", content: "hi" }],
      );
      // 等流式写任务真正开始并触发第一次 backpressure
      while (chunks.length === 0) await Promise.resolve();
      expect(sawBackpressure).toBe(true);
      send({ id: "small", type: "pong" });
      // host_query RPC 也走统一 writer：必须排队而不是插进大帧中间
      writeStdoutLine({ type: "host_query", id: "hq-1", kind: "read", params: {} });
      await framePromise;
      const rows = chunks
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({
        id: "r-bp",
        type: "thread_snapshot",
        snapshot: {
          messages: [{ role: "user", content: "hi" }],
          metadata: { id: "s-bp" },
        },
      });
      expect(rows[1]).toMatchObject({ id: "small", type: "pong" });
      expect(rows[2]).toMatchObject({ type: "host_query", id: "hq-1" });
    } finally {
      (process.stdout as unknown as { write: typeof previousWrite }).write =
        previousWrite;
    }
  });
});

describe("onAgentEvent nativeEvents（桌面原生事件客户端）", () => {
  test("跳过 legacy text/reasoning/tool chunk，只留状态机", async () => {
    const nativeRun = {
      ...run,
      threadId: "th-native",
      sessionId: "s-native",
      nativeEvents: true,
    } as unknown as Running;
    setActiveReqId("th-native", "r-native");
    beginRun("th-native");
    const before = lines.length;
    try {
      onAgentEvent(
        ev({
          type: "message_update",
          assistantMessageEvent: { type: "text_start", contentIndex: 0 },
        }),
        nativeRun,
      );
      onAgentEvent(
        ev({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
        }),
        nativeRun,
      );
      onAgentEvent(
        ev({
          type: "message_update",
          assistantMessageEvent: { type: "thinking_start", contentIndex: 1 },
        }),
        nativeRun,
      );
      onAgentEvent(
        ev({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: {} }),
        nativeRun,
      );
      await onAgentEvent(
        ev({
          type: "tool_execution_end",
          toolCallId: "t1",
          toolName: "read",
          result: { content: [] },
          isError: false,
        }),
        nativeRun,
      );
      expect(lines.length).toBe(before);
    } finally {
      setActiveReqId("th-native", null);
    }
  });
});
