/**
 * 知识库工具模拟（零模型额度）：
 *   bun run --filter pi-agent-sidecar sim:kb
 *
 * 真 sidecar 进程 + 本地脚本化 OpenAI 兼容端点。脚本扮演模型，依次调用
 * kb_search → kb_read → kb_write，验证 agent 工具链路和资料库落盘，不请求
 * 任何真实模型。适合没有模型额度时手动验收/演示。
 *
 * 模拟内容：
 * 1. 在临时资料库里播种「产品」知识库与《部署手册》；
 * 2. 模型先搜索、再读取笔记，最后把结论写成《部署结论》；
 * 3. 打印每次工具调用的参数、最终文件路径与正文。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bootAgentSession,
  lastMessageIsToolResult,
  lastToolResultText,
  toolNamesOf,
  type Body,
  type Frame,
  type MockReply,
} from "../test/e2e/harness.ts";

const NOTE_REL = "知识库/产品/部署手册.md";
const OUT_REL = "知识库/产品/部署结论.md";

function seedLibrary(library: string): void {
  mkdirSync(join(library, "知识库", "产品"), { recursive: true });
  writeFileSync(
    join(library, NOTE_REL),
    [
      "# 部署手册",
      "",
      "## 前置",
      "",
      "先备份数据库。",
      "",
      "## 回滚",
      "",
      "使用上一版镜像。",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(library, ".knowledge-bases.json"),
    JSON.stringify(
      {
        version: 1,
        kbs: [
          {
            id: "kb-product",
            name: "产品",
            folder: "知识库/产品",
            scope: "user",
            workspaceIds: [],
            default: true,
            createdAt: new Date(0).toISOString(),
          },
        ],
      },
      null,
      2,
    ),
  );
}

function clip(text: string, max = 300): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/** 脚本化模型：按上一条工具结果决定下一步 */
const router = (body: Body): MockReply => {
  // 标题/摘要类旁路请求没有工具表，不能回放工具调用
  if (!toolNamesOf(body).includes("kb_write")) {
    return { kind: "text", text: "ok" };
  }
  if (!lastMessageIsToolResult(body)) {
    return {
      kind: "tool",
      name: "kb_search",
      args: { query: "部署 回滚", scope: "library" },
    };
  }
  const last = lastToolResultText(body);
  if (last.includes("## library")) {
    return {
      kind: "tool",
      name: "kb_read",
      args: { source: "library", path: NOTE_REL },
    };
  }
  if (last.includes("source: library")) {
    return {
      kind: "tool",
      name: "kb_write",
      args: {
        mode: "create",
        title: "部署结论",
        tags: ["部署", "回滚"],
        content: "# 部署结论\n\n- 迁移前先备份数据库\n- 回滚使用上一版镜像\n",
      },
    };
  }
  if (last.includes("saved:")) {
    const cite = /cite: (.+)/u.exec(last)?.[1] ?? "";
    return { kind: "text", text: `已整理成资料库笔记。${cite}` };
  }
  return { kind: "text", text: "ok" };
};

const booted = await bootAgentSession({
  threadId: "sim-kb",
  prefix: "kova-kb-sim-",
  approvalLevel: "auto",
  router,
  seedLibrary,
});

try {
  console.log("📚 临时资料库:", booted.library);
  console.log("🎭 模型: 本地脚本化端点（不消耗额度）\n");

  const promptPromise = booted.harness.prompt({
    threadId: "sim-kb",
    sessionId: booted.sessionId,
    cwd: booted.workspace,
    text: "查资料库里的部署手册，把结论整理成一条新笔记",
  });
  // waitFor 先失败时 finally 会杀进程，这里兜底避免未处理的 promise rejection
  promptPromise.catch(() => {});

  for (const tool of ["kb_search", "kb_read", "kb_write"]) {
    const frame = await booted.harness.waitFor(
      (f: Frame) => {
        const event = f.event as { type?: string; toolName?: string } | undefined;
        return event?.type === "tool_execution_start" && event.toolName === tool;
      },
      30_000,
      tool,
    );
    const args = (frame.event as { args?: unknown } | undefined)?.args;
    console.log(`▶ 模型调用 ${tool}`);
    console.log(`  args: ${clip(JSON.stringify(args ?? null))}\n`);
  }

  await promptPromise;

  const outPath = join(booted.library, OUT_REL);
  if (!existsSync(outPath)) {
    throw new Error(`expected note not found: ${OUT_REL}`);
  }
  console.log(`✅ 已生成资料库笔记: ${OUT_REL}`);
  console.log("─".repeat(48));
  console.log(readFileSync(outPath, "utf8").trim());
  console.log("─".repeat(48));
} finally {
  booted.harness.stop();
  booted.mock.close();
  rmSync(booted.root, { recursive: true, force: true });
}
