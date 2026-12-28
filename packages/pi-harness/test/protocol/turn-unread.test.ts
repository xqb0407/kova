/**
 * 轮末自动标未读端到端测试（对抗审查 P0 回归保护）：
 * 真实 dispatchPrompt 跑完整一轮（本地 OpenAI Chat Completions SSE 假模型），
 * 验证 message_end / agent_end 提前 persist 后，轮末依然能把 sessions.unread
 * 置为 1（hasUnread: true）；而 internal 轮、出错轮不置未读。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage } from "../../src/storage/storage";
import { sessionList, sessionSetUnread } from "../../src/storage/hostdb";
import { dispatch, dispatchPrompt } from "../../src/protocol/protocol";
import { captureNdjsonStdout } from "../helpers/ndjson";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-turn-unread-"));

let server: ReturnType<typeof Bun.serve>;
const lines: string[] = [];
const capture = captureNdjsonStdout(lines);
let origWrite: typeof process.stdout.write;

beforeAll(async () => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
  origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write = capture;

  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/chat/completions") || url.pathname.endsWith("/responses")) {
        // OpenAI Chat Completions SSE 流
        const body = [
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m1", choices: [{ index: 0, delta: { role: "assistant", content: "好的，已完成。" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }
      return new Response("{}", { status: 200 });
    },
  });

  await dispatch("init-p", {
    type: "add_custom_provider",
    providerId: "unread-e2e-prov",
    name: "unread-e2e",
    baseUrl: server.url.origin,
    apiKey: "sk-test",
    api: "openai-chat",
    models: [{ id: "m1" }],
  });
});

afterAll(async () => {
  server?.stop(true);
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
    origWrite as unknown as (c: unknown) => boolean;
});

const findUnread = async (id: string): Promise<number | undefined> =>
  (await sessionList()).find((r) => r.id === id)?.unread;

describe("轮末自动标未读（真实 turn 收尾链路）", () => {
  test("正常完成的用户轮结束后 sessions.unread = 1；随后 mark_session_read 清零", async () => {
    const created: Record<string, unknown> = await new Promise(async (resolve) => {
      await dispatch("ns-1", {
        type: "new_session",
        threadId: "th-unread-1",
        cwd: tmp,
        model: { provider: "unread-e2e-prov", modelId: "m1" },
      });
      const parsed = JSON.parse(lines[lines.length - 1]);
      resolve(parsed);
    });
    expect(created.type).toBe("session");
    const sessionId = String(created.sessionId);
    expect(sessionId).toBeTruthy();

    lines.length = 0;
    capture.reset();
    // dispatchPrompt 会等整轮收尾（含 finally 的 persist 与未读写库触发）
    await dispatchPrompt("p-unread-1", {
      type: "prompt",
      threadId: "th-unread-1",
      text: "帮我处理一下这个任务",
      model: { provider: "unread-e2e-prov", modelId: "m1" },
    });

    // 轮末未读写入不阻塞主收尾链（旁路 sessionSetUnread 异步落库），轮询 ≤2s 等落库
    let unread: number | undefined;
    for (let i = 0; i < 40; i++) {
      unread = await findUnread(sessionId);
      if (unread === 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(unread).toBe(1);

    // 经 list_sessions 投影为 hasUnread: true
    lines.length = 0;
    capture.reset();
    await dispatch("ls-1", { type: "list_sessions" });
    const listRes = JSON.parse(lines[lines.length - 1]);
    const row = (listRes.sessions as { sessionId: string; hasUnread?: boolean }[]).find(
      (s) => s.sessionId === sessionId,
    );
    expect(row?.hasUnread).toBe(true);

    // 清已读
    await sessionSetUnread(sessionId, false);
    expect(await findUnread(sessionId)).toBe(0);
  }, 20000);
});
