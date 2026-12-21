/**
 * 文件工具协议级 e2e：真 sidecar + 真实工具执行器 + 脚本化 OpenAI 兼容端点。
 *
 * 覆盖模型 → 工具 → 回执 → 下一轮上下文的完整链路：
 * 1. bash cat 查看文件后直接 edit（不先 read）成功，不再多一轮 read；
 * 2. 未 read 直接 write 覆盖已有文件成功；
 * 3. read 后文件被外部改动：旧 oldText 得到重读指引，用当前内容 edit 成功。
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
    "bash 查看后直接 edit、未 read 直接 write 均成功；外部改动后按当前内容 edit",
    async () => {
      let workspace = "";
      let noteReadBack = "";
      const calls: string[] = [];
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
          const toolCount = messagesOf(body).filter((m) => m.role === "tool").length;
          if (toolCount === 0) {
            calls.push("bash");
            return { kind: "tool", name: "bash", args: { command: "cat note.txt" } };
          }
          if (toolCount === 1) {
            calls.push("edit");
            return {
              kind: "tool",
              name: "edit",
              args: {
                file_path: "note.txt",
                edits: [{ oldText: "hello", newText: "hi" }],
              },
            };
          }
          if (toolCount === 2) {
            calls.push("read-after-edit");
            return { kind: "tool", name: "read", args: { file_path: "note.txt" } };
          }
          if (toolCount === 3) {
            // edit 后重读必须返回正文，而不是 Wasted call 存根
            noteReadBack = textOf(messagesOf(body).filter((m) => m.role === "tool").at(-1)?.content ?? "");
            calls.push("write");
            return {
              kind: "tool",
              name: "write",
              args: { file_path: "existing.txt", content: "new\n" },
            };
          }
          if (toolCount === 4) {
            calls.push("read");
            return { kind: "tool", name: "read", args: { file_path: "stale.txt" } };
          }
          if (toolCount === 5) {
            // read 之后外部修改文件，旧 oldText 应命中自愈式 not_found 提示
            writeFileSync(join(workspace, "stale.txt"), "v2\n");
            calls.push("edit-stale");
            return {
              kind: "tool",
              name: "edit",
              args: {
                file_path: "stale.txt",
                edits: [{ oldText: "v1", newText: "x" }],
              },
            };
          }
          if (toolCount === 6) {
            calls.push("edit-current");
            return {
              kind: "tool",
              name: "edit",
              args: {
                file_path: "stale.txt",
                edits: [{ oldText: "v2", newText: "v3" }],
              },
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

      // 链路：bash 查看 → edit（没有提前 read）→ edit 后 read 返回正文 → write → read → 旧内容失败 → 当前内容成功
      expect(calls).toEqual([
        "bash",
        "edit",
        "read-after-edit",
        "write",
        "read",
        "edit-stale",
        "edit-current",
        "done",
      ]);
      expect(noteReadBack).toContain("1\thi");
      expect(noteReadBack).not.toContain("Wasted call");
      expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("hi\n");
      expect(readFileSync(join(workspace, "existing.txt"), "utf8")).toBe("new\n");
      expect(readFileSync(join(workspace, "stale.txt"), "utf8")).toBe("v3\n");

      const toolResults = agent.mock.requests.flatMap((entry) =>
        messagesOf(entry)
          .filter((m) => m.role === "tool")
          .map((m) => textOf(m.content)),
      );
      expect(toolResults.every((text) => !text.includes("read it first"))).toBe(true);
      expect(toolResults.some((text) => text.includes("Re-read the file with read"))).toBe(
        true,
      );
    },
  );
});
