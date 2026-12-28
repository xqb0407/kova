/**
 * Kova 无 Electron 宿主后端（P0）端到端冒烟。
 *
 * 隔离铁律（对齐 AGENTS.md / e2e-script-isolation.test.ts）：
 *   1. 所有写入全部落在临时沙箱目录（mktemp -d）；
 *   2. 启动后端时同时显式设置 KOVA_DATA_DIR 与 KOVA_CREDENTIALS_FILE（都指向沙箱内）；
 *      绝不触碰真实 ~/.kova/credentials.json；
 *   3. 凭据互解测试从 Electron 的数据目录**拷贝** state.db + master.key.safe 到沙箱再跑，
 *      绝不直接指向正在被桌面版使用的数据目录。
 *
 * 用法：
 *   node apps/native-host/scripts/smoke.mjs [--source-dir "<Electron数据目录>"]
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const here = dirname(fileURLToPath(import.meta.url));
const hostRoot = resolve(here, "..");
const repoRoot = resolve(hostRoot, "../..");
const bundlePath = join(hostRoot, "dist/main-native.cjs");

function findNode() {
  // 后端必须用 Node ≥22 运行（node:sqlite + node-pty N-API）
  const candidates = [
    process.env.KOVA_NODE_BIN,
    process.execPath,
    `${homedir()}/.nvm/versions/node/v22.22.0/bin/node`,
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      const v = execFileSync(bin, ["-p", "process.versions.node"], { encoding: "utf8" }).trim();
      const major = Number(v.split(".")[0]);
      if (major >= 22) return bin;
    } catch {
      /* next */
    }
  }
  throw new Error("未找到 Node >= 22（node-pty 与 node:sqlite 需要）");
}

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function findBin(name) {
  const envKey = name === "kova-worker" ? "KOVA_WORKER_BIN" : "KOVA_AUTOMATION_BIN";
  if (process.env[envKey] && existsSync(process.env[envKey])) return process.env[envKey];
  const p = join(repoRoot, "apps", "electron", "binaries", name);
  return existsSync(p) ? p : null;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}

class HostClient {
  constructor(port, token, label = "main") {
    this.port = port;
    this.token = token;
    this.label = label;
    this.seq = 1;
    this.pending = new Map();
    this.events = [];
    this.channels = new Map();
    this.listeners = new Set();
  }

  async connect() {
    this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/?token=${this.token}&label=${this.label}`);
    this.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "invoke_result") {
        const p = this.pending.get(msg.reqId);
        if (p) {
          this.pending.delete(msg.reqId);
          clearTimeout(p.timer);
          p.resolve(msg);
        }
        return;
      }
      if (msg.type === "ipc") {
        const channel = msg.channel;
        const arg0 = Array.isArray(msg.args) ? msg.args[0] : undefined;
        if (channel === "kova-event" && arg0 && typeof arg0 === "object") {
          this.events.push(arg0);
          if (this.events.length > 500) this.events.shift();
        } else if (channel === "kova-channel" && arg0 && typeof arg0 === "object") {
          const list = this.channels.get(arg0.id) ?? [];
          list.push(arg0.data);
          this.channels.set(arg0.id, list);
        }
        for (const fn of this.listeners) fn(channel, msg.args);
        return;
      }
      if (msg.type === "ui_request") {
        // 冒烟默认不弹框
        this.sendRaw({ type: "ui_reply", uiReqId: msg.uiReqId, value: { canceled: true, filePaths: [] } });
      }
    });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("WS connect timeout")), 10_000);
      this.ws.once("open", () => {
        clearTimeout(t);
        resolve();
      });
      this.ws.once("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
    this.sendRaw({ type: "hello", label: this.label });
  }

  sendRaw(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  invoke(cmd, args = {}, timeoutMs = 20_000) {
    const reqId = `smoke-${this.seq++}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        resolve({ ok: false, error: `timeout after ${timeoutMs}ms: ${cmd}` });
      }, timeoutMs);
      this.pending.set(reqId, { resolve, timer });
      this.sendRaw({ type: "invoke", reqId, cmd, args });
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

function waitFor(cond, timeoutMs, label) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`waitFor timeout: ${label}`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function startHost(env, label = "host") {
  const nodeBin = findNode();
  const outLines = [];
  let stderrBuf = "";
  const proc = spawn(nodeBin, ["--disable-warning=ExperimentalWarning", bundlePath], {
    cwd: hostRoot,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => {
    for (const line of d.toString().split(/\n/)) {
      if (line.trim()) outLines.push(line);
    }
  });
  proc.stderr.on("data", (d) => {
    stderrBuf = (stderrBuf + d.toString()).slice(-30_000);
  });

  await waitFor(
    () => outLines.some((l) => l.includes('"native-host-listening"')) || proc.exitCode !== null,
    25_000,
    `${label} listening`,
  );
  if (proc.exitCode !== null) {
    throw new Error(`host ${label} exited early (${proc.exitCode}):\n${outLines.join("\n")}\n${stderrBuf.slice(-3000)}`);
  }
  const readyLine = outLines.find((l) => l.includes('"native-host-listening"'));
  const info = JSON.parse(readyLine);
  return { proc, info, outLines, getStderr: () => stderrBuf };
}

async function stopHost(h) {
  if (h.proc.exitCode !== null) return;
  try {
    h.proc.kill("SIGTERM");
  } catch {}
  const exited = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 12_000);
    h.proc.once("exit", () => {
      clearTimeout(t);
      resolve(true);
    });
  });
  if (!exited) {
    try {
      h.proc.kill("SIGKILL");
    } catch {}
  }
}

async function main() {
  const sbx = mkdtempSync(join(tmpdir(), "kova-native-smoke-"));
  const dataDir = join(sbx, "data");
  mkdirSync(dataDir, { recursive: true });
  // 同时隔离 KOVA_DATA_DIR 与 KOVA_CREDENTIALS_FILE（铁律）
  const credFile = join(dataDir, "shared-credentials.json");
  const sandboxCredentialsFile = credFile;
  void sandboxCredentialsFile;

  const workerBin = findBin("kova-worker");
  const automationBin = findBin("kova-automation");
  const sourceDir =
    argValue("--source-dir") ?? join(homedir(), "Library", "Application Support", "com.kova.assistant.dev");

  // 拷贝真实库（不指向原目录，绝不影响正在运行的桌面版）
  let copiedRealDb = false;
  for (const f of ["state.db", "state.db-wal", "state.db-shm", "master.key.safe", "master.key"]) {
    const src = join(sourceDir, f);
    if (existsSync(src)) {
      copyFileSync(src, join(dataDir, f));
      if (f === "state.db") copiedRealDb = true;
    }
  }
  console.log(`[smoke] 沙箱: ${sbx} (源库拷贝: ${copiedRealDb ? sourceDir : "无，使用空库"})`);

  const baseEnv = {
    KOVA_DATA_DIR: dataDir,
    KOVA_CREDENTIALS_FILE: join(dataDir, "shared-credentials.json"),
    ...(workerBin ? { KOVA_WORKER_BIN: workerBin } : {}),
    ...(automationBin ? { KOVA_AUTOMATION_BIN: automationBin } : {}),
    KOVA_NATIVE_RESTORE_REMOTE: "0",
    // 避免测试脚本反复改写真实主库所在的共享镜像；沙箱内 cred file 也允许生成
    KOVA_NATIVE_SELF_CHECK: "1",
  };

  // 运行期间监控 ~/.kova/credentials.json 是否被改写（若未设隔离会立刻暴露）
  const realCredMirror = join(homedir(), ".kova", "credentials.json");
  const shaOf = (p) => existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : null;
  const realCredHashBefore = shaOf(realCredMirror);

  let host;
  const spawnedPids = new Set();
  try {
    host = await startHost(baseEnv, "h1");
    spawnedPids.add(host.proc.pid);
    check("native-host 无 Electron 启动并监听 WS", host.info.port > 0, { port: host.info.port, pid: host.info.pid });
    await waitFor(() => host.outLines.some((l) => l.includes('"self-check"')), 25_000, "self-check line");
    const sc = JSON.parse(host.outLines.find((l) => l.includes('"self-check"')));
    check("sidecar host_query ping=pong 自检通过", sc.ok && sc.ping === "pong", sc);
    if (copiedRealDb) {
      check("真实加密库中的凭据 100% 被 native-host 解开（数据共享关键验证）",
        sc.cipherBackend === "system-keychain" && sc.credTotal >= 1 && sc.credDecryptable === sc.credTotal,
        { cipherBackend: sc.cipherBackend, credTotal: sc.credTotal, credDecryptable: sc.credDecryptable });
    }

    const token = readFileSync(host.info.tokenFile, "utf8").trim();
    const c1 = new HostClient(host.info.port, token, "main");
    await c1.connect();
    await new Promise((r) => setTimeout(r, 200));

    const helloReply = await c1.invoke("__native_ping_backend");
    check("invoke 桥连通（__native_ping_backend）", helloReply.ok && helloReply.value?.ok === true, helloReply.value);

    // 主密钥与凭据解密闭环（经真实命令 credential_get / kv_get 验证，不直接读磁盘密文）
    await waitFor(() => {
      try {
        const b = JSON.parse(readFileSync(join(dataDir, "native-host", "boot-state.json"), "utf8"));
        return Boolean(b.cipherBackend);
      } catch { return false; }
    }, 20_000, "cipher-ready");
    const boot = JSON.parse(readFileSync(join(dataDir, "native-host", "boot-state.json"), "utf8"));
    check("主密钥后端 = system-keychain（OSCrypt 互解成功）", boot.cipherBackend === "system-keychain", boot.cipherBackend);

    // 检查状态库读取与 sidecar 宿主模式联通
    const sessionsRes = await c1.invoke("pi_request", { payload: { type: "list_sessions", limit: 10 } }, 30_000);
    let sessionsCount = 0;
    if (sessionsRes.ok) {
      try {
        const parsed = JSON.parse(typeof sessionsRes.value === "string" ? sessionsRes.value : JSON.stringify(sessionsRes.value));
        const arr = Array.isArray(parsed.sessions) ? parsed.sessions : Array.isArray(parsed.value?.sessions) ? parsed.value.sessions : [];
        sessionsCount = arr.length;
      } catch {}
    }
    check("pi_request 走 host_query 读会话列表成功", sessionsRes.ok, { sessionsCount, error: sessionsRes.error });

    // 验证加密的凭据确实能解密，且原生端写入后仍是 Electron 可解的 aes:v1 密文（不改格式）
    const credsTableInfo = execFileSync(findNode(), [
      "--disable-warning=ExperimentalWarning",
      "-e",
      `const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(${JSON.stringify(join(dataDir, "state.db"))});const rows=db.prepare("SELECT provider,api_key FROM credentials").all();console.log(JSON.stringify(rows.map(r=>({prefix:String(r.api_key).slice(0,7)}))));db.close();`,
    ], { encoding: "utf8" }).trim();
    const credRows = JSON.parse(credsTableInfo);
    check(
      "数据库里的凭据保持原 aes:v1 密文格式（与桌面版同格式互解）",
      credRows.length > 0 && credRows.every((r) => r.prefix === "aes:v1:"),
      { count: credRows.length },
    );

    // 模型列表接口（会经过凭据解密判断 authed）
    const modelsRes = await c1.invoke("pi_request", { payload: { type: "list_models" } }, 45_000);
    check("pi_request list_models（驱动模型目录+凭据读取）成功", modelsRes.ok, modelsRes.error ?? "ok");

    // 互斥测试：同一沙箱 dataDir 起第二个 host 必须退出码非 0 且报锁错误
    const second = await (async () => {
      const nodeBin = findNode();
      return new Promise((resolve) => {
        const p = spawn(nodeBin, ["--disable-warning=ExperimentalWarning", bundlePath], {
          cwd: hostRoot,
          env: { ...process.env, ...baseEnv },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        p.stdout.on("data", (d) => (out += d.toString()));
        p.stderr.on("data", (d) => (err += d.toString()));
        const timer = setTimeout(() => {
          try { p.kill("SIGKILL"); } catch {}
          resolve({ code: null, out, err });
        }, 15_000);
        p.on("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, out, err });
        });
      });
    })();
    check("同一数据目录并发启动第二个宿主被互斥锁拒绝", second.code !== 0 && (second.out + second.err).includes("数据目录"), { exitCode: second.code });

    // PTY 全链路：Channel 回推
    const ptyId = `pty-smoke-${Date.now()}`;
    const chId = `ch-smoke-pty`;
    await c1.invoke("pty_open", { id: ptyId, cols: 80, rows: 24, onData: { __ch__: chId } });
    await c1.invoke("pty_write", { id: ptyId, data: "printf 'PTY_OK_'123'\\n'\n" });
    let ptyText = "";
    await waitFor(
      () => {
        const items = c1.channels.get(chId) ?? [];
        ptyText = items.map((arr) => (Array.isArray(arr) ? String.fromCharCode(...arr) : "")).join("");
        return ptyText.includes("PTY_OK_123");
      },
      10_000,
      "pty echo",
    ).then(() => true, () => false);
    check("PTY 真终端输入输出经 Channel 实时回推", ptyText.includes("PTY_OK_123"), ptyText.trim().slice(0, 120));
    await c1.invoke("pty_close", { id: ptyId });

    // 事件流：前端主动设置 kv 触发事件广播 / sidecar 事件能到 WS
    const kvSetRes = await c1.invoke("kv_set", { key: "native_smoke_probe", value: "hello-native" });
    const kvGetRes = await c1.invoke("kv_get", { key: "native_smoke_probe" });
    check("kv_set / kv_get 命令走通", kvSetRes.ok && String(kvGetRes.value) === "hello-native", kvGetRes.value);

    // 真模型流式对话 + 数据共享闭环（默认开启，--skip-model 可跳过）
    let savedSessionId = null;
    if (!process.argv.includes("--skip-model") && copiedRealDb) {
      const marker = "原生共享";
      const newRes = await c1.invoke("pi_request", { payload: { type: "new_session", cwd: sbx } }, 30_000);
      const newData = JSON.parse(String(newRes.value ?? "{}"));
      const sid = newData.sessionId ?? newData.session?.sessionId;
      if (sid) {
        savedSessionId = sid;
        // 找一个有凭据的可用模型：取 credentials 表里 custom- 开头或第一个 provider，并从 list_models 挑第一个已鉴权模型
        let chosen = null;
        try {
          const lmRaw = JSON.parse(String(modelsRes.value ?? "{}"));
          const models = Array.isArray(lmRaw.models) ? lmRaw.models : [];
          const authed = models.find((m) => m.authed === true && m.enabled !== false) ?? models[0];
          if (authed) chosen = { provider: authed.provider, modelId: authed.id };
        } catch {}
        if (chosen) {
          await c1.invoke("pi_request", { payload: { type: "set_model", provider: chosen.provider, modelId: chosen.modelId, sessionId: sid } });
          await c1.invoke("pi_watch_sessions", { sessions: [sid] });
          c1.events.length = 0;
          await c1.invoke("pi_prompt", {
            requestId: "req-smoke-model-1",
            text: `只回复四个字：${marker}。不要调用任何工具。`,
            threadId: sid,
            sessionId: sid,
            cwd: sbx,
          });
          let streamed = "";
          await waitFor(
            () => {
              for (const ev of c1.events.splice(0)) {
                for (const wire of ev.payload ?? []) {
                  try {
                    const p = JSON.parse(wire.l ?? "");
                    if (p.chunk?.type === "text-delta") streamed += (p.chunk.delta ?? p.chunk.textDelta ?? "");
                  } catch {}
                }
              }
              return streamed.includes(marker);
            },
            90_000,
            "model stream text",
          ).then(() => true, () => false);
          check("真模型流式对话经 pi_prompt + pi-chunk-batch 实时到达 WS", streamed.includes(marker), streamed.trim().slice(0, 40));
          await new Promise((r) => setTimeout(r, 3000)); // 等收尾落盘
        } else {
          check("真模型流式对话经 pi_prompt + pi-chunk-batch 实时到达 WS", false, "沙箱凭据库无可用的 authed 模型");
        }
      } else {
        check("new_session 返回 sessionId", false, String(newRes.value).slice(0, 120));
      }
    }

    // 优雅退出并检查全部后代子进程（sidecar + automation）全灭
    const listDescendants = (rootPid) => {
      const table = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" })
        .split(/\n/)
        .map((l) => l.trim().split(/\s+/).map(Number))
        .filter(([pid, ppid]) => Number.isFinite(pid) && Number.isFinite(ppid));
      const childrenOf = new Map();
      for (const [pid, ppid] of table) {
        if (!childrenOf.has(ppid)) childrenOf.set(ppid, []);
        childrenOf.get(ppid).push(pid);
      }
      const out = [];
      const stack = [...(childrenOf.get(rootPid) ?? [])];
      while (stack.length) {
        const pid = stack.pop();
        out.push(pid);
        stack.push(...(childrenOf.get(pid) ?? []));
      }
      return out;
    };
    const allDescendants = listDescendants(host.info.pid);

    c1.close();
    await stopHost(host);

    const stillAlive = allDescendants.filter((pid) => pidAlive(pid));
    check("退出后宿主的全部后代子进程（sidecar / automation）已 100% 清场",
      allDescendants.length > 0 && stillAlive.length === 0,
      { descendantCount: allDescendants.length, stillAlive });

    if (savedSessionId) {
      // 模拟关掉 GPUI 后重新打开 Electron：全新进程直接打开同一个 dataDir
      const verifyOut = execFileSync(
        findNode(),
        [
          "--disable-warning=ExperimentalWarning",
          "-e",
          `const {DatabaseSync}=require("node:sqlite");const fs=require("fs");const p=${JSON.stringify(join(dataDir, "state.db"))};const db=new DatabaseSync(p,{readOnly:true});const r=db.prepare("SELECT id,message_count FROM sessions WHERE id=?").get(${JSON.stringify(savedSessionId)});db.close();const j=fs.existsSync(${JSON.stringify(join(dataDir, "sessions", `${savedSessionId}.jsonl`))})?fs.readFileSync(${JSON.stringify(join(dataDir, "sessions", `${savedSessionId}.jsonl`))},"utf8"):"";console.log(JSON.stringify({row:r,hasAssistantReply:j.includes("原生共享"),hasPrompt:j.includes("只回复四个字")}));`,
        ],
        { encoding: "utf8" },
      ).trim();
      const v = JSON.parse(verifyOut);
      check("跨进程数据共享：关掉后新进程读同一 state.db + JSONL 可见完整问答",
        Boolean(v.row) && v.row.message_count >= 2 && v.hasPrompt && v.hasAssistantReply,
        v);
    }

    check("真实 ~/.kova/credentials.json 未被测试篡改（KOVA_CREDENTIALS_FILE 隔离生效）",
      shaOf(realCredMirror) === realCredHashBefore);
  } finally {
    if (host && host.proc.exitCode === null) await stopHost(host);
    // 二次清理确保不会残留任何指向本沙箱目录的进程
    try {
      execFileSync("pkill", ["-f", sbx]);
    } catch {}
    try {
      execFileSync("pkill", ["-f", `KOVA_DATA_DIR=${dataDir}`]);
    } catch {}
    rmSync(sbx, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n[smoke] ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
}

main().catch((e) => {
  console.error("[smoke] fatal:", e);
  process.exit(1);
});
