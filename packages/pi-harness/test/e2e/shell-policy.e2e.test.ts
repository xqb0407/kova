/**
 * shell 策略场景 e2e：真实宿主 tool-exec + 真实 buildTools，
 * 验证“用户让 agent 改文件”时 Plan/Agent/子代理各自会被怎么挡住，
 * 以及允许的 read/edit 仍能落盘。
 *
 * 不启动 Electron/sidecar 进程：host_query 的 tool 分支直接转给宿主 handleTool，
 * 和运行时的执行代码路径一致。
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool, BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { buildTools } from "../../src/tools/tools";
import { setTransport, type RpcOptions } from "../../src/storage/hostdb/transport";
import {
  approvalBeforeToolCall,
  modeBeforeToolCall,
  subagentToolGate,
} from "../../src/agent/modes";
import { classifyShellCommand, initShellPolicy } from "../../src/permissions/shell-policy";
import { createRetryBudget } from "../../src/model/provider-retry";
import type { Running, SessionMode } from "../../src/types";

const dirs: string[] = [];

function hasBin(bin: string): boolean {
  return !spawnSync(bin, ["--version"], { stdio: "ignore" }).error;
}

/** 工作区快照（跳过 .git 内部索引刷新；只比较文件集合与内容） */
function snapshotWorkspace(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, snapshotWorkspace(dir, next));
    else if (entry.isFile()) out[next] = readFileSync(join(dir, next), "utf8");
  }
  return out;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-shell-e2e-"));
  dirs.push(dir);
  return dir;
}

function bashCtx(command: string): BeforeToolCallContext {
  return {
    assistantMessage: {
      content: [{ type: "toolCall", name: "bash", id: "bash", arguments: { command } }],
    },
    toolCall: { name: "bash", id: "bash", arguments: { command } },
    args: { command },
  } as unknown as BeforeToolCallContext;
}

function makeRun(mode: SessionMode, cwd: string, approvalLevel: Running["approvalLevel"] = "ask"): Running {
  return {
    agent: { state: { messages: [] } } as unknown as Running["agent"],
    threadId: `e2e-${mode}`,
    sessionId: "s",
    cwd,
    externalDirs: [],
    persistedSeq: 0,
    jsonlSeq: 0,
    compactionGeneration: 0,
    pendingOverflowRecovery: false,
    providerRetry: createRetryBudget(),
    retryCapture: {},
    providerRetryChunkId: "retry-1",
    providerRetryActive: false,
    providerRetryTurnSeq: 1,
    delegations: new Map(),
    stopRequested: false,
    mode,
    approvalLevel,
    appMode: "code",
    planning: mode === "plan" ? "planning" : "inactive",
    baseTools: [],
    subagentTools: [],
    pendingToolApprovals: new Map(),
    lastSeenAt: Date.now(),
    usagePending: 0,
  };
}

const toolOf = (tools: AgentTool[], name: string): AgentTool => {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`tool ${name} missing`);
  return tool;
};

const textOf = (result: unknown): string => {
  const content = (result as { content: Array<{ text?: string }> }).content;
  return content.map((part) => part.text ?? "").join("\n");
};

beforeAll(async () => {
  await initShellPolicy();
  setTransport(async (kind: string, params: Record<string, unknown>, _opts?: RpcOptions) => {
    if (kind !== "tool") throw new Error(`unexpected transport kind: ${kind}`);
    const { handleTool } = await import("../../../../apps/electron/main/tool-exec");
    return handleTool(`e2e-${Date.now()}`, params);
  });
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  setTransport(null);
});

describe("shell policy e2e", () => {
  test("Plan：只读查看放行，sed -i/heredoc 拦截，文件不变", () => {
    const cwd = tempDir();
    const file = join(cwd, "a.txt");
    writeFileSync(file, "hello\n");
    const run = makeRun("plan", cwd);

    expect(modeBeforeToolCall(run, bashCtx("sed -n '1,3p' a.txt"))).toBeUndefined();
    expect(modeBeforeToolCall(run, bashCtx("pnpm test"))).toBeUndefined();
    expect(modeBeforeToolCall(run, bashCtx("sed -i 's/hello/world/' a.txt"))?.block).toBe(true);
    expect(modeBeforeToolCall(run, bashCtx("echo x > a.txt"))?.block).toBe(true);
    expect(
      modeBeforeToolCall(run, bashCtx("cat <<EOF > a.txt\nx\nEOF"))?.block,
    ).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("hello\n");
  });

  test("Agent：sed -i 拦截；sed -n 与命令自身写不被 mode gate 拦", () => {
    const cwd = tempDir();
    const run = makeRun("agent", cwd);
    expect(modeBeforeToolCall(run, bashCtx("sed -i 's/a/b/' a.txt"))?.block).toBe(true);
    expect(modeBeforeToolCall(run, bashCtx("sed -n '1,3p' a.txt"))).toBeUndefined();
    expect(modeBeforeToolCall(run, bashCtx("prettier --write a.ts"))).toBeUndefined();
  });

  test("cd /tmp 链的临时写放行；项目内 heredoc 追加仍拦", () => {
    const cwd = tempDir();
    const run = makeRun("agent", cwd);
    expect(
      modeBeforeToolCall(
        run,
        bashCtx("cd /tmp && mkdir -p dbcheck && cd dbcheck && cat > check.js <<'EOF'\nx\nEOF"),
      ),
    ).toBeUndefined();
    expect(modeBeforeToolCall(run, bashCtx("cat >> a.txt <<'EOF'\nx\nEOF"))?.block).toBe(true);
  });

  test("完全访问也不能绕过手写拦截", () => {
    const cwd = tempDir();
    const run = makeRun("agent", cwd, "auto");
    expect(modeBeforeToolCall(run, bashCtx("sed -i 's/a/b/' a.txt"))?.block).toBe(true);
  });

  test("手写拦截发生在审批前，不产生挂起项", async () => {
    const cwd = tempDir();
    const run = makeRun("agent", cwd, "ask");
    const result = await approvalBeforeToolCall(
      run,
      bashCtx("sed -i 's/a/b/' a.txt"),
    );
    expect(result?.block).toBe(true);
    expect(run.pendingToolApprovals.size).toBe(0);
  });

  test("子代理复用同一拦截", async () => {
    const cwd = tempDir();
    const run = makeRun("agent", cwd, "auto");
    const gate = subagentToolGate(run, "delegation-e2e");
    expect((await gate(bashCtx("sed -i 's/a/b/' a.txt")))?.block).toBe(true);
    expect(await gate(bashCtx("pnpm test"))).toBeUndefined();
  });

  test("read → edit 仍能真实落盘；bash 手写被拦后文件保持原样", async () => {
    const cwd = tempDir();
    const file = join(cwd, "a.txt");
    writeFileSync(file, "hello\n");
    const tools = buildTools(cwd, "e2e-thread");
    const run = makeRun("agent", cwd);

    expect(
      modeBeforeToolCall(run, bashCtx(`sed -i 's/hello/world/' ${JSON.stringify(file)}`))
        ?.block,
    ).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("hello\n");

    const read = toolOf(tools, "read");
    const readResult = await read.execute("r1", { file_path: "a.txt" });
    expect(textOf(readResult)).toContain("hello");

    const edit = toolOf(tools, "edit");
    await edit.execute("e1", {
      file_path: "a.txt",
      old_string: "hello",
      new_string: "world",
    });
    expect(readFileSync(file, "utf8")).toBe("world\n");
  });

  test("Plan：新增规则拦下危险参数；只读形态真实执行不改工作区", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "a.txt"), "hello\n");
    const run = makeRun("plan", cwd);
    const ctx = { cwd, roots: [cwd] };

    const blocked = [
      "sed -n '1w out.txt' a.txt",
      "sed 's/a/b/e'",
      "git -c core.fsmonitor=id status",
      "git diff --output=out.txt",
      "git grep -O vim foo",
      "tar -tf host:a.tar",
      "tar -tf a.tar --checkpoint-action=exec=id",
      "rg --pre sh foo",
      "unzip -l -- -l a.zip",
      "curl --json '{}' https://x",
      "wget https://x",
    ];
    for (const command of blocked) {
      expect(classifyShellCommand(command, ctx)).not.toBe("inspect");
      expect(modeBeforeToolCall(run, bashCtx(command))?.block).toBe(true);
    }

    const allowed = [
      "sed -n '1,5p' a.txt",
      "sed 's/a/b/'",
      "git diff --no-ext-diff",
      "git log --grep 'fix*'",
      "rg foo '*.txt'",
      "wget --spider https://x",
      "unzip -Z a.zip",
      "tar -tf '*.tar'",
    ];
    for (const command of allowed) {
      expect(classifyShellCommand(command, ctx)).toBe("inspect");
      expect(modeBeforeToolCall(run, bashCtx(command))).toBeUndefined();
    }

    // 真实执行只读形态：工作区文件集合与内容均不变化（先准备夹具，再拍快照）
    const commands: string[] = [];
    if (hasBin("sed")) commands.push("sed -n '1p' a.txt");
    if (hasBin("cat")) commands.push("cat a.txt");
    if (hasBin("grep")) commands.push("grep hello a.txt");
    if (hasBin("tar")) {
      const packed = spawnSync("tar", ["-cf", "a.tar", "a.txt"], { cwd, encoding: "utf8" });
      if (packed.status === 0) commands.push("tar -tf a.tar");
    }
    if (hasBin("git")) {
      const init = spawnSync("git", ["init", "-q", "repo"], { cwd, encoding: "utf8" });
      if (init.status === 0) {
        writeFileSync(join(cwd, "repo", "tracked.txt"), "hello\n");
        commands.push("git -C repo status --short");
      }
    }
    if (hasBin("zip") && hasBin("unzip")) {
      const zipped = spawnSync("zip", ["-q", "a.zip", "a.txt"], { cwd, encoding: "utf8" });
      if (zipped.status === 0) commands.push("unzip -l a.zip");
    }
    if (hasBin("rg")) commands.push("rg hello -g '*.txt'");

    const before = snapshotWorkspace(cwd);
    for (const command of commands) {
      expect(classifyShellCommand(command, ctx)).toBe("inspect");
      const result = spawnSync("sh", ["-c", command], { cwd, encoding: "utf8" });
      expect(result.status, `${command}: ${result.stderr}`).toBe(0);
      expect(result.stdout.length).toBeGreaterThan(0);
    }
    expect(snapshotWorkspace(cwd)).toEqual(before);
  });
});
