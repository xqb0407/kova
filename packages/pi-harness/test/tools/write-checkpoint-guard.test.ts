/**
 * 工具层写保护与检查点可靠性回归：
 * - 同文件并发写串行化（before/after 不串账）+ PTC 并发语义；
 * - 写盘失败/异常仍补 capture（不留半成品不可回滚状态）；
 * - 净零写入（内容未变）不出检查点文件行；
 * - read/write/edit 的 executionMode 标注正确。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { buildTools, extractBashManagedWriteTargets } from "../../src/tools/tools";
import { initShellPolicy } from "../../src/permissions/shell-policy";

beforeAll(async () => {
  await initShellPolicy();
});
import { setTransport } from "../../src/storage/hostdb/transport";
import {
  checkpointStatus,
  checkpointUndo,
} from "../../src/checkpoint/store";
import { noteActiveTurn } from "../../src/sessions/registry";

let ws: string;
let ckDir: string;
let cleanups: Array<() => void> = [];

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "kova-wcg-ws-"));
  ckDir = mkdtempSync(join(tmpdir(), "kova-wcg-ck-"));
  process.env.PI_CHECKPOINT_DIR = ckDir;
  noteActiveTurn("t1", true, "sess-t1", "req-t1", ws);
});

afterEach(() => {
  noteActiveTurn("t1", false, "sess-t1", "req-t1", ws);
  for (const fn of cleanups.splice(0)) fn();
  rmSync(ws, { recursive: true, force: true });
  rmSync(ckDir, { recursive: true, force: true });
  delete process.env.PI_CHECKPOINT_DIR;
});

function makeWriteHarness() {
  // 模拟真实写盘：记录每次调用开始与写盘时刻；并发写同一文件时制造「中途交错」窗口
  const log: string[] = [];
  setTransport(async (kind: string, envelope: Record<string, any>) => {
    if (kind !== "tool") throw new Error(`unexpected transport ${kind}`);
    const name = String(envelope.name);
    const p = envelope.params ?? {};
    const filePath = join(envelope.cwd, String(p.file_path));
    if (name === "write") {
      const tag = String(p.content).trim();
      log.push(`start:${tag}`);
      // 故意异步停顿让并发的第二次调用有机会插队
      await new Promise((r) => setTimeout(r, tag === "v1" ? 40 : 10));
      writeFileSync(filePath, p.content, "utf8");
      log.push(`end:${tag}`);
      return { output: `wrote ${filePath}` };
    }
    throw new Error(`unexpected tool ${name}`);
  });
  cleanups.push(() => setTransport(null));
  const tools = buildTools(ws, "t1");
  const write = tools.find((t: AgentTool) => t.name === "write")!;
  return { write, log };
}

describe("write/edit 检查点边界可靠性", () => {
  test("executionMode 标注：read/glob/grep 显式 parallel，write/edit/bash 保持默认（不拖慢整批）", () => {
    const tools = buildTools(ws, "t-mode");
    const byName = new Map(tools.map((t) => [t.name, t.executionMode]));
    expect(byName.get("read")).toBe("parallel");
    expect(byName.get("glob")).toBe("parallel");
    expect(byName.get("grep")).toBe("parallel");
    expect(byName.get("write")).toBeUndefined();
    expect(byName.get("edit")).toBeUndefined();
    expect(byName.get("bash")).toBeUndefined();
  });

  test("PTC 并发写同一文件：加锁后按顺序串行写盘并 capture，不交叉", async () => {
    const { write, log } = makeWriteHarness();
    await Promise.all([
      write.execute("c1", { file_path: "a.txt", content: "v1\n" }),
      write.execute("c2", { file_path: "a.txt", content: "v2\n" }),
    ]);
    expect(log).toEqual(["start:v1", "end:v1", "start:v2", "end:v2"]);

    const status = await checkpointStatus("sess-t1", ws, "req-t1");
    expect(status).toHaveLength(1);
    expect(status[0]).toMatchObject({ rel: "a.txt", status: "added", undoable: true, exact: true });
    // 回滚整轮第一次写入前状态（文件原本不存在 → 删除）
    const undone = await checkpointUndo("sess-t1", ws, "req-t1", "a.txt");
    expect("rel" in undone).toBe(true);
    expect(() => readFileSync(join(ws, "a.txt"))).toThrow();
  });

  test("写盘抛错时补 capture：已部分落盘的改动仍可撤回", async () => {
    const target = join(ws, "partial.txt");
    writeFileSync(target, "before-content\n");
    setTransport(async (kind: string, envelope: Record<string, any>) => {
      if (kind !== "tool") throw new Error("no");
      const p = envelope.params;
      // 模拟宿主写入途中异常（例如 append 部分落盘后报错，或写后校验失败）
      writeFileSync(join(envelope.cwd, p.file_path), "partial-write\n", "utf8");
      throw new Error("disk full mid-write");
    });
    cleanups.push(() => setTransport(null));
    const write = buildTools(ws, "t1").find((t) => t.name === "write")!;

    // 先 read 过再 write（或直接对未读过文件模拟外部已存在）：write 会调我们的假 transport
    let failed = false;
    try {
      await write.execute("c1", { file_path: "partial.txt", content: "after\n" });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);

    const status = await checkpointStatus("sess-t1", ws, "req-t1");
    expect(status).toHaveLength(1);
    expect(status[0].undoable).toBe(true);
    await checkpointUndo("sess-t1", ws, "req-t1", "partial.txt");
    expect(readFileSync(target, "utf8")).toBe("before-content\n");
  });

  test("写相同内容（净零改动）：不生成检查点文件行", async () => {
    writeFileSync(join(ws, "same.txt"), "identical\n", "utf8");
    // 用真实 write 信封语义：不抛错直接写相同字节
    setTransport(async (_kind, envelope: any) => {
      writeFileSync(join(envelope.cwd, envelope.params.file_path), envelope.params.content, "utf8");
      return { output: "ok" };
    });
    cleanups.push(() => setTransport(null));
    const write = buildTools(ws, "t1").find((t) => t.name === "write")!;
    await write.execute("c1", { file_path: "same.txt", content: "identical\n" });

    expect(await checkpointStatus("sess-t1", ws, "req-t1")).toHaveLength(0);
  });
});

describe("extractBashManagedWriteTargets（bash 窄版目标文件提取）", () => {
  test("提取明确的目标文件参数，转成 cwd 相对路径", () => {
    expect(extractBashManagedWriteTargets("prettier --write src/a.ts src/b.ts", ws)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(extractBashManagedWriteTargets('npx prettier --write "a.ts"', ws)).toEqual([]); // 只认直接 prettier 命令
    expect(extractBashManagedWriteTargets("touch notes/new.md", ws)).toEqual(["notes/new.md"]);
  });

  test("目录、通配符、组合命令、非写命令、.kova 路径一律不提取", () => {
    expect(extractBashManagedWriteTargets("prettier --write .", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("prettier --write src", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("prettier --write \"src/*.ts\"", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("prettier --check src/a.ts", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("prettier --write a.ts && git add a.ts", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("touch .kova/plan/x.json", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("ls -la", ws)).toEqual([]);
  });
});

describe("bash managed-write 进检查点账本", () => {
  test("prettier --write a.ts：执行前后包 prepare/capture，产出可回滚的 ownership 记录", async () => {
    const target = join(ws, "fmt.ts");
    writeFileSync(target, "const   a=1\n");
    setTransport(async (_kind, envelope: any) => {
      // 模拟 prettier 重写该文件
      writeFileSync(target, "const a = 1;\n", "utf8");
      return { output: "formatted", exitCode: 0 };
    });
    cleanups.push(() => setTransport(null));
    const bash = buildTools(ws, "t1").find((t) => t.name === "bash")!;
    await bash.execute("b1", { command: "prettier --write fmt.ts" });

    const status = await checkpointStatus("sess-t1", ws, "req-t1");
    expect(status).toHaveLength(1);
    expect(status[0]).toMatchObject({ rel: "fmt.ts", status: "modified", undoable: true, exact: true });

    // 单文件回滚回到 prettier 跑之前的磁盘原样
    await checkpointUndo("sess-t1", ws, "req-t1", "fmt.ts");
    expect(readFileSync(target, "utf8")).toBe("const   a=1\n");
  });

  test("bash 参数是目录（prettier --write .）或转后台运行：不进 ownership 账本", async () => {
    setTransport(async (_kind, envelope: any) => {
      const p = envelope.params;
      if (String(p.command).includes("keep.ts")) writeFileSync(join(envelope.cwd, "keep.ts"), "changed\n");
      return { output: "started in background", taskId: 42, timedOut: true, exitCode: null };
    });
    cleanups.push(() => setTransport(null));
    const bash = buildTools(ws, "t1").find((t) => t.name === "bash")!;
    await bash.execute("b1", { command: "prettier --write ." });
    await bash.execute("b2", { command: "prettier --write keep.ts" });

    expect(await checkpointStatus("sess-t1", ws, "req-t1")).toHaveLength(0);
  });
});

describe("extractBashManagedWriteTargets AST 精度回归（防误认选项值/转义）", () => {
  test("带值选项的参数不会被误当成目标文件", () => {
    expect(extractBashManagedWriteTargets("prettier --write --config .prettierrc src/a.ts", ws)).toEqual(["src/a.ts"]);
    expect(extractBashManagedWriteTargets("prettier --write -c .prettierrc src/a.ts", ws)).toEqual(["src/a.ts"]);
    expect(extractBashManagedWriteTargets("eslint --fix --rule no-console:error src/a.ts", ws)).toEqual(["src/a.ts"]);
    expect(extractBashManagedWriteTargets("touch -d 2020-01-01 a.txt", ws)).toEqual(["a.txt"]);
  });

  test("引号路径、转义空格与拒绝花括号/波浪号/目录", () => {
    expect(extractBashManagedWriteTargets('touch "my file.txt"', ws)).toEqual(["my file.txt"]);
    expect(extractBashManagedWriteTargets("touch 'my file.txt'", ws)).toEqual(["my file.txt"]);
    expect(extractBashManagedWriteTargets("touch my\\ file.txt", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("prettier --write src/{a,b}.ts", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("prettier --write ~/a.txt", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("touch FOO=bar", ws)).toEqual(["FOO=bar"]); // 位置参数本身叫这个名字是合法的
    expect(extractBashManagedWriteTargets("FOO=bar touch a.txt", ws)).toEqual([]);
  });

  test("跨根 mv/cp 与源在区外的 cp 拒绝认领", () => {
    expect(extractBashManagedWriteTargets("cp /etc/hosts ./host.txt", ws)).toEqual([]);
    expect(extractBashManagedWriteTargets("mv ./a.ts ../outside.ts", ws)).toEqual([]);
  });
});
