/**
 * prompt 流事件：把 runtime 的 UIMessageChunk 归类成 SDK 消费者好处理的联合类型。
 * 原始 chunk 始终保留在 `raw` 里；新增 chunk 类型会落到 `{ type: "data" }`，不丢信息。
 */
export type JsonFrame = Record<string, any>;

export type PromptEvent =
  | { type: "text-start"; id?: string; raw: JsonFrame }
  | { type: "text-delta"; id?: string; delta: string; raw: JsonFrame }
  | { type: "text-end"; id?: string; raw: JsonFrame }
  | { type: "reasoning-start"; id?: string; raw: JsonFrame }
  | { type: "reasoning-delta"; id?: string; delta: string; raw: JsonFrame }
  | { type: "reasoning-end"; id?: string; raw: JsonFrame }
  | {
      type: "tool-input";
      toolCallId?: string;
      toolName?: string;
      input?: unknown;
      raw: JsonFrame;
    }
  | { type: "tool-output"; toolCallId?: string; output?: unknown; raw: JsonFrame }
  | { type: "tool-error"; toolCallId?: string; errorText: string; raw: JsonFrame }
  | { type: "approval"; data: JsonFrame; raw: JsonFrame }
  | { type: "question"; data: JsonFrame; raw: JsonFrame }
  | { type: "data"; chunkType: string; data: unknown; raw: JsonFrame }
  | { type: "finish"; raw: JsonFrame }
  | { type: "error"; errorText: string; raw: JsonFrame };

export type PromptResult = { ok: boolean; errorText?: string };

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function classifyPromptChunk(chunk: JsonFrame): PromptEvent {
  const kind = typeof chunk.type === "string" ? chunk.type : "";
  switch (kind) {
    case "text-start":
      return { type: "text-start", id: optionalString(chunk.id), raw: chunk };
    case "text-delta":
      return {
        type: "text-delta",
        id: optionalString(chunk.id),
        delta: typeof chunk.delta === "string" ? chunk.delta : "",
        raw: chunk,
      };
    case "text-end":
      return { type: "text-end", id: optionalString(chunk.id), raw: chunk };
    case "reasoning-start":
      return { type: "reasoning-start", id: optionalString(chunk.id), raw: chunk };
    case "reasoning-delta":
      return {
        type: "reasoning-delta",
        id: optionalString(chunk.id),
        delta: typeof chunk.delta === "string" ? chunk.delta : "",
        raw: chunk,
      };
    case "reasoning-end":
      return { type: "reasoning-end", id: optionalString(chunk.id), raw: chunk };
    case "tool-input-available":
      return {
        type: "tool-input",
        toolCallId: optionalString(chunk.toolCallId),
        toolName: optionalString(chunk.toolName),
        input: chunk.input,
        raw: chunk,
      };
    case "tool-output-available":
      return {
        type: "tool-output",
        toolCallId: optionalString(chunk.toolCallId),
        output: chunk.output,
        raw: chunk,
      };
    case "tool-output-error":
      return {
        type: "tool-error",
        toolCallId: optionalString(chunk.toolCallId),
        errorText: typeof chunk.errorText === "string" ? chunk.errorText : "tool error",
        raw: chunk,
      };
    case "data-toolApproval":
      return {
        type: "approval",
        data: (chunk.data ?? {}) as JsonFrame,
        raw: chunk,
      };
    case "data-question":
      return {
        type: "question",
        data: (chunk.data ?? {}) as JsonFrame,
        raw: chunk,
      };
    case "finish":
      return { type: "finish", raw: chunk };
    case "error":
      return {
        type: "error",
        errorText: typeof chunk.errorText === "string" ? chunk.errorText : "agent error",
        raw: chunk,
      };
    default:
      return {
        type: "data",
        chunkType: kind,
        data: chunk.data ?? chunk,
        raw: chunk,
      };
  }
}

type Waiter = {
  resolve: (result: IteratorResult<PromptEvent>) => void;
};

/**
 * 一次 prompt 的流式句柄：可 `for await (const event of run)`，也可 `await run.final`。
 * finish / error 结算后，迭代器会先吐出该终止事件再结束。
 */
export class PromptRun implements AsyncIterable<PromptEvent> {
  private buffer: PromptEvent[] = [];
  private waiters: Waiter[] = [];
  private ended = false;
  /** 消费者提前 return() 后不再缓冲中间事件，但 final 仍按终止帧结算 */
  private abandoned = false;
  private result: PromptResult | null = null;
  private finalResolve!: (result: PromptResult) => void;
  readonly final: Promise<PromptResult>;

  constructor(readonly requestId: string) {
    this.final = new Promise<PromptResult>((resolve) => {
      this.finalResolve = resolve;
    });
  }

  push(event: PromptEvent): void {
    if (this.result) return;
    const terminal = event.type === "finish" || event.type === "error";
    if (terminal) {
      this.result =
        event.type === "finish"
          ? { ok: true }
          : { ok: false, errorText: event.errorText };
      this.finalResolve(this.result);
    }
    if (this.abandoned) {
      if (terminal) {
        this.ended = true;
        while (this.waiters.length > 0) {
          this.waiters.shift()!.resolve({ done: true, value: undefined });
        }
      }
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: event });
    } else {
      this.buffer.push(event);
    }
    if (terminal) {
      this.ended = true;
      while (this.waiters.length > 0) {
        this.waiters.shift()!.resolve({ done: true, value: undefined });
      }
    }
  }

  fail(errorText: string): void {
    if (this.result) return;
    this.push({ type: "error", errorText, raw: { type: "error", errorText } });
  }

  private next(): Promise<IteratorResult<PromptEvent>> {
    if (this.buffer.length > 0) {
      return Promise.resolve({ done: false, value: this.buffer.shift()! });
    }
    if (this.ended) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise<IteratorResult<PromptEvent>>((resolve) => {
      this.waiters.push({ resolve });
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<PromptEvent> {
    return {
      next: () => this.next(),
      return: async () => {
        this.abandoned = true;
        this.ended = true;
        this.buffer = [];
        while (this.waiters.length > 0) {
          this.waiters.shift()!.resolve({ done: true, value: undefined });
        }
        return { done: true, value: undefined };
      },
    };
  }

  /** 收集全部事件直到终止（调试/脚本便利方法） */
  async collect(): Promise<PromptEvent[]> {
    const out: PromptEvent[] = [];
    for await (const event of this) out.push(event);
    return out;
  }
}
