/**
 * 划词辅助会话：create_side_session 的复制/隐藏/边界提醒与列表可见性，
 * 以及 promote_side_session（「置顶到侧边栏」）把同一条会话提升为普通会话。
 *
 * 关键不变量：
 * - 父转录复制进 child 后逐行 hidden（模型可见、UI 投影为空）
 * - header/索引行 kind=side_chat、parentSession 指向父会话
 * - 边界提醒恰好一条且位于所有继承行之后
 * - goal/todo 运行态不随复制进入 child
 * - list_sessions 默认隐藏、includeSide 时连空副屏一起返回
 * - 副屏不能再次分叉
 * - 提升只摘身份不改历史：索引行 + header 同时摘 kind，快照/物化不会自愈回去；
 *   继承的 hidden 父历史继续被标题/清单迁移/搜索索引/ UI 投影排除
 */
import { beforeEach, describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage, sessionPath } from "../../src/storage/storage";
import {
  sessionGet,
  sessionInsert,
  sessionList,
  sessionTouch,
} from "../../src/storage/hostdb";
import {
  historyToUiMessages,
  readTranscript,
  readTranscriptHeaderMeta,
  scanTranscript,
} from "../../src/sessions/transcript";
import { SIDE_CHAT_BOUNDARY_TEXT } from "../../src/sessions/transcript-copy";
import { hydrateTodoState } from "../../src/todo/todo-store";
import { buildSessionIndexRows } from "../../src/search/search-index";
import {
  forceNoModelThreadForTests,
  releaseNoModelThreadForTests,
} from "../../src/sessions/resolve";
import { resolveSession } from "../../src/sessions/sessions";
import { dispatch } from "../../src/protocol/protocol";
import { captureNdjsonStdout } from "../helpers/ndjson";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-side-chat-"));
const parentId = "parent-side-chat-1";

const lines: string[] = [];
const capture = captureNdjsonStdout(lines);
let origWrite: typeof process.stdout.write;

beforeAll(() => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
  origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
    capture;
});

beforeEach(() => capture.reset());

afterAll(() => {
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
    origWrite as unknown as (c: unknown) => boolean;
});

const last = (): Record<string, unknown> =>
  JSON.parse(lines[lines.length - 1]);

beforeAll(async () => {
  await sessionInsert(parentId, tmp);
  await sessionTouch(parentId, "Parent task", "parent question", 3);
  const rows = [
    { type: "header", schema: 1, id: parentId, cwd: tmp },
    {
      type: "message",
      seq: 0,
      ui: null,
      agent: {
        role: "user",
        content: [{ type: "text", text: "parent question" }],
      },
    },
    {
      type: "message",
      seq: 1,
      ui: null,
      agent: {
        role: "assistant",
        content: [{ type: "text", text: "parent answer" }],
      },
    },
    {
      type: "compaction",
      seq: 2,
      summary: "parent summary",
      tokensBefore: 100,
      throughSeq: 1,
      createdAt: new Date().toISOString(),
    },
    // goal 状态行不占 seq：复制循环不应把它带进副屏
    { type: "goal_state", goal: { objective: "parent goal" } },
    {
      type: "message",
      seq: 3,
      ui: null,
      agent: {
        role: "toolResult",
        toolCallId: "todo-1",
        toolName: "TodoWrite",
        content: [],
        details: {
          tasks: [
            { id: 1, subject: "parent todo", status: "pending", priority: "medium" },
          ],
          nextId: 2,
        },
      },
    },
    // 任务清单快照行（不占 seq）：计划是父会话的权威状态，不随复制进副屏
    {
      type: "todos",
      tasks: [
        { id: 1, subject: "parent todo", status: "pending", priority: "medium" },
      ],
      nextId: 2,
      updatedAt: 1,
    },
  ];
  writeFileSync(
    sessionPath(parentId),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
});

describe("create_side_session", () => {
  test("复制父转录为 hidden 上下文并建隐藏索引行", async () => {
    await dispatch("req-side-1", {
      type: "create_side_session",
      sessionId: parentId,
    });
    const reply = last();
    expect(reply.type).toBe("side_session_created");
    const childId = String(reply.sessionId);
    expect(childId).not.toBe(parentId);

    const row = (await sessionList()).find((r) => r.id === childId);
    expect(row).toBeDefined();
    expect(row!.kind).toBe("side_chat");
    expect(row!.parentSession).toBe(parentId);
    // 标题不再预填「辅助会话」：首条副屏消息落盘后写兜底串，轮末再走智能标题；
    // 列表/标签在标题为空时回落成「辅助会话」。
    expect(row!.title).toBe("");
    expect(row!.message_count).toBe(0);

    const prefs = await sessionGet(childId);
    expect(prefs?.kind).toBe("side_chat");
    expect(prefs?.parentSession).toBe(parentId);
    expect(prefs?.mode).toBe("agent");

    const file = readFileSync(sessionPath(childId), "utf8")
      .split("\n")
      .filter(Boolean);
    const header = JSON.parse(file[0]!) as Record<string, unknown>;
    expect(header.kind).toBe("side_chat");
    expect(header.parentSession).toBe(parentId);

    const body = file.slice(1).map((line) => JSON.parse(line) as Record<string, any>);
    expect(body.some((r) => r.type === "goal_state")).toBe(false);
    // 计划同理：父会话的清单不复活到副屏
    expect(body.some((r) => r.type === "todos")).toBe(false);
    const messages = body.filter((r) => r.type === "message");
    // 父会话 3 条消息 + 1 条边界提醒
    expect(messages).toHaveLength(4);
    for (const message of messages) {
      expect(message.hidden).toBe(true);
      expect(message.ui).toBeNull();
    }
    const compaction = body.find((r) => r.type === "compaction");
    expect(compaction?.hidden).toBe(true);

    const boundaries = messages.filter(
      (m) => m.agent?.content?.[0]?.text === SIDE_CHAT_BOUNDARY_TEXT,
    );
    expect(boundaries).toHaveLength(1);
    const copiedSeqs = messages
      .filter((m) => m !== boundaries[0])
      .map((m) => Number(m.seq));
    expect(Number(boundaries[0]!.seq)).toBeGreaterThan(Math.max(...copiedSeqs));

    // UI 投影必须为空：继承历史只喂养模型
    expect(historyToUiMessages(readTranscript(childId), [])).toHaveLength(0);
  });

  test("list_sessions 默认隐藏副屏，includeSide 时含空副屏", async () => {
    const child = (await sessionList()).find((r) => r.kind === "side_chat");
    expect(child).toBeDefined();
    const childId = child!.id;

    await dispatch("req-list-main", { type: "list_sessions" });
    const mainSessions = last().sessions as Array<Record<string, unknown>>;
    expect(mainSessions.some((s) => s.sessionId === childId)).toBe(false);

    await dispatch("req-list-side", { type: "list_sessions", includeSide: true });
    const withSide = last().sessions as Array<Record<string, unknown>>;
    const sideRow = withSide.find((s) => s.sessionId === childId);
    expect(sideRow).toBeDefined();
    expect(sideRow!.kind).toBe("side_chat");
    expect(sideRow!.parentSessionId).toBe(parentId);
  });

  test("thread_snapshot / get_history 不把继承历史投给 UI", async () => {
    const child = (await sessionList()).find((r) => r.kind === "side_chat");
    await dispatch("req-snap", {
      type: "thread_snapshot",
      sessionId: child!.id,
    });
    const snapshot = last().snapshot as { messages: unknown[] };
    expect(snapshot.messages).toEqual([]);

    await dispatch("req-hist", { type: "get_history", sessionId: child!.id });
    expect(last().messages).toEqual([]);
  });

  test("kind 缺失的历史行按 header 自愈（旧宿主期间创建的子会话）", async () => {
    // 模拟：子会话行由不带 kind 的宿主写入（旧 Electron main），转录 header 有 kind
    const staleId = "stale-side-chat-1";
    await sessionInsert(staleId, tmp); // 不带 kind → 索引行 kind 为空串
    await sessionTouch(staleId, "", "", 0);
    writeFileSync(
      sessionPath(staleId),
      [
        JSON.stringify({
          type: "header",
          schema: 1,
          id: staleId,
          cwd: tmp,
          parentSession: parentId,
          kind: "side_chat",
        }),
        JSON.stringify({
          type: "message",
          seq: 0,
          hidden: true,
          ui: null,
          agent: { role: "user", content: [{ type: "text", text: "inherited" }] },
        }),
      ].join("\n") + "\n",
    );

    await dispatch("req-heal-snap", { type: "thread_snapshot", sessionId: staleId });
    const row = (await sessionList()).find((r) => r.id === staleId);
    expect(row!.kind).toBe("side_chat");
    expect(row!.parentSession).toBe(parentId);
    // 修复后的行不再泄漏进主列表
    await dispatch("req-heal-list", { type: "list_sessions" });
    const mainSessions = last().sessions as Array<Record<string, unknown>>;
    expect(mainSessions.some((s) => s.sessionId === staleId)).toBe(false);
  });

  test("副屏不能再次分叉", async () => {
    const child = (await sessionList()).find((r) => r.kind === "side_chat");
    await expect(
      dispatch("req-fork-side", {
        type: "fork_session",
        sessionId: child!.id,
      }),
    ).rejects.toThrow(/cannot be forked/);
  });

  test("副屏不能嵌套创建副屏", async () => {
    const child = (await sessionList()).find((r) => r.kind === "side_chat");
    await expect(
      dispatch("req-side-nested", {
        type: "create_side_session",
        sessionId: child!.id,
      }),
    ).rejects.toThrow(/cannot nest/);
  });
});

describe("promote_side_session（置顶到侧边栏）", () => {
  /** 建一条「用过」的辅助会话：继承父历史 + 边界 + 一条副屏自己的可见消息 */
  async function makeUsedSideChat(parent: string, tag: string): Promise<string> {
    await dispatch(`req-create-${tag}`, {
      type: "create_side_session",
      sessionId: parent,
    });
    const childId = String(last().sessionId);
    const file = sessionPath(childId);
    const maxSeq = Math.max(...readTranscript(childId).map((row) => row.seq));
    writeFileSync(
      file,
      readFileSync(file, "utf8") +
        JSON.stringify({
          type: "message",
          seq: maxSeq + 1,
          ui: null,
          agent: { role: "user", content: [{ type: "text", text: "side question" }] },
        }) +
        "\n",
    );
    await sessionTouch(childId, "side question", "side question", 1);
    return childId;
  }

  test("提升后进主列表，索引行与 header 摘掉辅助会话身份，正文不变", async () => {
    const childId = await makeUsedSideChat(parentId, "promote-1");
    const before = readFileSync(sessionPath(childId), "utf8");

    await dispatch("req-promote", { type: "promote_side_session", sessionId: childId });
    const reply = last();
    expect(reply.type).toBe("side_session_promoted");
    // 同一条会话：sessionId 不变
    expect(reply.sessionId).toBe(childId);

    const row = (await sessionList()).find((r) => r.id === childId)!;
    expect(row.kind).toBe("");
    expect(row.parentSession).toBe("");
    // 标题/消息数/归档态原样
    expect(row.title).toBe("side question");
    expect(row.message_count).toBe(1);
    expect((await sessionGet(childId))?.parentSession).toBe("");

    // header 摘 kind（否则下次快照/物化会按它自愈回 side_chat）；parentSession
    // 留作血缘溯源，与 fork 同形
    expect(readTranscriptHeaderMeta(childId).kind).toBeUndefined();
    expect(readTranscriptHeaderMeta(childId).parentSession).toBe(parentId);
    // 正文逐行不变：继承的 hidden 行还在，模型上下文不变
    const body = (text: string) => text.split("\n").slice(1).join("\n");
    expect(body(readFileSync(sessionPath(childId), "utf8"))).toBe(body(before));

    // 广播「新建」：其它端整表 reload 后才认得这条会话
    const changed = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((frame) => frame.type === "sessions_changed");
    expect(changed).toMatchObject({ op: "created", sessionId: childId });

    // 主列表（不带 includeSide）能看到，且不再是辅助会话
    await dispatch("req-promoted-list", { type: "list_sessions" });
    const mine = (last().sessions as Array<Record<string, unknown>>).find(
      (s) => s.sessionId === childId,
    )!;
    expect(mine).toBeDefined();
    expect(mine.kind).toBeUndefined();
    expect(mine.parentSessionId).toBeUndefined();

    // 快照不会把它自愈回 side_chat
    await dispatch("req-promoted-snap", { type: "thread_snapshot", sessionId: childId });
    expect((await sessionGet(childId))?.kind).toBe("");
    // UI 投影照旧只有副屏自己的消息
    expect(historyToUiMessages(readTranscript(childId), [])).toHaveLength(1);
  });

  test("继承的 hidden 父历史继续被排除：清单迁移 / 搜索索引", async () => {
    const childId = await makeUsedSideChat(parentId, "promote-2");
    await dispatch("req-promote-2", { type: "promote_side_session", sessionId: childId });

    // 父会话自己的 legacy 清单快照仍然认（TodoWrite 结果可见）
    expect(scanTranscript(parentId).legacyTodos?.tasks).toHaveLength(1);
    // 提升后的会话：父会话 3 条 + 边界 = 4 条 hidden，副屏自己 1 条可见
    const scan = scanTranscript(childId);
    expect(scan.messages.filter((m) => m.hidden === true)).toHaveLength(4);
    const visible = scan.messages.filter((m) => m.hidden !== true);
    expect(visible).toHaveLength(1);
    expect(scan.legacyTodos).toBeNull();
    // 提升后不再按 kind 整体跳过水合：走 todos 行 → 没有自己的行就空清单，
    // 绝不从 hidden 父历史迁移出父会话的计划
    const todo = hydrateTodoState(childId, "thread-promoted-todo");
    expect(todo.tasks).toEqual([]);

    // 搜索索引只收可见行：搜父会话内容不该命中这条对话
    const index = buildSessionIndexRows(childId);
    expect(index.map((r) => r.seq)).toEqual([visible[0]!.seq]);
    expect(index.some((r) => r.searchText.includes("parent question"))).toBe(false);
  });

  test("非辅助会话拒绝；已提升的再提升也拒绝", async () => {
    await expect(
      dispatch("req-promote-parent", {
        type: "promote_side_session",
        sessionId: parentId,
      }),
    ).rejects.toThrow(/not a side chat/);

    const childId = await makeUsedSideChat(parentId, "promote-3");
    await dispatch("req-promote-3", { type: "promote_side_session", sessionId: childId });
    await expect(
      dispatch("req-promote-3-again", {
        type: "promote_side_session",
        sessionId: childId,
      }),
    ).rejects.toThrow(/not a side chat/);

    await expect(
      dispatch("req-promote-missing", {
        type: "promote_side_session",
        sessionId: "no-such-side-chat",
      }),
    ).rejects.toThrow(/session not found/);
  });

  test("空辅助会话拒绝提升，且身份原样不动", async () => {
    // 建了没发：只有继承的 hidden 父历史 + 边界，messageCount = 0
    await dispatch("req-create-empty", {
      type: "create_side_session",
      sessionId: parentId,
    });
    const childId = String(last().sessionId);
    const before = readFileSync(sessionPath(childId), "utf8");

    await expect(
      dispatch("req-promote-empty", {
        type: "promote_side_session",
        sessionId: childId,
      }),
    ).rejects.toThrow(/is empty/);

    // 拒绝发生在任何写入之前：索引行、header、正文都是原样
    const row = (await sessionList()).find((r) => r.id === childId)!;
    expect(row.kind).toBe("side_chat");
    expect(row.parentSession).toBe(parentId);
    expect(readTranscriptHeaderMeta(childId).kind).toBe("side_chat");
    expect(readFileSync(sessionPath(childId), "utf8")).toBe(before);
    // 仍是可找回的辅助会话（列表语义不变）
    const side = (await sessionList()).filter((r) => r.kind === "side_chat");
    expect(side.some((r) => r.id === childId)).toBe(true);
  });

  test("提升后不再随父会话级联删除", async () => {
    const parent2 = "parent-side-chat-cascade";
    await sessionInsert(parent2, tmp);
    writeFileSync(
      sessionPath(parent2),
      [
        JSON.stringify({ type: "header", schema: 1, id: parent2, cwd: tmp }),
        JSON.stringify({
          type: "message",
          seq: 0,
          ui: null,
          agent: { role: "user", content: [{ type: "text", text: "p2" }] },
        }),
      ].join("\n") + "\n",
    );
    const childId = await makeUsedSideChat(parent2, "promote-cascade");
    await dispatch("req-promote-cascade", {
      type: "promote_side_session",
      sessionId: childId,
    });

    await dispatch("req-del-parent2", { type: "delete_session", sessionId: parent2 });
    expect((await sessionList()).some((r) => r.id === childId)).toBe(true);
    expect(existsSync(sessionPath(childId))).toBe(true);
  });

  test("驻留 run：提升后 sessionKind 清空，plan/goal 不再被拒", async () => {
    const childId = await makeUsedSideChat(parentId, "promote-resident");
    const thread = "side-thread-promote";
    forceNoModelThreadForTests(thread);
    try {
      const run = await resolveSession(thread, childId);
      expect(run.sessionKind).toBe("side_chat");
      // 继承上下文按转录的 hidden 行判定，提升后仍为 true（标题范围靠它）
      expect(run.inheritedContext).toBe(true);
      await expect(
        dispatch("req-mode-plan-before", {
          type: "set_mode",
          threadId: thread,
          sessionId: childId,
          mode: "plan",
        }),
      ).rejects.toThrow(/only supports agent\/ask/);

      await dispatch("req-promote-resident", {
        type: "promote_side_session",
        sessionId: childId,
      });
      expect(run.sessionKind).toBe("");
      expect(run.inheritedContext).toBe(true);

      await dispatch("req-mode-plan-after", {
        type: "set_mode",
        threadId: thread,
        sessionId: childId,
        mode: "plan",
      });
      expect(last().type).toBe("mode_changed");
      expect(run.mode).toBe("plan");
    } finally {
      releaseNoModelThreadForTests(thread);
    }
  });
});
