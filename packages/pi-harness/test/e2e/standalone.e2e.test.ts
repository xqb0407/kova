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
 * 7. ask 档保留出口工具 ask_needs_work——系统提示词要求模型调用它，工具必须在表里。
 *
 * 另有一组对照：不开 --standalone 的本地模式工具表仍带桌面专属工具，
 * 证明「没有桌面 UI 就裁掉桌面工具」只在 standalone 生效。
 *
 * 不消耗模型额度；不依赖真实 provider。
 */
import { afterAll, describe, expect, test } from "bun:test";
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
  bootAgentSession,
  lastMessageIsToolResult,
  lastToolResultText,
  lastUserTextOf,
  messagesOf,
  textOf,
  toolNamesOf,
  type Body,
  type BootedAgent,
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
  "code_review_comment",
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
      expect(names.some((name) => name.startsWith("browser_"))).toBe(true);
      // 没走 standalone：没有 --data-dir 推导出的目录，数据仍在脚手架钉的临时目录
      expect(agent.dataDir).toBeUndefined();
      expect(existsSync(join(agent.root, "state.db"))).toBe(true);
      expect(existsSync(join(agent.root, "standalone-data"))).toBe(false);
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
});
