import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mockModule, restoreAllMocks } from "@/lib/testing/mock-module";

type Req = Record<string, unknown>;
type Handler = (payload: Req) => unknown;

let handler: Handler = () => ({ type: "checkpoint_status", files: [] });
const requests: Req[] = [];

mockModule("@/lib/pi/pi-bridge", () => ({
  piRequest: (payload: Req) => {
    requests.push(payload);
    try {
      const res = handler(payload);
      return res instanceof Error ? Promise.reject(res) : Promise.resolve(res);
    } catch (err) {
      return Promise.reject(err);
    }
  },
}));
afterAll(() => restoreAllMocks());

const {
  checkpointOwnershipTurnIds,
  fetchTurnEditStatus,
  flattenTurnEdits,
  turnEditKey,
  undoTurnEdit,
} = await import("./pi-edits");

type FileRow = {
  root: string;
  rel: string;
  primary: boolean;
  status: "added" | "modified";
  additions: number;
  deletions: number;
  exact: boolean;
  undoable: boolean;
};

const file = (rel: string, over: Partial<FileRow> = {}): FileRow => ({
  root: "/w",
  rel,
  primary: true,
  status: "added",
  additions: 3,
  deletions: 0,
  exact: true,
  undoable: true,
  ...over,
});

beforeEach(() => {
  requests.length = 0;
});

describe("fetchTurnEditStatus 多段合并与容错", () => {
  test("部分段超时/报错：保留成功段的归属证据，不误判为 shared", async () => {
    handler = (req) => {
      if (req.turnId === "t1") return { type: "checkpoint_status", shared: false, files: [file("a.ts")] };
      if (req.turnId === "t2") return new Error("timeout");
      return { type: "checkpoint_status", shared: false, files: [file("c.ts")] };
    };
    const res = await fetchTurnEditStatus("s1", "/w", "t3", undefined, ["t1", "t2", "t3"]);
    expect(res.shared).toBe(false);
    expect(res.queryFailed).toBeUndefined();
    expect([...res.edits.keys()].sort()).toEqual([
      turnEditKey("/w", "a.ts"),
      turnEditKey("/w", "c.ts"),
    ]);
  });

  test("全部段失败：fail closed（shared=true 且标记 queryFailed，供上层区分真假并发）", async () => {
    handler = () => new Error("sidecar down");
    const res = await fetchTurnEditStatus("s1", "/w", "t1", undefined, ["t1", "t2"]);
    expect(res.shared).toBe(true);
    expect(res.queryFailed).toBe(true);
    expect(res.edits.size).toBe(0);
  });

  test("真并发段 shared=true 与正常段合并：shared=true 且不标 queryFailed", async () => {
    handler = (req) => ({
      type: "checkpoint_status",
      shared: req.turnId === "t2",
      files: [file(req.turnId === "t2" ? "b.ts" : "a.ts")],
    });
    const res = await fetchTurnEditStatus("s1", "/w", "t1", undefined, ["t2"]);
    expect(res.shared).toBe(true);
    expect(res.queryFailed).toBeUndefined();
    expect(res.edits.size).toBe(2);
  });
});

describe("undoTurnEdit 多段链式回滚", () => {
  test("从新到旧逐段回滚；没有该文件记录（no-boundary）的段自动跳过", async () => {
    handler = (req) => {
      if (req.turnId === "t1") {
        return { type: "checkpoint_undone", rel: "a.ts", ok: true };
      }
      return { type: "checkpoint_undone", rel: "a.ts", ok: false, error: "no-boundary" };
    };
    const res = await undoTurnEdit("s1", "/w", "t3", "a.ts", undefined, ["t1", "t2", "t3"]);
    expect(res.ok).toBe(true);
    // 顺序：t3 → t2 → t1
    expect(requests.map((r) => r.turnId)).toEqual(["t3", "t2", "t1"]);
  });

  test("靠后段已回滚成功、更早段被拒（changed-after）：返回 partial=true 如实告知部分回退", async () => {
    handler = (req) => {
      if (req.turnId === "t2") {
        return { type: "checkpoint_undone", rel: "a.ts", ok: true };
      }
      return { type: "checkpoint_undone", rel: "a.ts", ok: false, error: "changed-after" };
    };
    const res = await undoTurnEdit("s1", "/w", "t2", "a.ts", undefined, ["t1", "t2"]);
    expect(res.ok).toBe(false);
    expect(res.error).toBe("changed-after");
    expect(res.partial).toBe(true);
    // 在更早段被拒即停止，不再尝试更早的段
    expect(requests.map((r) => r.turnId)).toEqual(["t2", "t1"]);
  });

  test("全部段都没有记录：ok=false + no-boundary，不误报成功", async () => {
    handler = () => ({ type: "checkpoint_undone", ok: false, error: "no-checkpoint" });
    const res = await undoTurnEdit("s1", "/w", "t2", "a.ts", undefined, ["t1", "t2"]);
    expect(res).toEqual({ ok: false, error: "no-boundary" });
  });
});

describe("checkpointOwnershipTurnIds / flattenTurnEdits", () => {
  test("多段条目合并所有 turnIds；无归属内容的纯讨论轮返回空列表", () => {
    expect(
      checkpointOwnershipTurnIds({
        version: 2,
        turnId: "t2",
        turnIds: ["t1", "t2"],
        paths: ["a.ts"],
      }),
    ).toEqual(["t1", "t2"]);
    expect(
      checkpointOwnershipTurnIds({ version: 2, turnId: "t1", paths: [] }),
    ).toEqual([]);
    expect(checkpointOwnershipTurnIds({ turnId: "t1", paths: ["a.ts"] })).toEqual([]);
  });

  test("按 turnIds 顺序合并：后段同路径覆盖前段", () => {
    const a1 = file("a.ts", { additions: 1 });
    const a2 = file("a.ts", { additions: 5 });
    const b = file("b.ts");
    const merged = flattenTurnEdits(
      new Map([
        ["t1", [a1, b]],
        ["t2", [a2]],
      ]),
      ["t1", "t2"],
    );
    expect(merged).toHaveLength(2);
    expect(merged.find((e) => e.rel === "a.ts")?.additions).toBe(5);
  });
});
