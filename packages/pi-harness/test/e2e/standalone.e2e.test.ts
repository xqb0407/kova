/**
 * standalone（--standalone）协议级 e2e：真 sidecar 子进程 + 脚本化模型端点，
 * 全程没有 Electron 宿主。
 *
 * 覆盖链路：
 * 1. 所有数据路径由 --data-dir 推导：本地 SQLite 就位，逐项路径覆盖变量不传；
 * 2. 工具表含本地 write/bash，不含桌面专属工具（screenshot/open_file/browser_*）；
 * 3. 模型发起 write → local-host 真实落盘 → bash 读回 → 最终文本 → finish 帧；
 * 4. 会话 JSONL 落在 <dataDir>/sessions；
 * 5. 越界检查：显式 --data-dir 时不写 HOME 下的 .kova，真实 ~/.kova/standalone
 *    运行前后逐项一致；
 * 6. 环境里带着 PI_SESSIONS_DIR（宿主模式开关）时，--standalone 仍然优先；
 * 7. ask 档保留出口工具 ask_needs_work——系统提示词要求模型调用它，工具必须在表里；
 * 8. Ctrl-C 走优雅终止：在飞轮次结算后以退出码 0 退出，重启后会话与模型配置都还在；
 * 9. 退出时收掉后台工具进程，不留孤儿；
 * 10. 库形态 runHarness({ mode, dataDir })：standalone 与 ACP 都把数据落在 dataDir。
 *
 * 另有一组对照：不开 --standalone 的本地模式工具表仍带桌面专属工具，
 * 证明「没有桌面 UI 就裁掉桌面工具」只在 standalone 生效。
 *
 * 不消耗模型额度；不依赖真实 provider。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  STANDALONE_CLEARED_ENV,
  bootAgentSession,
  lastMessageIsToolResult,
  lastToolResultText,
  lastUserTextOf,
  messagesOf,
  textOf,
  toolNamesOf,
  type Body,
  type BootedAgent,
  type Frame,
} from "./harness";

const THREAD_ID = "t-standalone";
const PROMPT = "把 hello standalone 写进 hello.txt 再读出来";
const CONTENT = "hello standalone";

/**
 * standalone 过滤掉的桌面专属工具。对照用例会先证明它们在非 standalone 下
 * 确实在工具表里，这里的“不出现”才算数。
 */
const NO_DESKTOP_UI_TOOLS = [
  "open_file",
  "open_plugin_panel",
  "code_comment",
  "plan_enter",
];

// 取请求里的 system 文本（可能放在 system 或 developer 消息里）
const systemTextOf = (body: Body): string =>
  messagesOf(body)
    .filter((message) => message.role === "system" || message.role === "developer")
    .map((message) => textOf(message.content))
    .join("\n");

/** 第一条带工具表的请求 = 主循环首请求（标题总结等旁路请求不带工具） */
const firstMainLoopRequest = (requests: readonly Body[]): Body | undefined =>
  requests.find((body) => toolNamesOf(body).length > 0);

/** 目录快照（相对路径 → mtime），用于证明一个目录在测试期间没被写过 */
function snapshotDir(
  root: string,
  depth: number,
  out = new Map<string, number>(),
  base = root,
): Map<string, number> {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    try {
      out.set(join(base, entry.name), statSync(full).mtimeMs);
    } catch {
      /* 条目在列举与 stat 之间被删：忽略 */
    }
    if (entry.isDirectory() && depth > 1) {
      snapshotDir(full, depth - 1, out, base);
    }
  }
  return out;
}

/** 等一个文件出现（转录/落盘是异步刷盘，finish 帧不保证文件已可见） */
async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for file: ${path}`);
}

/** 递归列出目录下的全部相对路径（越界检查的失败诊断用） */
function listDir(root: string, base = root, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    out.push(join(base, entry.name));
    if (entry.isDirectory()) listDir(full, base, out);
  }
  return out;
}

/**
 * 主循环路由：首轮 write，工具结果第一次回来时 bash 读回，之后收尾。
 * 标题总结等旁路请求不带工具表（但末条 user 消息里同样有本轮提示词），
 * 必须靠工具表区分，回纯文本。
 */
function mainLoopRouter(body: Body): "write" | "bash" | "text" | "other" {
  const isMainLoop =
    toolNamesOf(body).length > 0 && lastUserTextOf(body).includes(PROMPT);
  if (!isMainLoop) return "other";
  if (!lastMessageIsToolResult(body)) return "write";
  return lastToolResultText(body).includes(CONTENT) ? "text" : "bash";
}

const cleanup: Array<() => void> = [];
afterAll(() => {
  for (const dispose of cleanup.reverse()) {
    try {
      dispose();
    } catch {
      /* 清扫失败非致命 */
    }
  }
});

/** 登记会话的收尾：先杀子进程、再关 mock，最后清临时目录 */
function track(agent: BootedAgent): BootedAgent {
  cleanup.push(
    () => agent.harness.stop(),
    () => agent.mock.close(),
    () => rmSync(agent.root, { recursive: true, force: true }),
  );
  return agent;
}

describe("standalone e2e", () => {
  test(
    "--standalone：数据目录推导 → write/bash 落盘 → 会话 JSONL → finish",
    async () => {
      const realStandaloneDir = join(homedir(), ".kova", "standalone");
      const before = snapshotDir(realStandaloneDir, 2);

      let writeTarget = "";
      const agent = track(
        await bootAgentSession({
          threadId: THREAD_ID,
          prefix: "kova-standalone-e2e-",
          standalone: true,
          router: (body) => {
            switch (mainLoopRouter(body)) {
              case "write":
                return {
                  kind: "tool",
                  name: "write",
                  args: { file_path: writeTarget, content: CONTENT },
                };
              case "bash":
                return { kind: "tool", name: "bash", args: { command: "cat hello.txt" } };
              case "text":
                return { kind: "text", text: "已写入并读回 hello.txt。" };
              default:
                return { kind: "text", text: "标题" };
            }
          },
        }),
      );
      const dataDir = agent.dataDir!;
      expect(dataDir).toBe(join(agent.root, "standalone-data"));
      // standalone 没有内置浏览器工具：启动时不应 seed 浏览器技能
      expect(existsSync(join(dataDir, "skills", "control-browser", "SKILL.md"))).toBe(false);
      writeTarget = join(agent.workspace, "hello.txt");

      await agent.harness.prompt({
        threadId: THREAD_ID,
        sessionId: agent.sessionId,
        cwd: agent.workspace,
        text: PROMPT,
      });

      // 1) 模型发起了 write 与 bash，且顺序正确（标题总结等旁路请求不计）
      const steps = agent.mock.requests
        .map(mainLoopRouter)
        .filter((step) => step !== "other");
      expect(steps).toEqual(["write", "bash", "text"]);

      // 2) 工具表：本地工具在，桌面专属工具不在
      const names = toolNamesOf(agent.mock.requests[0]!);
      for (const name of ["write", "bash", "read", "edit"]) {
        expect(names).toContain(name);
      }
      for (const name of NO_DESKTOP_UI_TOOLS) {
        expect(names).not.toContain(name);
      }
      expect(names.some((name) => name.startsWith("browser_"))).toBe(false);

      // 3) write 真实落盘，bash 读回的 tool 结果带着文件正文
      expect(readFileSync(writeTarget, "utf8")).toBe(CONTENT);
      const bashResult = agent.mock.requests.find((body) => mainLoopRouter(body) === "text");
      expect(bashResult).toBeTruthy();
      expect(lastToolResultText(bashResult!)).toContain(CONTENT);

      // 4) 数据全部落在 --data-dir 下
      expect(existsSync(join(dataDir, "state.db"))).toBe(true);
      const sessionFile = join(dataDir, "sessions", `${agent.sessionId}.jsonl`);
      await waitForFile(sessionFile);
      expect(readFileSync(sessionFile, "utf8")).toContain(CONTENT);
      expect(statSync(join(dataDir, "sessions")).isDirectory()).toBe(true);

      // 5) 越界检查：显式 --data-dir 时不写 HOME 下的 .kova
      const homeKova = join(agent.root, "home", ".kova");
      expect(existsSync(homeKova) ? listDir(homeKova) : []).toEqual([]);

      // 6) 越界检查：真实 ~/.kova/standalone 运行前后逐项一致
      const after = snapshotDir(realStandaloneDir, 2);
      expect([...after.entries()].sort()).toEqual([...before.entries()].sort());
    },
    60_000,
  );

  test(
    "对照：非 standalone 的本地模式仍带桌面专属工具",
    async () => {
      const agent = track(
        await bootAgentSession({
          threadId: "t-standalone-control",
          prefix: "kova-standalone-control-e2e-",
          localTools: true,
          router: () => ({ kind: "text", text: "就绪。" }),
        }),
      );

      await agent.harness.prompt({
        threadId: "t-standalone-control",
        sessionId: agent.sessionId,
        cwd: agent.workspace,
        text: "你好",
      });

      const names = toolNamesOf(agent.mock.requests[0]!);
      for (const name of NO_DESKTOP_UI_TOOLS) {
        expect(names).toContain(name);
      }
      // 浏览器工具分两组：核心驱动/读页面工具只要总开关开着就常驻，扩展组
      // （evaluate/console/network 等）仍要 use_skill 加载 control-browser 后才注册。
      expect(names).toContain("browser_navigate");
      expect(names).not.toContain("browser_evaluate");
      expect(names).toContain("use_skill");
      // 没走 standalone：没有 --data-dir 推导出的目录，数据仍在脚手架钉的临时目录
      expect(agent.dataDir).toBeUndefined();
      expect(existsSync(join(agent.root, "state.db"))).toBe(true);
      expect(existsSync(join(agent.root, "standalone-data"))).toBe(false);
    },
    60_000,
  );

  test(
    "浏览器技能门控：use_skill 加载 control-browser 后下一轮工具表出现扩展组",
    async () => {
      let sawExtendedTools = false;
      const agent = track(
        await bootAgentSession({
          threadId: "t-browser-skill-rebuild",
          prefix: "kova-browser-skill-e2e-",
          localTools: true,
          router: (body) => {
            const names = toolNamesOf(body);
            // 标题总结等旁路请求没有工具表：回文本，不能塞 tool_calls。
            if (names.length === 0) return { kind: "text", text: "旁路。" };
            if (lastMessageIsToolResult(body)) {
              sawExtendedTools = names.includes("browser_evaluate");
              return { kind: "text", text: "浏览器工具已就绪。" };
            }
            return { kind: "tool", name: "use_skill", args: { name: "control-browser" } };
          },
        }),
      );

      await agent.harness.prompt({
        threadId: "t-browser-skill-rebuild",
        sessionId: agent.sessionId,
        cwd: agent.workspace,
        text: "加载内置浏览器技能",
      });

      const mainRequests = agent.mock.requests.filter(
        (body) => toolNamesOf(body).length > 0,
      );
      expect(mainRequests.length).toBeGreaterThanOrEqual(2);
      expect(toolNamesOf(mainRequests[0]!)).toContain("use_skill");
      // 核心组本来就常驻，扩展组才是加载后才出现的那个。
      expect(toolNamesOf(mainRequests[0]!)).toContain("browser_navigate");
      expect(toolNamesOf(mainRequests[0]!)).not.toContain("browser_evaluate");
      expect(toolNamesOf(mainRequests[1]!)).toContain("browser_evaluate");
      expect(sawExtendedTools).toBe(true);
    },
    60_000,
  );

  test(
    "--standalone 优先于环境里的 PI_SESSIONS_DIR：不走宿主，会话仍在数据目录",
    async () => {
      // 模拟从桌面宿主环境污染出来的 shell：宿主模式开关已设置。
      // standalone 必须压过它——PI_SESSIONS_DIR 一旦残留，自动化等模块会误以为
      // 有宿主而改走远程代理，定时任务在没有宿主时全部失效。
      const hostSessionsDir = realpathSync(
        mkdtempSync(join(tmpdir(), "kova-standalone-hostdir-")),
      );
      cleanup.push(() => rmSync(hostSessionsDir, { recursive: true, force: true }));

      const agent = track(
        await bootAgentSession({
          threadId: "t-standalone-env",
          prefix: "kova-standalone-env-e2e-",
          standalone: true,
          extraEnv: { PI_SESSIONS_DIR: hostSessionsDir },
          router: () => ({ kind: "text", text: "就绪。" }),
        }),
      );

      await agent.harness.prompt({
        threadId: "t-standalone-env",
        sessionId: agent.sessionId,
        cwd: agent.workspace,
        text: "你好",
      });

      // 没有向宿主发过任何 RPC（宿主模式会经 stdout 发 host_query）
      const frameTypes = agent.harness.framesSnapshot().map((frame) => String(frame.type));
      expect(frameTypes.filter((type) => type.startsWith("host_"))).toEqual([]);

      // 自动化走进程内调度器：开关若没清掉，initAutomation 会改用指向宿主的
      // 远程代理，automation_list 在没有宿主时直接报错
      const listed = await agent.harness.command({ type: "automation_list" });
      expect(Array.isArray(listed.tasks)).toBe(true);

      // 会话落在 --data-dir 推导出的目录，宿主目录保持为空
      const sessionFile = join(agent.dataDir!, "sessions", `${agent.sessionId}.jsonl`);
      await waitForFile(sessionFile);
      expect(readdirSync(hostSessionsDir)).toEqual([]);
    },
    60_000,
  );

  test(
    "ask 档：保留出口工具 ask_needs_work，裁掉写类与桌面专属工具",
    async () => {
      // ask 档系统提示词写着「需要改项目时说一句并调用 ask_needs_work」。这个工具
      // 由 toolsForMode 的 ask 分支单独挂载、只发 chip 不依赖宿主，桌面与 ACP 都
      // 保留——standalone 若把它去掉，提示词就会让模型去调一个不存在的工具。
      const agent = track(
        await bootAgentSession({
          threadId: "t-standalone-ask",
          prefix: "kova-standalone-ask-e2e-",
          standalone: true,
          router: () => ({ kind: "text", text: "就绪。" }),
        }),
      );
      await agent.harness.command({
        type: "set_mode",
        threadId: "t-standalone-ask",
        sessionId: agent.sessionId,
        mode: "ask",
        approvalLevel: "auto",
      });
      await agent.harness.prompt({
        threadId: "t-standalone-ask",
        sessionId: agent.sessionId,
        cwd: agent.workspace,
        text: "帮我看看这个项目",
      });

      const first = firstMainLoopRequest(agent.mock.requests);
      expect(first).toBeTruthy();
      expect(systemTextOf(first!)).toContain("call ask_needs_work");
      const names = toolNamesOf(first!);
      expect(names).toContain("ask_needs_work");
      expect(names).toContain("read");
      // ask 档只读
      for (const name of ["write", "edit", "bash"]) {
        expect(names).not.toContain(name);
      }
      // 桌面专属工具照旧裁掉
      for (const name of NO_DESKTOP_UI_TOOLS) {
        expect(names).not.toContain(name);
      }
      expect(names.some((name) => name.startsWith("browser_"))).toBe(false);
    },
    60_000,
  );

  // Windows 上 child.kill("SIGINT") 不是投递控制台 Ctrl-C，而是直接终止进程，
  // 测不了优雅退出这条路径（真实控制台里 Ctrl-C 仍走 SIGINT 处理器）
  test.skipIf(process.platform === "win32")(
    "Ctrl-C（SIGINT）：在飞轮次优雅结算后退出，重启后会话与模型配置都还在",
    async () => {
      // standalone 是人直接在终端里跑的进程：没有宿主替它发 shutdown。不接信号的话
      // Ctrl-C 是默认的立即终止——在飞那一轮不发 finish、不留任何结算记录。
      let inFlight = true;
      const threadId = "t-standalone-sigint";
      const agent = track(
        await bootAgentSession({
          threadId,
          prefix: "kova-standalone-sigint-e2e-",
          standalone: true,
          router: (body) => {
            if (!firstMainLoopRequest([body])) return { kind: "text", text: "标题" };
            // 第一轮故意慢回复，保证发信号时它还在飞
            return inFlight
              ? { kind: "text", text: "迟到的回复", delayMs: 3_000 }
              : { kind: "text", text: "重启后的回复" };
          },
        }),
      );
      const harness = agent.harness;

      // 不等 finish：这一轮要在飞的时候被 Ctrl-C 打断
      harness.send({
        type: "prompt",
        threadId,
        sessionId: agent.sessionId,
        cwd: agent.workspace,
        text: "在飞的这一轮",
      });
      await agent.mock.waitForRequest((body) => firstMainLoopRequest([body]) !== undefined, 15_000);
      inFlight = false;
      harness.signal("SIGINT");
      expect(await harness.exited(12_000)).toEqual({ code: 0, signal: null });
      // 客户端收到了这一轮的 finish，不是无声死亡
      const finished = harness
        .framesSnapshot()
        .some((frame) => (frame.chunk as { type?: string } | undefined)?.type === "finish");
      expect(finished).toBe(true);

      // 同一数据目录重启：会话历史、自定义 provider、模型选择都在
      await harness.restart();
      const history = await harness.command({ type: "get_history", sessionId: agent.sessionId });
      const roles = (history.messages as Frame[]).map((message) => String(message.role));
      // 崩溃语义下只剩 user 一条；优雅结算多出一条 aborted 的 assistant 记录
      expect(roles).toEqual(["user", "assistant"]);
      // 不重新注册 provider、不重新选模型，直接续聊
      await harness.prompt({
        threadId,
        sessionId: agent.sessionId,
        cwd: agent.workspace,
        text: "重启后继续",
      });
      const after = await harness.command({ type: "get_history", sessionId: agent.sessionId });
      const texts = (after.messages as Frame[])
        .flatMap((message) => (Array.isArray(message.parts) ? (message.parts as Frame[]) : []))
        .filter((part) => part.type === "text")
        .map((part) => String(part.text));
      expect(texts).toContain("重启后的回复");
    },
    60_000,
  );

  test.skipIf(process.platform === "win32")(
    "退出时收掉后台工具进程：SIGTERM 后后台任务不留孤儿",
    async () => {
      // 后台任务是自己一个进程组（detached），轮次结束后按设计继续存活；
      // 进程退出后没有 owner 再去读它，退出前必须一并收掉。
      // 用独一无二的 sleep 时长当标记：shell 会把命令直接 exec 成 sleep，
      // 注释里的标记不会出现在进程命令行上。
      const sleepArg = `sleep 302.${process.pid}`;
      const pids = (): number[] => {
        try {
          return execFileSync("ps", ["-axo", "pid,command"], { encoding: "utf8" })
            .split("\n")
            .filter((line) => line.includes(sleepArg))
            .map((line) => Number(line.trim().split(/\s+/)[0]))
            .filter((pid) => Number.isFinite(pid));
        } catch {
          return [];
        }
      };
      const threadId = "t-standalone-orphan";
      const agent = track(
        await bootAgentSession({
          threadId,
          prefix: "kova-standalone-orphan-e2e-",
          standalone: true,
          router: (body) => {
            if (!firstMainLoopRequest([body])) return { kind: "text", text: "标题" };
            if (lastMessageIsToolResult(body)) return { kind: "text", text: "已启动后台任务" };
            return {
              kind: "tool",
              name: "bash",
              args: { command: `${sleepArg} # kova-e2e-bg`, runInBackground: true },
            };
          },
        }),
      );
      try {
        await agent.harness.prompt({
          threadId,
          sessionId: agent.sessionId,
          cwd: agent.workspace,
          text: "后台跑一个长任务",
        });
        // 轮次已结束，后台任务仍在跑
        expect(pids().length).toBeGreaterThan(0);

        agent.harness.signal("SIGTERM");
        expect(await agent.harness.exited(12_000)).toEqual({ code: 0, signal: null });
        const deadline = Date.now() + 5_000;
        while (pids().length > 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(pids()).toEqual([]);
      } finally {
        // 断言失败也不能把长 sleep 留在开发机上
        for (const pid of pids()) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* 已退出 */
          }
        }
      }
    },
    60_000,
  );

  describe("作为库嵌入：runHarness({ mode, dataDir })", () => {
    /** 文档「作为库嵌入」的写法：内联脚本经包名导入，从包目录启动 */
    const spawnLibraryForm = (
      mode: "standalone" | "acp",
      dataDir: string,
      home: string,
      argv: string[] = [],
    ) => {
      const script =
        `import { runHarness } from "pi-harness";\n` +
        `await runHarness({ mode: ${JSON.stringify(mode)}, dataDir: ${JSON.stringify(dataDir)}` +
        `${argv.length ? `, argv: ${JSON.stringify(argv)}` : ""} });`;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PI_LOG_LEVEL: "error",
        HOME: home,
        USERPROFILE: home,
        KOVA_CREDENTIALS_FILE: join(home, "no-shared-credentials.json"),
      };
      for (const key of STANDALONE_CLEARED_ENV) delete env[key];
      return spawn(process.execPath, ["-e", script], {
        cwd: join(import.meta.dir, "..", ".."),
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    };

    /** 逐行读 stdout，直到谓词命中；返回命中的那一行 */
    const readLineUntil = (
      child: ChildProcessWithoutNullStreams,
      predicate: (line: string) => boolean,
      timeoutMs: number,
    ): Promise<string> =>
      new Promise((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(
          () => reject(new Error(`timed out waiting for output; got:\n${buffer.slice(-600)}`)),
          timeoutMs,
        );
        const onData = (chunk: Buffer) => {
          buffer += chunk.toString();
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line && predicate(line)) {
              clearTimeout(timer);
              resolve(line);
              return;
            }
            nl = buffer.indexOf("\n");
          }
        };
        child.stdout.on("data", onData);
      });

    test("mode: standalone + dataDir：ping/pong，数据落在 dataDir", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "kova-libform-standalone-")));
      cleanup.push(() => rmSync(root, { recursive: true, force: true }));
      const dataDir = join(root, "data");
      const child = spawnLibraryForm("standalone", dataDir, join(root, "home"));
      cleanup.push(() => child.kill("SIGKILL"));

      // 模型目录就绪前到达的命令会被缓冲，启动早期就写也没问题
      child.stdin.write('{"id":"lib-1","type":"ping"}\n');
      const line = await readLineUntil(child, (l) => l.includes('"pong"'), 20_000);
      expect(JSON.parse(line)).toMatchObject({ id: "lib-1", type: "pong" });
      expect(existsSync(join(dataDir, "state.db"))).toBe(true);
      expect(existsSync(join(dataDir, "skills", "control-browser", "SKILL.md"))).toBe(false);
    });

    test("mode: acp + dataDir：initialize 有响应，数据落在 dataDir 且压过 argv 里的 --data-dir", async () => {
      // 回归：runHarness 的 dataDir 曾只在 standalone 分支生效，ACP 分支把它丢了；
      // 补上之后还必须是前置的——解析取第一个 --data-dir，追加会输给真实 argv
      const root = realpathSync(mkdtempSync(join(tmpdir(), "kova-libform-acp-")));
      cleanup.push(() => rmSync(root, { recursive: true, force: true }));
      const dataDir = join(root, "data");
      const decoy = join(root, "decoy");
      const child = spawnLibraryForm("acp", dataDir, join(root, "home"), [
        "--acp",
        "--data-dir",
        decoy,
      ]);
      cleanup.push(() => child.kill("SIGKILL"));

      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: 1, clientCapabilities: {} },
        }) + "\n",
      );
      const line = await readLineUntil(child, (l) => l.includes('"id":1'), 20_000);
      expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
      expect(existsSync(join(dataDir, "state.db"))).toBe(true);
      expect(existsSync(join(decoy, "state.db"))).toBe(false);
      expect(existsSync(join(dataDir, "skills", "control-browser", "SKILL.md"))).toBe(false);
    });
  });
});
