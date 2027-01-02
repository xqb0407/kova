import { beforeEach, describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage, sessionPath } from "../../src/storage/storage";
import {
  sessionInsert,
  sessionGet,
  sessionRename,
  sessionTouch,
  getLocalDb,
  modelsReplace,
  customProviderUpsert,
  kvSet,
} from "../../src/storage/hostdb";
import { dispatch, dispatchPrompt, handleLine, setInitGate } from "../../src/protocol/protocol";
import { rulesFilePath, soulFilePath } from "../../src/agent/personalization";
import { drainPromptUpdates, syncRunPrompt } from "../../src/agent/modes";
import {
  DEFAULT_MEMORY_CONFIG,
  applyMemoryConfig,
  resetMemoryConfigForTest,
} from "../../src/agent/memory";
import {
  enqueueTurn,
  isTurnBusy,
  markTurnEnd,
  markTurnStart,
  pauseQueue,
  resetQueueForTests,
} from "../../src/sessions/prompt-queue";
import {
  noteSteerAccepted,
  resetSteerDeliveriesForTests,
} from "../../src/sessions/steer-delivery";
import { dropRun, ensureTaskSessionDir, noteActiveTurn, resolveSession, running, trackSessionRun } from "../../src/sessions/sessions";
import {
  beginInteraction,
  dropSessionInteractions,
  rememberThreadSession,
} from "../../src/sessions/pending-interactions";
import { buildTools } from "../../src/tools/tools";
import { setActiveReqId } from "../../src/protocol/stream";
import {
  scanTranscript,
  appendTodoRow,
  readGoalState,
  AUTO_CONTINUE_PREFIX,
} from "../../src/sessions/transcript";
import { clearTodoState, writeTodoState } from "../../src/todo/todo-store";
import {
  dropGoalEvidence,
  getGoalEvidence,
  restoreGoalEvidence,
  verifyEvidenceRefs,
} from "../../src/goal/goal-evidence";
import { buildTodoWriteTool } from "../../src/todo/todo";
import { discoveryFingerprint } from "../../src/model/dynamic-discovery";
import {
  getModels,
  registerCustomProvider,
  setCurrentModelKey,
  setCurrentThinkingLevel,
} from "../../src/model/model-catalog";
import type { Running } from "../../src/types";
import { captureNdjsonStdout } from "../helpers/ndjson";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-protocol-"));
const prevIdentityDir = process.env.PI_IDENTITY_DIR;
const prevMemoryDir = process.env.PI_MEMORY_DIR;

beforeAll(() => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
  // set_personalization 会写身份文件：钉到临时目录，避免触碰开发者真实 ~/.kova/
  process.env.PI_IDENTITY_DIR = path.join(tmp, "identity");
  // 记忆文件同理：读写都落在临时目录，不碰真实 ~/.kova/memory
  process.env.PI_MEMORY_DIR = path.join(tmp, "memory");
});

/** 捕获协议流（send 写 process.stdout） */
const lines: string[] = [];
const capture = captureNdjsonStdout(lines);
let origWrite: typeof process.stdout.write;

beforeAll(() => {
  origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
    capture;
});

beforeEach(() => capture.reset());

afterAll(() => {
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
    origWrite as unknown as (c: unknown) => boolean;
  if (prevIdentityDir === undefined) delete process.env.PI_IDENTITY_DIR;
  else process.env.PI_IDENTITY_DIR = prevIdentityDir;
  if (prevMemoryDir === undefined) delete process.env.PI_MEMORY_DIR;
  else process.env.PI_MEMORY_DIR = prevMemoryDir;
});

const last = (): Record<string, unknown> =>
  JSON.parse(lines[lines.length - 1]);

describe("dispatch: basic commands", () => {
  test("ping answers pong", async () => {
    await dispatch("p1", { type: "ping" });
    expect(last()).toEqual({ id: "p1", type: "pong" });
  });

  test("unknown type yields an error response", async () => {
    await dispatch("p2", { type: "nope" });
    expect(last()).toEqual({
      id: "p2",
      type: "error",
      errorText: "unknown message type: nope",
      // §8 加性归因字段：未知命令是本地路由错，不可重试
      error: { code: "UNKNOWN_MESSAGE_TYPE", source: "runtime", retryable: false },
    });
  });

  test("abort without id is accepted", async () => {
    await dispatch("p3", { type: "abort" }); // 无活动会话，不应抛错
  });

  test("turn 起止广播 turn_changed；list_running 反映在跑会话与请求 id", async () => {
    await dispatch("lr0", { type: "list_running" });
    expect(last()).toEqual({ id: "lr0", type: "running", sessionIds: [], turns: [] });

    noteActiveTurn("th-turn", true, "sess-A", "run-1");
    // 双广播（设计文档 §2）：旧 turn_changed 保留一版本周期 + 新 session_state
    expect(lines[lines.length - 2] && JSON.parse(lines[lines.length - 2])).toEqual({
      type: "turn_changed",
      sessionId: "sess-A",
      active: true,
    });
    const started = last();
    expect(started).toMatchObject({
      type: "session_state",
      sessionId: "sess-A",
      phase: "running",
    });
    expect(typeof started.eventSeq).toBe("number");
    await dispatch("lr1", { type: "list_running" });
    expect(last()).toEqual({
      id: "lr1",
      type: "running",
      sessionIds: ["sess-A"],
      // turns：会话与请求 id 齐备的明细，供前端 webview 存储丢失时重建在飞流登记
      turns: [{ sessionId: "sess-A", requestId: "run-1" }],
    });

    // 收尾不带 sessionId：从登记里取（广播成对）
    noteActiveTurn("th-turn", false);
    expect(lines[lines.length - 2] && JSON.parse(lines[lines.length - 2])).toEqual({
      type: "turn_changed",
      sessionId: "sess-A",
      active: false,
    });
    const ended = last();
    expect(ended).toMatchObject({ type: "session_state", sessionId: "sess-A", phase: "idle" });
    // 水印单调（§3）：同会话两帧连号
    expect(ended.eventSeq).toBe((started.eventSeq as number) + 1);
    await dispatch("lr2", { type: "list_running" });
    expect(last()).toEqual({ id: "lr2", type: "running", sessionIds: [], turns: [] });
  });

  test("缺请求 id 的轮次不入 turns（sessionIds 仍反映）", async () => {
    noteActiveTurn("th-norid", true, "sess-B"); // 不带 requestId
    await dispatch("lr4", { type: "list_running" });
    expect(last()).toEqual({
      id: "lr4",
      type: "running",
      sessionIds: ["sess-B"],
      turns: [],
    });
    noteActiveTurn("th-norid", false);
  });

  test("会话未定的轮次不广播、不出现在 list_running", async () => {
    const before = lines.length;
    noteActiveTurn("th-anon", true); // 无 sessionId 且非常驻会话
    await dispatch("lr3", { type: "list_running" });
    expect(last()).toEqual({ id: "lr3", type: "running", sessionIds: [], turns: [] });
    noteActiveTurn("th-anon", false);
    // 仅 list_running 响应行，无 turn_changed
    expect(lines.length).toBe(before + 1);
  });
});

describe("dispatch: sessions", () => {
  let sessionId = "";

  test("new_session creates an index row and JSONL header", async () => {
    await dispatch("s1", { type: "new_session", threadId: "th1", cwd: tmp });
    const res = last();
    expect(res.type).toBe("session");
    expect(res.threadId).toBe("th1");
    sessionId = res.sessionId as string;
    expect(existsSync(sessionPath(sessionId))).toBe(true);
    const header = JSON.parse(readFileSync(sessionPath(sessionId), "utf8"));
    expect(header.type).toBe("header");
    expect(header.cwd).toBe(tmp);
  });

  test("get_history returns empty for a fresh session", async () => {
    await dispatch("s2", { type: "get_history", sessionId });
    // M2 新增应答字段（§4 pending / §6 窗口元数据）：空会话全量窗
    expect(last()).toEqual({
      id: "s2",
      type: "history",
      messages: [],
      pending: [],
      firstSeq: null,
      lastSeq: null,
      hasMore: false,
    });
  });

  test("M2：交互行回放 + list_pending + tail 分页", async () => {
    const interaction = {
      interactionId: "ap-x",
      kind: "permission",
      anchorToolCallId: "tc-x",
      payload: { approvalId: "ap-x", toolCallId: "tc-x", toolName: "bash", input: null },
      createdAt: "2026-09-22T00:00:00.000Z",
    };
    appendFileSync(
      sessionPath(sessionId),
      [
        JSON.stringify({ type: "message", seq: 0, agent: { role: "user", content: "旧问题" } }),
        JSON.stringify({ type: "message", seq: 1, agent: { role: "user", content: "新问题" } }),
        JSON.stringify({ type: "pending_interaction", interaction }),
        JSON.stringify({ type: "pending_interaction", interaction: { ...interaction, interactionId: "ap-gone" } }),
        JSON.stringify({
          type: "interaction_resolved",
          interactionId: "ap-gone",
          resolution: "approved",
          resolvedAt: "x",
        }),
      ].join("\n") + "\n",
    );

    await dispatch("h1", { type: "get_history", sessionId });
    let res = last();
    expect((res.messages as unknown[]).length).toBe(2);
    expect(res.pending).toEqual([interaction]); // 已结算的 ap-gone 配对剔除
    expect(res.firstSeq).toBe(0);
    expect(res.lastSeq).toBe(1);
    expect(res.hasMore).toBe(false);

    // 分页窗：tail=1 只回尾部一条，元数据如实
    await dispatch("h2", { type: "get_history", sessionId, tail: 1 });
    res = last();
    expect((res.messages as unknown[]).length).toBe(1);
    expect(res).toMatchObject({ firstSeq: 1, lastSeq: 1, hasMore: true });

    // list_pending：按会话权威拉取，不依赖驻留；按线程未绑定 → 空表
    await dispatch("lp1", { type: "list_pending", sessionId });
    expect(last()).toEqual({ id: "lp1", type: "pending", items: [interaction] });
    await dispatch("lp2", { type: "list_pending", threadId: "thread-never-bound" });
    expect(last()).toEqual({ id: "lp2", type: "pending", items: [] });
  });

  test("rename_session updates the title", async () => {
    await dispatch("s3", { type: "rename_session", sessionId, name: "My Chat" });
    expect(last()).toEqual({ id: "s3", type: "renamed" });
    const row = getLocalDb()!
      .query<{ title: string }, [string]>(
        "SELECT title FROM sessions WHERE id = ?",
      )
      .get(sessionId)!;
    expect(row.title).toBe("My Chat");
    // §6 M4：改名先落转录 session_info 行（真值），索引 title 列退为投影
    expect(scanTranscript(sessionId).name).toBe("My Chat");
  });

  test("list_sessions only includes sessions with messages", async () => {
    const withMsgs = "seeded-session";
    const now = new Date().toISOString();
    await sessionInsert(withMsgs, tmp);
    writeFileSync(
      sessionPath(withMsgs),
      JSON.stringify({ type: "header", schema: 1, id: withMsgs, cwd: tmp, created_at: now }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: {} }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 1, ui: {}, agent: {} }) +
        "\n",
      "utf8",
    );
    // 迭代 4 不变式：消息行只会经 persist 落盘并随 session_touch 计入索引；
    // 测试直接造文件时补一次 touch 等价还原该不变式
    await sessionTouch(withMsgs, "", "", 2);

    await dispatch("s4", { type: "list_sessions" });
    const res = last();
    expect(res.type).toBe("sessions");
    const sessions = res.sessions as { sessionId: string; messageCount: number }[];
    const seeded = sessions.find((s) => s.sessionId === withMsgs)!;
    expect(seeded.messageCount).toBe(2);
    // "My Chat" 会话还没有消息，不出现
    expect(sessions.find((s) => s.sessionId !== withMsgs)).toBeUndefined();
  });

  test("archive_session toggles the flag and list_sessions reports it", async () => {
    const id = "archived-session";
    const now = new Date().toISOString();
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
        JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: now }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: {} }) +
        "\n",
      "utf8",
    );
    await sessionTouch(id, "", "", 1); // 同上：直接造文件需补 touch 维持计数不变式

    await dispatch("sa0", { type: "list_sessions" });
    let sessions = last().sessions as { sessionId: string; archived?: boolean }[];
    expect(sessions.find((s) => s.sessionId === id)?.archived).toBe(false);

    await dispatch("sa1", { type: "archive_session", sessionId: id, archived: true });
    expect(last()).toEqual({ id: "sa1", type: "archived" });
    await dispatch("sa2", { type: "list_sessions" });
    sessions = last().sessions as { sessionId: string; archived?: boolean }[];
    expect(sessions.find((s) => s.sessionId === id)?.archived).toBe(true);

    await dispatch("sa3", { type: "archive_session", sessionId: id, archived: false });
    await dispatch("sa4", { type: "list_sessions" });
    sessions = last().sessions as { sessionId: string; archived?: boolean }[];
    expect(sessions.find((s) => s.sessionId === id)?.archived).toBe(false);
  });

  test("mark_session_read/unread 持久化并广播，list_sessions 支持 hasUnread/updatedAfter 过滤分页", async () => {
    const s1 = "unread-filter-1";
    const s2 = "unread-filter-2";
    for (const id of [s1, s2]) {
      await sessionInsert(id, tmp);
      await sessionTouch(id, id, id, 1);
    }

    await dispatch("u1", { type: "mark_session_unread", sessionId: s1 });
    expect(lines.some((l) => l.includes('"sessions_changed"'))).toBe(true);
    expect(last()).toEqual({
      id: "u1",
      type: "session_read_state",
      sessionId: s1,
      hasUnread: true,
    });

    capture.reset();
    await dispatch("u2", { type: "list_sessions", hasUnread: true });
    let ids = (last().sessions as { sessionId: string }[]).map((s) => s.sessionId);
    expect(ids).toContain(s1);
    expect(ids).not.toContain(s2);

    capture.reset();
    await dispatch("u3", { type: "list_sessions", hasUnread: false });
    ids = (last().sessions as { sessionId: string }[]).map((s) => s.sessionId);
    expect(ids).toContain(s2);
    expect(ids).not.toContain(s1);

    // hasUnread 与 updatedAfter 叠加时 includeSessionIds 只豁免 updatedAfter
    capture.reset();
    await dispatch("u4", {
      type: "list_sessions",
      hasUnread: true,
      updatedAfter: Date.now() + 60_000,
      includeSessionIds: [s1, s2],
    });
    // s2 在 includeSessionIds 里但已读 → 被 hasUnread 滤掉；s1 未读 → 豁免 updatedAfter 保留
    expect(
      (last().sessions as { sessionId: string }[]).map((s) => s.sessionId),
    ).toEqual([s1]);

    // 分页在过滤后执行
    await dispatch("u4b", { type: "mark_session_unread", sessionId: s2 });
    capture.reset();
    await dispatch("u5", {
      type: "list_sessions",
      hasUnread: true,
      limit: 1,
      offset: 0,
    });
    expect((last().sessions as unknown[]).length).toBe(1);
    expect(last().nextOffset).toBe(1);

    capture.reset();
    await dispatch("u6", { type: "mark_session_read", sessionId: s1 });
    expect(last()).toEqual({
      id: "u6",
      type: "session_read_state",
      sessionId: s1,
      hasUnread: false,
    });
    await dispatch("u7", { type: "mark_session_read", sessionId: s2 });
    expect(last()).toMatchObject({ type: "session_read_state", hasUnread: false });
  });

  test("fork_session 复制转录与索引行为新会话（分支对话）", async () => {
    const srcId = "fork-source";
    const now = new Date().toISOString();
    await sessionInsert(srcId, tmp);
    writeFileSync(
      sessionPath(srcId),
      JSON.stringify({ type: "header", schema: 1, id: srcId, cwd: tmp, created_at: now }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: {} }) +
        "\n" +
        JSON.stringify({ type: "compaction", seq: 1, summary: "s", tokensBefore: 1, throughSeq: 0, createdAt: now }) +
        "\n" +
        // §6 M4 设定行：不占 seq，验证不进分支复制（新会话按全局/偏好默认打开）
        JSON.stringify({ type: "model_change", provider: "openai", modelId: "gpt-4o", timestamp: now }) +
        "\n" +
        JSON.stringify({ type: "session_info", name: "设定命名", timestamp: now }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 2, ui: {}, agent: {} }) +
        "\n" +
        "{ 撕裂的尾行",
      "utf8",
    );
    await sessionTouch(srcId, "", "", 2);
    await sessionRename(srcId, "原始标题");

    await dispatch("fk1", { type: "fork_session", sessionId: srcId });
    const res = last();
    expect(res.type).toBe("forked");
    const newId = res.sessionId as string;
    expect(newId).toBeTruthy();
    expect(newId).not.toBe(srcId);

    // 新 JSONL：header 换新 id/cwd，数据行原样复制（compaction 行保留、seq 不变），
    // 撕裂尾行与设定行不进分支（本期文件复制行为不变，§6）
    const forkLines = readFileSync(sessionPath(newId), "utf8").trim().split("\n");
    expect(forkLines).toHaveLength(4);
    expect(JSON.parse(forkLines[0])).toMatchObject({
      type: "header",
      id: newId,
      cwd: tmp,
      parentSession: srcId, // fork 溯源（§6 M4）：上游 header 同名可选字段，值取源会话 id
    });
    expect(JSON.parse(forkLines[1])).toMatchObject({ type: "message", seq: 0 });
    expect(JSON.parse(forkLines[2])).toMatchObject({ type: "compaction", seq: 1 });
    expect(JSON.parse(forkLines[3])).toMatchObject({ type: "message", seq: 2 });
    const forkScan = scanTranscript(newId);
    expect(forkScan.model).toBeNull();
    expect(forkScan.name).toBeNull();

    // 索引行：标题加「（分支）」后缀；message_count 只按实拷消息行计
    const row = getLocalDb()!
      .query<{ title: string; message_count: number }, [string]>(
        "SELECT title, message_count FROM sessions WHERE id = ?",
      )
      .get(newId)!;
    expect(row.title).toBe("原始标题（分支）");
    expect(row.message_count).toBe(2);
  });

  test("fork_session 收养 artifact 并改写回执路径", async () => {
    const srcId = "fork-artifact-source";
    const now = new Date().toISOString();
    await sessionInsert(srcId, tmp);
    const artifactDir = path.join(tmp, "sessions", "artifacts", srcId);
    mkdirSync(artifactDir, { recursive: true });
    const artifactPath = path.join(artifactDir, "req-1-call-1-grep.txt");
    writeFileSync(artifactPath, "FULL OUTPUT", "utf8");
    const receipt =
      "[Tool output externalized]\n" +
      "Tool: grep\n" +
      `Artifact: ${artifactPath}\n` +
      "Original bytes: 11";
    writeFileSync(
      sessionPath(srcId),
      JSON.stringify({ type: "header", schema: 1, id: srcId, cwd: tmp, created_at: now }) +
        "\n" +
        JSON.stringify({
          type: "message",
          seq: 0,
          ui: {},
          agent: {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "grep",
            content: [{ type: "text", text: receipt }],
            details: {
              tool_output_budget: { externalized: true, reference: artifactPath },
            },
            isError: false,
            timestamp: 1,
          },
        }) +
        "\n",
      "utf8",
    );
    await sessionTouch(srcId, "", "", 1);

    await dispatch("fa1", { type: "fork_session", sessionId: srcId });
    const res = last();
    expect(res.type).toBe("forked");
    const newId = res.sessionId as string;

    const realNewDir = realpathSync(path.join(tmp, "sessions", "artifacts", newId));
    const newPath = path.join(realNewDir, "req-1-call-1-grep.txt");
    const forkLines = readFileSync(sessionPath(newId), "utf8").trim().split("\n");
    const row = JSON.parse(forkLines[1]!) as {
      agent: {
        content: { text: string }[];
        details: { tool_output_budget: { reference: string } };
      };
    };
    expect(row.agent.content[0]!.text).toContain(`Artifact: ${newPath}`);
    expect(row.agent.content[0]!.text).not.toContain(artifactPath);
    expect(row.agent.details.tool_output_budget.reference).toBe(newPath);
    expect(existsSync(newPath)).toBe(true);

    // 删父会话 artifact 目录：硬链让分叉里的文件继续可读
    rmSync(artifactDir, { recursive: true, force: true });
    expect(readFileSync(newPath, "utf8")).toBe("FULL OUTPUT");
  });

  test("fork_session 也收养压缩摘要里的 artifact 回执", async () => {
    const srcId = "fork-artifact-compaction";
    const now = new Date().toISOString();
    await sessionInsert(srcId, tmp);
    const artifactDir = path.join(tmp, "sessions", "artifacts", srcId);
    mkdirSync(artifactDir, { recursive: true });
    const artifactPath = path.join(artifactDir, "req-c-summary.txt");
    writeFileSync(artifactPath, "SUMMARY OUTPUT", "utf8");

    writeFileSync(
      sessionPath(srcId),
      JSON.stringify({ type: "header", schema: 1, id: srcId, cwd: tmp, created_at: now }) +
        "\n" +
        JSON.stringify({
          type: "message",
          seq: 0,
          ui: {},
          agent: { role: "user", content: [{ type: "text", text: "hello" }] },
        }) +
        "\n" +
        JSON.stringify({
          type: "compaction",
          seq: 1,
          summary: `Earlier tool output:\nArtifact: ${artifactPath}`,
          throughSeq: 0,
        }) +
        "\n",
      "utf8",
    );
    await sessionTouch(srcId, "", "", 1);

    await dispatch("fc1", { type: "fork_session", sessionId: srcId });
    const res = last();
    expect(res.type).toBe("forked");
    const newId = res.sessionId as string;

    const realNewDir = realpathSync(path.join(tmp, "sessions", "artifacts", newId));
    const newPath = path.join(realNewDir, "req-c-summary.txt");
    const forkRows = readFileSync(sessionPath(newId), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type?: string; summary?: string });
    const compaction = forkRows.find((row) => row.type === "compaction");
    expect(compaction?.summary).toContain(`Artifact: ${newPath}`);
    expect(compaction?.summary).not.toContain(artifactPath);
    expect(existsSync(newPath)).toBe(true);
  });

  test("fork_session 只收养分叉点之内的回执（跨用户轮的尾部不复制）", async () => {
    const srcId = "fork-artifact-range";
    const now = new Date().toISOString();
    await sessionInsert(srcId, tmp);
    const artifactDir = path.join(tmp, "sessions", "artifacts", srcId);
    mkdirSync(artifactDir, { recursive: true });
    const inRange = path.join(artifactDir, "req-1-call-1-grep.txt");
    const outOfRange = path.join(artifactDir, "req-9-call-9-grep.txt");
    writeFileSync(inRange, "IN RANGE", "utf8");
    writeFileSync(outOfRange, "LATER TURN", "utf8");
    const receipt = (path: string) =>
      `[Tool output externalized]\nTool: grep\nArtifact: ${path}\nOriginal bytes: 10`;
    const toolResult = (seq: number, callId: string, path: string) =>
      JSON.stringify({
        type: "message",
        seq,
        ui: {},
        agent: {
          role: "toolResult",
          toolCallId: callId,
          toolName: "grep",
          content: [{ type: "text", text: receipt(path) }],
          details: { tool_output_budget: { externalized: true, reference: path } },
          isError: false,
          timestamp: seq,
        },
      });
    const userRow = (seq: number, text: string) =>
      JSON.stringify({
        type: "message",
        seq,
        ui: {},
        agent: { role: "user", content: [{ type: "text", text }], timestamp: seq },
      });
    writeFileSync(
      sessionPath(srcId),
      JSON.stringify({ type: "header", schema: 1, id: srcId, cwd: tmp, created_at: now }) +
        "\n" +
        userRow(0, "先聊一句") +
        "\n" +
        toolResult(1, "call-1", inRange) +
        "\n" +
        userRow(2, "第二轮") +
        "\n" +
        toolResult(3, "call-9", outOfRange) +
        "\n",
      "utf8",
    );
    await sessionTouch(srcId, "", "", 4);

    await dispatch("fr1", { type: "fork_session", sessionId: srcId, upToSeq: 1 });
    const res = last();
    expect(res.type).toBe("forked");
    const newId = res.sessionId as string;

    // 分叉点所在回合的收尾行（seq1 toolResult）照常复制并收养；
    // 下一用户轮（seq2 及之后）不复制，其回执不收养。
    const forkLines = readFileSync(sessionPath(newId), "utf8").trim().split("\n");
    expect(forkLines).toHaveLength(3);
    expect(JSON.parse(forkLines[1]!)).toMatchObject({ type: "message", seq: 0 });
    expect(JSON.parse(forkLines[2]!)).toMatchObject({ type: "message", seq: 1 });

    const realNewDir = realpathSync(path.join(tmp, "sessions", "artifacts", newId));
    expect(existsSync(path.join(realNewDir, "req-1-call-1-grep.txt"))).toBe(true);
    expect(existsSync(path.join(realNewDir, "req-9-call-9-grep.txt"))).toBe(false);
    const forked = readFileSync(sessionPath(newId), "utf8");
    expect(forked).not.toContain(outOfRange);
  });

  test("fork_session 源会话不存在时报错", async () => {
    await expect(
      dispatch("fk2", { type: "fork_session", sessionId: "fork-nope" }),
    ).rejects.toThrow("session not found: fork-nope");
  });

  test("fork_session upToSeq 位置分叉：带到锚点所在回合，下方轮次不带入", async () => {
    const srcId = "fork-pos-source";
    const now = new Date().toISOString();
    await sessionInsert(srcId, tmp);
    // 两回合：seq 0-1 第一回合；seq 2-6 第二回合（锚点 = 气泡首行 seq 3，
    // 之后悬空 toolResult / 自动续跑注入行与投影并进同一气泡，须一并带上）；
    // seq 7 压缩检查点、seq 8 第三回合用户输入 = 分叉点下方，一概不进新会话
    writeFileSync(
      sessionPath(srcId),
      JSON.stringify({ type: "header", schema: 1, id: srcId, cwd: tmp, created_at: now }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: { role: "user", content: "第一问" } }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 1, ui: {}, agent: { role: "assistant", content: "答一" } }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 2, ui: {}, agent: { role: "user", content: "第二问" } }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 3, ui: {}, agent: { role: "assistant", content: "答二" } }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 4, ui: {}, agent: { role: "toolResult", toolCallId: "t1", content: [] } }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 5, ui: null, agent: { role: "user", content: AUTO_CONTINUE_PREFIX + "继续" } }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 6, ui: {}, agent: { role: "assistant", content: "续答" } }) +
        "\n" +
        JSON.stringify({ type: "compaction", seq: 7, summary: "s", tokensBefore: 1, throughSeq: 6, createdAt: now }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 8, ui: {}, agent: { role: "user", content: "第三问" } }) +
        "\n",
      "utf8",
    );
    await sessionTouch(srcId, "位置分叉源", "第一问", 8);

    await dispatch("fkp", {
      type: "fork_session",
      sessionId: srcId,
      upToSeq: 3,
    });
    const res = last();
    expect(res.type).toBe("forked");
    const newId = res.sessionId as string;

    // 新 JSONL：锚点及之前 4 行 + 同回合收尾 3 行；压缩检查点与第三回合截停
    const forkLines = readFileSync(sessionPath(newId), "utf8").trim().split("\n");
    expect(forkLines.map((l) => JSON.parse(l).seq)).toEqual([
      undefined, 0, 1, 2, 3, 4, 5, 6,
    ]);
    const row = getLocalDb()!
      .query<{ title: string; message_count: number }, [string]>(
        "SELECT title, message_count FROM sessions WHERE id = ?",
      )
      .get(newId)!;
    expect(row.title).toBe("位置分叉源（分支）");
    expect(row.message_count).toBe(7);
  });

  test("fork_session 带上分叉点内的 turn_timing 行（锚点在分叉点后的不带）", async () => {
    const srcId = "fork-timing-source";
    const now = new Date().toISOString();
    await sessionInsert(srcId, tmp);
    writeFileSync(
      sessionPath(srcId),
      [
        JSON.stringify({ type: "header", schema: 1, id: srcId, cwd: tmp, created_at: now }),
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: { role: "user", content: "q1" } }),
        JSON.stringify({ type: "message", seq: 1, ui: {}, agent: { role: "assistant", content: "a1" } }),
        JSON.stringify({ type: "turn_timing", anchorSeq: 0, startedAt: 1, endedAt: 2 }),
        JSON.stringify({ type: "message", seq: 2, ui: {}, agent: { role: "user", content: "q2" } }),
        JSON.stringify({ type: "message", seq: 3, ui: {}, agent: { role: "assistant", content: "a2" } }),
        JSON.stringify({ type: "turn_timing", anchorSeq: 2, startedAt: 3, endedAt: 4 }),
      ].join("\n") + "\n",
      "utf8",
    );
    await sessionTouch(srcId, "分叉工时源", "q1", 4);

    await dispatch("fkt", { type: "fork_session", sessionId: srcId, upToSeq: 1 });
    const newId = last().sessionId as string;
    const rows = readFileSync(sessionPath(newId), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(rows.filter((r) => r.type === "turn_timing")).toEqual([
      { type: "turn_timing", anchorSeq: 0, startedAt: 1, endedAt: 2 },
    ]);
    // 工时行不占消息计数
    const row = getLocalDb()!
      .query<{ message_count: number }, [string]>(
        "SELECT message_count FROM sessions WHERE id = ?",
      )
      .get(newId)!;
    expect(row.message_count).toBe(2);
  });

  test("delete_session removes row and file", async () => {
    await dispatch("s5", { type: "delete_session", sessionId: "seeded-session" });
    expect(last()).toEqual({ id: "s5", type: "deleted" });
    expect(existsSync(sessionPath("seeded-session"))).toBe(false);
    expect(await sessionGet("seeded-session")).toBeNull();
  });

  test("未选目录建的会话，后续请求带 cwd 时补绑（修复代码写到主目录）", async () => {
    const threadId = "th-rebind";
    // 建会话时不带 cwd：运行 cwd 兜底任务工作区下的会话子目录
    // （<PI_TASK_CWD>/<sessionId>，按会话隔离产物），持久化 cwd 为空
    const taskCwd = path.join(tmp, "task-cwd");
    process.env.PI_TASK_CWD = taskCwd;
    try {
      await dispatch("rb1", { type: "new_session", threadId });
      const sessionId = last().sessionId as string;
      const run = running.get(threadId)!;
      expect(run.cwd).toBe(path.join(taskCwd, sessionId));
      expect(run.persistedCwd).toBe("");

      // 用户选了工作目录后的任意请求（这里用 context_info 走同一条 resolveSession）
      const workspace = path.join(tmp, "workspace");
      await dispatch("rb2", { type: "context_info", threadId, sessionId, cwd: workspace });

      // 内存 run：运行 cwd/持久化 cwd 都换过去，工具与系统提示词已按新 cwd 重建
      expect(run.cwd).toBe(workspace);
      expect(run.persistedCwd).toBe(workspace);
      expect(run.agent.state.tools.length).toBeGreaterThan(0);
      expect(run.agent.state.systemPrompt).toContain(workspace);
      // DB 索引行与 JSONL header 同步回写
      expect((await sessionGet(sessionId))!.cwd).toBe(workspace);
      const header = JSON.parse(readFileSync(sessionPath(sessionId), "utf8"));
      expect(header.cwd).toBe(workspace);

      // 已绑定目录的会话不再被后续 cwd 改动（换目录开新会话是前端职责）
      await dispatch("rb3", {
        type: "context_info",
        threadId,
        sessionId,
        cwd: path.join(tmp, "other"),
      });
      expect(run.persistedCwd).toBe(workspace);
    } finally {
      delete process.env.PI_TASK_CWD;
    }
  });

  test("草稿闸：已有对话的旧会话不再被请求里的 cwd 收养（运行路径）", async () => {
    const threadId = "th-adopt-guard";
    await dispatch("ag1", { type: "new_session", threadId });
    const sessionId = last().sessionId as string;
    const run = running.get(threadId)!;
    expect(run.persistedCwd).toBe("");
    // 模拟"这个会话说过话"：任一用户消息即脱离草稿态。prompt 恒携带当前全局
    // workspace，没有这道闸时它会被此刻打开的项目永久收养（索引行/header 改写）
    (run.agent.state.messages as unknown as { role: string; content: string }[]).push({
      role: "user",
      content: "hello",
    });

    const workspace = path.join(tmp, "adopt-target");
    await dispatch("ag2", { type: "context_info", threadId, sessionId, cwd: workspace });

    expect(run.persistedCwd).toBe("");
    expect(run.cwd).not.toBe(workspace);
    expect((await sessionGet(sessionId))!.cwd).toBe("");
  });

  test("草稿闸：只有内部注入 user 行仍算草稿，可被 cwd 补绑", async () => {
    const threadId = "th-adopt-injected";
    await dispatch("agi1", { type: "new_session", threadId });
    const sessionId = last().sessionId as string;
    const run = running.get(threadId)!;
    expect(run.persistedCwd).toBe("");
    // 日期/技能更新是内部注入，不是用户说过话：不应脱离草稿态
    (run.agent.state.messages as unknown as { role: string; content: string }[]).push({
      role: "user",
      content:
        "[[capability-reminder]] <system-reminder>\nToday's date is 2026-10-31\n</system-reminder>",
    });

    const workspace = path.join(tmp, "adopt-injected-target");
    await dispatch("agi2", { type: "context_info", threadId, sessionId, cwd: workspace });

    expect(run.persistedCwd).toBe(workspace);
    expect((await sessionGet(sessionId))!.cwd).toBe(workspace);
  });

  test("草稿闸：恢复路径（转录里已有用户消息）同样不被收养", async () => {
    const seeded = "adopt-seeded";
    const now = new Date().toISOString();
    await sessionInsert(seeded, "");
    writeFileSync(
      sessionPath(seeded),
      JSON.stringify({ type: "header", schema: 1, id: seeded, cwd: "", created_at: now }) +
        "\n" +
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: { role: "user", content: "old talk" } }) +
        "\n",
      "utf8",
    );
    await sessionTouch(seeded, "", "", 1);

    const workspace = path.join(tmp, "adopt-target-2");
    await dispatch("ag3", {
      type: "context_info",
      threadId: "th-adopt-seeded",
      sessionId: seeded,
      cwd: workspace,
    });

    expect((await sessionGet(seeded))!.cwd).toBe("");
    const header = JSON.parse(readFileSync(sessionPath(seeded), "utf8").split("\n")[0]);
    expect(header.cwd).toBe("");
  });

  test("本会话兜底目录不被持久化；产物根下用户选的目录照常成项目", async () => {
    const threadId = "th-fallback";
    const taskCwd = path.join(tmp, "task-fallback");
    process.env.PI_TASK_CWD = taskCwd;
    try {
      await dispatch("bf1", { type: "new_session", threadId });
      const sessionId = last().sessionId as string;
      const run = running.get(threadId)!;
      const fallback = path.join(taskCwd, sessionId);
      expect(run.cwd).toBe(fallback);

      // 内部起轮（goal 的 kickGoalLoop）曾把 run.cwd 当成请求 cwd 传回来：
      // 会话会因此从「任务」变成「项目」——侧边栏按目录名分组，组名就是那串 UUID
      await dispatch("bf2", { type: "context_info", threadId, sessionId, cwd: fallback });

      expect(run.persistedCwd).toBe("");
      expect((await sessionGet(sessionId))!.cwd).toBe("");
      // 运行 cwd 不受影响（兜底照常生效）
      expect(run.cwd).toBe(fallback);

      // 请求不带真 sessionId（桌面 prompt 以 threadId 充数）时同样要拦：
      // 精确闸在 existing 分支按 run 的真实 sessionId 复检
      await dispatch("bf2b", { type: "context_info", threadId, cwd: fallback });
      expect(run.persistedCwd).toBe("");
      expect((await sessionGet(sessionId))!.cwd).toBe("");

      // 产物根下用户显式选择的目录（旧任务产物/自建项目目录）照常持久化——
      // 只精确拦本会话兜底目录，不再整树拒绝（整树版曾把这条链静默降级成
      // 普通任务：侧边栏无项目卡、agent 也不在选中目录里执行）
      const artifactDir = path.join(taskCwd, "artifact-dir");
      await dispatch("bf3", { type: "new_session", threadId: "th-fallback-2", cwd: artifactDir });
      const secondId = last().sessionId as string;
      expect((await sessionGet(secondId))!.cwd).toBe(artifactDir);
      expect(running.get("th-fallback-2")!.persistedCwd).toBe(artifactDir);

      // 用户真选的目录（任务工作区之外）照常生效
      const workspace = path.join(tmp, "real-workspace");
      await dispatch("bf4", { type: "context_info", threadId, sessionId, cwd: workspace });
      expect(run.persistedCwd).toBe(workspace);
      expect((await sessionGet(sessionId))!.cwd).toBe(workspace);
    } finally {
      delete process.env.PI_TASK_CWD;
    }
  });

  test("无目录会话按会话子目录隔离，互不覆盖", async () => {
    const taskCwd = path.join(tmp, "task-isolated");
    process.env.PI_TASK_CWD = taskCwd;
    try {
      await dispatch("iso1", { type: "new_session", threadId: "th-iso-a" });
      const idA = last().sessionId as string;
      await dispatch("iso2", { type: "new_session", threadId: "th-iso-b" });
      const idB = last().sessionId as string;
      const runA = running.get("th-iso-a")!;
      const runB = running.get("th-iso-b")!;
      expect(runA.cwd).toBe(path.join(taskCwd, idA));
      expect(runB.cwd).toBe(path.join(taskCwd, idB));
      expect(runA.cwd).not.toBe(runB.cwd);
      // 解析阶段只算路径、不建目录：此刻还没有任何东西要落盘（启动时的草稿
      // 线程也走这一步，无条件建就是空壳目录）。真正落盘推迟到 agent 用到它时
      //（bash 派发前 ensure / 写文件时自带），见下面两条用例。
      expect(existsSync(runA.cwd)).toBe(false);
      expect(existsSync(runB.cwd)).toBe(false);
    } finally {
      delete process.env.PI_TASK_CWD;
    }
  });

  test("任务工作区目录解析与轮初都不建：纯聊天轮不落盘，ensure 在使用点落盘", async () => {
    const taskCwd = path.join(tmp, "task-lazy");
    process.env.PI_TASK_CWD = taskCwd;
    // 无凭据环境下轮子按最坏路径也只是一次快速失败；关掉重试预算防拖时
    const prevRetryMax = process.env.PI_PROVIDER_RETRY_MAX;
    process.env.PI_PROVIDER_RETRY_MAX = "0";
    try {
      await dispatch("lz1", { type: "new_session", threadId: "th-lazy" });
      const sessionId = last().sessionId as string;
      const run = running.get("th-lazy")!;
      expect(existsSync(run.cwd)).toBe(false);
      // 轮初不再落盘：跑一条 prompt（无凭据 → 无模型守卫/流式失败即结算）
      // 之后目录仍不在。此前轮初无条件 ensure，"发一句纯聊天"的会话就是
      //「我的文件」里空 UUID 文件夹的来源（2026-10 改造）。
      await dispatchPrompt(
        "lz2",
        { type: "prompt", text: "hi", threadId: "th-lazy", sessionId },
        () => {},
      ).catch(() => {});
      expect(existsSync(run.cwd)).toBe(false);
      // 真正落盘点：使用时的 ensure（bash 工具闭包同款，这里直调）
      ensureTaskSessionDir(run);
      expect(existsSync(run.cwd)).toBe(true);
      // 幂等：重复调用不报错、不换目录
      ensureTaskSessionDir(run);
      expect(existsSync(run.cwd)).toBe(true);
      // 自选了工作目录的会话不该被凭空多建一个任务目录
      const withCwd = running.get("th-lazy")!;
      withCwd.cwd = tmp;
      ensureTaskSessionDir(withCwd);
      expect(existsSync(path.join(taskCwd, sessionId))).toBe(true);
    } finally {
      if (prevRetryMax === undefined) delete process.env.PI_PROVIDER_RETRY_MAX;
      else process.env.PI_PROVIDER_RETRY_MAX = prevRetryMax;
      delete process.env.PI_TASK_CWD;
    }
  });

  test("bash 工具派发前调用 ensureCwd：目录在真跑命令时落盘", async () => {
    const taskCwd = path.join(tmp, "task-bash-ensure");
    process.env.PI_TASK_CWD = taskCwd;
    try {
      await dispatch("be1", { type: "new_session", threadId: "th-bash-ensure" });
      const sessionId = last().sessionId as string;
      const run = running.get("th-bash-ensure")!;
      const dir = path.join(taskCwd, sessionId);
      expect(existsSync(dir)).toBe(false);
      let calls = 0;
      // 与 resolveSession 烘进 baseTools 的同款闭包
      const tools = buildTools(run.cwd, "th-bash-ensure", undefined, undefined, () => {
        calls += 1;
        ensureTaskSessionDir(run);
      });
      const bash = tools.find((t) => t.name === "bash")!;
      // execute 是 async，ensure 在派发 hostToolCall 前同步跑完；裸测试环境
      // 没有宿主 RPC，不去 await 它的结算（自带 catch 防未处理拒绝）
      bash
        .execute("be-c1", { command: "true" }, new AbortController().signal)
        .catch(() => {});
      expect(calls).toBe(1);
      expect(existsSync(dir)).toBe(true);
    } finally {
      delete process.env.PI_TASK_CWD;
    }
  });

  test("delete_session 连同产物子目录递归删除", async () => {
    const taskCwd = path.join(tmp, "task-del");
    process.env.PI_TASK_CWD = taskCwd;
    try {
      await dispatch("ds1", { type: "new_session", threadId: "th-del" });
      const sessionId = last().sessionId as string;
      const dir = path.join(taskCwd, sessionId);
      // 目录由工具使用时落盘（解析阶段与轮初都不建），这里直接摆出待删的产物
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "out.txt"), "artifact");
      await dispatch("ds2", { type: "delete_session", sessionId });
      expect(last()).toEqual({ id: "ds2", type: "deleted" });
      expect(await sessionGet(sessionId)).toBeNull();
      expect(existsSync(dir)).toBe(false);
    } finally {
      delete process.env.PI_TASK_CWD;
    }
  });
});

describe("dispatch: context_info / compact", () => {
  let sessionId = "";

  test("context_info 返回完整读数（无凭据环境：占位模型，零消息零用量）", async () => {
    await dispatch("x1", { type: "new_session", threadId: "th-ctx", cwd: tmp });
    sessionId = last().sessionId as string;
    await dispatch("x2", {
      type: "context_info",
      threadId: "th-ctx",
      sessionId,
    });
    const res = last() as Record<string, unknown>;
    expect(res.type).toBe("context_info");
    // 无凭据时 state.model 是占位模型（unknown），容量走兜底常量
    expect(res.model).not.toBeNull();
    expect(res.contextWindow).toBeGreaterThan(0);
    expect(res.hardLimit).toBeGreaterThan(0);
    expect(res.messageTokens).toBe(0);
    expect(res.systemPromptTokens).toBeGreaterThan(0); // 模式系统提示词总在
    expect(res.generation).toBe(0);
    expect(res.needsCompaction).toBe(false);
    expect(res.cacheHitRate).toBeNull();
    expect(res.usage).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  test("compact 空上下文被拒绝（错误经 dispatch 上抛）", async () => {
    await expect(
      dispatch("x3", { type: "compact", threadId: "th-ctx", sessionId }),
    ).rejects.toThrow("No new context is available to compact");
  });
});

describe("dispatch: credentials", () => {
  test("set/list/delete roundtrip", async () => {
    await dispatch("c1", { type: "set_credential", provider: "prov-x", apiKey: "sk-x" });
    expect(last()).toEqual({ id: "c1", type: "credential", provider: "prov-x" });

    await dispatch("c2", { type: "list_credentials" });
    const res = last();
    expect(res.type).toBe("credentials");
    expect((res.credentials as { providerId: string }[]).map((c) => c.providerId)).toContain("prov-x");

    await dispatch("c3", { type: "delete_credential", provider: "prov-x" });
    expect(last()).toEqual({ id: "c3", type: "credential_deleted", provider: "prov-x" });
  });

  test("set_credential validates input", async () => {
    await expect(
      dispatch("c4", { type: "set_credential", provider: "", apiKey: "k" }),
    ).rejects.toThrow("provider and (apiKey or env) are required");
    // 只有 provider、Key 与 env 全空：拒绝
    await expect(
      dispatch("c4b", { type: "set_credential", provider: "prov-x", apiKey: "" }),
    ).rejects.toThrow("provider and (apiKey or env) are required");
  });

  test("set_credential env 补充字段：存取回传、整体替换、删凭据一并清", async () => {
    // list_credentials 按 credential 表遍历（无 Key 行不出现），先带 Key 落行
    await dispatch("c5", {
      type: "set_credential",
      provider: "prov-env",
      apiKey: "sk-env",
      env: { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_GATEWAY_ID: "gw" },
    });
    await dispatch("c6", { type: "list_credentials" });
    const row = (last().credentials as { providerId: string; env?: Record<string, string> }[])
      .find((c) => c.providerId === "prov-env");
    expect(row?.env).toEqual({ CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_GATEWAY_ID: "gw" });

    // 再存（带 Key）= env 整体替换：清掉 Gateway ID、空值剔除
    await dispatch("c7", {
      type: "set_credential",
      provider: "prov-env",
      apiKey: "sk-env",
      env: { CLOUDFLARE_ACCOUNT_ID: "acct2", CLOUDFLARE_GATEWAY_ID: "" },
    });
    await dispatch("c8", { type: "list_credentials" });
    const row2 = (last().credentials as { providerId: string; env?: Record<string, string> }[])
      .find((c) => c.providerId === "prov-env");
    expect(row2?.env).toEqual({ CLOUDFLARE_ACCOUNT_ID: "acct2" });

    // 删凭据：补充字段一并清，不留孤儿 kv 行
    await dispatch("c9", { type: "delete_credential", provider: "prov-env" });
    const { credentialEnvGet } = await import("../../src/storage/hostdb");
    await expect(credentialEnvGet("prov-env")).resolves.toEqual({});
  });
});

describe("dispatch: 删除 provider 后的全局选中键", () => {
  const add = (providerId: string, name: string) => ({
    type: "add_custom_provider",
    providerId,
    name,
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: `sk-${providerId}`,
    api: "openai-chat",
    models: [{ id: `${providerId}-m1` }],
  });

  test("删掉挂着全局键的 provider：键改指别的可用模型，不清成 null", async () => {
    const { getCurrentModelKey } = await import("../../src/model/model-catalog");
    const { kvGet } = await import("../../src/storage/hostdb");

    await dispatch("r1", add("custom-repoint-b", "留下"));
    await dispatch("r2", add("custom-repoint-a", "删掉"));
    setCurrentModelKey({ provider: "custom-repoint-a", modelId: "custom-repoint-a-m1" });

    await dispatch("r3", { type: "delete_custom_provider", provider: "custom-repoint-a" });

    // 清成 null 会让所有「没有会话级记忆」的会话同时变成未选择（它们显示的
    // 就是这一个全局值），且与 sidecar 发送时实际回落的模型分叉
    const key = getCurrentModelKey();
    expect(key).not.toBeNull();
    expect(key!.provider).not.toBe("custom-repoint-a");
    // kv 同步落新键：否则重启后 initCurrentModelKey 把已删 provider 读回来
    const row = await kvGet("pi.model");
    expect(JSON.parse(row!.value as string)).toEqual(key);

    // 收尾：把测试建的 provider 也删掉，别漏进后续用例的目录
    await dispatch("r4", { type: "delete_custom_provider", provider: "custom-repoint-b" });
  });

  test("删的不是当前选中 provider：全局键原样不动", async () => {
    const { getCurrentModelKey } = await import("../../src/model/model-catalog");
    await dispatch("r5", add("custom-repoint-c", "另一个"));
    await dispatch("r6", add("custom-repoint-d", "当前"));
    setCurrentModelKey({ provider: "custom-repoint-d", modelId: "custom-repoint-d-m1" });

    await dispatch("r7", { type: "delete_custom_provider", provider: "custom-repoint-c" });
    expect(getCurrentModelKey()).toEqual({
      provider: "custom-repoint-d",
      modelId: "custom-repoint-d-m1",
    });

    await dispatch("r8", { type: "delete_custom_provider", provider: "custom-repoint-d" });
  });
});

describe("dispatch: provider key masking", () => {
  const KEY = "sk-secret-abcdef999";
  const addMsg = (apiKey: string) => ({
    type: "add_custom_provider",
    providerId: "custom-mask",
    name: "掩码测试",
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey,
    api: "openai-chat",
    models: [{ id: "m1" }],
  });

  test("list_custom_providers 只回掩码；空 key 保存保留原凭据", async () => {
    await dispatch("k1", addMsg(KEY));
    expect(last()).toEqual({ id: "k1", type: "custom_provider", provider: "custom-mask" });

    await dispatch("k2", { type: "list_custom_providers" });
    let row = ((last() as Record<string, unknown>).providers as Record<string, unknown>[]).find(
      (p) => p.providerId === "custom-mask",
    )!;
    expect(row.hasApiKey).toBe(true);
    expect(row.apiKeyMasked).toBe("****f999");
    expect(row.apiKey).toBeUndefined(); // 明文不再回传渲染进程

    // 编辑保存时 key 留空 = 保持原凭据
    await dispatch("k3", addMsg(""));
    await dispatch("k4", { type: "list_custom_providers" });
    row = ((last() as Record<string, unknown>).providers as Record<string, unknown>[]).find(
      (p) => p.providerId === "custom-mask",
    )!;
    expect(row.apiKeyMasked).toBe("****f999");

    await dispatch("k5", { type: "delete_custom_provider", provider: "custom-mask" });
    expect(last()).toEqual({ id: "k5", type: "custom_provider_deleted", provider: "custom-mask" });
  });

  test("test_provider/fetch_models 空 key + providerId 取已存凭据", async () => {
    await dispatch("k6", addMsg(KEY));
    let authHeader = "";
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        authHeader = req.headers.get("authorization") ?? "";
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [{ id: "m1" }] });
        }
        return Response.json({ choices: [{ message: { role: "assistant", content: "pong" } }] });
      },
    });
    try {
      const base = `http://127.0.0.1:${srv.port}/v1`;
      // test_provider/fetch_models 是两段式（受理即返回）：应答是同 reqId
      // 迟到帧，轮询等它
      const waitForFrame = async (id: string): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + 5000;
        for (;;) {
          const found = lines
            .map((l) => JSON.parse(l) as Record<string, unknown>)
            .find((f) => f.id === id);
          if (found) return found;
          if (Date.now() > deadline) throw new Error(`frame ${id} not observed`);
          await new Promise((r) => setTimeout(r, 10));
        }
      };
      await dispatch("k7", {
        type: "test_provider",
        baseUrl: base,
        apiKey: "",
        providerId: "custom-mask",
        api: "openai-chat",
        model: "m1",
      });
      expect(await waitForFrame("k7")).toEqual({ id: "k7", type: "tested", ok: true });
      expect(authHeader).toBe(`Bearer ${KEY}`);

      await dispatch("k8", {
        type: "fetch_models",
        baseUrl: base,
        apiKey: "",
        providerId: "custom-mask",
        api: "openai-chat",
      });
      expect(await waitForFrame("k8")).toEqual({ id: "k8", type: "fetched_models", models: ["m1"] });
      expect(authHeader).toBe(`Bearer ${KEY}`);
    } finally {
      srv.stop(true);
      await dispatch("k9", { type: "delete_custom_provider", provider: "custom-mask" });
    }
  });
});

describe("dispatch: 自定义服务摘要带行值来源", () => {
  const pid = "custom-summary-src";
  const listModels = (): Record<string, unknown>[] => {
    const providers = (last() as { providers: Record<string, unknown>[] }).providers;
    return providers.find((p) => p.providerId === pid)!.models as Record<string, unknown>[];
  };
  /** 目录里一个不带 ':' / '/' 的模型 id：拿它构造"网关命名空间前缀 + 官方名" */
  function pickPlainCatalogId(): string | undefined {
    for (const p of getModels().getProviders()) {
      if (p.id.startsWith("custom-")) continue;
      const m = p.getModels().find((x) => !/[:/]/.test(x.id));
      if (m) return m.id;
    }
    return undefined;
  }

  test("stored 只记行里显式填过的值；归一化命中在 seedSource 标注", async () => {
    const catalogId = pickPlainCatalogId();
    if (!catalogId) return;
    const gated = `cn:${catalogId}`;
    await dispatch("s1", {
      type: "add_custom_provider",
      providerId: pid,
      name: "summary-src",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "",
      api: "openai-chat",
      models: [{ id: gated }, { id: catalogId, maxTokens: 123 }],
    });
    await dispatch("s2", { type: "list_custom_providers" });
    const models = listModels();

    // 行里没填过的模型：stored 全 null（= 继承态）。编辑弹窗靠它区分"用户填过"
    // 与"算出来的"，保存时才不会把生效值反写成显式值
    const gatedRow = models.find((m) => m.id === gated)!;
    expect(gatedRow.stored).toEqual({
      name: null,
      reasoning: null,
      contextWindow: null,
      maxTokens: null,
      input: null,
      cost: null,
      promptCache: null,
    });
    // 带命名空间前缀的 id 靠尾段归一化命中目录（改动前这里是 null）
    expect(gatedRow.seedSource).toBe("normalized");
    expect(gatedRow.seedMatchedId).toBe(catalogId);

    // 行里填过的值进 stored；完整 id 命中标 exact
    const plainRow = models.find((m) => m.id === catalogId)!;
    expect(plainRow.seedSource).toBe("exact");
    expect((plainRow.stored as Record<string, unknown>).maxTokens).toBe(123);

    await dispatch("s3", { type: "delete_custom_provider", provider: pid });
  });
});

describe("dispatch: models", () => {
  test("set_model rejects unknown models", async () => {
    await expect(
      dispatch("m1", { type: "set_model", provider: "ghost", modelId: "nope" }),
    ).rejects.toThrow("model not found: ghost/nope");
  });

  test("get/set provider filter roundtrip", async () => {
    await dispatch("m2", {
      type: "set_provider_filter",
      provider: "prov-filter",
      models: ["a", "b", "a"],
    });
    expect(last()).toEqual({ id: "m2", type: "provider_filter", provider: "prov-filter", models: ["a", "b"] });

    await dispatch("m3", { type: "get_provider_filter", provider: "prov-filter" });
    expect(last()).toEqual({ id: "m3", type: "provider_filter", provider: "prov-filter", models: ["a", "b"] });

    // 空数组清除过滤
    await dispatch("m4", { type: "set_provider_filter", provider: "prov-filter", models: [] });
    expect(last()).toEqual({ id: "m4", type: "provider_filter", provider: "prov-filter", models: null });
  });

  test("list_models responds with catalogs and providers", async () => {
    await dispatch("m5", { type: "list_models" });
    const res = last();
    expect(res.type).toBe("models");
    expect(Array.isArray(res.models)).toBe(true);
    expect((res.providers as { id: string }[]).length).toBeGreaterThan(0);
  });

  test("custom provider 的 AUTO 模型不被稀疏白名单隐藏（有手写行时）", async () => {
    const pid = "prov-auto-visible";
    const baseUrl = "https://auto-visible.invalid/v1";
    await customProviderUpsert({
      id: pid,
      name: "Auto Visible",
      baseUrl,
      models: "[]",
      api: "openai-chat",
      autoDiscover: true,
      headers: "{}",
    });
    await modelsReplace(pid, [{ modelId: "manual-1", enabled: true }]);
    await kvSet(
      `pi.dynamic-models.${pid}`,
      JSON.stringify({
        version: 2,
        fingerprint: discoveryFingerprint({ baseUrl, api: "openai-chat", headers: {} }),
        models: [{ id: "auto-1", name: "Auto One" }],
        fetchedAt: Date.now(),
      }),
    );
    await registerCustomProvider({
      id: pid,
      name: "Auto Visible",
      baseUrl,
      api: "openai-chat",
      autoDiscover: true,
      headers: "{}",
    });
    try {
      await dispatch("m-auto", { type: "list_models" });
      const rows = (last().models as Array<{
        provider: string;
        id: string;
        enabled: boolean;
      }>).filter((m) => m.provider === pid);
      // AUTO 模型没有 models 行：有手写行时也必须可见（行语义是手写清单，
      // 不是自定义 provider 的过滤集）
      expect(rows.find((m) => m.id === "auto-1")?.enabled).toBe(true);
      expect(rows.find((m) => m.id === "manual-1")?.enabled).toBe(true);
    } finally {
      await dispatch("m-auto-del", { type: "delete_custom_provider", provider: pid });
    }
  });
});

describe("dispatch: thinking", () => {
  test("set_thinking echoes the level", async () => {
    await dispatch("t1", { type: "set_thinking", level: "medium" });
    expect(last()).toEqual({ id: "t1", type: "thinking", level: "medium" });
    await dispatch("t2", { type: "set_thinking", level: "off" });
    expect(last()).toEqual({ id: "t2", type: "thinking", level: "off" });
  });

  test("set_thinking rejects unknown levels", async () => {
    await expect(
      dispatch("t3", { type: "set_thinking", level: "ultra" }),
    ).rejects.toThrow("unknown thinking level: ultra");
    await expect(
      dispatch("t4", { type: "set_thinking" }),
    ).rejects.toThrow("unknown thinking level: ");
  });
});

describe("dispatch: thinking maps", () => {
  test("set_thinking_maps counts clean entries and drops garbage", async () => {
    await dispatch("tm1", {
      type: "set_thinking_maps",
      maps: { "p/m": { off: "none", minimal: null } },
    });
    expect(last()).toEqual({ id: "tm1", type: "thinking_maps", applied: 1 });

    // 非字符串非 null 值与未知键被清洗掉 → 整条 map 为空不计入
    await dispatch("tm2", {
      type: "set_thinking_maps",
      maps: { "p/m": { off: 42, bogus: "x" } },
    });
    expect(last()).toEqual({ id: "tm2", type: "thinking_maps", applied: 0 });

    await dispatch("tm3", { type: "set_thinking_maps" });
    expect(last()).toEqual({ id: "tm3", type: "thinking_maps", applied: 0 });
  });
});

describe("dispatch: todo state", () => {
  test("get_todo_state reports an empty list for a fresh session", async () => {
    await dispatch("td1", { type: "new_session", threadId: "th-todo", cwd: tmp });
    const sessionId = last().sessionId as string;
    await dispatch("td2", {
      type: "get_todo_state",
      threadId: "th-todo",
      sessionId,
    });
    expect(last()).toEqual({
      id: "td2",
      type: "todo_state",
      tasks: [],
      nextId: 1,
    });
  });

  test("get_todo_state 返回带 priority 的清单", async () => {
    await dispatch("td4", { type: "new_session", threadId: "th-todo-p", cwd: tmp });
    const sessionId = last().sessionId as string;
    writeTodoState("th-todo-p", {
      tasks: [
        { id: 1, subject: "读代码", status: "in_progress", priority: "high" },
        { id: 2, subject: "写测试", status: "pending", priority: "low" },
      ],
      nextId: 3,
    });
    try {
      await dispatch("td5", {
        type: "get_todo_state",
        threadId: "th-todo-p",
        sessionId,
      });
      expect(last()).toEqual({
        id: "td5",
        type: "todo_state",
        tasks: [
          { id: 1, subject: "读代码", status: "in_progress", priority: "high" },
          { id: 2, subject: "写测试", status: "pending", priority: "low" },
        ],
        nextId: 3,
      });
    } finally {
      clearTodoState("th-todo-p");
    }
  });

  test("get_todo_state 不给副屏（side_chat）复活父会话的计划", async () => {
    const sessionId = "sid-todo-side";
    // 副屏会话：转录含继承的父历史（父会话的 todos 行会一起被复制过来）
    await sessionInsert(sessionId, tmp, {
      kind: "side_chat",
      parentSession: "sid-parent",
    });
    appendTodoRow(sessionId, {
      tasks: [
        { id: 1, subject: "父会话的任务", status: "in_progress", priority: "high" },
      ],
      nextId: 2,
    });
    try {
      await dispatch("td-side", {
        type: "get_todo_state",
        threadId: "th-todo-side",
        sessionId,
      });
      expect(last()).toEqual({
        id: "td-side",
        type: "todo_state",
        tasks: [],
        nextId: 1,
      });
    } finally {
      clearTodoState("th-todo-side");
    }
  });

  test("TodoWrite 成功后推 data-todo chunk（面板即时刷新）", async () => {
    const threadId = "th-todo-event";
    const sessionId = "sid-todo-event";
    setActiveReqId(threadId, "req-todo-event");
    lines.length = 0;
    try {
      const tool = buildTodoWriteTool(threadId, () => sessionId);
      await tool.execute("tc-1", {
        todos: [
          { content: "读代码", status: "in_progress", priority: "high" },
          { content: "写测试", status: "pending", priority: "medium" },
        ],
      } as never);
      const chunk = lines
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, any>;
          } catch {
            return null;
          }
        })
        .find((row) => row?.chunk?.type === "data-todo");
      expect(chunk).toBeDefined();
      expect(chunk!.chunk.data.tasks).toEqual([
        { id: 1, subject: "读代码", status: "in_progress", priority: "high" },
        { id: 2, subject: "写测试", status: "pending", priority: "medium" },
      ]);
      expect(chunk!.chunk.data.nextId).toBe(3);
    } finally {
      setActiveReqId(threadId, null);
      clearTodoState(threadId);
    }
  });

  test("get_todo_state without thread or sessionId rejects", async () => {
    await expect(
      dispatch("td3", { type: "get_todo_state", threadId: "ghost-thread" }),
    ).rejects.toThrow("session not found: ghost-thread");
  });
});

describe("dispatchPrompt", () => {
  // 测试环境的网络失败会命中自动重试预算（最长 ~80s），关闭重试让
  // 「单次失败即回 error chunk」的旧语义保持可测
  const prevRetryMax = process.env.PI_PROVIDER_RETRY_MAX;
  beforeAll(() => {
    process.env.PI_PROVIDER_RETRY_MAX = "0";
  });
  afterAll(() => {
    if (prevRetryMax === undefined) delete process.env.PI_PROVIDER_RETRY_MAX;
    else process.env.PI_PROVIDER_RETRY_MAX = prevRetryMax;
  });

  // 无凭据时 Agent 可能注入默认模型然后流式失败，也可能命中无模型守卫——
  // 两种路径最终都会给请求回一个 error chunk
  test("emits an error chunk when no usable model is configured", async () => {
    await dispatchPrompt("pp1", { type: "prompt", text: "hi", threadId: "th-prompt" });
    const errorChunk = lines
      .map((l) => JSON.parse(l) as { id: string; chunk: { type: string; error?: { code?: string; source?: string; retryable?: boolean } } })
      .find((l) => l.id === "pp1" && l.chunk?.type === "error");
    expect(errorChunk).toBeDefined();
    // §8 归因随帧：具体 code 取决于本环境走到哪条失败路径（前序测试留下的默认
    // 模型可能让轮次进流式失败而非无模型守卫），只锁归因形状
    const attribution = errorChunk!.chunk.error!;
    expect(typeof attribution.code).toBe("string");
    expect(["provider", "network", "runtime", "tool"].includes(attribution.source ?? "")).toBe(true);
    expect(typeof attribution.retryable).toBe("boolean");
  });

  test("pushes a stamped context_changed row after the turn settles", async () => {
    // pp1 已让 th-prompt 物化会话并跑完（失败）轮；收尾 finally 推 §7 读数帧。
    // 读数取值随本环境模型注入与否变（无模型时阈值 0、cacheHitRatio null），
    // 只锁帧形与非负性
    const frame = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l.type === "context_changed");
    expect(frame).toBeDefined();
    expect(typeof frame!.sessionId).toBe("string");
    expect((frame!.sessionId as string).length).toBeGreaterThan(0);
    expect(typeof frame!.eventSeq).toBe("number");
    expect(frame!.usedTokens).toBeGreaterThanOrEqual(0);
    expect(frame!.threshold).toBeGreaterThanOrEqual(0);
    expect(frame!.contextWindow).toBeGreaterThanOrEqual(0);
    expect(frame!.cacheHitRatio === null || typeof frame!.cacheHitRatio === "number").toBe(true);
  });

  test("errors for a missing session id", async () => {
    const ctxBefore = lines.filter((l) => l.includes('"context_changed"')).length;
    await dispatchPrompt("pp2", { type: "prompt", text: "hi", sessionId: "ghost-session" });
    const chunks = lines
      .map((l) => JSON.parse(l) as { id?: string; chunk?: { type: string; errorText?: string } })
      .filter((l) => l.id === "pp2" && l.chunk)
      .map((l) => l.chunk!);
    expect(chunks.find((chunk) => chunk.type === "error")?.errorText).toContain("session not found");
    // 准备失败也要结束响应，否则界面会一直停在处理中。
    expect(chunks.at(-1)?.type).toBe("finish");
    expect(chunks.filter((chunk) => chunk.type === "finish")).toHaveLength(1);
    // §7：resolveSession 失败的轮没有 run，收尾不推上下文帧
    expect(lines.filter((l) => l.includes('"context_changed"')).length).toBe(ctxBefore);
  });

  // 崩溃隔离（原「任务目录被同名文件占住 → 轮初 mkdir 抛」用例）：任务目录
  // 落盘点已推迟到工具使用时刻（bash 派发前 ensure / 写文件时自带），准备段
  // 不再有该同步 IO 抛错点，注入不成立、用例随之移除。runPromptTurn 的外层
  // 隔离层保留为防御（准备段任何将来加的同步抛错仍须结算 finish/onOutcome）；
  // resolveSession 失败的轮次结算由上面「errors for a missing session id」覆盖。
});

describe("dispatch: get_model / init gate", () => {
  test("get_model returns an empty selection before any set_model", async () => {
    // 同进程其它测试文件可能写过全局键：显式清空，别让用例依赖文件执行顺序
    const { setCurrentModelKey: resetCurrentModel } = await import(
      "../../src/model/model-catalog"
    );
    resetCurrentModel(null);
    await dispatch("gm0", { type: "get_model" });
    // lastUsed* 是新增字段（最近使用缓存），可能被同进程其它用例写过；这里只钉默认键
    expect(last()).toMatchObject({
      id: "gm0",
      type: "model",
      provider: "",
      modelId: "",
    });
  });

  test("set_model/get_model roundtrip via a custom provider", async () => {
    await modelsReplace("proto-p", [{ modelId: "m1", enabled: true }]);
    await registerCustomProvider({
      id: "proto-p",
      name: "Proto P",
      baseUrl: "https://p.io",
      api: "openai-chat",
    });
    await dispatch("gm1", { type: "set_credential", provider: "proto-p", apiKey: "sk-p" });
    await dispatch("gm2", { type: "set_model", provider: "proto-p", modelId: "m1" });
    expect(last()).toEqual({ id: "gm2", type: "model", provider: "proto-p", modelId: "m1" });
    await dispatch("gm3", { type: "get_model" });
    expect(last()).toMatchObject({
      id: "gm3",
      type: "model",
      provider: "proto-p",
      modelId: "m1",
    });
    setCurrentModelKey(null); // 清理：不留全局选择
    const { setLastUsedModelKey } = await import("../../src/model/model-catalog");
    await setLastUsedModelKey(null); // set_model 会记最近使用，别泄漏给后续用例
  });

  test("set_model 的最近使用记录：定靶恒记录，全局仅显式标记时记录", async () => {
    const {
      getLastUsedModelKey,
      setLastUsedModelKey,
      setCurrentModelKey: resetCurrent,
    } = await import("../../src/model/model-catalog");
    await modelsReplace("proto-lu", [{ modelId: "m1", enabled: true }]);
    await registerCustomProvider({
      id: "proto-lu",
      name: "Proto LU",
      baseUrl: "https://lu.io",
      api: "openai-chat",
    });
    await dispatch("lu-cred", {
      type: "set_credential",
      provider: "proto-lu",
      apiKey: "sk-lu",
    });
    await setLastUsedModelKey(null);

    // 启动恢复形态（全局、无标记）：不能把 lastUsed 冲回默认模型
    await dispatch("lu-g0", {
      type: "set_model",
      provider: "proto-lu",
      modelId: "m1",
    });
    expect(getLastUsedModelKey()).toBeNull();

    // 设置页/引导页的用户切换：带 rememberAsLastUsed
    await dispatch("lu-g1", {
      type: "set_model",
      provider: "proto-lu",
      modelId: "m1",
      rememberAsLastUsed: true,
    });
    expect(getLastUsedModelKey()).toEqual({
      provider: "proto-lu",
      modelId: "m1",
    });

    // 会话定靶切换：恒记录
    await setLastUsedModelKey(null);
    const sid = "proto-lu-sess";
    await sessionInsert(sid, tmp);
    await dispatch("lu-g2", {
      type: "set_model",
      provider: "proto-lu",
      modelId: "m1",
      sessionId: sid,
    });
    expect(getLastUsedModelKey()).toEqual({
      provider: "proto-lu",
      modelId: "m1",
    });

    // 草稿期专用命令：只更新缓存、不动默认模型
    await setLastUsedModelKey(null);
    resetCurrent({ provider: "proto-p", modelId: "m1" });
    await dispatch("lu-g3", {
      type: "set_last_used_model",
      provider: "proto-lu",
      modelId: "m1",
    });
    expect(last()).toEqual({
      id: "lu-g3",
      type: "last_used_model",
      provider: "proto-lu",
      modelId: "m1",
    });
    expect(getLastUsedModelKey()).toEqual({
      provider: "proto-lu",
      modelId: "m1",
    });

    // get_model 一并下发缓存（前端新对话回退链的数据源）
    await dispatch("lu-g4", { type: "get_model" });
    expect(last()).toMatchObject({
      id: "lu-g4",
      type: "model",
      lastUsedProvider: "proto-lu",
      lastUsedModelId: "m1",
    });

    await setLastUsedModelKey(null);
    resetCurrent(null);
  });

  test("set_model/set_thinking 定靶只落被点名会话，不动全局默认（§6 M4 转录=真值）", async () => {
    const sid = "m4-resident";
    await sessionInsert(sid, tmp);
    // 最小驻留 run：handler 只用 sessionId/mode/cwd/agent.state 四个面
    // （0.99：restamp 会改写转录首条 system 消息，fake state 需带 messages）
    const fakeRun = {
      sessionId: sid,
      mode: "agent",
      cwd: tmp,
      agent: { state: { messages: [] } },
    } as unknown as Running;
    running.set(sid, fakeRun);
    trackSessionRun(sid, sid);
    // 定靶不漂移全局默认：默认模型/默认档位 kv 与内存键在两次定靶前后必须一致
    // （快照比对而非断言空值：本文件更早的用例已合法地维护过默认形态）
    const { getCurrentModelKey, getCurrentThinkingLevel } = await import("../../src/model/model-catalog");
    const { kvGet } = await import("../../src/storage/hostdb");
    const prevModelKv = await kvGet("pi.model");
    const prevThinkingKv = await kvGet("pi.thinking");
    const prevModelKey = getCurrentModelKey();
    const prevThinkingLevel = getCurrentThinkingLevel();
    try {
      // 会话定靶（对话页选择器形态）：设定行只落被点名的会话
      await dispatch("m4a", { type: "set_model", provider: "proto-p", modelId: "m1", sessionId: sid });
      expect(last()).toEqual({ id: "m4a", type: "model", provider: "proto-p", modelId: "m1" });
      await dispatch("m4b", { type: "set_thinking", level: "high", sessionId: sid });
      expect(last()).toEqual({ id: "m4b", type: "thinking", level: "high" });
      const scan = scanTranscript(sid);
      expect(scan.model).toEqual({ provider: "proto-p", modelId: "m1" });
      expect(scan.thinkingLevel).toBe("high");
      // 设定行不占 seq、不带消息
      expect(scan.messages).toEqual([]);
      // 既有语义不变：驻留 Agent 即时改写 + 应答帧照发
      expect(fakeRun.agent.state.model?.provider).toBe("proto-p");
      expect(fakeRun.agent.state.thinkingLevel).toBe("high");
      // 偏好列同步落库（会话列表快照水合与 resolve 恢复链的真值）
      const row = await sessionGet(sid);
      expect(row?.modelProvider).toBe("proto-p");
      expect(row?.thinkingLevel).toBe("high");
      // 定靶不漂移全局默认（快照比对见 try 前）：
      // 否则「A 对话切选择、新对话/B 无记录会话跟着变」的病灶回来了
      expect(getCurrentModelKey()).toEqual(prevModelKey);
      expect(getCurrentThinkingLevel()).toBe(prevThinkingLevel);
      expect((await kvGet("pi.model"))?.value).toBe(prevModelKv?.value);
      expect((await kvGet("pi.thinking"))?.value).toBe(prevThinkingKv?.value);
    } finally {
      dropRun(sid);
      setCurrentModelKey(null);
      setCurrentThinkingLevel("off");
    }
  });

  test("set_thinking 默认变更：不落行，只刷从未定靶选档的驻留 run", async () => {
    const sidB = "st-default-b";
    const sidA = "st-targeted-a";
    await sessionInsert(sidB, tmp);
    await sessionInsert(sidA, tmp);
    // B：无档位偏好行 → 默认变更应即时刷它
    const runB = {
      sessionId: sidB,
      mode: "agent",
      cwd: tmp,
      agent: { state: { thinkingLevel: "medium", messages: [] } },
    } as unknown as Running;
    // A：已定靶选过高档（转录行 + 偏好行）→ 默认变更不得盖掉
    const runA = {
      sessionId: sidA,
      mode: "agent",
      cwd: tmp,
      agent: { state: { thinkingLevel: "high", messages: [] } },
    } as unknown as Running;
    running.set(sidB, runB);
    trackSessionRun(sidB, sidB);
    running.set(sidA, runA);
    trackSessionRun(sidA, sidA);
    try {
      await dispatch("st0", { type: "set_thinking", level: "high", sessionId: sidA });
      expect((await sessionGet(sidA))?.thinkingLevel).toBe("high");
      await dispatch("st1", { type: "set_thinking", level: "low" });
      expect(runB.agent.state.thinkingLevel).toBe("low");
      expect(runA.agent.state.thinkingLevel).toBe("high");
      // 默认变更逐会话不落行（旧广播实现的病灶：重开会话回放一堆被动盖写的档位列）
      expect(scanTranscript(sidB).thinkingLevel).toBeNull();
      expect(scanTranscript(sidA).thinkingLevel).toBe("high"); // 只有定靶那条
      // 默认形态写 kv pi.thinking（设置页/启动恢复的真值）
      const { getCurrentThinkingLevel } = await import("../../src/model/model-catalog");
      expect(getCurrentThinkingLevel()).toBe("low");
      const { kvGet } = await import("../../src/storage/hostdb");
      expect((await kvGet("pi.thinking"))?.value).toBe("low");
    } finally {
      dropRun(sidA);
      dropRun(sidB);
      setCurrentThinkingLevel("off");
    }
  });

  test("set_model 定靶只改被点名会话，其余驻留会话不动（A 切模型 B 不跟着变）", async () => {
    const sidA = "sm-target-a";
    const sidB = "sm-other-b";
    await sessionInsert(sidA, tmp);
    await sessionInsert(sidB, tmp);
    // B 的 run 带自身哨兵模型：定靶 A 时必须原样不动（旧广播实现会盖成 A 的新模型）
    const sentinel = { provider: "sentinel", id: "keep", name: "keep", api: "openai-chat", baseUrl: "", reasoning: false, input: [], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 0, maxTokens: 0 };
    const runA = {
      sessionId: sidA,
      mode: "agent",
      cwd: tmp,
      agent: { state: { messages: [] } },
    } as unknown as Running;
    const runB = {
      sessionId: sidB,
      mode: "agent",
      cwd: tmp,
      agent: { state: { model: sentinel, messages: [] } },
    } as unknown as Running;
    running.set(sidA, runA);
    trackSessionRun(sidA, sidA);
    running.set(sidB, runB);
    trackSessionRun(sidB, sidB);
    try {
      await dispatch("sm1", { type: "set_model", provider: "proto-p", modelId: "m1", sessionId: sidA });
      // A：live run 改写 + 转录真值行 + 偏好列落库
      expect(runA.agent.state.model?.provider).toBe("proto-p");
      expect(scanTranscript(sidA).model).toEqual({ provider: "proto-p", modelId: "m1" });
      expect((await sessionGet(sidA))?.modelProvider).toBe("proto-p");
      // B：run 不动、不落行、偏好列仍空
      expect(runB.agent.state.model).toBe(sentinel);
      expect(scanTranscript(sidB).model).toBeNull();
      expect((await sessionGet(sidB))?.modelProvider).toBeNull();

      // 无 sessionId = 全局默认变更：只即时刷从未显式选过模型的驻留 run（B 跟随），
      // 已有自身选择的 A 保持不动；且全局变更不给任何会话落行
      await dispatch("sm2", { type: "set_model", provider: "proto-p", modelId: "m1" });
      expect(runB.agent.state.model?.provider).toBe("proto-p");
      expect(runA.agent.state.model?.provider).toBe("proto-p");
      expect(scanTranscript(sidB).model).toBeNull();
    } finally {
      dropRun(sidA);
      dropRun(sidB);
      setCurrentModelKey(null);
    }
  });

  test("set_model rejects a sessionId that is not a known session", async () => {
    await expect(
      dispatch("smx", { type: "set_model", provider: "proto-p", modelId: "m1", sessionId: "ghost-session" }),
    ).rejects.toThrow(/session not found/);
  });

  test("set_app_mode 定靶只改被点名会话（A 切档 B 不跟着变），默认变更只刷未定靶的", async () => {
    const sidA = "am-target-a";
    const sidB = "am-other-b";
    await sessionInsert(sidA, tmp);
    await sessionInsert(sidB, tmp);
    const { applyAppMode, getAppMode } = await import("../../src/agent/app-mode");
    const { kvGet } = await import("../../src/storage/hostdb");
    const prevDefault = getAppMode();
    const prevDefaultKv = (await kvGet("pi.app_mode"))?.value;
    // 最小驻留 run：recomposeRunPrompt 只用 mode/cwd/appMode/agent.state.messages
    const mkRun = (sid: string): Running =>
      ({
        sessionId: sid,
        mode: "agent",
        cwd: tmp,
        appMode: "code",
        designTheme: null,
        agent: { state: { messages: [] } },
      }) as unknown as Running;
    const runA = mkRun(sidA);
    const runB = mkRun(sidB);
    running.set(sidA, runA);
    trackSessionRun(sidA, sidA);
    running.set(sidB, runB);
    trackSessionRun(sidB, sidB);
    const promptOf = (r: Running): string =>
      String((r.agent.state.messages as unknown as [{ content?: string }])[0]?.content ?? "");
    try {
      // 会话定靶（顶栏切换器形态）：只落 A 的偏好列、只重排 A 的提示词
      await dispatch("am1", { type: "set_app_mode", mode: "work", sessionId: sidA });
      expect(last()).toEqual({ id: "am1", type: "app_mode", mode: "work" });
      expect(runA.appMode).toBe("work");
      expect(promptOf(runA)).toContain("You are operating in Work mode");
      expect((await sessionGet(sidA))?.appMode).toBe("work");
      // B：档位不动、提示词根本没被重排（空转录 = 未触碰的哨兵），偏好列仍空
      expect(runB.appMode).toBe("code");
      expect(runB.agent.state.messages).toEqual([]);
      expect((await sessionGet(sidB))?.appMode).toBeNull();
      // 定靶不漂移全局默认（内存 + kv pi.app_mode）：否则「A 切档、新对话跟着变」的病灶回来了
      expect(getAppMode()).toBe(prevDefault);
      expect((await kvGet("pi.app_mode"))?.value).toBe(prevDefaultKv);

      // 生效档直查（前端兜底路径）：带 sessionId 回该会话的生效档，不带的回全局默认
      await dispatch("am2", { type: "get_app_mode", sessionId: sidA });
      expect(last()).toEqual({ id: "am2", type: "app_mode", mode: "work" });
      await dispatch("am3", { type: "get_app_mode", sessionId: sidB });
      expect(last()).toEqual({ id: "am3", type: "app_mode", mode: prevDefault });

      // 全局默认变更（设置 → 通用）：未定靶的 B 即时跟随，已定靶的 A 保持自己的档；
      // 默认变更不给任何会话落偏好列
      await dispatch("am4", { type: "set_app_mode", mode: "design" });
      expect(runB.appMode).toBe("design");
      expect(promptOf(runB)).toContain("You are operating in Design mode");
      expect((await sessionGet(sidB))?.appMode).toBeNull();
      expect(runA.appMode).toBe("work");
      expect(promptOf(runA)).toContain("You are operating in Work mode");
      expect(promptOf(runA)).not.toContain("You are operating in Design mode");
      expect((await sessionGet(sidA))?.appMode).toBe("work");
      // kv 里是 JSON 编码（initAppMode 的读法同款）
      expect(JSON.parse(String((await kvGet("pi.app_mode"))?.value))).toBe("design");
    } finally {
      dropRun(sidA);
      dropRun(sidB);
      await applyAppMode(prevDefault);
    }
  });

  test("set_app_mode 定靶拒绝未知会话，且不留任何状态变更", async () => {
    const { getAppMode } = await import("../../src/agent/app-mode");
    const prevDefault = getAppMode();
    await expect(
      dispatch("amx", { type: "set_app_mode", mode: "work", sessionId: "ghost-session" }),
    ).rejects.toThrow(/session not found/);
    expect(getAppMode()).toBe(prevDefault);
  });

  test("commands arriving before the init gate are buffered", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setInitGate(gate);
    try {
      handleLine(JSON.stringify({ type: "ping", id: "gate-1" }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      // 闸门未放行：不应有任何 gate-1 响应
      expect(lines.some((line) => line.includes('"gate-1"'))).toBe(false);
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(last()).toEqual({ id: "gate-1", type: "pong" });
    } finally {
      setInitGate(Promise.resolve()); // 还原闸门，避免影响其他测试
    }
  });
});

describe("dispatch: personalization", () => {
  const DEFAULT_SETTINGS = {
    style: "default",
    styles: [] as { id: string; name: string; prompt: string }[],
    styleOverrides: [] as {
      id: string;
      name: string;
      prompt: string;
      hidden: boolean;
    }[],
    userName: "",
    assistantName: "",
    persona: "",
    customInstructions: "",
  };

  test("get_personalization returns the current settings", async () => {
    await dispatch("pe0", { type: "set_personalization", settings: DEFAULT_SETTINGS });
    await dispatch("pe1", { type: "get_personalization" });
    expect(last()).toEqual({
      id: "pe1",
      type: "personalization",
      settings: DEFAULT_SETTINGS,
      paths: { soul: soulFilePath(), rules: rulesFilePath() },
    });
  });

  test("set_personalization persists to kv and hot-swaps active session prompts", async () => {
    await dispatch("pe2", { type: "new_session", threadId: "th-pers", cwd: tmp });
    const run = running.get("th-pers")!;
    expect(run.agent.state.systemPrompt).not.toContain("Reply style - professional");

    const settings = {
      style: "professional",
      styles: [],
      styleOverrides: [],
      userName: "老王",
      assistantName: "",
      persona: "",
      customInstructions: "先结论后细节",
    };
    await dispatch("pe3", { type: "set_personalization", settings });
    expect(last()).toEqual({
      id: "pe3",
      type: "personalization",
      settings,
      paths: { soul: soulFilePath(), rules: rulesFilePath() },
    });

    // 活动会话热替换：无需重建 Agent，下一轮请求即生效
    expect(run.agent.state.systemPrompt).toContain("Reply style - professional");
    expect(run.agent.state.systemPrompt).toContain('The user goes by "老王".');
    expect(run.agent.state.systemPrompt).toContain("always apply): 先结论后细节");

    // 整包 JSON 落 kv 表（本地模式镜像）
    const row = getLocalDb()!
      .query<{ value: string }, []>("SELECT value FROM kv WHERE key = 'pi.personalization'")
      .get()!;
    expect(JSON.parse(row.value)).toMatchObject({ style: "professional", userName: "老王" });

    // 恢复默认：提示词不再含个性化段
    await dispatch("pe4", { type: "set_personalization", settings: DEFAULT_SETTINGS });
    expect(run.agent.state.systemPrompt).not.toContain("Reply style - professional");
  });

  test("自定义风格：set 携带 styles + style=custom:<id>，get 回读并热注入用户 prompt", async () => {
    await dispatch("pe5", { type: "new_session", threadId: "th-pers2", cwd: tmp });
    const run = running.get("th-pers2")!;
    const custom = [{ id: "s1", name: "文艺", prompt: "文风偏文学，善用比喻" }];
    await dispatch("pe6", {
      type: "set_personalization",
      settings: { ...DEFAULT_SETTINGS, style: "custom:s1", styles: custom },
    });
    expect(last()).toMatchObject({
      type: "personalization",
      settings: { style: "custom:s1", styles: custom },
    });
    // 活动会话提示词热注入自定义风格的原始 prompt 文本
    expect(run.agent.state.systemPrompt).toContain("Reply style - 文艺: 文风偏文学，善用比喻");

    // 删掉被选中的自定义风格后（style 悬空），apply 回落 default、提示词清空该段
    await dispatch("pe7", {
      type: "set_personalization",
      settings: { ...DEFAULT_SETTINGS, style: "custom:s1", styles: [] },
    });
    expect((last() as { settings: { style: string } }).settings.style).toBe("default");
    expect(run.agent.state.systemPrompt).not.toContain("Reply style - 文艺");

    // 复位默认，避免污染后续用例
    await dispatch("pe8", { type: "set_personalization", settings: DEFAULT_SETTINGS });
  });

  test("内置档覆盖：set 写 styleOverrides.prompt 覆盖并热注入，恢复默认后回落内置文案", async () => {
    await dispatch("pe9", { type: "new_session", threadId: "th-pers3", cwd: tmp });
    const run = running.get("th-pers3")!;
    expect(run.agent.state.systemPrompt).not.toContain("Reply style - professional");

    // 覆盖内置 professional 档：注入自定义文案而非内置默认
    const overrides = [
      { id: "professional", name: "", prompt: "只输出结论，禁止解释。", hidden: false },
    ];
    await dispatch("pe10", {
      type: "set_personalization",
      settings: { ...DEFAULT_SETTINGS, style: "professional", styleOverrides: overrides },
    });
    expect((last() as { settings: { styleOverrides: unknown[] } }).settings.styleOverrides).toEqual(
      overrides,
    );
    expect(run.agent.state.systemPrompt).toContain("只输出结论，禁止解释。");
    expect(run.agent.state.systemPrompt).not.toContain("be precise, structured");

    // 恢复默认（清空 styleOverrides）→ 回落内置 professional 文案
    await dispatch("pe11", {
      type: "set_personalization",
      settings: { ...DEFAULT_SETTINGS, style: "professional", styleOverrides: [] },
    });
    expect(run.agent.state.systemPrompt).toContain("be precise, structured");
    expect(run.agent.state.systemPrompt).not.toContain("只输出结论，禁止解释。");

    await dispatch("pe12", { type: "set_personalization", settings: DEFAULT_SETTINGS });
  });

  test("changed：设置页旧快照不覆盖 AI 写入的身份文件", async () => {
    await dispatch("pe13", { type: "set_personalization", settings: DEFAULT_SETTINGS });
    // 模拟 AI / 外部编辑器在设置页水合之后写入规则与人设
    writeFileSync(rulesFilePath(), "AI 写入的全局规则");
    writeFileSync(soulFilePath(), "AI 写入的人设");

    await dispatch("pe14", {
      type: "set_personalization",
      // 设置页缓存仍是空值；changed 只声明 userName，其他字段必须保留磁盘现值
      settings: {
        ...DEFAULT_SETTINGS,
        userName: "新名",
        persona: "",
        customInstructions: "",
      },
      changed: ["userName"],
    });
    expect(last()).toMatchObject({
      type: "personalization",
      settings: {
        userName: "新名",
        persona: "AI 写入的人设",
        customInstructions: "AI 写入的全局规则",
      },
    });
    expect(readFileSync(rulesFilePath(), "utf8")).toBe("AI 写入的全局规则");
    expect(readFileSync(soulFilePath(), "utf8")).toBe("AI 写入的人设");

    // 新会话的提示词应带上规则；设置页下一次刷新也能拿到同一份实时内容
    await dispatch("pe15", { type: "new_session", threadId: "th-pers-changed", cwd: tmp });
    const run = running.get("th-pers-changed")!;
    expect(run.agent.state.systemPrompt).toContain("always apply): AI 写入的全局规则");

    await dispatch("pe16", { type: "set_personalization", settings: DEFAULT_SETTINGS });
  });

  test("个性化管理工具挂载到 agent 会话的扩展工具组", async () => {
    await dispatch("pe-tools", {
      type: "new_session",
      threadId: "th-pers-tools",
      cwd: tmp,
    });
    const run = running.get("th-pers-tools")!;
    const names = run.agent.state.tools.map((tool) => tool.name);
    expect(names).toContain("personalization_get");
    expect(names).toContain("personalization_update");
  });

  test("set_personalization 缺 settings 或 changed 形状非法时报错，不清空配置", async () => {
    await expect(
      dispatch("pe17", { type: "set_personalization" }),
    ).rejects.toThrow("settings is required");
    await expect(
      dispatch("pe18", {
        type: "set_personalization",
        settings: DEFAULT_SETTINGS,
        changed: "userName",
      }),
    ).rejects.toThrow("changed must be an array");
  });
});

describe("dispatch: memory", () => {
  const DEFAULT_MEMORY = {
    enabled: false,
    global: true,
    workspace: true,
    fileSearch: true,
    enabledFiles: { global: null, workspace: null },
  };

  test("get/set_memory 往返，set 落 kv 并热替换活动会话提示词", async () => {
    await dispatch("me0", { type: "get_memory" });
    expect(last()).toEqual({ id: "me0", type: "memory", settings: DEFAULT_MEMORY });

    await dispatch("me1", {
      type: "set_memory",
      settings: { ...DEFAULT_MEMORY, enabled: true },
    });
    expect(last()).toEqual({
      id: "me1",
      type: "memory",
      settings: { ...DEFAULT_MEMORY, enabled: true },
    });
    const row = getLocalDb()!
      .query<{ value: string }, []>("SELECT value FROM kv WHERE key = 'pi.memory'")
      .get()!;
    expect(JSON.parse(row.value)).toMatchObject({ enabled: true });

    // 新会话的系统提示词带上记忆引导段（总开关开启、目录无文件时的最小引导）
    await dispatch("me2", { type: "new_session", threadId: "th-mem", cwd: tmp });
    const run = running.get("th-mem")!;
    expect(run.agent.state.systemPrompt).toContain("## Memory");

    // 恢复关闭：提示词不再含记忆段，工具表也不再下发三件套（结构上的关闭）
    await dispatch("me3", { type: "set_memory", settings: DEFAULT_MEMORY });
    expect(run.agent.state.systemPrompt).not.toContain("## Memory");
    expect(run.agent.state.tools.map((t) => t.name)).not.toContain("memory_write");

    // 再打开：活会话工具表即时收回/下发走同一路径（reloadMemoryTools 整表重建）
    await dispatch("me3b", {
      type: "set_memory",
      settings: { ...DEFAULT_MEMORY, enabled: true },
    });
    expect(run.agent.state.tools.map((t) => t.name)).toContain("memory_write");
    await dispatch("me3c", { type: "set_memory", settings: DEFAULT_MEMORY });
  });

  test("list_memory_files 返回两作用域目录；未带 cwd 时 workspace 为 null", async () => {
    type Scopes = {
      global: { dir: string };
      workspace: { dir: string } | null;
    };
    await dispatch("me4", { type: "list_memory_files" });
    const bare = last() as { type: string; scopes: Scopes };
    expect(bare.type).toBe("memory_files");
    expect(bare.scopes.workspace).toBeNull();

    await dispatch("me5", { type: "list_memory_files", cwd: tmp });
    const res = last() as { type: string; scopes: Scopes };
    expect(res.scopes.global.dir).toContain("memory");
    expect(res.scopes.workspace!.dir).toBe(path.join(tmp, ".kova", "memory"));
  });

  test("read/write_memory_file：写后可读、清单带 mtime、写后热替换提示词", async () => {
    await dispatch("me6", {
      type: "write_memory_file",
      scope: "workspace",
      cwd: tmp,
      file: "MEMORY.md",
      content: "#preference [[ui]] Settings page stays file-centric.",
    });
    expect(last()).toMatchObject({
      type: "memory_file_saved",
      scope: "workspace",
      file: "MEMORY.md",
    });

    await dispatch("me7", {
      type: "read_memory_file",
      scope: "workspace",
      cwd: tmp,
      file: "MEMORY.md",
    });
    const read = last() as { type: string; content: string };
    expect(read.type).toBe("memory_file");
    expect(read.content).toContain("file-centric");

    // 清单条目带修改时间
    await dispatch("me8", { type: "list_memory_files", cwd: tmp });
    const files = (last() as { scopes: { workspace: { files: { name: string; mtime: number }[] } } })
      .scopes.workspace.files;
    const entry = files.find((f) => f.name === "MEMORY.md")!;
    expect(entry.mtime).toBeGreaterThan(0);

    // 路径穿越与非法名报错（dispatch 抛错由 handleLine 统一包成 error 响应）
    await expect(
      dispatch("me9", {
        type: "read_memory_file",
        scope: "workspace",
        cwd: tmp,
        file: "../../secrets.md",
      }),
    ).rejects.toThrow("memory file not found");
  });
});

describe("dispatch: memory prompt restamp（忙闲分流）", () => {
  const memoryDir = path.join(tmp, "memory");
  const enableGlobalMemory = () =>
    applyMemoryConfig({ ...DEFAULT_MEMORY_CONFIG, enabled: true, global: true, workspace: false });

  test("空闲会话：记忆写入不重写 system，下一轮 sync 走尾部更新", async () => {
    const threadId = "th-mem-idle";
    const file = "idle-notes.md";
    try {
      await enableGlobalMemory();
      // 先写 A 再建会话：基线包含记忆段
      await dispatch("mi0", { type: "write_memory_file", scope: "global", file, content: "记忆 A" });
      await dispatch("mi1", { type: "new_session", threadId, cwd: tmp });
      const run = running.get(threadId)!;
      expect(run.agent.state.systemPrompt).toContain("记忆 A");
      expect(isTurnBusy(threadId)).toBe(false);
      // new_session 只写首条 system，不建 promptBlocks 基线：先按"上一轮开头"同步一次
      syncRunPrompt(run, run.agent.state.model);
      const before = run.agent.state.systemPrompt;

      await dispatch("mi2", { type: "write_memory_file", scope: "global", file, content: "记忆 B" });
      // 空闲：首条 system 保持旧字节（重写一次会让整段前缀缓存作废）
      expect(run.agent.state.systemPrompt).toBe(before);

      // 下一轮开头：memory 是易变段 → 只排队尾更新，仍不重写 system
      const result = syncRunPrompt(run, run.agent.state.model);
      expect(result.rewritten).toBe(false);
      expect(result.changed).toEqual(["memory"]);
      expect(run.agent.state.systemPrompt).toBe(before);
      const update = drainPromptUpdates(run).find((u) => u.key === "memory");
      expect(update?.text).toContain("记忆 B");
    } finally {
      resetMemoryConfigForTest();
      dropRun(threadId);
      rmSync(path.join(memoryDir, file), { force: true });
    }
  });

  test("忙碌会话：记忆写入立即整段重写", async () => {
    const threadId = "th-mem-busy";
    const file = "busy-notes.md";
    try {
      await enableGlobalMemory();
      await dispatch("mb0", { type: "write_memory_file", scope: "global", file, content: "记忆 A" });
      await dispatch("mb1", { type: "new_session", threadId, cwd: tmp });
      const run = running.get(threadId)!;
      expect(run.agent.state.systemPrompt).toContain("记忆 A");

      markTurnStart(threadId);
      expect(isTurnBusy(threadId)).toBe(true);
      await dispatch("mb2", { type: "write_memory_file", scope: "global", file, content: "记忆 B" });
      // 忙轮：尾部更新要等下一条用户消息才投递，本轮后续请求必须立刻看到新记忆
      expect(run.agent.state.systemPrompt).toContain("记忆 B");
    } finally {
      markTurnEnd(threadId);
      resetMemoryConfigForTest();
      dropRun(threadId);
      rmSync(path.join(memoryDir, file), { force: true });
    }
  });
});

describe("set_session_cwd：对话中途换/清工作目录", () => {
  test("驻留会话换绑→解绑回落任务工作区；索引行与 header 同步", async () => {
    const taskCwd = path.join(tmp, "task-cwd-switch");
    process.env.PI_TASK_CWD = taskCwd;
    try {
      await dispatch("sc1", { type: "new_session", threadId: "th-cwd-1" });
      const sessionId = last().sessionId as string;
      const run = running.get("th-cwd-1")!;

      // 先写入一条消息行：换目录改写 header 时必须逐字节保留 body
      const messageLine = JSON.stringify({
        type: "message",
        seq: 0,
        ui: null,
        agent: { role: "user", content: "hello" },
      });
      appendFileSync(sessionPath(sessionId), messageLine + "\n");

      // 换绑到真实目录：内存 run、DB 索引行、JSONL header 三处一致
      const workspace = path.join(tmp, "workspace-switch");
      await dispatch("sc2", { type: "set_session_cwd", sessionId, cwd: workspace });
      expect(last()).toMatchObject({ id: "sc2", type: "session_cwd_set", sessionId, cwd: workspace });
      expect(run.cwd).toBe(workspace);
      expect(run.persistedCwd).toBe(workspace);
      expect(run.agent.state.systemPrompt).toContain(workspace);
      expect((await sessionGet(sessionId))!.cwd).toBe(workspace);
      const movedLines = readFileSync(sessionPath(sessionId), "utf8").split("\n");
      expect(JSON.parse(movedLines[0])).toMatchObject({
        cwd: workspace,
      });
      expect(movedLines[1]).toBe(messageLine);

      // 解绑（cwd=""）：持久化清空、运行目录回落按会话隔离的任务子目录。
      // 回落目标此刻**不落盘**（建目录推迟到工具使用点，见 ensureTaskSessionDir），
      // 后续 bash/写文件用到时才建
      await dispatch("sc3", { type: "set_session_cwd", sessionId, cwd: "" });
      expect(run.persistedCwd).toBe("");
      expect(run.cwd).toBe(path.join(taskCwd, sessionId));
      expect(existsSync(run.cwd)).toBe(false);
      ensureTaskSessionDir(run);
      expect(existsSync(run.cwd)).toBe(true);
      expect((await sessionGet(sessionId))!.cwd).toBe("");
      expect(JSON.parse(readFileSync(sessionPath(sessionId), "utf8").split("\n")[0])).toMatchObject({ cwd: "" });
    } finally {
      delete process.env.PI_TASK_CWD;
    }
  });

  test("本轮在跑时拒绝，目录不动", async () => {
    await dispatch("sc4", { type: "new_session", threadId: "th-cwd-2", cwd: tmp });
    const sessionId = last().sessionId as string;
    setActiveReqId("th-cwd-2", "req-cwd-busy");
    try {
      await expect(
        dispatch("sc5", { type: "set_session_cwd", sessionId, cwd: path.join(tmp, "elsewhere") }),
      ).rejects.toThrow("session is busy");
      expect(running.get("th-cwd-2")!.persistedCwd).toBe(tmp);
      expect((await sessionGet(sessionId))!.cwd).toBe(tmp);
    } finally {
      setActiveReqId("th-cwd-2", null);
    }
    dropRun("th-cwd-2");
  });

  test("同目录重复设置是 no-op：header 不重写", async () => {
    await dispatch("sc11", { type: "new_session", threadId: "th-cwd-5", cwd: tmp });
    const sessionId = last().sessionId as string;
    const before = readFileSync(sessionPath(sessionId), "utf8");
    await dispatch("sc12", {
      type: "set_session_cwd",
      sessionId,
      cwd: tmp,
    });
    expect(last()).toMatchObject({
      id: "sc12",
      type: "session_cwd_set",
      sessionId,
      cwd: tmp,
    });
    expect(readFileSync(sessionPath(sessionId), "utf8")).toBe(before);
    dropRun("th-cwd-5");
  });

  test("有挂起审批/问题时拒绝移动，目录不动", async () => {
    await dispatch("sc9", { type: "new_session", threadId: "th-cwd-4", cwd: tmp });
    const sessionId = last().sessionId as string;
    rememberThreadSession("th-cwd-4", sessionId);
    beginInteraction("th-cwd-4", {
      interactionId: "int-cwd-guard",
      kind: "permission",
      anchorToolCallId: "call-cwd-guard",
      payload: {
        approvalId: "approval-cwd-guard",
        toolCallId: "call-cwd-guard",
        toolName: "bash",
        input: { command: "pwd" },
      },
      createdAt: new Date().toISOString(),
    });
    try {
      await expect(
        dispatch("sc10", {
          type: "set_session_cwd",
          sessionId,
          cwd: path.join(tmp, "elsewhere-guarded"),
        }),
      ).rejects.toThrow("pending approvals");
      expect((await sessionGet(sessionId))!.cwd).toBe(tmp);
      expect(running.get("th-cwd-4")!.persistedCwd).toBe(tmp);
    } finally {
      dropSessionInteractions(sessionId);
      dropRun("th-cwd-4");
    }
  });

  test("不驻留会话只写索引行与 header，下次物化自然生效", async () => {
    const taskCwd = path.join(tmp, "task-cwd-evicted");
    process.env.PI_TASK_CWD = taskCwd;
    try {
      await dispatch("sc6", { type: "new_session", threadId: "th-cwd-3" });
      const sessionId = last().sessionId as string;
      dropRun("th-cwd-3");
      const workspace = path.join(tmp, "workspace-late");
      await dispatch("sc7", { type: "set_session_cwd", sessionId, cwd: workspace });
      expect(running.has("th-cwd-3")).toBe(false);
      expect((await sessionGet(sessionId))!.cwd).toBe(workspace);
      // 重新物化：按新索引行装配，运行 cwd 即换绑后的目录
      const revived = await resolveSession("th-cwd-3b", sessionId);
      expect(revived.cwd).toBe(workspace);
      expect(revived.persistedCwd).toBe(workspace);
      dropRun("th-cwd-3b");
    } finally {
      delete process.env.PI_TASK_CWD;
    }
  });

  test("会话不存在报错", async () => {
    await expect(
      dispatch("sc8", { type: "set_session_cwd", sessionId: "cwd-nope", cwd: tmp }),
    ).rejects.toThrow("session not found: cwd-nope");
  });
});

/**
 * optimize_prompt 的模型解析（回归：草稿线程「界面显示 A、优化却跑 B」）。
 * 一台假 provider 把收到的 model 回显出来，断言实际用的是哪一个——
 * 解析链：驻留 run > 会话偏好行 > 请求携带的界面模型 > 全局默认。
 */
describe("dispatch: optimize_prompt 模型解析", () => {
  const seenModels: string[] = [];
  let stopServer: (() => void) | undefined;

  /** 优化命令派活即返回、结果晚点用同一 reqId 发回：等那一帧 */
  async function waitForFrame(id: string, timeoutMs = 5000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (const line of lines) {
        let v: Record<string, unknown> | null = null;
        try {
          v = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (v && v.id === id) return v;
      }
      if (Date.now() > deadline) throw new Error(`应答帧迟于 ${timeoutMs}ms 未出现：${id}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const lastSeen = (): string => seenModels[seenModels.length - 1] ?? "";

  beforeAll(async () => {
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json().catch(() => null)) as { model?: unknown } | null;
        const model = typeof body?.model === "string" ? body.model : "";
        if (model) seenModels.push(model);
        const chunk = (delta: Record<string, unknown>, finish: string | null) =>
          `data: ${JSON.stringify({
            id: "c1",
            object: "chat.completion.chunk",
            created: 0,
            model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        return new Response(
          chunk({ role: "assistant", content: "改写后的指令" }, null) +
            chunk({}, "stop") +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    stopServer = () => srv.stop(true);
    await modelsReplace("op-p", [
      { modelId: "model-A", enabled: true },
      { modelId: "model-B", enabled: true },
    ]);
    await registerCustomProvider({
      id: "op-p",
      name: "Op P",
      baseUrl: `http://127.0.0.1:${srv.port}/v1`,
      api: "openai-chat",
    });
    await dispatch("op-auth", { type: "set_credential", provider: "op-p", apiKey: "sk-op" });
  });

  afterAll(async () => {
    stopServer?.();
    setCurrentModelKey(null);
    await dispatch("op-clean", { type: "delete_custom_provider", provider: "op-p" });
  });

  test("无会话（草稿线程）用请求携带的界面模型，而不是全局默认", async () => {
    setCurrentModelKey({ provider: "op-p", modelId: "model-A" });
    await dispatch("op-hint", {
      type: "optimize_prompt",
      threadId: "__LOCALID_draft",
      jobId: "job-hint",
      text: "把这段说清楚",
      model: { provider: "op-p", modelId: "model-B" },
    });
    const frame = await waitForFrame("op-hint");
    expect(frame.type).toBe("prompt_optimized");
    expect(frame.model).toBe("op-p/model-B");
    expect(lastSeen()).toBe("model-B");
  });

  test("会话偏好行是模型真值：界面 hint 不得盖过它", async () => {
    const sid = "op-session";
    await sessionInsert(sid, tmp);
    await dispatch("op-row", {
      type: "set_model",
      provider: "op-p",
      modelId: "model-A",
      sessionId: sid,
    });
    expect(last()).toEqual({ id: "op-row", type: "model", provider: "op-p", modelId: "model-A" });
    // 全局与 hint 都故意指向另一个模型：两者都不该赢
    setCurrentModelKey({ provider: "op-p", modelId: "model-B" });
    await dispatch("op-row-opt", {
      type: "optimize_prompt",
      threadId: sid,
      sessionId: sid,
      jobId: "job-row",
      text: "把这段说清楚",
      model: { provider: "op-p", modelId: "model-B" },
    });
    const frame = await waitForFrame("op-row-opt");
    expect(frame.type).toBe("prompt_optimized");
    expect(frame.model).toBe("op-p/model-A");
    expect(lastSeen()).toBe("model-A");
  });

  test("坏 hint（目录里没有）被忽略，继续走全局默认而不是失败", async () => {
    setCurrentModelKey({ provider: "op-p", modelId: "model-A" });
    await dispatch("op-bad", {
      type: "optimize_prompt",
      threadId: "__LOCALID_draft2",
      jobId: "job-bad",
      text: "把这段说清楚",
      model: { provider: "op-p", modelId: "ghost-model" },
    });
    const frame = await waitForFrame("op-bad");
    expect(frame.type).toBe("prompt_optimized");
    expect(frame.model).toBe("op-p/model-A");
    expect(lastSeen()).toBe("model-A");
  });
});

describe("thread_snapshot：模型切换分隔线重建", () => {
  test("model_change 设定行按锚点插进消息流；初始选择（无消息前）不渲染", async () => {
    const id = "snap-model-change";
    await sessionInsert(id, tmp);
    const message = (seq: number, agent: Record<string, unknown>) =>
      JSON.stringify({ type: "message", seq, ui: null, agent });
    writeFileSync(
      sessionPath(id),
      [
        // 任何消息之前的初始选择：不产生分隔线
        JSON.stringify({
          type: "model_change",
          provider: "p",
          modelId: "m0",
          timestamp: "2026-01-01T00:00:00.000Z",
        }),
        message(0, { role: "user", content: "hi", timestamp: 1 }),
        message(1, {
          role: "assistant",
          content: [{ type: "text", text: "a" }],
          api: "x",
          provider: "p",
          model: "m0",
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
        }),
        JSON.stringify({
          type: "model_change",
          provider: "p",
          modelId: "m1",
          timestamp: "2026-01-01T00:00:01.000Z",
        }),
        // 同模型重选折叠（不产生第二条分隔线）
        JSON.stringify({
          type: "model_change",
          provider: "p",
          modelId: "m1",
          timestamp: "2026-01-01T00:00:02.000Z",
        }),
        message(2, { role: "user", content: "next", timestamp: 3 }),
      ].join("\n") + "\n",
      "utf8",
    );
    await dispatch("snap1", { type: "thread_snapshot", sessionId: id });
    const snapshot = last().snapshot as { messages: Record<string, unknown>[] };
    expect(snapshot.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "modelChange",
      "user",
    ]);
    expect(snapshot.messages[2]).toMatchObject({
      provider: "p",
      modelId: "m1",
      timestamp: Date.parse("2026-01-01T00:00:01.000Z"),
      __stableId: "pi-model-change:0", // 初始选择已被扫描过滤，可见事件从 0 计数
    });
  });
});

describe("thread_snapshot：afterSeq 增量", () => {
  const row = (seq: number, agent: Record<string, unknown>) =>
    JSON.stringify({ type: "message", seq, ui: null, agent });
  const seedRows = (id: string) => {
    writeFileSync(
      sessionPath(id),
      [
        row(0, { role: "user", content: "hi", timestamp: 1 }),
        row(1, {
          role: "assistant",
          content: [{ type: "text", text: "a" }],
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
        }),
        row(2, { role: "user", content: "next", timestamp: 3 }),
      ].join("\n") + "\n",
      "utf8",
    );
  };

  test("只回 seq > afterSeq 的行，并带 incremental/baseSeq", async () => {
    const id = "snap-delta-1";
    await sessionInsert(id, tmp);
    seedRows(id);
    await dispatch("delta-full", { type: "thread_snapshot", sessionId: id });
    const full = last().snapshot as { messages: Record<string, unknown>[] };
    expect(full.messages).toHaveLength(3);

    await dispatch("delta-1", {
      type: "thread_snapshot",
      sessionId: id,
      afterSeq: 1,
    });
    const delta = last().snapshot as {
      messages: Record<string, unknown>[];
      incremental?: boolean;
      afterSeq?: number;
      baseSeq?: number;
    };
    expect(delta.incremental).toBe(true);
    expect(delta.afterSeq).toBe(1);
    expect(delta.baseSeq).toBe(1);
    expect(delta.messages.map((m) => m.__seq)).toEqual([2]);
  });

  test("afterSeq 已在末尾：空 delta 仍带 metadata", async () => {
    const id = "snap-delta-end";
    await sessionInsert(id, tmp);
    seedRows(id);
    await dispatch("delta-end", {
      type: "thread_snapshot",
      sessionId: id,
      afterSeq: 2,
    });
    const snap = last().snapshot as {
      messages: unknown[];
      incremental?: boolean;
      metadata: { id: string };
    };
    expect(snap.incremental).toBe(true);
    expect(snap.messages).toHaveLength(0);
    expect(snap.metadata.id).toBe(id);
  });

  test("afterSeq 丢失（截断/重写）回退全量并置 reset", async () => {
    const id = "snap-delta-reset";
    await sessionInsert(id, tmp);
    seedRows(id);
    // 模拟截断：只剩 seq 0，客户端 base seq=2 已不存在
    writeFileSync(
      sessionPath(id),
      `${row(0, { role: "user", content: "only", timestamp: 1 })}\n`,
      "utf8",
    );
    await dispatch("delta-reset", {
      type: "thread_snapshot",
      sessionId: id,
      afterSeq: 2,
    });
    const snap = last().snapshot as {
      messages: unknown[];
      incremental?: boolean;
      reset?: boolean;
    };
    expect(snap.incremental).toBeUndefined();
    expect(snap.reset).toBe(true);
    expect(snap.messages).toHaveLength(1);
  });
});

describe("thread_checkpoint_meta：检查点轻量读数", () => {
  test("只回 cwd/maxSeq/末条可见 user，hidden 行推进 maxSeq 但不成为可见锚", async () => {
    const id = "snap-checkpoint-meta";
    await sessionInsert(id, tmp);
    const row = (seq: number, agent: Record<string, unknown>, hidden = false) =>
      JSON.stringify({
        type: "message",
        seq,
        ui: null,
        ...(hidden ? { hidden: true } : {}),
        agent,
      });
    writeFileSync(
      sessionPath(id),
      [
        row(0, { role: "user", content: "hi", timestamp: 1 }),
        row(1, {
          role: "assistant",
          content: [{ type: "text", text: "a" }],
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
        }),
        // 内部续跑 user 行：占 seq，但不算 UI 可见锚
        row(2, { role: "user", content: "[[internal]]", timestamp: 3 }, true),
        // 真·goal/auto-continue 注入行不带 hidden 标记，靠哨兵前缀隐藏：
        // 同样不能成为检查点锚点
        row(3, { role: "user", content: "[[auto-continue]] 继续", timestamp: 4 }),
      ].join("\n") + "\n",
      "utf8",
    );
    await dispatch("checkpoint-meta", {
      type: "thread_checkpoint_meta",
      sessionId: id,
    });
    const frame = last() as Record<string, unknown>;
    expect(frame.type).toBe("thread_checkpoint_meta");
    expect(frame.cwd).toBe(tmp);
    expect(frame.maxSeq).toBe(3);
    expect(frame.lastVisibleUserSeq).toBe(0);
    expect(frame.lastVisibleRole).toBe("assistant");
    // 轻量：应答不带消息正文
    expect(frame.messages).toBeUndefined();
  });
});

describe("thread_snapshot：队列与暂停位不受分页窗口影响", () => {
  test("beforeSeq 窗口快照也携带 queuedMessages / queuePaused", async () => {
    resetQueueForTests();
    const id = "snap-queue-window";
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({
          type: "header",
          schema: 1,
          id,
          cwd: tmp,
          created_at: "2026-01-01T00:00:00.000Z",
        }),
        JSON.stringify({
          type: "message",
          seq: 0,
          ui: null,
          agent: { role: "user", content: "hi", timestamp: 1 },
        }),
        JSON.stringify({
          type: "message",
          seq: 1,
          ui: null,
          agent: {
            role: "assistant",
            content: [{ type: "text", text: "a" }],
            api: "x",
            provider: "p",
            model: "m",
            stopReason: "stop",
            timestamp: 2,
            usage: {},
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    enqueueTurn("snap-q1", id, {
      type: "prompt",
      text: "queued-msg",
      threadId: id,
      sessionId: id,
    });
    expect(pauseQueue(id, "stopped")).toBe(true);

    // beforeSeq = 翻旧页的部分窗口：队列与暂停位是线程级状态，必须照常携带
    await dispatch("snap-q-win", {
      type: "thread_snapshot",
      sessionId: id,
      beforeSeq: 99,
    });
    const snapshot = last().snapshot as {
      metadata: {
        queuedMessages?: { content?: string }[];
        queuePaused?: boolean;
      };
    };
    expect(snapshot.metadata.queuedMessages?.map((m) => m.content)).toEqual([
      "queued-msg",
    ]);
    expect(snapshot.metadata.queuePaused).toBe(true);
    resetQueueForTests();
  });

  test("线程快照携带 steerDeliveries：切回恢复「等待并入」", async () => {
    resetQueueForTests();
    resetSteerDeliveriesForTests();
    const id = "snap-steer-delivery";
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      JSON.stringify({
        type: "header",
        schema: 1,
        id,
        cwd: tmp,
        created_at: "2026-01-01T00:00:00.000Z",
      }) + "\n",
      "utf8",
    );
    noteSteerAccepted(id, {
      requestId: "pi-steer-1",
      turnId: "turn-1",
      text: "先查日志",
    });

    await dispatch("snap-steer", {
      type: "thread_snapshot",
      sessionId: id,
    });
    const snapshot = last().snapshot as {
      metadata: {
        steerDeliveries?: {
          requestId?: string;
          turnId?: string;
          text?: string;
          phase?: string;
        }[];
      };
    };
    expect(snapshot.metadata.steerDeliveries).toEqual([
      {
        requestId: "pi-steer-1",
        turnId: "turn-1",
        text: "先查日志",
        phase: "accepted",
      },
    ]);
    resetSteerDeliveriesForTests();
    resetQueueForTests();
  });
});

describe("thread_snapshot：轮权威工时", () => {
  test("metadata.turnTimings 带窗口内的轮，窗口外与坏行不带", async () => {
    const id = "snap-turn-timing";
    await sessionInsert(id, tmp);
    const message = (seq: number, agent: Record<string, unknown>) =>
      JSON.stringify({ type: "message", seq, ui: null, agent });
    writeFileSync(
      sessionPath(id),
      [
        message(0, { role: "user", content: "a", timestamp: 1 }),
        message(1, {
          role: "assistant",
          content: [{ type: "text", text: "a" }],
          timestamp: 2,
          stopReason: "stop",
        }),
        message(2, { role: "user", content: "b", timestamp: 3 }),
        message(3, {
          role: "assistant",
          content: [{ type: "text", text: "b" }],
          timestamp: 4,
          stopReason: "stop",
        }),
        JSON.stringify({
          type: "turn_timing",
          anchorSeq: 0,
          startedAt: 10,
          firstResponseAt: 12,
          endedAt: 20,
        }),
        JSON.stringify({
          type: "turn_timing",
          anchorSeq: 2,
          startedAt: 30,
          endedAt: 40,
          interrupted: true,
        }),
        JSON.stringify({ type: "turn_timing", anchorSeq: "bad", startedAt: 1, endedAt: 2 }),
      ].join("\n") + "\n",
      "utf8",
    );

    await dispatch("snap-tt", { type: "thread_snapshot", sessionId: id });
    const snapshot = last().snapshot as {
      metadata: { turnTimings?: unknown[] };
    };
    expect(snapshot.metadata.turnTimings).toEqual([
      { anchorSeq: 0, startedAt: 10, firstResponseAt: 12, endedAt: 20 },
      { anchorSeq: 2, startedAt: 30, endedAt: 40, interrupted: true },
    ]);

    // 分页窗：只带窗口内锚点的轮（beforeSeq=2 → 窗口为 seq 0..1）
    await dispatch("snap-tt-page", {
      type: "thread_snapshot",
      sessionId: id,
      beforeSeq: 2,
    });
    const paged = last().snapshot as {
      metadata: { turnTimings?: unknown[] };
    };
    expect(paged.metadata.turnTimings).toEqual([
      { anchorSeq: 0, startedAt: 10, firstResponseAt: 12, endedAt: 20 },
    ]);
  });
});

describe("thread_snapshot：分页窗与压缩行", () => {
  test("尾窗不带窗口之前的旧压缩行；翻旧页时压缩行随页归属", async () => {
    const id = "snap-paged-compaction";
    await sessionInsert(id, tmp);
    const msg = (seq: number, role: string, text: string) =>
      JSON.stringify({
        type: "message",
        seq,
        ui: null,
        agent:
          role === "user"
            ? { role, content: text, timestamp: seq + 1 }
            : {
                role,
                content: [{ type: "text", text }],
                timestamp: seq + 1,
                stopReason: "stop",
              },
      });
    writeFileSync(
      sessionPath(id),
      [
        msg(0, "user", "a"),
        JSON.stringify({
          type: "compaction",
          seq: 1,
          summary: "old-compaction",
          tokensBefore: 1,
          throughSeq: 0,
          createdAt: new Date().toISOString(),
        }),
        msg(2, "assistant", "a"),
        msg(3, "user", "b"),
        msg(4, "assistant", "b"),
      ].join("\n") + "\n",
      "utf8",
    );

    await dispatch("snap-page-tail", {
      type: "thread_snapshot",
      sessionId: id,
      tail: 2,
    });
    const tail = last().snapshot as {
      messages: { __seq?: number; summary?: string; role?: string }[];
      firstSeq?: number;
      lastSeq?: number;
      hasMore?: boolean;
    };
    // 尾窗：只有 seq 3/4 的消息，seq 1 的旧压缩行不能被提前塞到窗首
    expect(tail.messages.map((m) => m.__seq ?? m.summary)).toEqual([3, 4]);
    expect(tail.firstSeq).toBe(3);
    expect(tail.hasMore).toBe(true);

    // 旧页 beforeSeq=3：窗内消息 0/2 + 夹在中间的压缩行 1 随旧页返回
    await dispatch("snap-page-old", {
      type: "thread_snapshot",
      sessionId: id,
      beforeSeq: 3,
      tail: 2,
    });
    const older = last().snapshot as {
      messages: { __seq?: number; role?: string; summary?: string }[];
      hasMore?: boolean;
    };
    expect(older.messages.map((m) => m.__seq)).toEqual([0, 1, 2]);
    expect(older.messages[1]?.role).toBe("compactionSummary");
    expect(older.messages[1]?.summary).toBe("old-compaction");
    expect(older.hasMore).toBe(false);
  });
});

describe("thread_snapshot：compactionActive 权威值", () => {
  /** 最小驻留 run：handler 只读 sessionId/compactionActive */
  const residentRun = (sid: string, tmpDir: string): Running =>
    ({
      sessionId: sid,
      mode: "agent",
      cwd: tmpDir,
      agent: { state: { messages: [] } },
    }) as unknown as Running;

  test("驻留 run 未压缩 = false（无条件携带）；压缩中 = true；收尾回 false", async () => {
    const sid = "snap-compaction-flag";
    await sessionInsert(sid, tmp);
    running.set(sid, residentRun(sid, tmp));
    trackSessionRun(sid, sid);
    try {
      // 未压缩：必须显式 false——running 态下省略会让前端回落到粘住的
      // state.compaction.active，恰好漏掉要修的主场景
      await dispatch("snap-ca-1", { type: "thread_snapshot", sessionId: sid });
      expect(
        (last().snapshot as { metadata: { compactionActive?: boolean } }).metadata
          .compactionActive,
      ).toBe(false);

      // 压缩中（runCompaction 置位后）：true
      running.get(sid)!.compactionActive = true;
      await dispatch("snap-ca-2", { type: "thread_snapshot", sessionId: sid });
      expect(
        (last().snapshot as { metadata: { compactionActive?: boolean } }).metadata
          .compactionActive,
      ).toBe(true);

      // 收尾（endCompaction 置 false）：回到 false
      running.get(sid)!.compactionActive = false;
      await dispatch("snap-ca-3", { type: "thread_snapshot", sessionId: sid });
      expect(
        (last().snapshot as { metadata: { compactionActive?: boolean } }).metadata
          .compactionActive,
      ).toBe(false);
    } finally {
      dropRun(sid);
    }
  });
});

describe("thread_snapshot：已删/不存在会话拒绝空快照", () => {
  test("无索引行 → not found（防启动回切把已删会话收编成幽灵「新对话」）", async () => {
    await expect(
      dispatch("snap-gone", {
        type: "thread_snapshot",
        sessionId: "00000000-0000-4000-8000-000000000000",
      }),
    ).rejects.toThrow("session not found");
  });

  test("有索引行、无消息（刚建会话）仍返回空快照", async () => {
    const id = "snap-fresh-row";
    await sessionInsert(id, tmp);
    await dispatch("snap-fresh", { type: "thread_snapshot", sessionId: id });
    const snapshot = last().snapshot as { messages: unknown[] };
    expect(snapshot.messages).toEqual([]);
  });
});

describe("fork_session：继承源会话的模型/思考档位", () => {
  test("转录设定行不随分叉时，按源会话有效值回填偏好列并在首轮生效", async () => {
    const pid = "fork-inherit-p";
    const baseUrl = "https://fork-inherit.example.com/v1";
    await customProviderUpsert({
      id: pid,
      name: pid,
      baseUrl,
      models: "[]",
      api: "openai-chat",
    });
    await modelsReplace(pid, [{ modelId: "fm-1", enabled: true }]);
    await registerCustomProvider({ id: pid, name: pid, baseUrl, api: "openai-chat" });

    const srcId = "fork-inherit-src";
    const now = new Date().toISOString();
    await sessionInsert(srcId, tmp);
    writeFileSync(
      sessionPath(srcId),
      [
        JSON.stringify({ type: "header", schema: 1, id: srcId, cwd: tmp, created_at: now }),
        JSON.stringify({
          type: "message",
          seq: 0,
          ui: {},
          agent: { role: "user", content: "hi" },
        }),
        JSON.stringify({ type: "model_change", provider: pid, modelId: "fm-1", timestamp: now }),
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
      ].join("\n") + "\n",
      "utf8",
    );
    await sessionTouch(srcId, "", "hi", 1);

    await dispatch("fk-inherit", { type: "fork_session", sessionId: srcId });
    const forked = last();
    expect(forked.type).toBe("forked");
    const forkId = forked.sessionId as string;

    // 转录复制只带消息行（设定行不占 seq 不随分叉）：模型/档位靠偏好列继承，
    // 否则分叉首轮会静默回落默认模型/默认档位
    const row = await sessionGet(forkId);
    expect(row?.modelProvider).toBe(pid);
    expect(row?.modelId).toBe("fm-1");
    expect(row?.thinkingLevel).toBe("high");

    // 首轮实际生效：模型按偏好列命中目录；档位不认全局默认（已改 low）
    setCurrentThinkingLevel("low");
    const run = await resolveSession("thread-fork-inherit", forkId);
    try {
      expect(run.agent.state.model?.provider).toBe(pid);
      expect(run.agent.state.model?.id).toBe("fm-1");
      expect(run.agent.state.thinkingLevel).toBe("high");
    } finally {
      dropRun(run.threadId);
    }
  });
});

describe("thread_snapshot / get_history：目标验收分隔线", () => {
  const seed = async (id: string) => {
    await sessionInsert(id, tmp);
    const msg = (seq: number, agent: Record<string, unknown>) =>
      JSON.stringify({ type: "message", seq, ui: null, agent });
    writeFileSync(
      sessionPath(id),
      [
        msg(0, { role: "user", content: "开始", timestamp: 1 }),
        msg(1, {
          role: "assistant",
          content: [{ type: "text", text: "完成" }],
          timestamp: 2,
        }),
        JSON.stringify({
          type: "goal_verification",
          seq: 2,
          goalId: "g1",
          iteration: 1,
          anchorSeq: 1,
          status: "notSatisfied",
          passed: false,
          reason: "缺少测试",
          nextAction: "补跑 bun test",
          verifierModel: "p/m",
          tokensUsed: 99,
          at: 1_700_000_000_000,
        }),
        msg(3, { role: "assistant", content: [{ type: "text", text: "继续" }], timestamp: 4 }),
      ].join("\n") + "\n",
      "utf8",
    );
  };

  test("全量快照按 seq 归并 goalVerification 消息并透传载荷", async () => {
    const id = "snap-goal-verification";
    await seed(id);
    await dispatch("snap-gv-full", { type: "thread_snapshot", sessionId: id });
    const snapshot = last().snapshot as { messages: Record<string, unknown>[] };
    expect(snapshot.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "goalVerification",
      "assistant",
    ]);
    expect(snapshot.messages[2]).toMatchObject({
      role: "goalVerification",
      goalId: "g1",
      iteration: 1,
      status: "notSatisfied",
      passed: false,
      reason: "缺少测试",
      nextAction: "补跑 bun test",
      verifierModel: "p/m",
      tokensUsed: 99,
      timestamp: 1_700_000_000_000,
      __seq: 2,
    });
  });

  test("delta：验收行可作 afterSeq 基座，也可作为唯一新增行返回", async () => {
    const id = "snap-goal-verification-delta";
    await seed(id);
    await dispatch("snap-gv-d1", {
      type: "thread_snapshot",
      sessionId: id,
      afterSeq: 1,
    });
    const d1 = last().snapshot as {
      messages: Record<string, unknown>[];
      incremental?: boolean;
      baseSeq?: number;
    };
    expect(d1.incremental).toBe(true);
    expect(d1.baseSeq).toBe(1);
    expect(d1.messages.map((m) => m.__seq)).toEqual([2, 3]);
    expect(d1.messages[0]!.role).toBe("goalVerification");

    await dispatch("snap-gv-d2", {
      type: "thread_snapshot",
      sessionId: id,
      afterSeq: 2,
    });
    const d2 = last().snapshot as {
      messages: Record<string, unknown>[];
      incremental?: boolean;
      reset?: boolean;
    };
    expect(d2.incremental).toBe(true);
    expect(d2.reset).toBeUndefined();
    expect(d2.messages.map((m) => m.__seq)).toEqual([3]);
  });

  test("分页窗：验收行随所属页走（tail 不含窗外旧行，beforeSeq 旧页带上）", async () => {
    const id = "snap-goal-verification-paged";
    await seed(id);
    await dispatch("snap-gv-tail", {
      type: "thread_snapshot",
      sessionId: id,
      tail: 1,
    });
    const tail = last().snapshot as { messages: Record<string, unknown>[] };
    expect(tail.messages.map((m) => m.__seq)).toEqual([3]);

    await dispatch("snap-gv-old", {
      type: "thread_snapshot",
      sessionId: id,
      beforeSeq: 3,
      tail: 2,
    });
    const older = last().snapshot as { messages: Record<string, unknown>[] };
    expect(older.messages.map((m) => m.__seq)).toEqual([0, 1, 2]);
    expect(older.messages[2]!.role).toBe("goalVerification");
  });

  test("get_history 注入 data-goal-verification part；分页窗边界一致", async () => {
    const id = "hist-goal-verification";
    await seed(id);
    await dispatch("hist-gv-full", { type: "get_history", sessionId: id });
    const full = last() as { messages: { id: string; parts: Record<string, unknown>[] }[] };
    expect(full.messages.map((m) => m.id)).toEqual(["msg-0", "msg-1", "msg-2", "msg-3"]);
    expect(full.messages[2]!.parts).toEqual([
      {
        type: "data-goal-verification",
        id: "gv-2",
        data: {
          goalId: "g1",
          iteration: 1,
          status: "notSatisfied",
          passed: false,
          reason: "缺少测试",
          nextAction: "补跑 bun test",
          verifierModel: "p/m",
          tokensUsed: 99,
        },
      },
    ]);

    await dispatch("hist-gv-tail", {
      type: "get_history",
      sessionId: id,
      tail: 1,
    });
    const tail = last() as { messages: { id: string }[] };
    expect(tail.messages.map((m) => m.id)).toEqual(["msg-3"]);

    await dispatch("hist-gv-old", {
      type: "get_history",
      sessionId: id,
      beforeSeq: 3,
      tail: 2,
    });
    const older = last() as { messages: { id: string }[] };
    expect(older.messages.map((m) => m.id)).toEqual(["msg-0", "msg-1", "msg-2"]);
  });

  test("验收行也是 seq 高水位：checkpoint_meta 与 resolveSession 起号不复用它", async () => {
    const id = "goal-verification-seq-floor";
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: new Date().toISOString() }),
        JSON.stringify({
          type: "message",
          seq: 0,
          ui: null,
          agent: { role: "user", content: "开始", timestamp: 1 },
        }),
        // 工具结果尚未落盘/崩溃窗口：验收行是文件里最高 seq 的行
        JSON.stringify({
          type: "goal_verification",
          seq: 1,
          goalId: "g1",
          iteration: 1,
          anchorSeq: 0,
          status: "passed",
          passed: true,
          reason: "ok",
          at: 2,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await sessionTouch(id, "", "开始", 1);
    await dispatch("gv-seq-meta", {
      type: "thread_checkpoint_meta",
      sessionId: id,
    });
    expect((last() as { maxSeq?: number }).maxSeq).toBe(1);

    const run = await resolveSession("thread-gv-seq-floor", id);
    try {
      // 下一个待分配 seq 必须越过验收行（1），否则新消息与验收行撞号
      expect(run.jsonlSeq).toBe(2);
    } finally {
      dropRun(run.threadId);
    }
  });
});

describe("fork_session：目标状态与验收时间线继承", () => {
  const goalState = (goal: Record<string, unknown> | null) =>
    JSON.stringify({ type: "goal_state", goal, timestamp: new Date().toISOString() });
  const baseGoal = (over: Record<string, unknown> = {}) => ({
    id: "g-fork",
    objective: "把 README 补全",
    status: "active",
    acceptanceMode: "auto",
    evidencePolicy: "refs",
    negotiationTurns: 0,
    startedAt: 1_000_000,
    updatedAt: 1_005_000,
    turnCount: 2,
    tokensUsed: 50,
    stallTurns: 0,
    maxAutoTurns: 300,
    maxDurationSeconds: 7200,
    timeUsedSeconds: 0,
    activeRunStartedAtMs: 1_000_000,
    startedSeq: 0,
    progress: [],
    verifications: [],
    ...over,
  });
  const verification = (seq: number, anchorSeq: number, iteration = 1) =>
    JSON.stringify({
      type: "goal_verification",
      seq,
      goalId: "g-fork",
      iteration,
      anchorSeq,
      status: "notSatisfied",
      passed: false,
      reason: "缺少示例",
      nextAction: "补示例",
      at: 1_005_000,
    });

  test("active 目标分叉：子会话降级 paused 并按最后活动时刻结算，验收时间线保留", async () => {
    const id = "fork-goal-active";
    const now = new Date().toISOString();
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: now }),
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: { role: "user", content: "开始" } }),
        JSON.stringify({
          type: "message",
          seq: 1,
          ui: {},
          agent: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call-1",
                name: "bash",
                arguments: { command: "pnpm test" },
              },
            ],
            timestamp: 1_000_000,
          },
        }),
        JSON.stringify({
          type: "message",
          seq: 2,
          ui: {},
          agent: {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "bash",
            content: [{ type: "text", text: "ok" }],
            isError: false,
            details: { exitCode: 0 },
            timestamp: 1_001_000,
          },
        }),
        verification(3, 1),
        JSON.stringify({ type: "message", seq: 4, ui: {}, agent: { role: "assistant", content: "继续" } }),
        goalState(
          baseGoal({
            verifications: [
              {
                id: "v1",
                iteration: 1,
                at: 1_005_000,
                status: "notSatisfied",
                passed: false,
                reason: "缺少示例",
                nextAction: "补示例",
                anchorSeq: 1,
              },
            ],
          }),
        ),
      ].join("\n") + "\n",
      "utf8",
    );
    await sessionTouch(id, "目标分叉源", "开始", 4);
    await dispatch("fkg-active", { type: "fork_session", sessionId: id });
    const forkId = last().sessionId as string;

    const childGoal = readGoalState(forkId)!;
    expect(childGoal.status).toBe("paused");
    expect(childGoal.pauseReason).toBe("session forked while the goal was running");
    expect(childGoal.activeRunStartedAtMs).toBeUndefined();
    // 活跃窗口按 updatedAt 结算为 5 秒，不是 fork 时刻的 Date.now()
    expect(childGoal.timeUsedSeconds).toBe(5);
    expect(childGoal.updatedAt).toBe(1_005_000);
    expect(childGoal.verifications).toHaveLength(1);
    expect(childGoal.startedSeq).toBe(0);

    const childScan = scanTranscript(forkId);
    expect(childScan.goalVerifications.map((v) => v.seq)).toEqual([3]);

    // 证据台账按 startedSeq 回放：分叉复制保留原 seq，子会话仍能验证已跑过的命令
    const evidenceThread = "thread-fork-goal-evidence";
    restoreGoalEvidence(evidenceThread, forkId, childGoal);
    expect(getGoalEvidence(evidenceThread)).toHaveLength(1);
    expect(
      verifyEvidenceRefs(evidenceThread, tmp, [
        { kind: "command", command: "pnpm test" },
      ]).ok,
    ).toBe(true);
    dropGoalEvidence(evidenceThread);

    // 子会话拿到的是 paused 快照，不会自己跑起来
    await dispatch("fkg-active-state", {
      type: "get_goal_state",
      threadId: "thread-fork-goal-child",
      sessionId: forkId,
    });
    const snapshot = last() as { goal: { status?: string; pauseReason?: string } | null };
    expect(snapshot.goal?.status).toBe("paused");
    expect(snapshot.goal?.pauseReason).toBe("session forked while the goal was running");
  });

  test("complete 目标分叉：完成态、摘要与验收记录原样保留", async () => {
    const id = "fork-goal-complete";
    const now = new Date().toISOString();
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: now }),
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: { role: "user", content: "开始" } }),
        JSON.stringify({ type: "message", seq: 1, ui: {}, agent: { role: "assistant", content: "完成" } }),
        goalState(
          baseGoal({
            status: "complete",
            activeRunStartedAtMs: undefined,
            completionSummary: "全部完成",
            verifications: [
              {
                id: "v1",
                iteration: 1,
                at: 1_005_000,
                status: "passed",
                passed: true,
                reason: "满足全部标准",
              },
            ],
          }),
        ),
      ].join("\n") + "\n",
      "utf8",
    );
    await sessionTouch(id, "完成目标源", "开始", 2);
    await dispatch("fkg-complete", { type: "fork_session", sessionId: id });
    const forkId = last().sessionId as string;
    const childGoal = readGoalState(forkId)!;
    expect(childGoal.status).toBe("complete");
    expect(childGoal.completionSummary).toBe("全部完成");
    expect(childGoal.verifications).toHaveLength(1);
    expect(childGoal.verifications[0]).toMatchObject({
      status: "passed",
      reason: "满足全部标准",
    });
    expect(childGoal.pauseReason).toBeUndefined();
  });

  test("位置分叉：只带走锚点内的验收行与生效目标快照", async () => {
    const id = "fork-goal-position";
    const now = new Date().toISOString();
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: now }),
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: { role: "user", content: "第一问" } }),
        JSON.stringify({ type: "message", seq: 1, ui: {}, agent: { role: "assistant", content: "答一" } }),
        goalState(
          baseGoal({
            verifications: [
              {
                id: "v1",
                iteration: 1,
                at: 1_005_000,
                status: "notSatisfied",
                passed: false,
                reason: "缺少示例",
                nextAction: "补示例",
                anchorSeq: 1,
              },
            ],
          }),
        ),
        verification(2, 1),
        JSON.stringify({ type: "message", seq: 3, ui: {}, agent: { role: "user", content: "第二问" } }),
        JSON.stringify({ type: "message", seq: 4, ui: {}, agent: { role: "assistant", content: "答二" } }),
        verification(5, 4, 2),
        goalState(baseGoal({ status: "complete", completionSummary: "后来才完成" })),
        JSON.stringify({ type: "message", seq: 6, ui: {}, agent: { role: "user", content: "第三问" } }),
      ].join("\n") + "\n",
      "utf8",
    );
    await sessionTouch(id, "位置分叉目标源", "第一问", 5);
    await dispatch("fkg-pos", { type: "fork_session", sessionId: id, upToSeq: 1 });
    const forkId = last().sessionId as string;

    const childScan = scanTranscript(forkId);
    expect(childScan.messages.map((m) => m.seq)).toEqual([0, 1]);
    // 锚点 assistant seq=1 之后的验收行 seq=2 属于锚点回合；第二回合的 seq=5 不带
    expect(childScan.goalVerifications.map((v) => v.seq)).toEqual([2]);
    const childGoal = readGoalState(forkId)!;
    expect(childGoal.status).toBe("paused");
    expect(childGoal.pauseReason).toBe("session forked while the goal was running");
    expect(childGoal.completionSummary).toBeUndefined();
    expect(childGoal.verifications).toHaveLength(1);
    // 行序保持原相对位置（goal_state 插在锚点回合内、验收行之前/附近）
    const rows = readFileSync(sessionPath(forkId), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; seq?: number });
    expect(rows.map((r) => r.type)).toEqual([
      "header",
      "message",
      "message",
      "goal_state",
      "goal_verification",
    ]);
  });

  test("位置分叉：同回合续跑尾里的验收行随被复制的消息一起带走", async () => {
    const id = "fork-goal-position-tail";
    const now = new Date().toISOString();
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: now }),
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: { role: "user", content: "目标" } }),
        JSON.stringify({ type: "message", seq: 1, ui: {}, agent: { role: "assistant", content: "第一步" } }),
        JSON.stringify({ type: "message", seq: 2, ui: {}, agent: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [] } }),
        JSON.stringify({ type: "message", seq: 3, ui: null, agent: { role: "user", content: "[[goal-continue]] 继续" } }),
        JSON.stringify({ type: "message", seq: 4, ui: {}, agent: { role: "assistant", content: "第二步" } }),
        verification(5, 4),
        goalState(
          baseGoal({
            verifications: [
              {
                id: "v1",
                iteration: 1,
                at: 1_005_000,
                status: "notSatisfied",
                passed: false,
                reason: "缺少示例",
                nextAction: "补示例",
                anchorSeq: 4,
              },
            ],
          }),
        ),
        JSON.stringify({ type: "message", seq: 6, ui: {}, agent: { role: "user", content: "新问题" } }),
        JSON.stringify({ type: "message", seq: 7, ui: {}, agent: { role: "assistant", content: "后续" } }),
        verification(8, 7, 2),
      ].join("\n") + "\n",
      "utf8",
    );
    await sessionTouch(id, "续跑尾分叉源", "目标", 5);
    await dispatch("fkg-pos-tail", { type: "fork_session", sessionId: id, upToSeq: 1 });
    const forkId = last().sessionId as string;
    const childScan = scanTranscript(forkId);
    expect(childScan.messages.map((m) => m.seq)).toEqual([0, 1, 2, 3, 4]);
    // seq4 的验收行（anchor=4）随同回合续跑尾复制；下一用户轮后的 seq8 不带
    expect(childScan.goalVerifications.map((v) => v.seq)).toEqual([5]);
    expect(readGoalState(forkId)?.verifications).toHaveLength(1);
  });

  test("active+proposed 等确认目标分叉：保持 active 等确认并停表，不伪称运行中分叉", async () => {
    const id = "fork-goal-proposed";
    const now = new Date().toISOString();
    await sessionInsert(id, tmp);
    writeFileSync(
      sessionPath(id),
      [
        JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: now }),
        JSON.stringify({ type: "message", seq: 0, ui: {}, agent: { role: "user", content: "开始" } }),
        JSON.stringify({ type: "message", seq: 1, ui: {}, agent: { role: "assistant", content: "先确认标准" } }),
        goalState(
          baseGoal({
            activeRunStartedAtMs: 1_000_000,
            acceptance: {
              status: "proposed",
              items: [{ id: "c1", text: "测试通过" }],
            },
          }),
        ),
      ].join("\n") + "\n",
      "utf8",
    );
    await sessionTouch(id, "等确认目标源", "开始", 2);
    await dispatch("fkg-proposed", { type: "fork_session", sessionId: id });
    const forkId = last().sessionId as string;
    const childGoal = readGoalState(forkId)!;
    expect(childGoal.status).toBe("active");
    expect(childGoal.acceptance?.status).toBe("proposed");
    expect(childGoal.pauseReason).toBeUndefined();
    // 等确认阶段没有循环在跑：时钟停表，活跃窗口按最后活动时刻结算
    expect(childGoal.activeRunStartedAtMs).toBeUndefined();
    expect(childGoal.timeUsedSeconds).toBe(5);

    // 子会话打开走 restoreGoal：active+proposed 保持原样，确认卡片仍可见
    await dispatch("fkg-proposed-state", {
      type: "get_goal_state",
      threadId: "thread-fork-goal-proposed",
      sessionId: forkId,
    });
    const snapshot = last() as {
      goal: { status?: string; acceptance?: { status?: string } } | null;
    };
    expect(snapshot.goal?.status).toBe("active");
    expect(snapshot.goal?.acceptance?.status).toBe("proposed");
  });
});
