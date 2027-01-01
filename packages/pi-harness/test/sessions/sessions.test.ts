/**
 * 迭代2（P2）会话驻留治理单测：
 * - 只读投影与 live run 读数逐字段等价
 * - context_info 不再物化未加载会话（不写 running）
 * - LRU 上限软驱逐；活跃 turn 豁免；驱逐后可恢复
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage } from "../../src/storage/storage";
import { appendModelChangeRow, appendTodoRow } from "../../src/sessions/transcript";
import { getModels } from "../../src/model/model-catalog";
import { dispatch } from "../../src/protocol/protocol";
import { contextInfo } from "../../src/agent/context";
import {
  dropRun,
  findRunBySession,
  MAX_RESIDENT_SESSIONS,
  noteActiveTurn,
  projectContextInfo,
  resolveSession,
  running,
  touchSession,
  trackSessionRun,
  whenThreadIdle,
} from "../../src/sessions/sessions";
import {
  evictIdleOverCap,
  IDLE_RESIDENT_TTL_MS,
  IDLE_SWEEP_INTERVAL_MS,
  listActiveTurnSessions,
  startIdleSessionSweeper,
  stopIdleSessionSweeper,
  sweepIdleSessions,
  withSessionReloadBypass,
} from "../../src/sessions/registry";
import { reloadSession } from "../../src/sessions/lifecycle";
import {
  cancelAllEntries,
  enqueueTurn,
  markTurnEnd,
  queueSnapshot,
} from "../../src/sessions/prompt-queue";
import {
  bgTasksSnapshot,
  observeBgToolResult,
  resetBgTasksForTest,
} from "../../src/tools/bg-tasks";
import { persist } from "../../src/sessions/transcript";
import { getTodoState, writeTodoState } from "../../src/todo/todo-store";
import { renderPromptUpdate } from "../../src/agent/modes";
import { isPromptActive, setActiveReqId } from "../../src/protocol/stream";
import { toolsForMode } from "../../src/agent/modes";
// 设计主题管理三件套注入已随设计模式 UI 一起下线（恢复时随 resolve.ts 注入点
// 一并取消注释本 import 与下方测试）：
// import { DESIGN_THEME_MGMT_TOOL_NAMES } from "../../src/design-md/mgmt-tools";
import type { Running } from "../../src/types";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-sessions-"));
// new_session 会合成提示词并实时读身份文件：钉到空目录，避免触碰开发者真实 ~/.kova/
const prevIdentityDir = process.env.PI_IDENTITY_DIR;

beforeAll(() => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
  process.env.PI_IDENTITY_DIR = path.join(tmp, "identity");
});

/** 捕获协议流（send 写 process.stdout） */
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
  if (prevIdentityDir === undefined) delete process.env.PI_IDENTITY_DIR;
  else process.env.PI_IDENTITY_DIR = prevIdentityDir;
});

const last = (): Record<string, unknown> =>
  JSON.parse(lines[lines.length - 1]);

describe("sessions：只读投影", () => {
  test("projectContextInfo 与 live run 的 contextInfo 逐字段一致", async () => {
    const run = await resolveSession("prj-1", undefined, tmp);
    const live = contextInfo(run);
    const proj = await projectContextInfo("prj-1", run.sessionId);
    expect(proj).toEqual(live);
  });

  test("投影用会话自己的模型（转录 model_change 行），不是全局默认", async () => {
    // 线上实测：会话跑 custom-qoder/qfmodel，run 被驱逐后面板显示全局默认
    // agnes-3.0-flash + 524K 窗口——头部、容量、占用百分比、压缩阈值整片错的。
    // 真值优先级（§6 M4）：转录行 > 偏好列 > 全局；投影必须与 resolveSession 同口径。
    const run = await resolveSession("prj-model", undefined, tmp);
    const sessionId = run.sessionId;
    const live = run.agent.state.model;
    const elsewhere = getModels()
      .getProviders()
      .flatMap((p) => p.getModels().map((m) => ({ provider: p.id, modelId: m.id, m })))
      .find(
        (x) =>
          x.modelId !== live?.id || x.provider !== (live as { provider?: string } | undefined)?.provider,
      );
    expect(elsewhere).toBeTruthy();
    appendModelChangeRow(sessionId, elsewhere!.provider, elsewhere!.modelId);
    running.delete("prj-model"); // 模拟被驱逐/未加载

    const proj = await projectContextInfo("prj-model", sessionId);
    expect(proj.model).toMatchObject({
      provider: elsewhere!.provider,
      id: elsewhere!.modelId,
    });
    // 容量/阈值也按会话模型的窗口算（曾经按全局默认的窗口）
    expect(proj.contextWindow).toBe(
      Math.max(1, Math.round(elsewhere!.m.contextWindow || 128_000)),
    );
  });

  test("投影不写 running（context_info 不再造成驻留）", async () => {
    const run = await resolveSession("prj-2", undefined, tmp);
    const sessionId = run.sessionId;
    running.delete("prj-2"); // 模拟被驱逐/未加载
    await projectContextInfo("prj-2", sessionId);
    expect(running.has("prj-2")).toBe(false);
  });

  test("协议层：未驻留会话的 context_info 走投影且不留实例", async () => {
    await dispatch("g1", { type: "new_session", threadId: "gate-1", cwd: tmp });
    const sessionId = last().sessionId as string;
    running.delete("gate-1");
    await dispatch("g2", { type: "context_info", threadId: "gate-1", sessionId });
    const res = last();
    expect(res.type).toBe("context_info");
    expect(res.messageCount).toBe(0);
    expect((res.usage as { input: number }).input).toBe(0);
    expect(running.has("gate-1")).toBe(false);
  });

  test("投影对不存在的会话报 session not found", async () => {
    await expect(
      projectContextInfo("prj-404", "no-such-session"),
    ).rejects.toThrow("session not found");
  });
});

describe("sessions：sessions_changed 跨端广播", () => {
  const framesSince = (from: number) =>
    lines
      .slice(from)
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return {} as Record<string, unknown>;
        }
      })
      .filter((f) => f.type === "sessions_changed");

  test("新建→created、改名→updated、删除→deleted（无 id 自发通知行）", async () => {
    let mark = lines.length;
    await dispatch("w1", { type: "new_session", threadId: "watch-1", cwd: tmp });
    const sessionId = last().sessionId as string;
    expect(framesSince(mark)).toEqual([
      { type: "sessions_changed", op: "created", sessionId },
    ]);
    mark = lines.length;
    await dispatch("w2", {
      type: "rename_session",
      sessionId,
      name: "看门狗",
    });
    expect(framesSince(mark)).toEqual([
      { type: "sessions_changed", op: "updated", sessionId },
    ]);
    mark = lines.length;
    await dispatch("w3", { type: "delete_session", sessionId });
    expect(framesSince(mark)).toEqual([
      { type: "sessions_changed", op: "deleted", sessionId },
    ]);
  });

  test("删除会话连轨迹文件一起清（主文件 + 在飞 live 文件）", async () => {
    await dispatch("w4", { type: "new_session", threadId: "watch-trace", cwd: tmp });
    const sessionId = last().sessionId as string;
    // 手工摆两份轨迹文件：trace.ts 没有按会话的对账兜底，删会话必须当场清
    const tracesDir = path.join(tmp, "sessions", "traces");
    mkdirSync(tracesDir, { recursive: true });
    const main = path.join(tracesDir, `${sessionId}.jsonl`);
    const live = path.join(tracesDir, `${sessionId}.live.jsonl`);
    writeFileSync(main, "{}\n");
    writeFileSync(live, "{}\n");

    await dispatch("w5", { type: "delete_session", sessionId });
    expect(existsSync(main)).toBe(false);
    expect(existsSync(live)).toBe(false);
  });
});

describe("sessions：LRU 驻留上限", () => {
  test("连续 resolve 超过上限 ⇒ 常驻数收敛到 MAX", async () => {
    for (let i = 0; i < MAX_RESIDENT_SESSIONS + 2; i++) {
      await resolveSession(`lru-${i}`, undefined, tmp);
      // 每轮之后全局不变量：驻留 ≤ 上限（本环境无活跃 turn/审批挂起，全可驱逐）
      expect(running.size).toBeLessThanOrEqual(MAX_RESIDENT_SESSIONS);
    }
    // 刚 resolve 的必须还在
    expect(running.has(`lru-${MAX_RESIDENT_SESSIONS + 1}`)).toBe(true);
  });

  test("活跃 turn 的会话豁免驱逐", async () => {
    const busy = await resolveSession("busy-1", undefined, tmp);
    noteActiveTurn("busy-1", true);
    try {
      for (let i = 0; i < MAX_RESIDENT_SESSIONS + 4; i++) {
        await resolveSession(`flood-${i}`, undefined, tmp);
      }
      expect(running.has("busy-1")).toBe(true);
      expect(running.get("busy-1")).toBe(busy);
    } finally {
      noteActiveTurn("busy-1", false);
    }
  });

  test("turn 收尾 evictIdleOverCap 立即回收超额驻留并豁免当前线程", async () => {
    const total = MAX_RESIDENT_SESSIONS + 3;
    const ids: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const tid = `evict-${i}`;
      ids.push(tid);
      noteActiveTurn(tid, true);
      await resolveSession(tid, undefined, tmp);
    }
    expect(running.size).toBeGreaterThan(MAX_RESIDENT_SESSIONS);
    for (const tid of ids) noteActiveTurn(tid, false);
    const evicted = evictIdleOverCap("evict-0");
    expect(evicted).toBeGreaterThan(0);
    // 豁免线程可多保留一份；其余收敛到上限内
    expect(running.size).toBeLessThanOrEqual(MAX_RESIDENT_SESSIONS + 1);
    expect(running.has("evict-0")).toBe(true);
  });

  test("touchSession 续龄（LRU 排序依据）", async () => {
    const run = await resolveSession("lru-touch", undefined, tmp);
    run.lastSeenAt = 1;
    touchSession("lru-touch");
    expect(run.lastSeenAt).toBeGreaterThan(1);
  });

  test("被驱逐会话经 resolveSession(sessionId) 完整恢复", async () => {
    const run = await resolveSession("lru-restore", undefined, tmp);
    const sessionId = run.sessionId;
    running.delete("lru-restore"); // 模拟驱逐
    const restored = await resolveSession("lru-restore", sessionId, tmp);
    expect(restored.sessionId).toBe(sessionId);
    expect(running.has("lru-restore")).toBe(true);
    // 0.99 起转录头 unshift leading system 消息：空会话 = 1 条 system + 0 条历史
    const restoredMessages = restored.agent.state.messages;
    expect(restoredMessages.length).toBe(1);
    expect((restoredMessages[0] as { role?: string }).role).toBe("system");
  });
});

describe("sessions：idle TTL 回收与保护态", () => {
  test("超过 TTL 的空闲会话被回收；未超/刚 touch 的保留", async () => {
    const stale = await resolveSession("idle-stale", undefined, tmp);
    const fresh = await resolveSession("idle-fresh", undefined, tmp);
    stale.lastSeenAt = Date.now() - IDLE_RESIDENT_TTL_MS - 1_000;
    fresh.lastSeenAt = Date.now();
    const evicted = sweepIdleSessions();
    expect(evicted).toBeGreaterThanOrEqual(1);
    expect(running.has("idle-stale")).toBe(false);
    expect(running.has("idle-fresh")).toBe(true);

    // 刚好超过 TTL：evicted 事件行
    const beforeLines = lines.length;
    const oldLines = lines.slice();
    const tooOld = await resolveSession("idle-stale-2", undefined, tmp);
    tooOld.lastSeenAt = Date.now() - IDLE_RESIDENT_TTL_MS - 1;
    expect(sweepIdleSessions()).toBeGreaterThanOrEqual(1);
    expect(running.has("idle-stale-2")).toBe(false);
    expect(lines.length).toBeGreaterThan(beforeLines);
    expect(oldLines.length).toBeLessThanOrEqual(lines.length);
    expect(
      lines.some((line) => {
        try {
          const frame = JSON.parse(line) as { type?: string; phase?: string };
          return frame.type === "session_state" && frame.phase === "evicted";
        } catch {
          return false;
        }
      }),
    ).toBe(true);
  });

  test("活跃轮 / 排队输入 / 活跃后台任务 / 挂起交互 / planning 均豁免", async () => {
    const active = await resolveSession("idle-active", undefined, tmp);
    active.lastSeenAt = 1;
    noteActiveTurn("idle-active", true);
    try {
      expect(sweepIdleSessions()).toBeGreaterThanOrEqual(0);
      expect(running.has("idle-active")).toBe(true);
    } finally {
      noteActiveTurn("idle-active", false);
    }

    const queued = await resolveSession("idle-queued", undefined, tmp);
    queued.lastSeenAt = 1;
    enqueueTurn("idle-q-req", "idle-queued", { text: "排队消息", sessionId: queued.sessionId });
    try {
      expect(queueSnapshot("idle-queued").length).toBeGreaterThan(0);
      sweepIdleSessions();
      expect(running.has("idle-queued")).toBe(true);
    } finally {
      cancelAllEntries("idle-queued");
    }

    const bg = await resolveSession("idle-bg", undefined, tmp);
    bg.lastSeenAt = 1;
    observeBgToolResult(
      "idle-bg",
      tmp,
      "bash",
      { command: "sleep 10" },
      { taskId: 42, running: true },
      bg.sessionId,
    );
    try {
      expect(bgTasksSnapshot("idle-bg").some((task) => task.running)).toBe(true);
      sweepIdleSessions();
      expect(running.has("idle-bg")).toBe(true);
    } finally {
      resetBgTasksForTest("idle-bg");
    }

    const planning = await resolveSession("idle-planning", undefined, tmp);
    planning.lastSeenAt = 1;
    planning.planning = "planning";
    sweepIdleSessions();
    expect(running.has("idle-planning")).toBe(true);
    planning.planning = "inactive";
    sweepIdleSessions();
    expect(running.has("idle-planning")).toBe(false);

    // 清理其余测试残留驻留，避免污染后续用例
    for (const tid of ["idle-fresh", "idle-active", "idle-queued", "idle-bg"]) {
      dropRun(tid);
    }
  });

  test("定时器启动幂等且可停止；TTL/间隔常量导出", () => {
    expect(IDLE_RESIDENT_TTL_MS).toBe(10 * 60_000);
    expect(IDLE_SWEEP_INTERVAL_MS).toBe(60_000);
    startIdleSessionSweeper();
    startIdleSessionSweeper();
    stopIdleSessionSweeper();
    stopIdleSessionSweeper();
  });
});

describe("sessions：单任务重启 reload_session", () => {
  test("空闲会话：保留 sessionId / 历史 / cwd 配置，返回新实例；不触发重发", async () => {
    const before = await resolveSession("reload-idle", undefined, tmp);
    const sessionId = before.sessionId;
    // 写入两条持久消息（system 已在 state）
    before.agent.state.messages.push(
      { role: "user", content: "历史问题", timestamp: 10 } as never,
      {
        role: "assistant",
        content: [{ type: "text", text: "历史回答" }],
        stopReason: "stop",
        timestamp: 11,
      } as never,
    );
    await persist(before);
    const persistedCount = before.persistedSeq;
    expect(persistedCount).toBeGreaterThanOrEqual(3);

    const reloaded = await reloadSession({ threadId: "reload-idle" });
    expect(reloaded.sessionId).toBe(sessionId);
    expect(reloaded.threadId).toBe("reload-idle");
    const after = running.get("reload-idle");
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    expect(after!.sessionId).toBe(sessionId);
    expect(after!.persistedCwd).toBe(tmp);
    const roles = after!.agent.state.messages.map((m) => (m as { role?: string }).role);
    expect(roles).toEqual(["system", "user", "assistant"]);
    const assistantText = after!.agent.state.messages
      .map((m) => JSON.stringify(m))
      .join("");
    expect(assistantText).toContain("历史回答");
    // 不自动重发：无新增用户消息、没有在跑轮次
    expect(listActiveTurnSessions()).not.toContain(sessionId);
    expect(queueSnapshot("reload-idle")).toHaveLength(0);
    dropRun("reload-idle");
  });

  test("进行中的轮次先中止再重建；不做自动续跑/重发", async () => {
    const before = await resolveSession("reload-running", undefined, tmp);
    before.lastSeenAt = 1;
    noteActiveTurn("reload-running", true);
    // 模拟活跃轮在跑
    const reloadPromise = reloadSession({ threadId: "reload-running" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(before.stopRequested).toBe(true);
    noteActiveTurn("reload-running", false);
    const reloaded = await reloadPromise;
    expect(reloaded.sessionId).toBe(before.sessionId);
    const after = running.get("reload-running");
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    expect(after!.stopRequested).toBe(false);
    expect(listActiveTurnSessions()).not.toContain(before.sessionId);
    dropRun("reload-running");
  });

  test("排队消息保留；并发 reload 合并；非驻留会话可按 sessionId 重建", async () => {
    const run = await resolveSession("reload-queue", undefined, tmp);
    const sessionId = run.sessionId;
    enqueueTurn("reload-q1", "reload-queue", {
      text: "排队中的消息",
      sessionId,
    });
    try {
      const [a, b] = await Promise.all([
        reloadSession({ threadId: "reload-queue" }),
        reloadSession({ threadId: "reload-queue", sessionId }),
      ]);
      expect(a.sessionId).toBe(sessionId);
      expect(b.sessionId).toBe(sessionId);
      expect(queueSnapshot("reload-queue").length).toBe(1);
      expect(running.has("reload-queue")).toBe(true);
    } finally {
      cancelAllEntries("reload-queue");
      dropRun("reload-queue");
    }

    // 非驻留（被驱逐后）按 sessionId 重载可重新物化
    const cold = await resolveSession("reload-cold", undefined, tmp);
    const coldId = cold.sessionId;
    dropRun("reload-cold");
    expect(running.has("reload-cold")).toBe(false);
    const restored = await reloadSession({ sessionId: coldId });
    expect(restored.sessionId).toBe(coldId);
    expect(restored.threadId).toBe(coldId);
    expect(running.has(coldId)).toBe(true);
    dropRun(restored.threadId);
  });

  test("缺 threadId 与 sessionId 报错；异步等待闸门可通过 bypass 放行", async () => {
    await expect(reloadSession({})).rejects.toThrow(/threadId or sessionId/);
    const bypassed = await withSessionReloadBypass(async () => 42);
    expect(bypassed).toBe(42);
    const queued = await resolveSession("reload-queue-2", undefined, tmp);
    expect(queued.sessionId).toBeTruthy();
    dropRun("reload-queue-2");
    // 清理 markTurnStart 可能的残留
    for (const tid of ["reload-idle", "reload-running", "reload-queue", "reload-queue-2"]) {
      markTurnEnd(tid);
    }
  });
});

describe("sessions：刷新后 thread id 漂移（sessionId 反查索引）", () => {
  test("resolveSession 按 sessionId 找回驻留 run 并改绑新键，不物化第二个 Agent", async () => {
    const run = await resolveSession("drift-draft", undefined, tmp);
    const sid = run.sessionId;
    // 模拟刷新后：列表行 id 即 sessionId，审批结算等请求带的是新键。
    // 静默 run 直接改绑到新键（旧键摘除，全程仍只有一个驻留键）
    const again = await resolveSession(sid, sid, tmp);
    expect(again).toBe(run);
    expect(run.threadId).toBe(sid);
    expect(running.get(sid)).toBe(run);
    expect(running.has("drift-draft")).toBe(false);
    expect(findRunBySession(sid)?.threadId).toBe(sid);
    dropRun(sid);
  });

  test("findRunBySession 命中与陈旧索引自愈", () => {
    expect(findRunBySession("no-such-session")).toBeUndefined();
    const fake = { sessionId: "sess-x" } as unknown as Running;
    running.set("th-x", fake);
    trackSessionRun("sess-x", "th-x");
    expect(findRunBySession("sess-x")?.threadId).toBe("th-x");
    running.delete("th-x"); // 绕过 dropRun 的外部删除
    expect(findRunBySession("sess-x")).toBeUndefined();
    expect(findRunBySession("sess-x")).toBeUndefined(); // 索引已被一并清除
  });

  test("dropRun 同步清除反查索引", async () => {
    const run = await resolveSession("drop-1", undefined, tmp);
    const sid = run.sessionId;
    expect(findRunBySession(sid)?.threadId).toBe("drop-1");
    dropRun("drop-1");
    expect(findRunBySession(sid)).toBeUndefined();
  });

  test("abort 用行 id（=sessionId）也命中草稿键下驻留的 run", async () => {
    const run = await resolveSession("abort-draft", undefined, tmp);
    const sid = run.sessionId;
    await dispatch("ab-1", { type: "abort", threadId: sid });
    expect(run.stopRequested).toBe(true);
    dropRun("abort-draft");
  });
});

describe("sessions：刷新改绑（rebindRunThread）", () => {
  test("旧线程有活跃 turn ⇒ 跳过改绑；轮次收尾后再 resolve 即完成改绑", async () => {
    const run = await resolveSession("rb-busy", undefined, tmp);
    const sid = run.sessionId;
    noteActiveTurn("rb-busy", true, sid, "req-rb");
    try {
      const again = await resolveSession(sid, sid, tmp);
      expect(again).toBe(run);
      // 旧轮未收尾：键不动（改绑会把旧轮事件错路由进新请求）
      expect(run.threadId).toBe("rb-busy");
      expect(running.has("rb-busy")).toBe(true);
      expect(running.has(sid)).toBe(false);
    } finally {
      noteActiveTurn("rb-busy", false);
    }
    await resolveSession(sid, sid, tmp);
    expect(run.threadId).toBe(sid);
    expect(running.has("rb-busy")).toBe(false);
    dropRun(sid);
  });

  test("whenThreadIdle：活跃时挂起，noteActiveTurn(false) 唤醒；空闲立即 resolve", async () => {
    noteActiveTurn("rb-idle", true, "sess-idle");
    let resolved = false;
    const pending = whenThreadIdle("rb-idle").then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    noteActiveTurn("rb-idle", false);
    await pending;
    expect(resolved).toBe(true);
    await whenThreadIdle("rb-idle"); // 已空闲：不挂起
  });

  test("改绑迁移 todo 槽位：清单挂到新键、旧键清空", async () => {
    const run = await resolveSession("rb-todo", undefined, tmp);
    const sid = run.sessionId;
    writeTodoState(
      "rb-todo",
      {
        tasks: [{ id: 1, subject: "t", status: "pending", priority: "medium" }],
        nextId: 2,
      },
      undefined,
    );
    expect(getTodoState("rb-todo").tasks.length).toBe(1);
    await resolveSession(sid, sid, tmp);
    expect(getTodoState(sid).tasks.length).toBe(1);
    expect(getTodoState("rb-todo").tasks.length).toBe(0);
    dropRun(sid);
  });

  test("恢复时把清单注入一次给模型（todo-state 待投递）", async () => {
    const run = await resolveSession("rb-todo-inject", undefined, tmp);
    const sid = run.sessionId;
    // 转录里落一条 todos 行（权威清单）
    appendTodoRow(sid, {
      tasks: [
        { id: 1, subject: "读代码", status: "in_progress", priority: "high" },
      ],
      nextId: 2,
    });
    // 驱逐要按真实 thread 键（run 挂在 "rb-todo-inject" 下，不是 sid）：
    // 留着它的话下一次 resolve 会走「反查找回驻留 run」的改绑路径，
    // 根本不会重新物化，也就没有恢复注入。
    dropRun("rb-todo-inject");
    const restored = await resolveSession(sid, sid, tmp);
    // 权威清单挂在一次性注入槽上：轮首投递一次（不能早排——轮首的
    // syncRunPrompt 会整体重写首条 system 并清空待投递队列）
    const injection = restored.pendingTodoInjection;
    expect(injection).toBeDefined();
    expect(injection!).toContain("[in_progress][high] 读代码");
    // 投递形态与 environment-date 同款：原样一条，不套「替换某段」措辞
    expect(renderPromptUpdate("todo-state", injection!)).toContain(
      "[in_progress][high] 读代码",
    );
    // 清单本体也水合进 store（模型、UI 共用这一份）
    expect(getTodoState(sid).tasks).toHaveLength(1);
    dropRun(sid);
  });

  test("改绑后工具闭包与 run.threadId 同键（sendEventChunk 路由不再落空）", async () => {
    const run = await resolveSession("rb-tools", undefined, tmp);
    const sid = run.sessionId;
    await resolveSession(sid, sid, tmp);
    expect(run.threadId).toBe(sid);
    // question/todo 工具按 threadId 归属：重建后挂起/推送都走新键
    const names = run.baseTools.map((t) => t.name);
    expect(names.length).toBeGreaterThan(0);
    // 新键登记活跃请求 + 旧键查无残留路由
    setActiveReqId(sid, "req-rb-tools");
    try {
      expect(isPromptActive(sid)).toBe(true);
      expect(isPromptActive("rb-tools")).toBe(false);
    } finally {
      setActiveReqId(sid, null);
    }
    dropRun(sid);
  });
});

describe("sessions：agent 档扩展工具组装配", () => {
  // 设计主题管理三件套已随设计模式 UI 一起下线（resolve.ts 注入点注释中）；
  // 恢复注入时取消注释本测试：
  // test("设计主题管理三件套挂在 Task 旁（agent 档可见、plan/ask 结构性没有）", async () => {
  //   const run = await resolveSession("ext-theme", undefined, tmp);
  //   const extNames = run.subagentTools.map((t) => t.name);
  //   expect(extNames).toContain(DESIGN_THEME_MGMT_TOOL_NAMES.list);
  //   expect(extNames).toContain(DESIGN_THEME_MGMT_TOOL_NAMES.save);
  //   expect(extNames).toContain(DESIGN_THEME_MGMT_TOOL_NAMES.delete);
  //   // 管理组不进 baseTools：子代理按定义取工具时拿不到
  //   expect(run.baseTools.map((t) => t.name)).not.toContain(DESIGN_THEME_MGMT_TOOL_NAMES.save);
  //
  //   const original = run.mode;
  //   try {
  //     run.mode = "agent";
  //     expect(toolsForMode(run).map((t) => t.name)).toContain(DESIGN_THEME_MGMT_TOOL_NAMES.save);
  //     run.mode = "plan";
  //     expect(toolsForMode(run).map((t) => t.name)).not.toContain(DESIGN_THEME_MGMT_TOOL_NAMES.save);
  //     run.mode = "ask";
  //     expect(toolsForMode(run).map((t) => t.name)).not.toContain(DESIGN_THEME_MGMT_TOOL_NAMES.save);
  //   } finally {
  //     run.mode = original;
  //     dropRun("ext-theme");
  //   }
  // });
  test("扩展组不含已下线的设计主题管理工具（plan/ask 结构性没有；回归保护）", async () => {
    const run = await resolveSession("ext-theme", undefined, tmp);
    const allNames = [...run.subagentTools.map((t) => t.name), ...run.baseTools.map((t) => t.name)];
    expect(allNames).not.toContain("design_themes_list");
    expect(allNames).not.toContain("design_theme_save");
    expect(allNames).not.toContain("design_theme_delete");

    dropRun("ext-theme");
  });
});
