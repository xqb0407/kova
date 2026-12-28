import { describe, expect, test } from "bun:test";
import { KovaClient, type ClientTransport } from "../src/index";

class FakeTransport implements ClientTransport {
  private lineHandlers = new Set<(line: string) => void>();
  readonly sent: Record<string, unknown>[] = [];

  async start(): Promise<void> {}

  send(line: string): void {
    const frame = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(frame);
    queueMicrotask(() => {
      for (const h of [...this.lineHandlers]) {
        h(
          JSON.stringify({
            id: frame.id,
            type: "sessions",
            sessions: [{ sessionId: "s1", hasUnread: true }],
            nextOffset: 10,
          }),
        );
      }
    });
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
}

describe("KovaClient.listSessions 参数透传", () => {
  test("透传服务端筛选/分页参数并返回 nextOffset", async () => {
    const transport = new FakeTransport();
    const client = new KovaClient({ transport });
    try {
      const res = await client.listSessions({
        includeSide: true,
        workspacePath: null,
        hasUnread: true,
        updatedAfter: 1700000000000,
        includeSessionIds: ["p1"],
        limit: 10,
        offset: 0,
      });
      expect(transport.sent).toHaveLength(1);
      expect(transport.sent[0]).toMatchObject({
        type: "list_sessions",
        includeSide: true,
        workspacePath: null,
        hasUnread: true,
        updatedAfter: 1700000000000,
        includeSessionIds: ["p1"],
        limit: 10,
        offset: 0,
      });
      expect(res.sessions).toHaveLength(1);
      expect(res.nextOffset).toBe(10);
    } finally {
      await client.close();
    }
  });
});
