/**
 * kb_write 协议级 e2e：真 sidecar 进程 + 本地脚本化 OpenAI 兼容端点。
 *
 * 覆盖：agent 工具表里能看到 kb_write；模型发起 create → 磁盘出现 Markdown
 * 笔记（frontmatter/正文正确）；append → 内容追加；overwrite → 整体替换；
 * 对 .knote 的写入被明确拒绝且不落盘。
 *
 * 为什么必须 e2e：kb_write 跨 protocol → agent 工具表 → 审批/模式过滤 →
 * 文件系统四层；单测只验证 execute 本身，无法证明工具真的进了 agent 的工具
 * 列表、模型调用能被真实执行。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bootAgentSession,
  lastMessageIsToolResult,
  lastToolResultText,
  lastUserTextOf,
  toolNamesOf,
  type Body,
  type Frame,
  type MockReply,
} from "./harness";

const CLEANUPS: Array<{ root: string; stop: () => void }> = [];
afterAll(() => {
  for (const entry of CLEANUPS) {
    try {
      entry.stop();
    } catch {
      /* 已退出 */
    }
    try {
      rmSync(entry.root, { recursive: true, force: true });
    } catch {
      /* 清扫失败非致命 */
    }
  }
});

describe("kb_write e2e（mock provider，无模型额度）", () => {
  test("创建/追加/覆盖资料库笔记，.knote 拒绝写入", async () => {
    let nativeWriteToolResult = "";
    let savedToolResult = "";
    const { root, harness, library, mock, workspace, sessionId } =
      await bootAgentSession({
        threadId: "e2e-kb-write",
        prefix: "kova-kb-write-e2e-",
        // 「产品」是已建 KB：create 的显式 dir 落在 KB 内才按原路径落盘
        seedLibrary: (library) => {
          mkdirSync(join(library, "产品"), { recursive: true });
          writeFileSync(
            join(library, ".knowledge-bases.json"),
            `${JSON.stringify({
              version: 1,
              kbs: [
                {
                  id: "kb-e2e-products",
                  name: "产品",
                  folder: "产品",
                  scope: "user",
                  workspaceIds: [],
                  createdAt: "2026-01-01T00:00:00.000Z",
                },
              ],
            }, null, 2)}\n`,
          );
        },
        router: (body: Body): MockReply => {
          const lastUser = lastUserTextOf(body);
          const toolDone = lastMessageIsToolResult(body);
          // 只有真正的 agent 轮（工具表里有 kb_write）才回放工具调用；标题/
          // 摘要类旁路请求没有工具表，不能给它塞 tool_calls
          const canCall = toolNamesOf(body).includes("kb_write");
          if (lastUser.includes("保存到资料库")) {
            if (!toolDone && canCall) {
              return {
                kind: "tool",
                name: "kb_write",
                args: {
                  mode: "create",
                  title: "PRD",
                  dir: "产品",
                  tags: ["prd"],
                  content: "# PRD\n\n目标\n",
                },
              };
            }
            if (toolDone) savedToolResult = lastToolResultText(body);
            return { kind: "text", text: "已保存" };
          }
          if (lastUser.includes("追加风险")) {
            if (!toolDone && canCall) {
              return {
                kind: "tool",
                name: "kb_write",
                args: {
                  mode: "append",
                  path: "产品/PRD.md",
                  content: "## 风险\n\n暂无\n",
                },
              };
            }
            return { kind: "text", text: "已追加" };
          }
          if (lastUser.includes("覆盖")) {
            if (!toolDone && canCall) {
              return {
                kind: "tool",
                name: "kb_write",
                args: {
                  mode: "overwrite",
                  path: "产品/PRD.md",
                  content: "# PRD v2\n\n新版\n",
                },
              };
            }
            return { kind: "text", text: "已覆盖" };
          }
          if (lastUser.includes("原生笔记")) {
            if (!toolDone && canCall) {
              return {
                kind: "tool",
                name: "kb_write",
                args: {
                  mode: "create",
                  path: "产品/原生.knote",
                  content: "x",
                },
              };
            }
            if (toolDone) nativeWriteToolResult = lastToolResultText(body);
            return { kind: "text", text: "无法写入原生笔记" };
          }
          return { kind: "text", text: "ok" };
        },
      });
    CLEANUPS.push({
      root,
      stop: () => {
        harness.stop();
        mock.close();
      },
    });

    // 工具表里必须有 kb_write（Plan/Ask 不注入，这里是 agent/auto 档）
    const firstPrompt = harness.prompt({
      threadId: "e2e-kb-write",
      sessionId,
      cwd: workspace,
      text: "把这份 PRD 保存到资料库",
    });
    const firstPromptRequest = await mock.waitForRequest(
      (body) => lastUserTextOf(body).includes("保存到资料库"),
      20_000,
    );
    expect(toolNamesOf(firstPromptRequest)).toContain("kb_write");
    await firstPrompt;

    const notePath = join(library, "产品", "PRD.md");
    expect(existsSync(notePath)).toBe(true);
    expect(readFileSync(notePath, "utf8")).toContain('title: "PRD"');
    expect(readFileSync(notePath, "utf8")).toContain("目标");
    expect(savedToolResult).toContain("mode: create");
    expect(savedToolResult).toContain("cite: [资料库：PRD]");

    await harness.prompt({
      threadId: "e2e-kb-write",
      sessionId,
      cwd: workspace,
      text: "在 PRD 末尾追加风险章节",
    });
    expect(readFileSync(notePath, "utf8")).toContain("## 风险");

    await harness.prompt({
      threadId: "e2e-kb-write",
      sessionId,
      cwd: workspace,
      text: "把 PRD 覆盖成第二版",
    });
    const overwritten = readFileSync(notePath, "utf8");
    expect(overwritten).toContain("# PRD v2");
    expect(overwritten).not.toContain("## 风险");

    await harness.prompt({
      threadId: "e2e-kb-write",
      sessionId,
      cwd: workspace,
      text: "把内容写进一个原生笔记",
    });
    expect(nativeWriteToolResult).toContain("only writes Markdown");
    expect(existsSync(join(library, "产品", "原生.knote"))).toBe(false);
  }, 120_000);

  test("审批档：kb_write 先挂审批卡，确认后才落盘", async () => {
    const threadId = "e2e-kb-write-approval";
    const { root, harness, library, mock, workspace, sessionId } =
      await bootAgentSession({
        threadId,
        prefix: "kova-kb-write-approval-",
        approvalLevel: "ask",
        router: (body: Body): MockReply => {
          const lastUser = lastUserTextOf(body);
          const toolDone = lastMessageIsToolResult(body);
          const canCall = toolNamesOf(body).includes("kb_write");
          if (lastUser.includes("审批")) {
            if (!toolDone && canCall) {
              return {
                kind: "tool",
                name: "kb_write",
                args: {
                  mode: "create",
                  title: "审批笔记",
                  content: "# 审批\n\n确认后落盘\n",
                },
              };
            }
            return { kind: "text", text: "已保存" };
          }
          return { kind: "text", text: "ok" };
        },
      });
    CLEANUPS.push({
      root,
      stop: () => {
        harness.stop();
        mock.close();
      },
    });

    const promptPromise = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "把这份内容保存到资料库（审批）",
    });
    const approval = await harness.waitFor(
      (frame: Frame) =>
        (frame.chunk as { type?: string } | undefined)?.type ===
        "data-toolApproval",
      30_000,
      "kb_write approval",
    );
    const payload = (
      approval.chunk as {
        data?: { approvalId?: string; toolName?: string };
      }
    ).data;
    expect(payload?.toolName).toBe("kb_write");
    const approvalId = payload?.approvalId ?? "";
    expect(approvalId).toBeTruthy();
    // 未指定 dir：按项目会话落点懒创建默认 KB（项目/workspace/workspace/）
    const notePath = join(library, "项目", "workspace", "workspace", "审批笔记.md");
    // 审批前绝不落盘
    expect(existsSync(notePath)).toBe(false);

    await harness.command({
      type: "tool_confirm",
      threadId,
      sessionId,
      approvalId,
      approved: true,
    });
    await promptPromise;
    expect(existsSync(notePath)).toBe(true);
    expect(readFileSync(notePath, "utf8")).toContain("确认后落盘");
  }, 120_000);
});
