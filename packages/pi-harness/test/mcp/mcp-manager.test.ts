import { describe, test, expect, afterAll, beforeAll } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { join } from "node:path";
import { mcpManager, McpManager, mcpChildEnv, MCP_BACKOFF_BASE_MS, backoffForStreak, MCP_HEALTH_PROBE_INTERVAL_MS } from "../../src/mcp/mcp-manager";
import {
  resetMcpCacheForTest,
  getValidServerMeta,
  getValidTools,
  isToolVisibleToModel,
} from "../../src/mcp/mcp-cache";
import { readMcpAudit } from "../../src/mcp/mcp-audit";
import {
  resolveMcpElicitation,
  cancelPendingMcpElicitations,
} from "../../src/mcp/elicitation";
import {
  ledgerSnapshotForTest,
  rememberThreadSession,
} from "../../src/sessions/pending-interactions";
import type { McpServerDef } from "../../src/mcp/mcp-config";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-mcp-manager-"));
const prevCachePath = process.env.PI_MCP_CACHE_PATH;
const prevSecret = process.env.PI_MCP_TEST_SECRET;
// 审计事件也进临时文件：避免测试写脏用户真实的 ~/.kova/mcp-audit.jsonl
const prevAuditPath = process.env.PI_MCP_AUDIT_PATH;

const FAKE_SERVER = join(import.meta.dir, "..", "fake-mcp-server.mjs");

const stdioDef = (overrides: Partial<McpServerDef> = {}): McpServerDef => ({
  name: "fake",
  transport: "stdio",
  command: process.execPath,
  args: [FAKE_SERVER],
  layer: "system",
  source: "",
  ...overrides,
});

beforeAll(() => {
  process.env.PI_MCP_CACHE_PATH = path.join(tmp, "cache.json");
  process.env.PI_MCP_TEST_SECRET = "should-not-leak";
  process.env.PI_MCP_AUDIT_PATH = path.join(tmp, "audit.jsonl");
});

afterAll(() => {
  mcpManager.disposeAll();
  if (prevCachePath === undefined) delete process.env.PI_MCP_CACHE_PATH;
  else process.env.PI_MCP_CACHE_PATH = prevCachePath;
  if (prevSecret === undefined) delete process.env.PI_MCP_TEST_SECRET;
  else process.env.PI_MCP_TEST_SECRET = prevSecret;
  if (prevAuditPath === undefined) delete process.env.PI_MCP_AUDIT_PATH;
  else process.env.PI_MCP_AUDIT_PATH = prevAuditPath;
});

const freshManager = () => {
  mcpManager.disposeAll();
  resetMcpCacheForTest();
  return mcpManager;
};

describe("stdio 传输（fake server）", () => {
  test("懒连接 + 分页 tools/list + 缓存写入", async () => {
    const mgr = freshManager();
    const def = stdioDef();
    // 未连接前状态 idle
    expect(mgr.statusFor(def).state).toBe("idle");
    const tools = await mgr.ensureConnected(def);
    expect(tools.map((t) => t.name).sort()).toEqual([
      "crash",
      "echo",
      "env_check",
      "fail",
      "page2_a",
      "page2_b",
    ]);
    expect(mgr.statusFor(def).state).toBe("ready");
    expect(mgr.statusFor(def).toolCount).toBe(6);
    // 握手后元数据缓存可独立命中
    expect(getValidTools(def)?.length).toBe(6);
    // 二次调用走已连接路径
    expect(await mgr.ensureConnected(def)).toHaveLength(6);
  });

  test("resources/prompts：能力声明、分页元数据、读取与缓存", async () => {
    const mgr = freshManager();
    const def = stdioDef();
    await mgr.ensureConnected(def);

    const status = mgr.statusFor(def);
    expect(status.capabilities).toEqual({
      resources: true,
      prompts: true,
      tasks: false,
    });
    expect(status.resourceCount).toBe(2);
    expect(status.promptCount).toBe(2);
    expect(status.toolCount).toBe(6);

    const live = mgr.getLiveResources(def);
    expect(live?.resources.map((r) => r.name)).toEqual(["readme", "config"]);
    expect(live?.resourceTemplates[0]?.uriTemplate).toBe("file:///fake/{path}");
    expect(mgr.getLivePrompts(def)?.map((p) => p.name)).toEqual(["summarize", "review"]);

    const resources = await mgr.listResources(def);
    expect(resources.resources[0]?.title).toBe("Fake README");
    const readme = (await mgr.readResource(def, "file:///fake/readme.md?token=secret")) as {
      contents: Array<{ text?: string }>;
    };
    expect(readme.contents[0]?.text).toContain("# Fake");
    await expect(mgr.readResource(def, "file:///fake/missing")).rejects.toThrow(
      "unknown resource",
    );

    const prompts = await mgr.listPrompts(def);
    expect(prompts[0]?.arguments?.[0]).toEqual({
      name: "topic",
      description: "topic to summarize",
      required: true,
    });
    const prompt = (await mgr.getPrompt(def, "summarize", { topic: "MCP" })) as {
      messages: Array<{ content: { text?: string } }>;
    };
    expect(prompt.messages[0]?.content.text).toContain("Summarize MCP");
    await expect(mgr.getPrompt(def, "missing", {})).rejects.toThrow("未提供 prompt");

    // 审计不落 query 里的 token；Prompt 只记名字
    const events = readMcpAudit({ server: def.name, limit: 50 });
    const resourceEvent = events.find((e) => e.kind === "resource_read");
    expect(resourceEvent?.detail).toContain("file:///fake/readme.md");
    expect(resourceEvent?.detail).not.toContain("token=secret");
    expect(events.some((e) => e.kind === "prompt_get" && e.detail === "summarize")).toBe(true);

    // 握手后缓存里同样有完整元数据
    const cached = getValidServerMeta(def);
    expect(cached?.resources.map((r) => r.name)).toEqual(["readme", "config"]);
    expect(cached?.prompts.map((p) => p.name)).toEqual(["summarize", "review"]);
    expect(cached?.capabilities).toEqual({
      resources: true,
      prompts: true,
      tasks: false,
    });
  });

  test("MCP Apps：tool._meta.ui 保留、app-only 工具识别、ui:// 资源原样读取", async () => {
    const mgr = freshManager();
    const def = stdioDef({ name: "app", env: { MCP_FAKE_APP: "1" } });
    const tools = await mgr.ensureConnected(def);
    const appEcho = tools.find((tool) => tool.name === "app_echo");
    expect(appEcho?.ui).toEqual({
      resourceUri: "ui://fake/app.html",
      visibility: ["model", "app"],
    });
    const appOnly = tools.find((tool) => tool.name === "app_refresh");
    expect(appOnly?.ui?.visibility).toEqual(["app"]);
    expect(isToolVisibleToModel(appOnly!)).toBe(false);
    // 缓存（重启后可回放）同样保留 ui 元数据
    expect(getValidTools(def)?.find((tool) => tool.name === "app_echo")?.ui).toMatchObject({
      resourceUri: "ui://fake/app.html",
    });
    const raw = (await mgr.readResource(def, "ui://fake/app.html")) as {
      contents: Array<{
        mimeType?: string;
        text?: string;
        _meta?: { version?: number };
      }>;
    };
    expect(raw.contents[0]?.mimeType).toContain("text/html");
    expect(raw.contents[0]?.text).toContain("Fake MCP App");
    expect(raw.contents[0]?._meta).toMatchObject({ version: 1 });
    // CSP/权限按 MCP Apps 惯例挂在资源定义上（resources/list），不在 contents：
    // 读取原始 contents 时 ui 为空是正常的，宿主要从清单合并（协议测试覆盖）
    const snapshot = await mgr.listResources(def);
    const appResource = snapshot.resources.find(
      (resource) => resource.uri === "ui://fake/app.html",
    );
    expect(appResource?._meta?.ui).toMatchObject({
      csp: { connectDomains: ["https://api.example.com"] },
    });
  });

  test("elicitation：form 映射到 Question 并按 schema 回传", async () => {
    const mgr = freshManager();
    const def = stdioDef({ name: "elicit", env: { MCP_FAKE_ELICIT: "1" } });
    rememberThreadSession("elicit-thread", "elicit-session");
    const pendingCall = mgr.callTool(def, "elicit", {}, undefined, {
      threadId: "elicit-thread",
    });

    const deadline = Date.now() + 5000;
    let interaction: ReturnType<typeof ledgerSnapshotForTest>[number] | undefined;
    while (Date.now() < deadline) {
      interaction = ledgerSnapshotForTest().find(
        (item) =>
          item.kind === "question" &&
          (item.payload as { source?: { server?: string } }).source?.server === "elicit",
      );
      if (interaction) break;
      await Bun.sleep(20);
    }
    expect(interaction).toBeDefined();
    const payload = interaction!.payload as {
      questionId: string;
      questions: Array<{
        title: string;
        freeText?: boolean;
        options?: Array<{ title: string }>;
      }>;
    };
    expect(payload.questions[0]?.title).toContain("Need input");
    expect(payload.questions[0]?.freeText).toBe(true);
    expect(payload.questions[1]?.options?.map((o) => o.title)).toEqual(["Yes", "No"]);

    expect(
      resolveMcpElicitation(payload.questionId, [
        { questionId: "q-0", selectedIds: [], otherText: "Kova" },
        { questionId: "q-1", selectedIds: ["o-0"] },
      ]),
    ).toBe(true);
    const raw = (await pendingCall) as { content: Array<{ text: string }> };
    expect(JSON.parse(raw.content[0]!.text)).toEqual({
      action: "accept",
      content: { name: "Kova", confirm: true },
    });
  });

  test("elicitation：Stop 取消按 cancel 结算，服务器请求不悬挂", async () => {
    const mgr = freshManager();
    const def = stdioDef({ name: "elicit-cancel", env: { MCP_FAKE_ELICIT: "1" } });
    rememberThreadSession("elicit-cancel-thread", "elicit-cancel-session");
    const pendingCall = mgr.callTool(def, "elicit", {}, undefined, {
      threadId: "elicit-cancel-thread",
    });
    const deadline = Date.now() + 5000;
    let interaction: ReturnType<typeof ledgerSnapshotForTest>[number] | undefined;
    while (Date.now() < deadline) {
      interaction = ledgerSnapshotForTest().find(
        (item) =>
          item.kind === "question" &&
          (item.payload as { source?: { server?: string } }).source?.server ===
            "elicit-cancel",
      );
      if (interaction) break;
      await Bun.sleep(20);
    }
    expect(interaction).toBeDefined();
    cancelPendingMcpElicitations("elicit-cancel-thread");
    const raw = (await pendingCall) as { content: Array<{ text: string }> };
    expect(JSON.parse(raw.content[0]!.text)).toEqual({ action: "cancel" });
  });

  test("callTool 成功与白名单拒绝", async () => {
    const mgr = freshManager();
    const def = stdioDef();
    const ok = await mgr.callTool(def, "echo", { text: "hi" });
    const text = (ok as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toBe("echo:hi");
    // 服务器未广播的名字拒绝转发（不直达服务器）
    expect(mgr.callTool(def, "nonexistent", {})).rejects.toThrow("未提供工具");
  });

  test("业务错误（isError）不清连接；传输死亡后自动重连", async () => {
    const mgr = freshManager();
    const def = stdioDef();
    await mgr.ensureConnected(def);
    const state1 = mgr.statusFor(def).state;
    // isError 结果：SDK 会把它作为结果返回（不 throw），连接保持
    await mgr.callTool(def, "fail", {});
    expect(mgr.statusFor(def).state).toBe(state1);
    // crash：服务器退出 → 进行中的调用以错误收场（调用确实未完成），onclose 置 idle
    await expect(mgr.callTool(def, "crash", {})).rejects.toThrow();
    await Bun.sleep(100); // 等 onclose 结算
    expect(mgr.statusFor(def).state).toBe("idle");
    const tools = await mgr.ensureConnected(def);
    expect(tools).toHaveLength(6);
  });

  test("stdio 子进程环境隔离：宿主环境变量不外泄，显式 env 通过", async () => {
    const mgr = freshManager();
    const def = stdioDef({ env: { MCP_FAKE_DECLARED: "yes" } });
    const raw = await mgr.callTool(def, "env_check", {});
    const envState = JSON.parse(
      (raw as { content: Array<{ text: string }> }).content[0].text,
    ) as { declared: string | null; secret: string | null; pathPresent: boolean };
    expect(envState.declared).toBe("yes");
    // PI_MCP_TEST_SECRET 在测试进程里存在，但不得进入子进程
    expect(envState.secret).toBeNull();
    expect(envState.pathPresent).toBe(true);
  });

  test("配置热重载：配置变更断连，未变保持", async () => {
    const mgr = freshManager();
    const def = stdioDef();
    await mgr.ensureConnected(def);
    expect(mgr.statusFor(def).state).toBe("ready");
    // 同配置 applyConfig：连接保持
    mgr.applyConfig([def]);
    expect(mgr.statusFor(def).state).toBe("ready");
    // 配置变更：断连
    mgr.applyConfig([stdioDef({ args: [FAKE_SERVER, "--changed"] })]);
    expect(mgr.statusFor(def).state).toBe("idle");
    // 变更后重连用新配置（fake server 忽略多余参数，仍能握手）
    const tools = await mgr.ensureConnected(stdioDef({ args: [FAKE_SERVER, "--changed"] }));
    expect(tools).toHaveLength(6);
    // 删除：从池中移除
    mgr.applyConfig([]);
    expect(mgr.statusFor(def).state).toBe("idle");
  });
});

describe("退避与上限", () => {
  test("握手失败进入退避，退避期内快速失败", async () => {
    const mgr = freshManager();
    const bad = stdioDef({ name: "bad", command: "definitely-not-a-command-xyz" });
    await expect(mgr.ensureConnected(bad)).rejects.toThrow();
    expect(mgr.statusFor(bad).state).toBe("backoff");
    const t0 = Date.now();
    await expect(mgr.ensureConnected(bad)).rejects.toThrow("退避中");
    expect(Date.now() - t0).toBeLessThan(MCP_BACKOFF_BASE_MS / 2);
  });

  test("连接错误日志：握手失败记录、跨断开保留、teardown 清空", async () => {
    const mgr = freshManager();
    const bad = stdioDef({ name: "logged", command: "definitely-not-a-command-xyz" });
    await expect(mgr.ensureConnected(bad)).rejects.toThrow();
    let lines = mgr.logFor("logged");
    // spawn 失败会同时触发 onerror 与握手 catch，正文相同的短窗口条目已去重
    expect(lines).toHaveLength(1);
    expect(lines[0].message).toContain("definitely-not-a-command-xyz");
    expect(lines[0].at).toBeGreaterThan(0);
    // 退避期内的快速失败不重复记日志（没有新的握手发生）
    await expect(mgr.ensureConnected(bad)).rejects.toThrow("退避中");
    expect(mgr.logFor("logged")).toHaveLength(1);
    // 断开后日志保留（排障场景正是断开后回看）
    mgr.disconnect("logged");
    expect(mgr.logFor("logged")).toHaveLength(1);
    // 进程 teardown（disposeAll）清空
    mgr.disposeAll();
    expect(mgr.logFor("logged")).toHaveLength(0);
  });

  test("空闲回收只作用于 lazy；keep-alive 豁免", async () => {
    const mgr = freshManager();
    const lazyDef = stdioDef({ name: "lazy", idleTimeout: 1000 });
    const keepDef = stdioDef({ name: "keep", lifecycle: "keep-alive", idleTimeout: 1000 });
    await mgr.ensureConnected(lazyDef);
    await mgr.ensureConnected(keepDef);
    // 前推 2 秒再回收
    mgr.reapIdle(Date.now() + 2000);
    expect(mgr.statusFor(lazyDef).state).toBe("idle");
    expect(mgr.statusFor(keepDef).state).toBe("ready");
  });

  test("活跃连接上限按 LRU 驱逐", async () => {
    const mgr = freshManager();
    // 占满上限
    for (let i = 0; i < 16; i++) {
      await mgr.ensureConnected(stdioDef({ name: `s${i}` }));
    }
    expect(mgr.activeCount).toBe(16);
    // 最旧的 s0 被驱逐，新连接成功
    const tools = await mgr.ensureConnected(stdioDef({ name: "extra" }));
    expect(tools).toHaveLength(6);
    expect(mgr.activeCount).toBeLessThanOrEqual(16);
    expect(mgr.statusFor(stdioDef({ name: "s0" })).state).toBe("idle");
  });
});

describe("指数退避曲线", () => {
  test("30s 起步、倍增、5min 封顶", () => {
    expect(backoffForStreak(1)).toBe(30_000);
    expect(backoffForStreak(2)).toBe(60_000);
    expect(backoffForStreak(3)).toBe(120_000);
    expect(backoffForStreak(4)).toBe(240_000);
    expect(backoffForStreak(5)).toBe(300_000);
    expect(backoffForStreak(50)).toBe(300_000);
  });
  test("连续失败退避递增（30s→60s→120s）", async () => {
    const mgr = freshManager();
    const bad = stdioDef({ name: "escalate", command: "definitely-not-a-command-xyz" });
    type EntryInternals = { backoffUntil?: number; failStreak: number; state: string };
    const entry = () =>
      (mgr as unknown as { entries: Map<string, EntryInternals> }).entries.get("escalate")!;

    await expect(mgr.ensureConnected(bad)).rejects.toThrow();
    expect(entry().state).toBe("backoff");
    expect(entry().failStreak).toBe(1);
    expect(entry().backoffUntil! - Date.now()).toBeLessThanOrEqual(30_000 + 200);

    // 放行退避窗口触发第二轮、第三轮（不等真实 30s/60s）
    entry().backoffUntil = 0;
    await expect(mgr.ensureConnected(bad)).rejects.toThrow();
    expect(entry().failStreak).toBe(2);
    const rem2 = entry().backoffUntil! - Date.now();
    expect(rem2).toBeGreaterThan(60_000 - 1000);
    expect(rem2).toBeLessThanOrEqual(60_000 + 200);

    entry().backoffUntil = 0;
    await expect(mgr.ensureConnected(bad)).rejects.toThrow();
    expect(entry().failStreak).toBe(3);
    const rem3 = entry().backoffUntil! - Date.now();
    expect(rem3).toBeGreaterThan(120_000 - 1000);
    expect(rem3).toBeLessThanOrEqual(120_000 + 200);
  });
});

describe("健康检查（probeHealth）", () => {
  test("keep-alive 探测 ping 成功：保持 ready", async () => {
    const mgr = freshManager();
    const def = stdioDef({ name: "hp-ok", lifecycle: "keep-alive" });
    await mgr.ensureConnected(def);
    mgr.probeHealth(Date.now() + MCP_HEALTH_PROBE_INTERVAL_MS);
    await Bun.sleep(300);
    expect(mgr.statusFor(def).state).toBe("ready");
    // 连接仍可用
    const tools = await mgr.callTool(def, "echo", { text: "x" });
    expect(JSON.stringify(tools)).toContain("echo:x");
  });

  test("服务器不支持 ping（-32601）：豁免，不误杀", async () => {
    const mgr = freshManager();
    const def = stdioDef({
      name: "hp-unsupported",
      lifecycle: "keep-alive",
      env: { MCP_FAKE_NO_PING: "1" },
    });
    await mgr.ensureConnected(def);
    mgr.probeHealth(Date.now() + MCP_HEALTH_PROBE_INTERVAL_MS);
    await Bun.sleep(300);
    expect(mgr.statusFor(def).state).toBe("ready");
    // 豁免后二次探测直接跳过（若没豁免会再发一次报错的 ping，行为不变但说明标记生效）
    mgr.probeHealth(Date.now() + 2 * MCP_HEALTH_PROBE_INTERVAL_MS);
    await Bun.sleep(200);
    expect(mgr.statusFor(def).state).toBe("ready");
  });

  test("ping 明确报错：断开 + probe_fail 审计", async () => {
    const mgr = freshManager();
    const def = stdioDef({
      name: "hp-fail",
      lifecycle: "keep-alive",
      env: { MCP_FAKE_PING_ERROR: "1" },
    });
    await mgr.ensureConnected(def);
    mgr.probeHealth(Date.now() + MCP_HEALTH_PROBE_INTERVAL_MS);
    await Bun.sleep(400);
    // 断连即出池：状态回落 idle，下次调用重连
    expect(mgr.statusFor(def).state).toBe("idle");
    const events = readMcpAudit({ server: "hp-fail", limit: 50 });
    expect(events.some((e) => e.kind === "probe_fail" && e.ok === false)).toBe(true);
    expect(events.some((e) => e.kind === "disconnect" && e.detail === "probe_fail")).toBe(true);
  });

  test("lazy 连接不参与探测", async () => {
    const mgr = freshManager();
    const def = stdioDef({ name: "hp-lazy", env: { MCP_FAKE_PING_ERROR: "1" } });
    await mgr.ensureConnected(def);
    mgr.probeHealth(Date.now() + 10 * MCP_HEALTH_PROBE_INTERVAL_MS);
    await Bun.sleep(300);
    expect(mgr.statusFor(def).state).toBe("ready");
  });
});

describe("eager 预连（prewarm）", () => {
  test("eager 后台握手，lazy 不碰", async () => {
    const mgr = freshManager();
    const eagerDef = stdioDef({ name: "pw-eager", lifecycle: "eager" });
    const lazyDef = stdioDef({ name: "pw-lazy" });
    mgr.prewarm([eagerDef, lazyDef]);
    // fire-and-forget：给 spawn+握手留时间
    await Bun.sleep(500);
    expect(mgr.statusFor(eagerDef).state).toBe("ready");
    expect(mgr.statusFor(lazyDef).state).toBe("idle");
  });

  test("warmMissingCatalog：非插件层缺缓存服务器也后台预热", async () => {
    const mgr = freshManager();
    const def = stdioDef({ name: "warm-system" });
    expect(def.layer).toBe("system");
    mgr.warmMissingCatalog([def]);
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && mgr.statusFor(def).state !== "ready") {
      await Bun.sleep(25);
    }
    expect(mgr.statusFor(def).state).toBe("ready");
    expect(mgr.getLiveTools(def)?.length).toBe(6);
  });
});

describe("审计事件联动", () => {
  test("connect/call/disconnect 事件按序落盘", async () => {
    const mgr = freshManager();
    const def = stdioDef({ name: "audit-flow" });
    await mgr.ensureConnected(def);
    await mgr.callTool(def, "echo", { text: "hi" });
    mgr.disconnect("audit-flow", "manual");
    const events = readMcpAudit({ server: "audit-flow", limit: 50 });
    const kinds = events.map((e) => e.kind);
    expect(kinds).toEqual(["connect", "call", "disconnect"]);
    const connect = events[0];
    expect(connect.ok).toBe(true);
    expect(connect.detail).toBe("6 个工具");
    expect(connect.ms).toBeGreaterThan(0);
    expect(events[1].detail).toBe("echo");
    expect(events[2].detail).toBe("manual");
  });

  test("握手失败落 connect_fail（含退避提示）", async () => {
    const mgr = freshManager();
    const bad = stdioDef({ name: "audit-fail", command: "definitely-not-a-command-xyz" });
    await expect(mgr.ensureConnected(bad)).rejects.toThrow();
    const events = readMcpAudit({ server: "audit-fail", limit: 50 });
    const fail = events.find((e) => e.kind === "connect_fail");
    expect(fail).toBeDefined();
    expect(fail!.ok).toBe(false);
    expect(fail!.detail).toContain("下次重试约");
  });
});

describe("streamable HTTP 传输", () => {
  let srv: Server;
  let baseUrl: string;

  beforeAll(async () => {
    srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let m: { id?: unknown; method?: string; params?: { name?: string } };
        try {
          m = JSON.parse(body || "{}");
        } catch {
          m = {};
        }
        const reply = (result: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
        };
        if (m.method === "initialize") {
          reply({
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: {
              name: "fake-http",
              version: "1",
              // 2025-11-25 serverInfo.icons：首项是相对路径（应被过滤），
              // 其余为深色外链与 data URI
              icons: [
                { src: "/relative/icon.png" },
                { src: "https://cdn.example.com/dark.png", theme: "dark", sizes: ["48x48"] },
                { src: "data:image/svg+xml;base64,AAAA" },
              ],
            },
          });
        } else if (m.method === "tools/list") {
          reply({
            tools: [{ name: "ping", description: "p", inputSchema: { type: "object", properties: {} } }],
          });
        } else if (m.method === "tools/call") {
          const seenAuth = req.headers.authorization ?? "";
          reply({ content: [{ type: "text", text: `pong:${seenAuth}` }] });
        } else if (m.id !== undefined) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "nope" } }),
          );
        } else {
          res.writeHead(202);
          res.end();
        }
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`;
  });

  afterAll(() => {
    srv.closeAllConnections?.();
    srv.close();
  });

  test("connect + callTool + headers 透传", async () => {
    const mgr = freshManager();
    const def: McpServerDef = {
      name: "httpfake",
      transport: "http",
      url: baseUrl,
      headers: { Authorization: "Bearer t0k" },
      layer: "system",
      source: "",
    };
    const tools = await mgr.ensureConnected(def);
    expect(tools.map((t) => t.name)).toEqual(["ping"]);
    const raw = await mgr.callTool(def, "ping", {});
    const text = (raw as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toBe("pong:Bearer t0k");
    expect(mgr.statusFor(def).state).toBe("ready");
  });

  test("协议自报图标：握手规整、断开后按配置哈希保留、改配置不串用", async () => {
    const mgr = freshManager();
    const def: McpServerDef = {
      name: "httpfake",
      transport: "http",
      url: baseUrl,
      layer: "system",
      source: "",
    };
    await mgr.ensureConnected(def);
    // 相对路径 src 被过滤，仅保留 http(s)/data 两类；theme 透传
    expect(mgr.statusFor(def).icons).toEqual([
      { src: "https://cdn.example.com/dark.png", theme: "dark" },
      { src: "data:image/svg+xml;base64,AAAA" },
    ]);
    // 空闲回收/手动断开后条目消失，但图标缓存（名字+哈希）仍在
    mgr.disconnect(def.name);
    expect(mgr.statusFor(def).state).toBe("idle");
    expect(mgr.statusFor(def).icons?.[0]?.src).toBe("https://cdn.example.com/dark.png");
    // 配置变更（哈希不同）不沿用旧图标；applyConfig 清掉过期缓存条目
    const edited: McpServerDef = { ...def, url: `${baseUrl}?v=2` };
    expect(mgr.statusFor(edited).icons).toBeUndefined();
    mgr.applyConfig([edited]);
    mgr.disconnect(edited.name);
    expect(mgr.statusFor(edited).icons).toBeUndefined();
  });
});

describe("mcpChildEnv", () => {
  test("只透传声明值", () => {
    expect(mcpChildEnv({ A: "1" })).toEqual({ A: "1" });
    expect(mcpChildEnv(undefined)).toEqual({});
  });
});

describe("Codex 插件 stdio 启动", () => {
  test("cwd / env_vars / PLUGIN_ROOT / PLUGIN_DATA 注入子进程", async () => {
    const root = path.join(tmp, "plugin-root");
    const dataRoot = path.join(tmp, "plugin-data");
    mkdirSync(root, { recursive: true });
    process.env.MCP_FAKE_PASSTHROUGH = "passed";
    const def = stdioDef({
      name: "codex-env",
      layer: "plugin",
      cwd: root,
      envVars: ["MCP_FAKE_PASSTHROUGH"],
      pluginRoot: root,
      pluginDataRoot: dataRoot,
    });
    const mgr = freshManager();
    try {
      const result = (await mgr.callTool(def, "env_check", {})) as {
        content?: Array<{ type: string; text?: string }>;
      };
      const text = result.content?.find((item) => item.type === "text")?.text ?? "{}";
      const parsed = JSON.parse(text) as Record<string, unknown>;
      // macOS 的 /var 是 /private/var 的符号链接：子进程 cwd 会规整
      expect(parsed.cwd).toBe(realpathSync(root));
      expect(parsed.pluginRoot).toBe(root);
      expect(parsed.pluginData).toBe(dataRoot);
      expect(parsed.passthrough).toBe("passed");
    } finally {
      delete process.env.MCP_FAKE_PASSTHROUGH;
      mgr.disposeAll();
    }
  });
});

describe("Codex 插件 node 命令回退", () => {
  test("PATH 中无 node 时回退内置运行时（BUN_BE_BUN=1）", async () => {
    const prevPath = process.env.PATH;
    process.env.PATH = "";
    const def = stdioDef({
      name: "codex-node-fallback",
      layer: "plugin",
      command: "node",
      args: [FAKE_SERVER],
    });
    const mgr = freshManager();
    try {
      const tools = await mgr.ensureConnected(def);
      expect(tools.some((tool) => tool.name === "echo")).toBe(true);
      // 回退会在服务器日志里留一条可解释记录
      expect(mgr.logFor(def.name).some((line) => line.message.includes("回退内置运行时"))).toBe(
        true,
      );
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      mgr.disposeAll();
    }
  });

  test("shell 启动器 PATH 中无 node 时注入内置运行时", async () => {
    if (process.platform === "win32") return;
    const prevPath = process.env.PATH;
    // 子进程 PATH 里只有空目录：sh 内部的 `command -v node` 必须失败，
    // 才会走到软链注入分支。spawn 用 /bin/sh 绝对路径，不受 PATH 影响。
    process.env.PATH = mkdtempSync(join(tmp, "sh-only-"));
    const def = stdioDef({
      name: "codex-shell-fallback",
      layer: "plugin",
      command: "/bin/sh",
      args: ["-c", `exec node ${JSON.stringify(FAKE_SERVER)}`],
    });
    const mgr = freshManager();
    try {
      const tools = await mgr.ensureConnected(def);
      expect(tools.some((tool) => tool.name === "echo")).toBe(true);
      expect(
        mgr.logFor(def.name).some((line) => line.message.includes("shell 启动器注入内置运行时")),
      ).toBe(true);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      mgr.disposeAll();
    }
  });

  test("握手失败把服务器 stderr 尾注带进错误（不再只有 Connection closed）", async () => {
    const script = join(tmp, "stderr-only-server.mjs");
    writeFileSync(
      script,
      'process.stderr.write("missing plugin launcher: scripts/start.sh\\n"); process.exit(1);\n',
    );
    const def = stdioDef({
      name: "codex-stderr-fail",
      layer: "plugin",
      command: process.execPath,
      args: [script],
    });
    const mgr = freshManager();
    try {
      await expect(mgr.ensureConnected(def)).rejects.toThrow(
        /missing plugin launcher: scripts\/start\.sh/,
      );
      expect(mgr.statusFor(def).message).toContain("服务器 stderr");
      expect(
        mgr.logFor(def.name).some((line) => line.message.includes("missing plugin launcher")),
      ).toBe(true);
    } finally {
      mgr.disposeAll();
    }
  });
});
