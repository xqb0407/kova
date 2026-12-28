/**
 * 命名隧道（自定义固定域名）测试：
 * - Token 解析（base64 / base64url / 空白容忍 / 各类非法格式中文报错）
 * - 域名清洗与校验（协议/尾斜杠/大小写清洗；拒绝端口、路径、通配符、trycloudflare）
 * - 本地 config.yml 生成（指向当前端口、无 YAML 注入、token 不进 YAML）
 * - 日志脱敏（token 原文 / 去填充 / token= 参数）
 * - 本地回源中继真实转发（动态网关端口跟随 + 网关未运行回 502）
 * - tunnel.ts 真实 SQLite kv + 真实 secret 加密 IPC：密文落盘、状态接口无 token 字段、
 *   留空保留 token、渲染层通用 kv_set 拒写 tunnel.named.tokenEnc、临时 token 文件权限 0600 与清理。
 *
 * 注意：绝不用 mock.module 替换项目内模块（进程级全局，会污染后续 uhp-server 等测试文件）。
 * 只对 electron 包入口补最小具名导出（与目录内其它测试同款空壳），结束后复位测试 DB 与隧道。
 */
import { afterAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(tmpdir(), "kova-tunnel-named-"));
const prevDataDir = process.env.KOVA_DATA_DIR;
const prevLogLevel = process.env.KOVA_LOG_LEVEL;
process.env.KOVA_DATA_DIR = tmp;
process.env.KOVA_LOG_LEVEL = "off";

mock.module("electron", () => ({
  app: {
    isPackaged: false,
    getPath: () => tmp,
    getAppPath: () => tmp,
    getName: () => "KovaTest",
    setName: () => {},
    setPath: () => {},
  },
  shell: { openPath: async () => "", openExternal: async () => {} },
  // 注意：不覆盖 safeStorage！其它钥匙串测试（secret-keychain-*.test.ts）会在自己的测试里
  // 设置各自的 safeStorage mock；本文件只测本地密钥文件回退路径（initSecretCipher 在非 Electron
  // 运行时 require("electron").safeStorage 为 undefined 时自动走 0600 master.key 分支）。
}));

const { openDb } = await import("../main/db");
const { __setDbForTests, kvGet } = await import("../main/store");
const testDb = openDb(":memory:");
testDb.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
__setDbForTests(testDb);

const {
  parseTunnelToken,
  normalizeHostname,
  buildNamedTunnelConfig,
  redactTunnelLog,
  startLoopbackRelay,
} = await import("../main/tunnel-named");
const { isNamedTunnelReadyLine, setupTunnelCommands, stopNow, __setGatewayPortResolverForTests } = await import("../main/tunnel");
const { initSecretCipher, decrypt, __resetSecretCipherForTests } = await import("../main/secret");
const { isAesCiphertext } = await import("../main/secret-crypto");
const { assertRendererWritableKvKey } = await import("../main/computer/kv-key");

let gatewayPortMock: number | null = null;
__setGatewayPortResolverForTests(() => gatewayPortMock);

function makeToken(tid = "11111111-2222-4333-8444-555555555555", secret = "c2VjcmV0LXZhbHVlLTEyMzQ1Njc4OTA"): string {
  return Buffer.from(JSON.stringify({ a: "acct-tag-abcdef", t: tid, s: secret }), "utf8").toString("base64");
}

afterAll(() => {
  stopNow();
  __setGatewayPortResolverForTests(null);
  // 复位 secret 模块的全局主密钥（避免后续测试继承本沙箱密钥却指向其它 dataDir）
  __resetSecretCipherForTests();
  __setDbForTests(null);
  testDb.close();
  // 不 rmSync 根目录 tmp：uhp-server.test.ts 在模块加载期把 KOVA_DATA_DIR 快照为 workspaceRoot，
  // 删目录会让后续加载/同进程测试找不到根目录。tmp 交给系统 /tmp 回收。
  if (prevDataDir === undefined) delete process.env.KOVA_DATA_DIR;
  else process.env.KOVA_DATA_DIR = prevDataDir;
  if (prevLogLevel === undefined) delete process.env.KOVA_LOG_LEVEL;
  else process.env.KOVA_LOG_LEVEL = prevLogLevel;
});

describe("tunnel-named 纯函数", () => {
  test("parseTunnelToken 解析标准 base64、base64url 与首尾空白", () => {
    const raw = makeToken("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    const p1 = parseTunnelToken(raw);
    expect(p1.tunnelId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(p1.accountTag).toBe("acct-tag-abcdef");

    const urlSafe = raw.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(parseTunnelToken(`  ${urlSafe}\n`).tunnelId).toBe(p1.tunnelId);
  });

  test("parseTunnelToken 对非法输入抛出可读中文错误", () => {
    expect(() => parseTunnelToken("")).toThrow(/不能为空/);
    expect(() => parseTunnelToken("not valid base64!!!")).toThrow(/格式不正确|解析失败/);
    expect(() => parseTunnelToken(Buffer.from("hello world").toString("base64"))).toThrow(/解析失败/);
    const noT = Buffer.from(JSON.stringify({ a: "x", s: "y" })).toString("base64");
    expect(() => parseTunnelToken(noT)).toThrow(/隧道 ID/);
    const noS = Buffer.from(JSON.stringify({ t: "11111111-2222-3333-4444-555555555555" })).toString("base64");
    expect(() => parseTunnelToken(noS)).toThrow(/密钥/);
  });

  test("normalizeHostname 清洗协议/尾斜杠/大小写，拒绝端口、路径、通配符与快速隧道域名", () => {
    expect(normalizeHostname("  HTTPS://Kova.Example.com/ ")).toBe("kova.example.com");
    expect(normalizeHostname("http://sub.a-b.example.co.uk")).toBe("sub.a-b.example.co.uk");
    expect(() => normalizeHostname("")).toThrow(/不能为空/);
    expect(() => normalizeHostname("kova.example.com:8787")).toThrow(/不能包含端口/);
    expect(() => normalizeHostname("https://kova.example.com/path")).toThrow(/不能包含路径/);
    expect(() => normalizeHostname("*.example.com")).toThrow(/通配符/);
    expect(() => normalizeHostname("abc.trycloudflare.com")).toThrow(/快速隧道/);
    expect(() => normalizeHostname("localhost")).toThrow(/完整域名/);
    expect(() => normalizeHostname("bad_host.example.com")).toThrow(/不合法/);
    expect(() => normalizeHostname("kova.example.123")).toThrow(/顶级后缀/);
  });

  test("buildNamedTunnelConfig 生成合法 YAML 且端口取传入实际端口，token 不进文件", () => {
    const token = makeToken();
    const tid = parseTunnelToken(token).tunnelId;
    const yaml = buildNamedTunnelConfig({ tunnelId: tid, hostname: "Kova.Example.com", servicePort: 43210 });
    expect(yaml).toContain(`tunnel: "${tid}"`);
    expect(yaml).toContain('hostname: "kova.example.com"');
    expect(yaml).toContain('service: "http://127.0.0.1:43210"');
    expect(yaml).toContain('service: "http_status:404"');
    expect(yaml).not.toContain(token);
  });

  test("redactTunnelLog 抹掉 token 原文、去填充形式与 token= 参数", () => {
    const tok = makeToken() + "==";
    const text = `run failed for ${tok} (alt ${tok.replace(/=+$/, "")}) args token=${tok}`;
    const redacted = redactTunnelLog(text, tok);
    expect(redacted).not.toContain(tok.replace(/=+$/, ""));
    expect(redacted).not.toContain(tok);
    expect(redacted).toContain("[REDACTED]");

    expect(isNamedTunnelReadyLine("2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0 location=SJC")).toBe(true);
    expect(isNamedTunnelReadyLine("2026-01-01T00:00:00Z INF Starting tunnel tunnelID=abc")).toBe(false);
  });

  test("startLoopbackRelay 实时跟随网关端口转发 HTTP，网关停止时回 502，关闭后释放", async () => {
    const srv1 = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("backend-one");
    });
    await new Promise<void>((r) => srv1.listen(0, "127.0.0.1", r));
    const backendPort = (srv1.address() as { port: number }).port;

    let currentGw: number | null = backendPort;
    const relay = await startLoopbackRelay(23400, () => currentGw);
    try {
      const r1 = await fetch(`http://127.0.0.1:${relay.port}/hello`, { headers: { connection: "close" } });
      expect(r1.status).toBe(200);
      expect(await r1.text()).toBe("backend-one");

      // 模拟网关换端口：先关掉旧网关的全部连接（真实网关重启行为），
      // 新连接到达中继时即按新的 currentGw 拨号，无需改中继端口或后台配置
      const srv2 = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("backend-two");
      });
      await new Promise<void>((r) => srv2.listen(0, "127.0.0.1", r));
      currentGw = (srv2.address() as { port: number }).port;
      srv1.closeAllConnections();

      const r2 = await fetch(`http://127.0.0.1:${relay.port}/hello`, { headers: { connection: "close" } });
      expect(await r2.text()).toBe("backend-two");
      srv2.closeAllConnections();
      srv2.close();

      currentGw = null;
      const r3 = await fetch(`http://127.0.0.1:${relay.port}/hello`, { headers: { connection: "close" } });
      expect(r3.status).toBe(502);
    } finally {
      relay.close();
      srv1.closeAllConnections();
      srv1.close();
    }
  });

  test("startLoopbackRelay 客户端半关闭写端后仍能收到完整响应（不截断）", async () => {
    const net = await import("node:net");
    const payload = "X".repeat(256 * 1024); // 256KB，足以暴露半关闭提前 destroy 造成的截断
    const httpSrv = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(Buffer.byteLength(payload)) });
      res.end(payload);
    });
    await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
    const gwPort = (httpSrv.address() as { port: number }).port;
    const relay = await startLoopbackRelay(23600, () => gwPort);
    try {
      const received = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection(relay.port, "127.0.0.1");
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => { sock.destroy(); reject(new Error("half-close response timeout")); }, 4000);
        sock.on("connect", () => {
          sock.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
          // 关键：客户端发完请求立即半关闭写端（closeWrite）
          sock.end();
        });
        sock.on("data", (d) => chunks.push(Buffer.from(d)));
        sock.on("end", () => {
          clearTimeout(timer);
          resolve(Buffer.concat(chunks).toString("utf8"));
        });
        sock.on("error", (e) => { clearTimeout(timer); reject(e); });
      });
      expect(received.endsWith(payload)).toBe(true);
    } finally {
      relay.close();
      httpSrv.closeAllConnections();
      httpSrv.close();
    }
  });
});

describe("tunnel.ts 配置持久化与进程契约", () => {
  const handlers = new Map<string, (a?: unknown) => Promise<Record<string, unknown>>>();
  setupTunnelCommands((name, fn) => handlers.set(name, fn));
  const call = async (name: string, args?: unknown) => handlers.get(name)!(args) as Promise<Record<string, any>>;

  test("save_named_config 加密落盘、状态不含 token、留空保留 token、通用 kv_set 拒写密文键", async () => {
    await initSecretCipher(tmp);
    const token = makeToken("123e4567-e89b-42d3-a456-426614174000");
    const st1 = await call("pi_tunnel_save_named_config", {
      hostname: "https://Kova.MyDomain.com/",
      token,
      setActive: true,
    });
    expect(st1.mode).toBe("named");
    expect(st1.namedHostname).toBe("kova.mydomain.com");
    expect(st1.hasToken).toBe(true);
    expect(st1.namedUrl).toBe("https://kova.mydomain.com");
    expect(st1.relayServiceUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // kv 里存的是 aes:v1: 密文，任何 kv 值都不含明文 token
    const stored = kvGet("tunnel.named.tokenEnc")!;
    expect(stored).toBeTruthy();
    expect(isAesCiphertext(stored)).toBe(true);
    for (const row of testDb.prepare("SELECT value FROM kv").all() as { value: string }[]) {
      expect(row.value).not.toContain(token);
    }
    expect(decrypt(stored)).toEqual({ ok: true, value: token });
    expect(JSON.stringify(st1)).not.toContain(token);

    // token 留空保存新域名：保留原 token
    const st2 = await call("pi_tunnel_save_named_config", { hostname: "new.mydomain.com", token: "" });
    expect(st2.namedHostname).toBe("new.mydomain.com");
    expect(st2.hasToken).toBe(true);
    expect(kvGet("tunnel.named.tokenEnc")).toBe(stored);

    // 非法输入拒绝且不改写已有配置
    const expectReject = async (p: Promise<unknown>, re: RegExp) => {
      let msg = "";
      try {
        await p;
      } catch (e) {
        msg = e instanceof Error ? e.message : String(e);
      }
      expect(msg).toMatch(re);
    };
    await expectReject(call("pi_tunnel_save_named_config", { hostname: "ok.example.com", token: "garbage" }), /Token/);
    await expectReject(call("pi_tunnel_save_named_config", { hostname: "bad:123", token: "" }), /端口/);
    expect(kvGet("tunnel.named.hostname")).toBe("new.mydomain.com");

    // 清除 token 后 hasToken=false
    const st3 = await call("pi_tunnel_clear_token");
    expect(st3.hasToken).toBe(false);
    expect(kvGet("tunnel.named.tokenEnc")).toBeNull();

    // 渲染层通用 kv_set 禁止直写密文键
    expect(() => assertRendererWritableKvKey("tunnel.named.tokenEnc")).toThrow(/kv-key-protected/);
    assertRendererWritableKvKey("normal.key");

    // 切回 quick 模式不影响已存域名配置
    const st4 = await call("pi_tunnel_set_mode", { mode: "quick" });
    expect(st4.mode).toBe("quick");
  });

  test("命名隧道真实子进程契约：argv 无 token、文件权限 0600、config 端口等于网关端口、脱敏、停止清理临时文件", async () => {
    const binDir = mkdtempSync(path.join(tmpdir(), "kova-fake-cf-"));
    const fakeBin = path.join(binDir, "cloudflared");
    const argsDump = path.join(binDir, "args.txt");
    const tokenPathDump = path.join(binDir, "tokenpath.txt");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > "${argsDump}"`,
        'prev=""; for i in "$@"; do prev="$i"; done',
        `printf '%s' "$prev" > "${tokenPathDump}"`,
        // 故意在 stderr 里回显 token 文件内容，验证管道日志脱敏
        'printf "INF Registered tunnel connection token=%s\\n" "$(cat "$prev")" >&2',
        "sleep 30",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    try {
      await call("pi_tunnel_set_binary", { path: fakeBin });
      gatewayPortMock = 45678;
      const token = makeToken("99999999-8888-4777-8666-555555555555");
      await call("pi_tunnel_save_named_config", { hostname: "fixed.example.com", token, setActive: false });

      const st = await call("pi_tunnel_start", { mode: "named" });
      expect(st.state).toBe("starting");
      expect(st.url).toBe("https://fixed.example.com");

      let ready = false;
      for (let i = 0; i < 50; i++) {
        const cur = await call("pi_tunnel_status");
        if (cur.state === "running") {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(ready).toBe(true);
      const running = await call("pi_tunnel_status");
      expect(running.url).toBe("https://fixed.example.com");

      const argvLines = readFileSync(argsDump, "utf8").trim().split("\n");
      expect(argvLines[0]).toBe("tunnel");
      expect(argvLines).toContain("--config");
      expect(argvLines).toContain("--token-file");
      expect(argvLines).not.toContain("--url");
      expect(argvLines.some((l) => l.includes(token))).toBe(false);

      const tokenFilePath = readFileSync(tokenPathDump, "utf8").trim();
      expect(existsSync(tokenFilePath)).toBe(true);
      expect(statSync(tokenFilePath).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(tokenFilePath)).mode & 0o777).toBe(0o700);
      expect(readFileSync(tokenFilePath, "utf8").trim()).toBe(token);
      const configText = readFileSync(path.join(path.dirname(tokenFilePath), "config.yml"), "utf8");
      expect(configText).toContain(`service: "http://127.0.0.1:${gatewayPortMock}"`);
      expect(configText).not.toContain(token);

      // 日志脱敏：子进程 stderr 主动回显了 token 文件内容，logTail 也绝不能出现 token
      expect(JSON.stringify(running.logTail)).not.toContain(token.replace(/=+$/, ""));
      expect(JSON.stringify(running.logTail)).toContain("[REDACTED]");

      // 停止后临时目录被删除
      const tokenDir = path.dirname(tokenFilePath);
      await call("pi_tunnel_stop");
      expect(existsSync(tokenDir)).toBe(false);
      const rootDir = path.join(tmp, "tunnel");
      const leftRuns = existsSync(rootDir) ? readdirSync(rootDir).filter((n) => n.startsWith("run-")) : [];
      expect(leftRuns).toEqual([]);
    } finally {
      stopNow();
      gatewayPortMock = null;
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test("启动与停止并发竞态：start 未完成时调用 stop，隧道不得复活、不得残留 token 文件", async () => {
    const binDir = mkdtempSync(path.join(tmpdir(), "kova-race-cf-"));
    const fakeBin = path.join(binDir, "cloudflared");
    const spawnMark = path.join(binDir, "spawned.txt");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        `echo spawned >> "${spawnMark}"`,
        "sleep 30",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    try {
      await call("pi_tunnel_set_binary", { path: fakeBin });
      const token = makeToken("88888888-7777-4666-8555-444444444444");
      gatewayPortMock = 45680;
      await call("pi_tunnel_save_named_config", { hostname: "race.example.com", token, setActive: false });

      // 连续触发多次并发 start 和穿插 stop：模拟用户在启动中反复点开关、或退出时并发 stopNow
      for (let i = 0; i < 5; i++) {
        const pending = call("pi_tunnel_start", { mode: "named" }).catch(() => undefined);
        stopNow(); // 同步停止（同退出/网关停止路径）
        await pending;
        const after = await call("pi_tunnel_status");
        expect(after.state).toBe("stopped");
        expect(after.url).toBeNull();
      }
      // 再直接测 start 与 stop 同一 tick 触发
      const p1 = call("pi_tunnel_start", { mode: "named" }).catch(() => undefined);
      const p2 = call("pi_tunnel_stop");
      await Promise.all([p1, p2]);
      await new Promise((r) => setTimeout(r, 300));
      const finalSt = await call("pi_tunnel_status");
      expect(finalSt.state).toBe("stopped");
      expect(finalSt.url).toBeNull();
      // 过期的 start 不得把持久化开关 tunnel.enabled 重新写成 true
      expect(kvGet("tunnel.enabled")).toBeNull();
      expect(existsSync(spawnMark)).toBe(false); // 被停止拦下时绝不该 spawn 子进程

      const rootDir = path.join(tmp, "tunnel");
      const leftRuns = existsSync(rootDir) ? readdirSync(rootDir).filter((n) => n.startsWith("run-")) : [];
      expect(leftRuns).toEqual([]);
    } finally {
      stopNow();
      gatewayPortMock = null;
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test("命名隧道 Token 被云端拒绝：连续注册失败达到阈值后转 error，保留中文原因且不被 exit 回调覆盖", async () => {
    const { isNamedTunnelRegErrorLine } = await import("../main/tunnel");
    expect(isNamedTunnelRegErrorLine('INF Register tunnel error from server side error="Failed to get tunnel"')).toBe(true);
    expect(isNamedTunnelRegErrorLine("INF Registered tunnel connection")).toBe(false);

    const binDir = mkdtempSync(path.join(tmpdir(), "kova-regerr-cf-"));
    const fakeBin = path.join(binDir, "cloudflared");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        'echo "ERR Register tunnel error from server side connIndex=0" >&2',
        "sleep 0.05",
        'echo "ERR Register tunnel error from server side connIndex=0" >&2',
        "sleep 0.05",
        'echo "ERR Register tunnel error from server side connIndex=0" >&2',
        "sleep 60",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    try {
      await call("pi_tunnel_set_binary", { path: fakeBin });
      const token = makeToken("77777777-6666-4555-8444-333333333333");
      gatewayPortMock = 45681;
      await call("pi_tunnel_save_named_config", { hostname: "revoked.example.com", token, setActive: true });

      let st: any = null;
      for (let i = 0; i < 60; i++) {
        st = await call("pi_tunnel_status");
        if (st.state === "error") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(st.state).toBe("error");
      // 再等超过 exit 的 150ms 延迟回调窗口，确认原因没被英文退出文案覆盖
      await new Promise((r) => setTimeout(r, 350));
      const stAfter = await call("pi_tunnel_status");
      expect(stAfter.state).toBe("error");
      expect(stAfter.error).toContain("Token");
      expect(stAfter.error).not.toContain("exited unexpectedly");
      expect(stAfter.url).toBeNull();

      // clear_token 后：tunnel.enabled 也应被清掉，重启后不会因缺 token 自动报错
      const cleared = await call("pi_tunnel_clear_token");
      expect(cleared.hasToken).toBe(false);
      expect(kvGet("tunnel.enabled")).toBeNull();
    } finally {
      stopNow();
      gatewayPortMock = null;
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test("前置校验失败不中断原本正在运行的隧道", async () => {
    // 先用常驻假二进制起一条 quick 隧道（running）
    const binDir = mkdtempSync(path.join(tmpdir(), "kova-keep-cf-"));
    const fakeBin = path.join(binDir, "cloudflared");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        'if [ "$2" = "--url" ]; then echo "https://alive-123.trycloudflare.com" >&2; fi',
        "sleep 60",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    try {
      await call("pi_tunnel_set_binary", { path: fakeBin });
      gatewayPortMock = 45682;
      await call("pi_tunnel_save_named_config", {
        hostname: "live.example.com",
        token: makeToken("66666666-5555-4444-8333-222222222222"),
        setActive: false,
      });
      await call("pi_tunnel_set_mode", { mode: "quick" });
      await call("pi_tunnel_start", { mode: "quick" });
      let q: any = null;
      for (let i = 0; i < 40; i++) {
        q = await call("pi_tunnel_status");
        if (q.state === "running") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(q.state).toBe("running");

      // 在隧道正常时让命名隧道前置校验失败（把二进制路径设成不存在的文件）
      await expectReject(call("pi_tunnel_set_binary", { path: path.join(binDir, "nonexistent") }), /is not a file/);
      // 用另一个有效的假路径触发 start 时的二进制不存在校验：
      // 临时改 mode 到 named 并清 token 后点 start → 前置 Token 校验抛错，原 quick 隧道应仍在跑
      await call("pi_tunnel_clear_token"); // 这会停 named，不影响 activeMode 为 quick 的运行实例
      const stillRunning = await call("pi_tunnel_status");
      expect(stillRunning.state).toBe("running");
      expect(stillRunning.url).toBe("https://alive-123.trycloudflare.com");

      // start mode=named 缺 token：抛错，但原 quick 进程不被杀、状态不变成 error
      await expectReject(call("pi_tunnel_start", { mode: "named" }), /Token/);
      const afterFail = await call("pi_tunnel_status");
      expect(afterFail.state).toBe("running");
      expect(afterFail.url).toBe("https://alive-123.trycloudflare.com");
    } finally {
      stopNow();
      gatewayPortMock = null;
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  const expectReject = async (p: Promise<unknown>, re: RegExp) => {
    let msg = "";
    try { await p; } catch (e) { msg = e instanceof Error ? e.message : String(e); }
    expect(msg).toMatch(re);
  };
});
