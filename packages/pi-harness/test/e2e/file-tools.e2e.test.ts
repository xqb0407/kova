/**
 * 文件工具协议级 e2e：真 sidecar + 真实工具执行器 + 脚本化 OpenAI 兼容端点。
 *
 * 覆盖模型 → 工具 → 回执 → 下一轮上下文的完整链路：
 * 1. bash cat 查看文件后直接 edit（read-state 回填）成功；
 * 2. edit 后 read 返回正文，不是 Wasted call 存根；
 * 3. 未 read 直接 write 被拒，read 后可写；
 * 4. read 后文件被外部改动：旧内容 edit 要求重读，重读后用当前内容 edit 成功。
 *
 * 不消耗模型额度；不依赖 Electron 渲染层。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bootAgentSession,
  messagesOf,
  textOf,
  toolNamesOf,
  type BootedAgent,
  type Body,
} from "./harness";

let agent: BootedAgent | null = null;

afterAll(() => {
  try {
    agent?.harness.stop();
  } catch {
    /* 已退出 */
  }
  try {
    agent?.mock.close();
  } catch {
    /* 已关闭 */
  }
  if (agent) {
    try {
      rmSync(agent.root, { recursive: true, force: true });
    } catch {
      /* 清扫失败非致命 */
    }
  }
});

describe("文件工具 e2e", () => {
  test(
    "bash 查看后直接 edit、未 read 写被拒、edit 后 read 返回正文、外部改动后要求重读",
    async () => {
      let workspace = "";
      const calls: string[] = [];
      const toolReport: Record<string, string> = {};
      agent = await bootAgentSession({
        threadId: "t-file-tools",
        prefix: "kova-file-tools-e2e-",
        // 走真实的本地工具执行器（bash/read/write/edit）
        localTools: true,
        seedWorkspace: (dir) => {
          workspace = dir;
          writeFileSync(join(dir, "note.txt"), "hello\n");
          writeFileSync(join(dir, "existing.txt"), "old\n");
          writeFileSync(join(dir, "stale.txt"), "v1\n");
        },
        router: (body: Body) => {
          // 标题/压缩等旁路请求不下发工具，直接回文本
          if (toolNamesOf(body).length === 0) {
            return { kind: "text", text: "E2E SIDE" };
          }
          const tools = messagesOf(body).filter((m) => m.role === "tool");
          const toolCount = tools.length;
          const lastToolText = textOf(tools.at(-1)?.content ?? "");
          if (toolCount === 0) {
            calls.push("bash");
            return { kind: "tool", name: "bash", args: { command: "cat note.txt" } };
          }
          if (toolCount === 1) {
            calls.push("edit-via-bash");
            return {
              kind: "tool",
              name: "edit",
              args: { file_path: "note.txt", edits: [{ oldText: "hello", newText: "hi" }] },
            };
          }
          if (toolCount === 2) {
            calls.push("read-after-edit");
            return { kind: "tool", name: "read", args: { file_path: "note.txt" } };
          }
          if (toolCount === 3) {
            toolReport.noteReadBack = lastToolText;
            calls.push("write-unread");
            return {
              kind: "tool",
              name: "write",
              args: { file_path: "existing.txt", content: "new\n" },
            };
          }
          if (toolCount === 4) {
            toolReport.writeUnread = lastToolText;
            calls.push("read-existing");
            return { kind: "tool", name: "read", args: { file_path: "existing.txt" } };
          }
          if (toolCount === 5) {
            calls.push("write-after-read");
            return {
              kind: "tool",
              name: "write",
              args: { file_path: "existing.txt", content: "new\n" },
            };
          }
          if (toolCount === 6) {
            calls.push("read-stale");
            return { kind: "tool", name: "read", args: { file_path: "stale.txt" } };
          }
          if (toolCount === 7) {
            // read 之后外部修改文件：旧视图 edit 应被 stale 守卫拦截
            writeFileSync(join(workspace, "stale.txt"), "v2\n");
            calls.push("edit-stale");
            return {
              kind: "tool",
              name: "edit",
              args: { file_path: "stale.txt", edits: [{ oldText: "v2", newText: "v3" }] },
            };
          }
          if (toolCount === 8) {
            toolReport.staleEdit = lastToolText;
            calls.push("reread-stale");
            return { kind: "tool", name: "read", args: { file_path: "stale.txt" } };
          }
          if (toolCount === 9) {
            calls.push("edit-current");
            return {
              kind: "tool",
              name: "edit",
              args: { file_path: "stale.txt", edits: [{ oldText: "v2", newText: "v3" }] },
            };
          }
          calls.push("done");
          return { kind: "text", text: "E2E_DONE" };
        },
      });

      await agent.harness.prompt({
        threadId: "t-file-tools",
        sessionId: agent.sessionId,
        cwd: workspace,
        text: "按流程修改这些文件",
      });

      expect(calls).toEqual([
        "bash",
        "edit-via-bash",
        "read-after-edit",
        "write-unread",
        "read-existing",
        "write-after-read",
        "read-stale",
        "edit-stale",
        "reread-stale",
        "edit-current",
        "done",
      ]);
      expect(toolReport.noteReadBack).toContain("1\thi");
      expect(toolReport.noteReadBack).not.toContain("Wasted call");
      expect(toolReport.writeUnread).toContain("read it first");
      expect(toolReport.staleEdit).toContain("it changed since you last read it");
      expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("hi\n");
      expect(readFileSync(join(workspace, "existing.txt"), "utf8")).toBe("new\n");
      expect(readFileSync(join(workspace, "stale.txt"), "utf8")).toBe("v3\n");
    },
  );
});
