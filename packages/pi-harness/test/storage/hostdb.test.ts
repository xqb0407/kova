import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { toolRpcTimeoutMs } from "../../src/storage/hostdb/transport";
import {
  initLocalStorage,
  initHostTransport,
  resetStorageForTest,
  resolveHostResult,
  sessionGet,
  sessionInsert,
  sessionList,
  sessionDelete,
  sessionRename,
  sessionSetArchived,
  sessionSetUnread,
  sessionTouch,
  credentialGet,
  credentialList,
  credentialSet,
  credentialDelete,
  customProviderUpsert,
  customProviderGet,
  customProviderDelete,
  customProviderSetEnabled,
  customProvidersList,
  modelsAll,
  modelsReplace,
  getLocalDb,
  hostToolCall,
  kvGet,
  kvSet,
  artifactSearch,
  searchArtifactsUpsert,
  searchArtifactsDelete,
  knowledgeRefsRecord,
  knowledgeRefsStats,
  knowledgeRefsForPath,
} from "../../src/storage/hostdb";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-hostdb-"));

beforeAll(() => {
  initLocalStorage(path.join(tmp, "state.db"));
});

afterAll(() => {
  // bun test 单进程共享模块注册表：清掉 transport/连接，避免污染后续文件
  resetStorageForTest();
});

describe("local mode: sessions", () => {
  test("insert/get/list/touch roundtrip", async () => {
    await sessionInsert("hdb-1", "d:/work");
    const row = await sessionGet("hdb-1");
    expect(row?.cwd).toBe("d:/work");

    await sessionTouch("hdb-1", "first", "first");
    const listed = await sessionList();
    const found = listed.find((s) => s.id === "hdb-1");
    expect(found?.cwd).toBe("d:/work");
    expect(found?.first_message).toBe("first");

    // title/first_message 仅在为空时回填
    await sessionTouch("hdb-1", "second", "second");
    const again = (await sessionList()).find((s) => s.id === "hdb-1");
    expect(again?.first_message).toBe("first");
  });

  test("session_touch increments message_count (迭代4)", async () => {
    await sessionInsert("hdb-cnt", "");
    const listed0 = (await sessionList()).find((s) => s.id === "hdb-cnt");
    expect(listed0?.message_count).toBe(0);

    await sessionTouch("hdb-cnt", "t", "t", 3);
    expect(
      (await sessionList()).find((s) => s.id === "hdb-cnt")?.message_count,
    ).toBe(3);
    await sessionTouch("hdb-cnt", "", "", 2);
    expect(
      (await sessionList()).find((s) => s.id === "hdb-cnt")?.message_count,
    ).toBe(5);
    // 省略 added 参数时计数不变
    await sessionTouch("hdb-cnt", "", "");
    expect(
      (await sessionList()).find((s) => s.id === "hdb-cnt")?.message_count,
    ).toBe(5);
  });

  test("rename and delete", async () => {
    await sessionInsert("hdb-2", "");
    await sessionRename("hdb-2", "renamed");
    const row = getLocalDb()!
      .query<{ title: string }, [string]>("SELECT title FROM sessions WHERE id = ?")
      .get("hdb-2")!;
    expect(row.title).toBe("renamed");
    await sessionDelete("hdb-2");
    expect(await sessionGet("hdb-2")).toBeNull();
  });

  test("archive flag set and unset", async () => {
    await sessionInsert("hdb-arch", "");
    await sessionSetArchived("hdb-arch", true);
    let listed = await sessionList();
    expect(listed.find((s) => s.id === "hdb-arch")?.archived).toBe(1);
    await sessionSetArchived("hdb-arch", false);
    listed = await sessionList();
    expect(listed.find((s) => s.id === "hdb-arch")?.archived).toBe(0);
  });

  test("session_set_unread 读写未读列，session_touch 不动它", async () => {
    await sessionInsert("hdb-unread", "");
    expect(
      (await sessionList()).find((s) => s.id === "hdb-unread")?.unread,
    ).toBe(0);

    await sessionSetUnread("hdb-unread", true);
    expect(
      (await sessionList()).find((s) => s.id === "hdb-unread")?.unread,
    ).toBe(1);

    // 改元数据/改名 touch 不覆盖未读态
    await sessionTouch("hdb-unread", "title", "first", 2);
    expect(
      (await sessionList()).find((s) => s.id === "hdb-unread")?.unread,
    ).toBe(1);

    await sessionSetUnread("hdb-unread", false);
    expect(
      (await sessionList()).find((s) => s.id === "hdb-unread")?.unread,
    ).toBe(0);
  });

  test("session_touch 不复活已归档的辅助会话（普通会话仍自动解除归档）", async () => {
    await sessionInsert("hdb-side-arch", "", {
      kind: "side_chat",
      parentSession: "parent",
    });
    await sessionSetArchived("hdb-side-arch", true);
    await sessionTouch("hdb-side-arch", "t", "t", 1);
    let listed = await sessionList();
    expect(listed.find((s) => s.id === "hdb-side-arch")?.archived).toBe(1);

    await sessionInsert("hdb-normal-arch", "");
    await sessionSetArchived("hdb-normal-arch", true);
    await sessionTouch("hdb-normal-arch", "t", "t", 1);
    listed = await sessionList();
    expect(listed.find((s) => s.id === "hdb-normal-arch")?.archived).toBe(0);
  });
});

describe("local mode: credentials", () => {
  test("set/get/list/delete roundtrip", async () => {
    await credentialSet("prov-h1", "sk-1");
    expect(await credentialGet("prov-h1")).toEqual({ apiKey: "sk-1" });
    // 覆盖更新
    await credentialSet("prov-h1", "sk-2");
    expect((await credentialGet("prov-h1"))?.apiKey).toBe("sk-2");
    expect(await credentialList()).toContain("prov-h1");
    await credentialDelete("prov-h1");
    expect(await credentialGet("prov-h1")).toBeNull();
    expect(await credentialList()).not.toContain("prov-h1");
  });
});

describe("local mode: custom providers", () => {
  test("upsert/get/enabled/list/delete", async () => {
    await customProviderUpsert({
      id: "cp-h1",
      name: "H1",
      baseUrl: "https://h1.io",
      models: JSON.stringify([{ id: "m" }]),
      api: "openai-chat",
    });
    const row = await customProviderGet("cp-h1");
    expect(row?.enabled).toBe(true);
    expect(row?.baseUrl).toBe("https://h1.io");

    await customProviderSetEnabled("cp-h1", false);
    expect((await customProviderGet("cp-h1"))?.enabled).toBe(false);
    expect((await customProvidersList()).find((r) => r.id === "cp-h1")?.enabled).toBe(false);

    await customProviderDelete("cp-h1");
    expect(await customProviderGet("cp-h1")).toBeNull();
  });
});

describe("local mode: models table", () => {
  test("replace writes rows, list reads them back", async () => {
    await modelsReplace("prov-hm", [{ modelId: "a", enabled: true, contextWindow: 123 }]);
    const rows = await modelsAll();
    const found = rows.find((r) => r.provider === "prov-hm" && r.modelId === "a");
    expect(found?.contextWindow).toBe(123);
    expect(found?.enabled).toBe(true);
  });
});

describe("host mode: host_query RPC", () => {
  const captured: string[] = [];
  let origWrite: typeof process.stdout.write;

  beforeAll(() => {
    origWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
      captured.push(String(c));
      return true;
    };
    initHostTransport();
  });

  afterAll(() => {
    (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
      origWrite as unknown as (c: unknown) => boolean;
    resetStorageForTest();
  });

  test("query writes host_query lines and resolves on host_result", async () => {
    captured.length = 0;
    const promise = sessionGet("hq-1");
    // 让微任务跑完，确保 stdout.write 已发生
    await new Promise((r) => setTimeout(r, 5));

    expect(captured.length).toBe(1);
    const sent = JSON.parse(captured[0]) as Record<string, unknown>;
    expect(sent.type).toBe("host_query");
    expect(sent.kind).toBe("session_get");
    expect(sent.params).toEqual({ sessionId: "hq-1" });
    expect(String(sent.id)).toMatch(/^hq-\d+$/);

    // 模拟宿主回写（补齐 SessionPrefsRow 全字段，让断言按完整行类型对齐）
    const row = { cwd: "d:/x", title: "", kind: "", parentSession: "", mode: null, approvalLevel: null, modelProvider: null, modelId: null, thinkingLevel: null, designTheme: null, appMode: null, goalMaxTurns: null, goalAcceptanceMode: null, goalMaxDuration: null, projectId: null };
    expect(resolveHostResult({ type: "host_result", id: sent.id, ok: true, data: row })).toBe(true);
    await expect(promise).resolves.toEqual(row);
  });

  test("error host_result rejects", async () => {
    const promise = sessionGet("hq-2");
    await new Promise((r) => setTimeout(r, 5));
    const sent = JSON.parse(captured[captured.length - 1]) as { id: string };
    resolveHostResult({ type: "host_result", id: sent.id, ok: false, error: "boom" });
    await expect(promise).rejects.toThrow("boom");
  });

  test("unmatched host_result is swallowed", () => {
    expect(resolveHostResult({ type: "host_result", id: "nope", ok: true, data: null })).toBe(true);
    expect(resolveHostResult({ type: "other" })).toBe(false);
  });

  test("abort signal writes host_cancel and rejects immediately", async () => {
    captured.length = 0;
    const ac = new AbortController();
    const promise = hostToolCall("bash", ".", { command: "sleep 60" }, ac.signal);
    await new Promise((r) => setTimeout(r, 5));
    const sent = JSON.parse(captured[0]) as { type: string; id: string; kind: string };
    expect(sent.type).toBe("host_query");
    expect(sent.kind).toBe("tool");

    ac.abort();
    await expect(promise).rejects.toThrow();
    const cancel = JSON.parse(captured[1]) as { type: string; id: string };
    expect(cancel.type).toBe("host_cancel");
    expect(cancel.id).toBe(sent.id);
    // 请求已被移除：宿主迟到回执应被吞掉（Rust 侧收到 host_cancel 后杀进程树）
    expect(resolveHostResult({ type: "host_result", id: sent.id, ok: true, data: {} })).toBe(true);
    expect(captured.filter((l) => JSON.parse(l).type === "host_cancel").length).toBe(1);
  });

  test("already-aborted signal rejects without sending", async () => {
    captured.length = 0;
    const ac = new AbortController();
    ac.abort();
    await expect(hostToolCall("read", ".", { file_path: "x" }, ac.signal)).rejects.toThrow();
    expect(captured.length).toBe(0);
  });
});

describe("local mode: kv", () => {
  // 前面的 host mode 用例结束后 transport 已被 reset，这里重新挂回本地库
  beforeAll(() => {
    initLocalStorage(path.join(tmp, "state.db"));
  });

  test("set/get roundtrip, missing key returns null", async () => {
    expect(await kvGet("no-such-key")).toBeNull();
    await kvSet("test.kv", JSON.stringify({ a: 1 }));
    expect(await kvGet("test.kv")).toEqual({ value: JSON.stringify({ a: 1 }) });
    await kvSet("test.kv", "second");
    expect(await kvGet("test.kv")).toEqual({ value: "second" });
  });
});

describe("local mode: knowledge_refs", () => {
  beforeAll(() => {
    initLocalStorage(path.join(tmp, "state.db"));
  });

  test("按 session 去重记录、统计与回查", async () => {
    await sessionInsert("sess-refs", "/work/refs");
    await knowledgeRefsRecord({
      sessionId: "sess-refs",
      source: "library",
      scopeId: "/lib",
      path: "a.md",
    });
    await knowledgeRefsRecord({
      sessionId: "sess-refs",
      source: "library",
      scopeId: "/lib",
      path: "a.md",
      ts: 1234,
    });
    await knowledgeRefsRecord({
      sessionId: "sess-other",
      source: "library",
      scopeId: "/lib",
      path: "a.md",
    });
    const stat = await knowledgeRefsStats({
      source: "library",
      scopeId: "/lib",
      path: "a.md",
    });
    expect(stat.count).toBe(2);
    // 第二次记录显式 ts，另一次用当前时间；MAX 至少是显式值
    expect(stat.lastTs).toBeGreaterThanOrEqual(1234);
    const rows = await knowledgeRefsForPath({
      source: "library",
      scopeId: "/lib",
      path: "a.md",
    });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.sessionId).sort()).toEqual([
      "sess-other",
      "sess-refs",
    ]);

    // 删除会话：该任务的使用记录一并清掉，统计只剩仍存在的会话
    await sessionDelete("sess-other");
    const afterDelete = await knowledgeRefsStats({
      source: "library",
      scopeId: "/lib",
      path: "a.md",
    });
    expect(afterDelete.count).toBe(1);
  });
});

describe("local mode: artifact_search LIKE 转义", () => {
  beforeAll(() => {
    initLocalStorage(path.join(tmp, "state.db"));
  });

  test("% 按字面量匹配，不会变成匹配全部文件的通配符", async () => {
    await searchArtifactsUpsert("kb-like", [
      { rel: "100%.md", name: "100%.md", preview: "", searchText: "" },
      { rel: "other.md", name: "other.md", preview: "", searchText: "" },
    ]);
    const hits = await artifactSearch("kb-like", "%", 10);
    expect(hits.hits.map((h) => h.rel)).toEqual(["100%.md"]);
    // 第二遍仍要正确：catch 带 g 正则 lastIndex 残留导致的偶发失效
    const again = await artifactSearch("kb-like", "%", 10);
    expect(again.hits.map((h) => h.rel)).toEqual(["100%.md"]);
    await searchArtifactsDelete("kb-like");
  });
});

describe("toolRpcTimeoutMs：bash yield 与 task_output waitMs 预算", () => {
  test("默认 15s + slack；env 可覆写；显式 timeout / waitMs 均钳制上限", () => {
    const previous = process.env.PI_BASH_YIELD_MS;
    try {
      delete process.env.PI_BASH_YIELD_MS;
      expect(toolRpcTimeoutMs("bash", {})).toBe(30_000);
      process.env.PI_BASH_YIELD_MS = "2000";
      expect(toolRpcTimeoutMs("bash", {})).toBe(17_000);
      expect(toolRpcTimeoutMs("bash", { timeout: 9_999_999 })).toBe(615_000);
      expect(toolRpcTimeoutMs("task_output", {})).toBe(15_000);
      expect(toolRpcTimeoutMs("task_output", { waitMs: 30_000 })).toBe(45_000);
      expect(toolRpcTimeoutMs("task_output", { waitMs: 99_999_999 })).toBe(45_000);
    } finally {
      if (previous === undefined) delete process.env.PI_BASH_YIELD_MS;
      else process.env.PI_BASH_YIELD_MS = previous;
    }
  });
});
