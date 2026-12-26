import { describe, expect, test } from "bun:test";
import { KovaClient, type ClientTransport } from "../src/index";

class FakeTransport implements ClientTransport {
  private lineHandlers = new Set<(line: string) => void>();
  readonly sent: string[] = [];
  readonly canceled: string[] = [];

  async start(): Promise<void> {}

  send(line: string): void {
    this.sent.push(line);
  }

  cancelQueued(id: string): boolean {
    this.canceled.push(id);
    return true;
  }

  async close(): Promise<void> {}

  onLine(handler: (line: string) => void): () => void {
    this.lineHandlers.add(handler);
    return () => {
      this.lineHandlers.delete(handler);
    };
  }

  onClose(_handler: (reason?: string) => void): () => void {
    return () => undefined;
  }

  emit(frame: Record<string, unknown>): void {
    const line = JSON.stringify(frame);
    for (const handler of [...this.lineHandlers]) handler(line);
  }
}

describe("KovaClient prompt idempotency", () => {
  test("重复 requestId 的 accepted(duplicate) 结算 PromptRun，不永久挂起", async () => {
    const transport = new FakeTransport();
    const client = new KovaClient({ transport });
    try {
      const run = client.prompt(
        { sessionId: "s1", text: "hello" },
        { requestId: "p1" },
      );
      expect(transport.sent).toHaveLength(1);
      transport.emit({ id: "p1", type: "accepted", duplicate: true });
      const final = await run.final;
      expect(final.ok).toBe(false);
      expect(String(final.errorText)).toContain("duplicate requestId");
    } finally {
      await client.close();
    }
  });

  test("请求超时会取消 transport 队列中的非幂等帧", async () => {
    const transport = new FakeTransport();
    const client = new KovaClient({ transport });
    try {
      await expect(
        client.request({ type: "new_session", id: "slow-request" }, { timeoutMs: 20 }),
      ).rejects.toThrow("timed out");
      expect(transport.canceled).toEqual(["slow-request"]);
    } finally {
      await client.close();
    }
  });

  test("普通 accepted 不结算 PromptRun，后续 chunk 正常送达", async () => {
    const transport = new FakeTransport();
    const client = new KovaClient({ transport });
    try {
      const run = client.prompt(
        { sessionId: "s1", text: "hello" },
        { requestId: "p2" },
      );
      transport.emit({ id: "p2", type: "accepted" });
      transport.emit({ id: "p2", chunk: { type: "text-delta", delta: "hi" } });
      transport.emit({ id: "p2", chunk: { type: "finish" } });
      const events = [];
      for await (const event of run) events.push(event);
      expect(events.map((event) => event.type)).toEqual(["text-delta", "finish"]);
      expect(await run.final).toEqual({ ok: true });
    } finally {
      await client.close();
    }
  });
});
