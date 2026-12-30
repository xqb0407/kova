/**
 * 端到端（真 sidecar 进程 + 本地脚本化模型 + 真实工具落盘）：
 * 1) ask 审批档下只读 bash（ls）免审批直接执行，且纯读轮所有权账本为空；
 * 2) 非 git 工作目录里 write 新建文件进入所有权账本，可通过 checkpoint_undo 撤回。
 * 全程临时目录隔离（含 PI_CHECKPOINT_DIR），不碰开发机真实 ~/.kova，不拉起桌面窗口。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bootAgentSession, lastMessageIsToolResult, lastUserTextOf, type BootedAgent } from "./harness";

const booted: BootedAgent[] = [];

afterEach(async () => {
  for (const b of booted.splice(0)) {
    try {
      b.harness.stop();
    } catch {
      /* ignore */
    }
    b.mock.close();
    try {
      rmSync(b.root, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("文件变更与工具循环 E2E", () => {
  test("ask 档 ls 免审批且零账本；write 进账本并可撤回", async () => {
    let round = 0;
    const b = await bootAgentSession({
      threadId: "e2e-cp-loop",
      standalone: true,
      approvalLevel: "ask",
      router: (body) => {
        const lastUser = lastUserTextOf(body);
        // 刚收到工具结果 → 本轮该回文本收尾
        if (lastMessageIsToolResult(body)) {
          if (round === 1) {
            round = 10;
            return { kind: "text", text: "只读查看完成" };
          }
          if (round === 2) {
            round = 20;
            return { kind: "text", text: "文件已建好" };
          }
          return { kind: "text", text: "ok" };
        }
        if (lastUser.includes("看目录")) {
          round = 1;
          return { kind: "tool", name: "bash", args: { command: "ls -la" } };
        }
        if (lastUser.includes("建文件")) {
          round = 2;
          return {
            kind: "tool",
            name: "write",
            args: { file_path: "created-by-agent.html", content: "<h1>hi</h1>\n" },
          };
        }
        return { kind: "text", text: "ok" };
      },
    });
    booted.push(b);

    /**
     * 发 prompt 并等到该请求的 finish 帧（按信封 id 精确匹配，避免命中上一轮旧帧）。
     * ask 档下需要审批的工具会先发 data-toolApproval 挂起，这里按 autoApprove 自动放行。
     */
    const runPrompt = async (text: string, autoApprove = false): Promise<string> => {
      const id = b.harness.send({
        type: "prompt",
        threadId: "e2e-cp-loop",
        sessionId: b.sessionId,
        cwd: b.workspace,
        text,
      });
      if (autoApprove) {
        const approval = await b.harness.waitFor(
          (f) =>
            f.id === id &&
            (f.chunk as { type?: string } | undefined)?.type === "data-toolApproval",
          15_000,
          `tool approval (${text})`,
        );
        const data = (approval.chunk as { data?: { approvalId?: unknown } }).data;
        const approvalId = String(data?.approvalId ?? "");
        expect(approvalId.length).toBeGreaterThan(0);
        await b.harness.command({
          type: "tool_confirm",
          threadId: "e2e-cp-loop",
          sessionId: b.sessionId,
          approvalId,
          approved: true,
        });
      }
      await b.harness.waitFor(
        (f) => f.id === id && (f.chunk as { type?: string } | undefined)?.type === "finish",
        20_000,
        `prompt finish (${text})`,
      );
      return id;
    };

    // 第 1 轮：ls —— 免审批没生效的话 ask 档会挂起等 tool_confirm，直到超时失败
    const lsTurn = await runPrompt("看目录");
    expect(round).toBe(10);
    const status1 = await b.harness.command({
      type: "checkpoint_status",
      sessionId: b.sessionId,
      cwd: b.workspace,
      turnId: lsTurn,
    });
    expect(status1.files).toEqual([]);

    // 第 2 轮：write 新建文件 —— 应进本轮所有权账本（非 git 目录同样成立）
    const writeTurn = await runPrompt("建文件", true);
    expect(round).toBe(20);
    expect(existsSync(join(b.workspace, "created-by-agent.html"))).toBe(true);

    const status2 = await b.harness.command({
      type: "checkpoint_status",
      sessionId: b.sessionId,
      cwd: b.workspace,
      turnId: writeTurn,
    });
    const files2 = (status2.files ?? []) as Array<{
      rel: string;
      status: string;
      undoable: boolean;
    }>;
    expect(files2.map((f) => f.rel)).toContain("created-by-agent.html");
    const created = files2.find((f) => f.rel === "created-by-agent.html")!;
    expect(created.status).toBe("added");
    expect(created.undoable).toBe(true);

    // 撤回该文件 → 磁盘上的新文件被删除
    const undo = await b.harness.command({
      type: "checkpoint_undo",
      sessionId: b.sessionId,
      cwd: b.workspace,
      turnId: writeTurn,
      rel: "created-by-agent.html",
    });
    expect(undo.ok).toBe(true);
    expect(existsSync(join(b.workspace, "created-by-agent.html"))).toBe(false);
  }, { timeout: 60_000 });
});
