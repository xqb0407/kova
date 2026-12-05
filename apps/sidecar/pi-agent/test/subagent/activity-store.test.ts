import { describe, expect, test, beforeAll, afterAll, afterEach } from "bun:test";
import { mkdtempSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DelegationRecord, SubagentActivityItem } from "../../src/types";
import {
  appendDelegationActivity,
  appendDelegationTranscript,
  findActivityFileId,
  flushDelegationActivity,
  openDelegationActivity,
  pruneActivityFiles,
  readDelegationActivity,
  resetActivityStoreForTest,
  writeDelegationHistory,
} from "../../src/subagent/activity-store";
import { initStorage, subagentPath, subagentsDirPath } from "../../src/storage/storage";
import { resetStorageForTest } from "../../src/storage/hostdb";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-activity-"));

beforeAll(() => {
  initStorage(path.join(tmp, "state.db"), tmp);
});

afterEach(() => {
  resetActivityStoreForTest();
});

afterAll(() => {
  resetStorageForTest();
});

const rec = (id: string, over: Partial<DelegationRecord> = {}): DelegationRecord => ({
  delegationId: id,
  agentName: "explorer",
  modelId: "p/m",
  status: "running",
  description: "调研后端能力",
  activity: [],
  stopRequested: false,
  startedAt: 1000,
  turns: 0,
  toolCalls: 0,
  reportedToParent: false,
  completion: Promise.resolve(),
  resolveCompletion: () => {},
  abort: () => {},
  ...over,
});

const turn = (n: number, at: number): SubagentActivityItem => ({ kind: "turn", n, at });
const delta = (id: string, d: string, at: number): SubagentActivityItem => ({
  kind: "text",
  op: "delta",
  id,
  delta: d,
  at,
});
const statusItem = (
  status: "completed" | "failed",
  report: string,
  at: number,
): SubagentActivityItem => ({
  kind: "status",
  status,
  turns: 1,
  toolCalls: 2,
  report,
  at,
});

describe("activity-store 写盘与回读", () => {
  test("meta 先行落盘，回读带上身份与活动条目", () => {
    const r = rec("aaaaaaaa-1111");
    openDelegationActivity(r);
    appendDelegationActivity(r.delegationId, turn(1, 1100));
    appendDelegationActivity(r.delegationId, statusItem("completed", "结论：OK", 1200));

    const back = readDelegationActivity(r.delegationId)!;
    expect(back.record.agentName).toBe("explorer");
    expect(back.record.modelId).toBe("p/m");
    expect(back.record.description).toBe("调研后端能力");
    expect(back.record.startedAt).toBe(1000);
    expect(back.record.status).toBe("completed");
    expect(back.record.completedAt).toBe(1200);
    expect(back.record.report).toBe("结论：OK");
    expect(back.items.map((i) => i.kind)).toEqual(["turn", "status"]);
  });

  test("detached 的 mode/groupId/notify 随 meta 落盘并回读", () => {
    const r = rec("dddddddd-detached", {
      mode: "detached",
      groupId: "turn-42",
      notify: false,
      ownerSession: { sessionId: "s-owner", threadId: "t-owner", cwd: "/tmp" },
    });
    openDelegationActivity(r);
    appendDelegationActivity(
      r.delegationId,
      statusItem("completed", "后台结论", 3000),
    );
    const back = readDelegationActivity(r.delegationId)!;
    // 重启/裁剪后恢复的记录仍知道自己是后台任务（面板徽标/快照 mode 不回退）
    expect(back.record.mode).toBe("detached");
    expect(back.record.groupId).toBe("turn-42");
    expect(back.record.notify).toBe(false);
    expect(back.record.ownerSession).toEqual(r.ownerSession);
  });

  test("相邻同源 delta 合并成一条再落盘", () => {
    const r = rec("bbbbbbbb-2222");
    openDelegationActivity(r);
    appendDelegationActivity(r.delegationId, { kind: "text", op: "start", id: "c0", at: 1 });
    appendDelegationActivity(r.delegationId, delta("c0", "你", 2));
    appendDelegationActivity(r.delegationId, delta("c0", "好", 3));
    appendDelegationActivity(r.delegationId, delta("c0", "吗", 4));
    appendDelegationActivity(r.delegationId, { kind: "text", op: "end", id: "c0", at: 5 });
    flushDelegationActivity(r.delegationId);

    const back = readDelegationActivity(r.delegationId)!;
    expect(back.items.map((i) => i.kind)).toEqual(["text", "text", "text"]);
    expect(back.items.map((i) => (i.kind === "text" ? i.op : ""))).toEqual([
      "start",
      "delta",
      "end",
    ]);
    const mid = back.items[1]!;
    expect(mid.kind === "text" && mid.delta).toBe("你好吗");
  });

  test("无终态记录 → status = interrupted（进程没了没跑完）", () => {
    const r = rec("cccccccc-3333");
    openDelegationActivity(r);
    appendDelegationActivity(r.delegationId, turn(1, 1100));
    flushDelegationActivity(r.delegationId);

    const back = readDelegationActivity(r.delegationId)!;
    expect(back.record.status).toBe("interrupted");
    expect(back.record.completedAt).toBeUndefined();
  });

  test("终态刷盘后该委派收摊：后续追加被忽略", () => {
    const r = rec("dddddddd-4444");
    openDelegationActivity(r);
    appendDelegationActivity(r.delegationId, statusItem("failed", "boom", 10));
    // writer 已删：这条不该进文件
    appendDelegationActivity(r.delegationId, turn(2, 20));

    const back = readDelegationActivity(r.delegationId)!;
    expect(back.items.map((i) => i.kind)).toEqual(["status"]);
    expect(back.record.status).toBe("failed");
  });

  test("撕裂/损坏行被跳过；无 meta 的文件视为无效", () => {
    const r = rec("eeeeeeee-5555");
    openDelegationActivity(r);
    appendDelegationActivity(r.delegationId, statusItem("completed", "ok", 5));
    appendFileSync(subagentPath(r.delegationId), "{torn line\n");
    expect(readDelegationActivity(r.delegationId)!.record.status).toBe("completed");

    const orphan = rec("ffffffff-6666");
    appendFileSync(subagentPath(orphan.delegationId), "{torn only\n");
    expect(readDelegationActivity(orphan.delegationId)).toBeUndefined();
  });

  test("中途历史快照：无终态 transcript 行（被重启打断）也能回读", () => {
    const r = rec("hhhhhhhh-7777");
    openDelegationActivity(r);
    appendDelegationActivity(r.delegationId, turn(1, 1100));
    flushDelegationActivity(r.delegationId);
    writeDelegationHistory(r.delegationId, [
      { role: "user", content: "brief" },
      { role: "assistant", content: "did stuff" },
    ]);

    const back = readDelegationActivity(r.delegationId)!;
    expect(back.record.status).toBe("interrupted");
    expect(back.history?.length).toBe(2);
  });

  test("resume 的 running 标记：回读判 interrupted，旧报告丢弃，后续活动继续落盘", () => {
    const r = rec("kkkkkkkk-0000");
    openDelegationActivity(r);
    appendDelegationActivity(r.delegationId, statusItem("completed", "old report", 10));
    // 模拟进程重启：writer 随旧进程消失，resume 重新 open
    resetActivityStoreForTest();
    openDelegationActivity(r);
    appendDelegationActivity(r.delegationId, {
      kind: "status",
      status: "running",
      turns: 1,
      toolCalls: 2,
      canResume: false,
      at: 20,
    });
    appendDelegationActivity(r.delegationId, turn(2, 30));
    flushDelegationActivity(r.delegationId);

    const back = readDelegationActivity(r.delegationId)!;
    expect(back.record.status).toBe("interrupted");
    expect(back.record.completedAt).toBeUndefined();
    expect(back.record.report).toBeUndefined();
    // running 不是终态：writer 没被收摊，turn 2 落盘可见
    expect(back.items.some((i) => i.kind === "turn" && i.n === 2)).toBe(true);
  });

  test("旧 transcript 行（toolResult 无 id）回读时归一为纯文本", () => {
    const r = rec("jjjjjjjj-9999");
    openDelegationActivity(r);
    appendDelegationTranscript(r.delegationId, [
      { role: "user", content: "brief" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "answer" },
          { type: "toolCall", id: "c1", name: "bash", arguments: {} },
        ],
      },
      { role: "toolResult", content: [{ type: "text", text: "ok" }] },
    ] as never);

    const back = readDelegationActivity(r.delegationId)!;
    expect(back.history?.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect((back.history?.[1] as { content: unknown }).content).toEqual([
      { type: "text", text: "answer" },
    ]);
  });

  test("终态 transcript 行优先于中途快照", () => {
    const r = rec("iiiiiiii-8888");
    openDelegationActivity(r);
    writeDelegationHistory(r.delegationId, [{ role: "user", content: "partial" }]);
    appendDelegationTranscript(r.delegationId, [{ role: "user", content: "final" }]);

    const back = readDelegationActivity(r.delegationId)!;
    expect((back.history?.[0] as { content: string }).content).toBe("final");
  });

  test("findActivityFileId：全量 id 与前缀唯一命中；歧义不猜", () => {
    openDelegationActivity(rec("12345678-aaaa"));
    openDelegationActivity(rec("12349999-aaaa"));
    expect(findActivityFileId("12345678-aaaa")).toBe("12345678-aaaa");
    expect(findActivityFileId("12345678")).toBe("12345678-aaaa");
    expect(findActivityFileId("1234")).toBeUndefined(); // 两个都匹配 → 歧义
    expect(findActivityFileId("zz")).toBeUndefined(); // 过短
  });
});

describe("pruneActivityFiles", () => {
  test("超上限删最旧；正在跑的一律跳过", () => {
    for (let i = 0; i < 52; i++) {
      openDelegationActivity(rec(`deleg-${String(i).padStart(3, "0")}`));
    }
    const count = () => {
      // 直接数文件（避免依赖 store 内部状态）
      let n = 0;
      for (let i = 0; i < 52; i++) {
        if (existsSync(subagentPath(`deleg-${String(i).padStart(3, "0")}`))) n += 1;
      }
      return n;
    };
    expect(count()).toBe(52);

    // 全部算「在跑」→ 一个都不删
    pruneActivityFiles(() => true);
    expect(count()).toBe(52);

    // 都不在跑 → 收敛到上限 50
    pruneActivityFiles(() => false);
    expect(count()).toBe(50);
    expect(existsSync(subagentsDirPath())).toBe(true);
  });
});
