import { describe, expect, test } from "bun:test";

import type { ThreadMessage } from "@assistant-ui/react";
import {
  auditMessageWindow,
  buildTurnIndex,
  collectProcessTexts,
  getFirstReasoningMessageIdInTurn,
  getTurnIndex,
  getTurnParts,
  initialHiddenTurns,
  isModelChangeOnlyMessage,
  isTurnEndMessage,
  messageIndexById,
  packTurnSlot,
  packTurnSummary,
  parseTurnSlot,
  parseTurnSummary,
  packTurnTimingScope,
  resolveTurnSlotPresentation,
  turnHasPendingAction,
  windowSlice,
  windowStartIndex,
  MAX_MOUNTED_MESSAGES,
} from "./message-turns";

type Stub = { id: string; role: string; content?: unknown[]; metadata?: unknown };

/** 造消息桩：buildTurnIndex 只读 id/role，摘要打包额外读 content/metadata */
const msg = (id: string, role: string): ThreadMessage =>
  ({ id, role, content: [], metadata: {} }) as unknown as ThreadMessage;

/** 带正文与状态的消息桩：结构复用判据要读 content / status */
const textMsg = (id: string, text: string, status: string): ThreadMessage =>
  ({
    id,
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    metadata: {},
    status: { type: status },
  }) as unknown as ThreadMessage;

describe("packTurnSlot / parseTurnSlot", () => {
  const message = (id: string, role: string) =>
    ({ id, role, content: [], metadata: {} }) as unknown as ThreadMessage;

  test("往返：轮首/轮中/轮末/最新轮的标记与轮次键都还原", () => {
    const messages = [
      message("u1", "user"),
      message("a1", "assistant"),
      message("a2", "assistant"),
      message("u2", "user"),
      message("a3", "assistant"),
    ];
    expect(parseTurnSlot(packTurnSlot(messages, "u1"))).toEqual({
      isTurnStart: true,
      isTurnEnd: false,
      isLastTurn: false,
      interrupted: false,
      turnRunning: false,
      isAnswerTail: false,
      dividerOnly: false,
      continuedBySteer: false,
      anchorUserIndex: 0,
      turnKey: "u1",
    });
    expect(parseTurnSlot(packTurnSlot(messages, "a1"))).toMatchObject({
      isTurnStart: false,
      isTurnEnd: false,
      turnKey: "u1",
    });
    expect(parseTurnSlot(packTurnSlot(messages, "a2"))).toMatchObject({
      isTurnEnd: true,
      isLastTurn: false,
      turnKey: "u1",
    });
    expect(parseTurnSlot(packTurnSlot(messages, "u2"))).toMatchObject({
      isTurnStart: true,
      anchorUserIndex: 3,
      turnKey: "u2",
    });
    expect(parseTurnSlot(packTurnSlot(messages, "a3"))).toMatchObject({
      isTurnEnd: true,
      isLastTurn: true,
      turnKey: "u2",
    });
  });

  test("缺失消息 / 空串回 null（调用方按「正常渲染」兜底）", () => {
    expect(packTurnSlot([message("u1", "user")], "nope")).toBe("");
    expect(parseTurnSlot("")).toBeNull();
  });

  test("尾部纯压缩分隔线：轮末身份归分隔线，答案尾位归前一条有内容的消息", () => {
    const answer = {
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "改完了" }],
      metadata: {},
    } as unknown as ThreadMessage;
    const divider = {
      id: "cmp-9",
      role: "assistant",
      content: [
        { type: "data", name: "compaction", data: { phase: "complete" } },
      ],
      metadata: {},
    } as unknown as ThreadMessage;
    // 空闲/手动压缩：检查点行落在轮末 → 分隔线消息排在本轮最后
    const messages = [message("u1", "user"), answer, divider];
    expect(parseTurnSlot(packTurnSlot(messages, "cmp-9"))).toMatchObject({
      isTurnEnd: true,
      isAnswerTail: false,
      // 纯分隔线消息：没有答案面，不走轮末拆分（TurnSlot 收起时随之隐藏）
      dividerOnly: true,
    });
    expect(parseTurnSlot(packTurnSlot(messages, "a1"))).toMatchObject({
      isTurnEnd: false,
      isAnswerTail: true,
      dividerOnly: false,
    });
    // 普通轮（无尾部分隔线）：轮末即答案尾位，两位同时命中
    const plain = [message("u2", "user"), answer];
    expect(parseTurnSlot(packTurnSlot(plain, "a1"))).toMatchObject({
      isTurnEnd: true,
      isAnswerTail: true,
    });
    // 空 content 的 assistant 消息不占答案位（渲染不出内容，别把真答案挤掉）
    const blank = [message("u3", "user"), answer, message("a2", "assistant")];
    expect(parseTurnSlot(packTurnSlot(blank, "a1"))?.isAnswerTail).toBe(true);
    expect(parseTurnSlot(packTurnSlot(blank, "a2"))?.isAnswerTail).toBe(false);
  });

  test("running 位：轮内任一消息在流即置位，轮内所有消息读到同一个值", () => {
    const streaming = {
      id: "a2",
      role: "assistant",
      content: [{ type: "text", text: "写一半" }],
      status: { type: "running" },
      metadata: {},
    } as unknown as ThreadMessage;
    const messages = [
      message("u1", "user"),
      message("a1", "assistant"),
      streaming,
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns[0].running).toBe(true);
    expect(parseTurnSlot(packTurnSlot(messages, "u1"))?.turnRunning).toBe(true);
    expect(parseTurnSlot(packTurnSlot(messages, "a1"))?.turnRunning).toBe(true);
  });

  test("中断判定：轮末消息带 data-stopped 的轮标记 interrupted，且轮内一致", () => {
    const stopped = {
      id: "a2",
      role: "assistant",
      content: [{ type: "data", name: "stopped", data: {} }],
      metadata: {},
    } as unknown as ThreadMessage;
    const messages = [
      message("u1", "user"),
      message("a1", "assistant"),
      stopped,
      message("u2", "user"),
      message("a3", "assistant"),
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns[0].interrupted).toBe(true);
    expect(index.turns[1].interrupted).toBe(false);
    // 轮内所有消息都读到同一个 interrupted（面板开合必须一致）
    expect(parseTurnSlot(packTurnSlot(messages, "u1"))?.interrupted).toBe(true);
    expect(parseTurnSlot(packTurnSlot(messages, "a1"))?.interrupted).toBe(true);
    expect(parseTurnSlot(packTurnSlot(messages, "a3"))?.interrupted).toBe(false);
  });

  test("尾部模型切换分隔线不吞掉中断标记", () => {
    const messages = [
      message("u1", "user"),
      {
        id: "a1",
        role: "assistant",
        content: [
          { type: "text", text: "写到一半" },
          { type: "data", name: "stopped", data: {} },
        ],
        metadata: {},
      } as unknown as ThreadMessage,
      {
        id: "d1",
        role: "assistant",
        content: [{ type: "data", name: "model-change", data: {} }],
        metadata: {},
      } as unknown as ThreadMessage,
      message("u2", "user"),
    ];
    const index = buildTurnIndex(messages);
    // 答案尾 = 被中止的 a1（分隔线不承载答案），中断标记从它读
    expect(index.turns[0].answerTail).toBe(1);
    expect(index.turns[0].interrupted).toBe(true);
  });

  test("isTurnEndMessage：尾部切换分隔线不影响真实回答的轮末身份", () => {
    const messages = [
      message("u1", "user"),
      {
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "答案" }],
        metadata: {},
      } as unknown as ThreadMessage,
      {
        id: "d1",
        role: "assistant",
        content: [{ type: "data", name: "model-change", data: {} }],
        metadata: {},
      } as unknown as ThreadMessage,
      message("u2", "user"),
    ];
    expect(isTurnEndMessage(messages, "a1")).toBe(true);
    // 分隔线自己不挂操作栏
    expect(isTurnEndMessage(messages, "d1")).toBe(false);
    // 轮中消息不是轮末
    expect(isTurnEndMessage(messages, "u1")).toBe(false);
  });

  test("无渲染兜底块（pi-unsupported-message）同样不抢答案尾", () => {
    const messages = [
      message("u1", "user"),
      {
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "答案" }],
        metadata: {},
      } as unknown as ThreadMessage,
      {
        id: "x1",
        role: "assistant",
        content: [{ type: "data", name: "pi-unsupported-message", data: {} }],
        metadata: {},
      } as unknown as ThreadMessage,
      message("u2", "user"),
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns[0].answerTail).toBe(1);
    expect(isTurnEndMessage(messages, "a1")).toBe(true);
    expect(isTurnEndMessage(messages, "x1")).toBe(false);
  });

  test("isModelChangeOnlyMessage：只认纯模型切换线，压缩线不算", () => {
    const divider = (id: string, name: string) =>
      ({
        id,
        role: "assistant",
        content: [{ type: "data", name, data: {} }],
        metadata: {},
      }) as unknown as ThreadMessage;
    expect(isModelChangeOnlyMessage(divider("d1", "model-change"))).toBe(true);
    expect(isModelChangeOnlyMessage(divider("d2", "compaction"))).toBe(false);
    expect(
      isModelChangeOnlyMessage({
        id: "d3",
        role: "assistant",
        content: [
          { type: "text", text: "答案" },
          { type: "data", name: "model-change", data: {} },
        ],
        metadata: {},
      } as unknown as ThreadMessage),
    ).toBe(false);
  });
});

describe("resolveTurnSlotPresentation", () => {
  // u1 a1 a2 | u2 a3：第一轮已结束（中间轮），第二轮是最新轮
  const messages = [
    msg("u1", "user"),
    msg("a1", "assistant"),
    msg("a2", "assistant"),
    msg("u2", "user"),
    msg("a3", "assistant"),
  ];
  const slotOf = (id: string) => {
    const slot = parseTurnSlot(packTurnSlot(messages, id));
    if (!slot) throw new Error(`no slot: ${id}`);
    return slot;
  };
  const base = { isEditing: false, threadRunning: false };

  test("轮首 → summary；已结束轮末 → split", () => {
    expect(resolveTurnSlotPresentation(slotOf("u1"), base)).toBe("summary");
    expect(resolveTurnSlotPresentation(slotOf("a2"), base)).toBe("split");
    // 最新轮已结束：轮末同样拆分（不按"最新轮保持展开"处理）
    expect(resolveTurnSlotPresentation(slotOf("a3"), base)).toBe("split");
  });

  test("轮中消息（含工具成图）→ collapsible：图随过程一起收起", () => {
    // 回归点：此前带成图的消息被整条豁免折叠，长轮切块后一块 200 part
    // （含几张大截图）永远摊开，收起箭头变了内容却不动
    expect(resolveTurnSlotPresentation(slotOf("a1"), base)).toBe("collapsible");
  });

  test("运行中强制展开：跑着的块必须整条可见（展开后才有图）", () => {    const running = [
      msg("u1", "user"),
      msg("a1", "assistant"),
      msg("u2", "user"),
      msg("a2", "assistant"),
      {
        id: "a3",
        role: "assistant",
        content: [{ type: "text", text: "写一半" }],
        status: { type: "running" },
        metadata: {},
      } as unknown as ThreadMessage,
    ];
    const runningSlot = (id: string) => {
      const slot = parseTurnSlot(packTurnSlot(running, id));
      if (!slot) throw new Error(`no slot: ${id}`);
      return slot;
    };
    // 轮内流状态：末轮未落盘时靠线程级 isRunning 兜住
    expect(
      resolveTurnSlotPresentation(runningSlot("a2"), {
        ...base,
        threadRunning: true,
      }),
    ).toBe("forced");
    // 轮内已有消息在流：轮末同样是 split——两面结构从流式第一帧起就成立，
    // 轮结束只换过程面板的开合，答案面不重挂（过程面展开由 UI 层按 running 给）
    expect(resolveTurnSlotPresentation(runningSlot("a3"), base)).toBe("split");
    // 线程还在跑、轮内暂无流式消息：末轮的分块仍强制展开
    expect(
      resolveTurnSlotPresentation(runningSlot("a2"), base),
    ).toBe("forced");
  });

  test("编辑中 → full（编辑器不能孤零零挂在收起态里）", () => {
    expect(
      resolveTurnSlotPresentation(slotOf("a1"), { ...base, isEditing: true }),
    ).toBe("full");
  });

  test("纯分隔线消息不进拆分 → collapsible（收起隐藏，展开回原位）", () => {
    const divider = [
      msg("u1", "user"),
      msg("a1", "assistant"),
      {
        id: "d1",
        role: "assistant",
        content: [{ type: "data", name: "compaction", data: {} }],
        metadata: {},
      } as unknown as ThreadMessage,
      msg("u2", "user"),
      msg("a2", "assistant"),
    ];
    const slot = parseTurnSlot(packTurnSlot(divider, "d1"));
    if (!slot) throw new Error("no slot");
    expect(slot.dividerOnly).toBe(true);
    expect(resolveTurnSlotPresentation(slot, base)).toBe("collapsible");
  });

  test("模型切换分隔线不算答案尾：真实回答留在 answer 面", () => {
    const switched = [
      msg("u1", "user"),
      {
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "上一轮回答" }],
        metadata: {},
      } as unknown as ThreadMessage,
      {
        id: "d1",
        role: "assistant",
        content: [
          { type: "data", name: "model-change", data: { provider: "p", modelId: "m" } },
        ],
        metadata: {},
      } as unknown as ThreadMessage,
      msg("u2", "user"),
    ];
    const index = buildTurnIndex(switched);
    // 分隔线不占答案位：轮末答案是 a1，不是 d1
    expect(index.turns[0]!.answerTail).toBe(1);
    const slot = parseTurnSlot(packTurnSlot(switched, "d1"));
    if (!slot) throw new Error("no slot");
    expect(slot.dividerOnly).toBe(true);
    expect(resolveTurnSlotPresentation(slot, base)).toBe("collapsible");
  });
});

describe("消息窗口（分帧挂载）", () => {
  /** 每轮 user + assistant 两条 */
  const rounds = (n: number): ThreadMessage[] =>
    Array.from({ length: n }, (_, i) => [
      msg(`u${i}`, "user"),
      msg(`a${i}`, "assistant"),
    ]).flat();

  test("初始隐藏轮数 = 总轮数 - 首屏窗口", () => {
    expect(initialHiddenTurns(rounds(20))).toBe(12);
    expect(initialHiddenTurns(rounds(8))).toBe(0);
    expect(initialHiddenTurns([])).toBe(0);
  });

  test("起始下标落在轮边界，且至少保留最后一轮", () => {
    const messages = rounds(20);
    expect(windowStartIndex(messages, 0)).toBe(0);
    expect(windowStartIndex(messages, 12)).toBe(24);
    // 超出总轮数：夹到最后一轮的轮首
    // 超过总轮数（收缩）时全挂，不夹到最后一轮——夹取会让已挂历史成批消失
    expect(windowStartIndex(messages, 999)).toBe(0);
  });

  test("单轮超长时按整轮继续前藏，但绝不少于最后一轮", () => {
    // 最后一轮塞满预算之外的 assistant 消息
    const longTurn: ThreadMessage[] = [
      msg("lu", "user"),
      ...Array.from({ length: MAX_MOUNTED_MESSAGES + 5 }, (_, i) =>
        msg(`la-${i}`, "assistant"),
      ),
    ];
    expect(initialHiddenTurns(longTurn)).toBe(0);

    const base = rounds(4);
    const mixed = [...base, ...longTurn];
    const hidden = initialHiddenTurns(mixed);
    // 只剩最后一轮可见（前面的轮次不足以把挂载量压到预算内）
    expect(windowStartIndex(mixed, hidden)).toBe(base.length);
    // 且隐藏轮数不超过总轮数 - 1
    expect(hidden).toBeLessThanOrEqual(4);
  });

  test("追加新轮不改已定的起始下标（窗口只向右长）", () => {
    const messages = rounds(20);
    const hidden = initialHiddenTurns(messages);
    const start = windowStartIndex(messages, hidden);
    const appended = [
      ...messages,
      ...Array.from({ length: 3 }, (_, i) => [
        msg(`nu${i}`, "user"),
        msg(`na${i}`, "assistant"),
      ]).flat(),
    ];
    expect(windowStartIndex(appended, hidden)).toBe(start);
  });

  test("windowSlice 取出的可见集始终是全量 id 的后缀", () => {
    const messages = rounds(20);
    const ids = messages.map((m) => String(m.id));
    for (const hidden of [0, 1, 12, 19, 999]) {
      const { start, visibleIds } = windowSlice(ids, messages, hidden);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(start).toBeLessThanOrEqual(ids.length);
      expect(visibleIds).toEqual(ids.slice(start));
    }
  });

  test("auditMessageWindow 对同源同序的列表无告警", () => {
    const messages = rounds(20);
    const ids = messages.map((m) => String(m.id));
    expect(auditMessageWindow(ids, messages, 0)).toEqual([]);
    expect(auditMessageWindow(ids, messages, initialHiddenTurns(messages))).toEqual([]);
  });

  test("auditMessageWindow 能报出长度、顺序与空窗口问题", () => {
    const messages = rounds(4);
    const ids = messages.map((m) => String(m.id));
    // 长度不一致
    expect(
      auditMessageWindow(ids.slice(0, -1), messages, 0).join("|"),
    ).toContain("长度不一致");
    // 顺序分叉
    const swapped = [...ids];
    [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
    expect(auditMessageWindow(swapped, messages, 0).join("|")).toContain("分叉");
    // hidden=0 却只给空 ids（模拟调用方截断错误）
    expect(auditMessageWindow([], messages, 0).join("|")).toContain("窗口为空");
  });
});

describe("并入续段：连续 user 气泡之间不插「本轮过程」", () => {
  const steeredUser = (id: string): ThreadMessage =>
    ({
      id,
      role: "user",
      content: [{ type: "data", name: "steeredNote", data: {} }],
      metadata: {},
    }) as unknown as ThreadMessage;
  const answered = (id: string): ThreadMessage =>
    ({
      id,
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      metadata: {},
    }) as unknown as ThreadMessage;
  const base = { isEditing: false, threadRunning: false };
  const presentationOf = (messages: ThreadMessage[], id: string) => {
    const slot = parseTurnSlot(packTurnSlot(messages, id));
    if (!slot) throw new Error(`no slot: ${id}`);
    return resolveTurnSlotPresentation(slot, base);
  };

  test("连续并入且前段没有 assistant 内容：前几段轮首不渲染摘要行", () => {
    const messages = [
      msg("u1", "user"),
      steeredUser("u2"),
      steeredUser("u3"),
      answered("a1"),
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns.map((turn) => turn.continuedBySteer)).toEqual([
      true,
      true,
      false,
    ]);
    expect(presentationOf(messages, "u1")).toBe("full");
    expect(presentationOf(messages, "u2")).toBe("full");
    expect(presentationOf(messages, "u3")).toBe("summary");
  });

  test("中间已有 assistant 回复：上一轮保留摘要与折叠", () => {
    const messages = [
      msg("u1", "user"),
      answered("a1"),
      steeredUser("u2"),
      answered("a2"),
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns[0]?.continuedBySteer).toBe(false);
    expect(presentationOf(messages, "u1")).toBe("summary");
  });
});

describe("getTurnParts", () => {
  test("按轮次键取本轮全部 assistant parts（产物卡/检查点挂轮末用）", () => {
    const messages = [
      msg("u1", "user"),
      { id: "a1", role: "assistant", content: [{ type: "text", text: "一" }], metadata: {} },
      { id: "a2", role: "assistant", content: [{ type: "text", text: "二" }], metadata: {} },
      msg("u2", "user"),
    ] as unknown as ThreadMessage[];
    expect(getTurnParts(messages, "u1")).toHaveLength(2);
    expect(getTurnParts(messages, "u1")).toBe(getTurnParts(messages, "u1"));
    expect(getTurnParts(messages, "u2")).toHaveLength(0);
  });
});

describe("getFirstReasoningMessageIdInTurn", () => {
  const assistant = (id: string, content: unknown[]): ThreadMessage =>
    ({ id, role: "assistant", content, metadata: {} }) as unknown as ThreadMessage;

  test("跨多条 assistant 消息按整轮取第一条 reasoning 所在消息", () => {
    const messages = [
      msg("u1", "user"),
      assistant("a1", [{ type: "text", text: "开头" }]),
      assistant("a2", [
        { type: "reasoning", text: "第一条" },
        { type: "reasoning", text: "同消息第二条" },
      ]),
      assistant("a3", [{ type: "reasoning", text: "后续消息" }]),
      msg("u2", "user"),
      assistant("a4", [{ type: "reasoning", text: "下一轮" }]),
    ];
    expect(getFirstReasoningMessageIdInTurn(messages, "u1")).toBe("a2");
    expect(getFirstReasoningMessageIdInTurn(messages, "a1")).toBe("a2");
    expect(getFirstReasoningMessageIdInTurn(messages, "a3")).toBe("a2");
    expect(getFirstReasoningMessageIdInTurn(messages, "a4")).toBe("a4");
  });

  test("轮内没有 reasoning 返回 null；缺失消息也返回 null", () => {
    const messages = [
      msg("u1", "user"),
      assistant("a1", [{ type: "text", text: "纯回答" }]),
    ];
    expect(getFirstReasoningMessageIdInTurn(messages, "a1")).toBeNull();
    expect(getFirstReasoningMessageIdInTurn(messages, "missing")).toBeNull();
  });
});

describe("buildTurnIndex", () => {
  test("user 起新轮，其后 assistant 并入当前轮", () => {
    const messages = [
      msg("u1", "user"),
      msg("a1", "assistant"),
      msg("a2", "assistant"),
      msg("u2", "user"),
      msg("a3", "assistant"),
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns).toEqual([
      { key: "u1", start: 0, end: 3, interrupted: false, running: false, answerTail: -1, continuedBySteer: false, timingKey: "u1" },
      { key: "u2", start: 3, end: 5, interrupted: false, running: false, answerTail: -1, continuedBySteer: false, timingKey: "u2" },
    ]);
    expect(index.slots.get("u1")).toEqual({ turnIndex: 0, isHeader: true, isAnswerTail: false });
    expect(index.slots.get("a2")).toEqual({ turnIndex: 0, isHeader: false, isAnswerTail: false });
    expect(index.slots.get("u2")).toEqual({ turnIndex: 1, isHeader: true, isAnswerTail: false });
  });

  test("开场 assistant 预置段自成第 0 轮", () => {
    const messages = [
      msg("a1", "assistant"),
      msg("u1", "user"),
      msg("a2", "assistant"),
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns).toEqual([
      { key: "a1", start: 0, end: 1, interrupted: false, running: false, answerTail: -1, continuedBySteer: false, timingKey: "a1" },
      { key: "u1", start: 1, end: 3, interrupted: false, running: false, answerTail: -1, continuedBySteer: false, timingKey: "u1" },
    ]);
    expect(index.slots.get("a1")).toEqual({ turnIndex: 0, isHeader: true, isAnswerTail: false });
  });

  test("连续 user 消息各自成轮（排队/并入场景）", () => {
    const messages = [msg("u1", "user"), msg("u2", "user"), msg("a1", "assistant")];
    const index = buildTurnIndex(messages);
    expect(index.turns).toEqual([
      { key: "u1", start: 0, end: 1, interrupted: false, running: false, answerTail: -1, continuedBySteer: false, timingKey: "u1" },
      { key: "u2", start: 1, end: 3, interrupted: false, running: false, answerTail: -1, continuedBySteer: false, timingKey: "u2" },
    ]);
  });

  test("空列表", () => {
    expect(buildTurnIndex([]).turns).toEqual([]);
  });

  test("构建抛错时 fail-open：返回空索引（调用方退回正常渲染，不吞消息）", () => {
    // 用 getter 抛错的假消息触发构建异常
    const boom = {
      get id() {
        throw new Error("bad message");
      },
      role: "user",
      content: [],
    } as unknown as ThreadMessage;
    const index = getTurnIndex([boom]);
    expect(index.turns).toEqual([]);
    expect(index.slots.size).toBe(0);
  });

  test("getTurnIndex 按数组身份缓存；结构相同的副本复用同一棵树", () => {
    const messages = [msg("u1", "user")];
    expect(getTurnIndex(messages)).toBe(getTurnIndex(messages));
    // 副本：长度相同、前缀与末条引用相同 ⇒ 结构没变，整棵复用（零重建）
    expect(getTurnIndex([...messages])).toBe(getTurnIndex(messages));
  });

  test("结构复用：流式只增长末条正文时不重建（流式热路径）", () => {
    const head = msg("u1", "user");
    const index = getTurnIndex([head, textMsg("a1", "你", "complete")]);
    // 同一个 id / 状态，只有正文变长：轮次切分与标记一位都没变
    const streamed = [head, textMsg("a1", "你好，这是回答", "complete")];
    expect(getTurnIndex(streamed)).toBe(index);
  });

  test("结构复用：末条从空到有正文（answerTail 变化）必须重建", () => {
    const head = msg("u1", "user");
    const empty = getTurnIndex([head, textMsg("a1", "", "running")]);
    expect(empty.turns[0]!.answerTail).toBe(-1);
    const answered = [head, textMsg("a1", "答", "running")];
    const rebuilt = getTurnIndex(answered);
    expect(rebuilt).not.toBe(empty);
    expect(rebuilt.turns[0]!.answerTail).toBe(1);
  });

  test("结构复用：长度变化（追加消息）或前缀被替换时重建", () => {
    const head = msg("u1", "user");
    const base = [head, textMsg("a1", "答", "complete")];
    const index = getTurnIndex(base);
    // 追加一条消息
    expect(getTurnIndex([...base, msg("u2", "user")])).not.toBe(index);
    // 前缀换了对象引用（同 id 但不同实例）
    const replacedHead = [msg("u1", "user"), textMsg("a1", "答", "complete")];
    const rebuilt = getTurnIndex(replacedHead);
    expect(rebuilt).not.toBe(index);
    expect(rebuilt.slots.get("a1")?.turnIndex).toBe(0);
  });

  test("messageIndexById：命中返回下标，未知 id 返回 -1（对齐 findIndex 语义）", () => {
    const messages = [
      msg("u1", "user"),
      msg("a1", "assistant"),
      msg("u2", "user"),
    ];
    expect(messageIndexById(messages, "a1")).toBe(1);
    expect(messageIndexById(messages, "u2")).toBe(2);
    expect(messageIndexById(messages, "ghost")).toBe(-1);
  });
});

describe("packTurnSummary", () => {
  const message = (
    id: string,
    role: string,
    content: unknown[],
    metadata: unknown = {},
  ) => ({ id, role, content, metadata }) as unknown as ThreadMessage;

  test("统计工具数、去重文件数、提问与回答摘要", () => {
    const messages = [
      message("u1", "user", [{ type: "text", text: "帮我重构 xxx" }]),
      message("a1", "assistant", [
        { type: "tool-call", toolName: "edit", args: { file_path: "/a.ts" } },
        { type: "tool-call", toolName: "edit", args: { file_path: "/a.ts" } },
        { type: "tool-call", toolName: "bash", args: { command: "ls" } },
        { type: "text", text: "改完了" },
      ]),
    ];
    const summary = parseTurnSummary(packTurnSummary(messages, "u1"));
    expect(summary.messageCount).toBe(2);
    // 轮末带工具 part ⇒ 有过程可收（摘要行才有意义）
    expect(summary.hasProcess).toBe(true);
    // 过程块口径：collapsedCount = 轮内 reasoning + tool-call 数（本例 3 个工具调用）
    expect(summary.collapsedCount).toBe(3);
    expect(summary.toolCount).toBe(3);
    expect(summary.fileCount).toBe(1);
    expect(summary.userText).toBe("帮我重构 xxx");
    expect(summary.answerText).toBe("改完了");
    expect(summary.hasAssistant).toBe(true);
  });

  test("时间戳兜底：1970 占位时间不算有效起点/终点", () => {
    // 投影在消息缺 timestamp 时给 new Date(0)（messageProjection 的 createdAtOf）：
    // 拿它当起点会算出几十万小时，当终点又会把整行判成「算不出」
    const epoch = (id: string, role: string) => ({
      ...message(id, role, [{ type: "text", text: "x" }]),
      createdAt: new Date(0),
    });
    const summary = parseTurnSummary(
      packTurnSummary([epoch("u1", "user"), epoch("a1", "assistant")], "u1"),
    );
    expect(summary.timingStart).toBeNull();
    expect(summary.timingEnd).toBeNull();
  });

  test("时间戳兜底：有真实 createdAt 时作为耗时起点", () => {
    const at = Date.UTC(2026, 0, 2, 3, 4, 5);
    const withTime = (id: string, role: string) => ({
      ...message(id, role, [{ type: "text", text: "x" }]),
      createdAt: new Date(at),
    });
    const summary = parseTurnSummary(
      packTurnSummary([withTime("u1", "user"), withTime("a1", "assistant")], "u1"),
    );
    expect(summary.timingStart).toBe(at);
    expect(summary.timingEnd).toBe(at);
  });

  test("collapsedCount 混合口径：reasoning 与 tool-call 一并计数，text 不计", () => {    const messages = [
      message("u1", "user", [{ type: "text", text: "查一下" }]),
      message("a1", "assistant", [
        { type: "reasoning", text: "先想" },
        { type: "tool-call", toolName: "bash", args: { command: "ls" } },
        { type: "text", text: "中间说明" },
        { type: "reasoning", text: "再想" },
        { type: "tool-call", toolName: "read", args: { path: "/a" } },
        { type: "text", text: "结果" },
      ]),
    ];
    const summary = parseTurnSummary(packTurnSummary(messages, "u1"));
    // 2 reasoning + 2 tool-call = 4，text part 不计
    expect(summary.collapsedCount).toBe(4);
    expect(summary.toolCount).toBe(2);
  });

  test("纯聊天轮（user + 纯文本回答）：hasProcess=false，行不占位", () => {
    const messages = [
      message("u1", "user", [{ type: "text", text: "你好" }]),
      message("a1", "assistant", [{ type: "text", text: "你好呀" }]),
    ];
    expect(parseTurnSummary(packTurnSummary(messages, "u1")).hasProcess).toBe(false);
    // 带思考块的同类轮：有过程可收
    const withThinking = [
      message("u1", "user", [{ type: "text", text: "你好" }]),
      message("a1", "assistant", [
        { type: "reasoning", text: "想一下" },
        { type: "text", text: "你好呀" },
      ]),
    ];
    expect(parseTurnSummary(packTurnSummary(withThinking, "u1")).hasProcess).toBe(true);
  });

  test("answer 面 data 卡（错误占位）不算过程：崩溃轮不出空折叠开关", () => {
    // 崩溃轮：错误占位 part 归 answer 面，不算过程
    const errorOnly = [
      message("u1", "user", [{ type: "text", text: "hi" }]),
      message("a1", "assistant", [
        { type: "data", name: "errorAttribution", data: { message: "boom" } },
      ]),
    ];
    expect(parseTurnSummary(packTurnSummary(errorOnly, "u1")).hasProcess).toBe(false);
    // 压缩分隔线历来不算（既有口径），一并锁定
    const compactionOnly = [
      message("u1", "user", [{ type: "text", text: "hi" }]),
      message("a1", "assistant", [
        { type: "data", name: "compaction", data: { phase: "complete" } },
      ]),
    ];
    expect(parseTurnSummary(packTurnSummary(compactionOnly, "u1")).hasProcess).toBe(false);
  });

  test("错误占位跟着模型切换线：不算过程（旧口径按消息数会冒出空开关）", () => {
    // 截图形态：错误占位在答案面（可见），轮末又跟了一条切换线——3 条消息但
    // 过程区是空的，摘要行不该出现
    const attributionThenModelChange = [
      message("u1", "user", [{ type: "text", text: "nihao" }]),
      message("a1", "assistant", [
        { type: "data", name: "errorAttribution", data: { message: "boom" } },
      ]),
      message("a2", "assistant", [
        { type: "data", name: "model-change", data: { modelId: "by4-flash-free" } },
      ]),
    ];
    expect(
      parseTurnSummary(packTurnSummary(attributionThenModelChange, "u1")).hasProcess,
    ).toBe(false);
  });

  test("切换线不抹掉真过程：答案尾工具照算，纯正文轮不出开关", () => {
    const toolTurnThenModelChange = [
      message("u1", "user", [{ type: "text", text: "改一下" }]),
      message("a1", "assistant", [
        { type: "tool-call", toolName: "edit", args: { file_path: "/a.ts" } },
        { type: "text", text: "改好了" },
      ]),
      message("a2", "assistant", [
        { type: "data", name: "model-change", data: { modelId: "x" } },
      ]),
    ];
    expect(
      parseTurnSummary(packTurnSummary(toolTurnThenModelChange, "u1")).hasProcess,
    ).toBe(true);

    const chatTurnThenModelChange = [
      message("u1", "user", [{ type: "text", text: "在吗" }]),
      message("a1", "assistant", [{ type: "text", text: "在的" }]),
      message("a2", "assistant", [
        { type: "data", name: "model-change", data: { modelId: "x" } },
      ]),
    ];
    expect(
      parseTurnSummary(packTurnSummary(chatTurnThenModelChange, "u1")).hasProcess,
    ).toBe(false);
  });

  test("轮中可展开内容照算：空错误卡 / 压缩横幅都不因新口径被吞", () => {
    // 空 content 的错误消息在轮中：展开才看得见错误卡，开关必须留着
    const emptyErrorMid = [
      message("u1", "user", [{ type: "text", text: "hi" }]),
      {
        ...message("a1", "assistant", []),
        status: { type: "incomplete", reason: "error", error: "boom" },
      } as unknown as ThreadMessage,
      message("a2", "assistant", [
        { type: "data", name: "model-change", data: { modelId: "x" } },
      ]),
    ];
    expect(
      parseTurnSummary(packTurnSummary(emptyErrorMid, "u1")).hasProcess,
    ).toBe(true);

    // 压缩横幅在轮中（后面跟切换线、本轮没有答案）：收起后看不见，仍算过程
    const compactionMid = [
      message("u1", "user", [{ type: "text", text: "hi" }]),
      message("a1", "assistant", [
        { type: "data", name: "compaction", data: { phase: "complete" } },
      ]),
      message("a2", "assistant", [
        { type: "data", name: "model-change", data: { modelId: "x" } },
      ]),
    ];
    expect(
      parseTurnSummary(packTurnSummary(compactionMid, "u1")).hasProcess,
    ).toBe(true);
  });

  test("多消息轮：messageCount 反映轮内条数", () => {
    const messages = [
      message("u1", "user", [{ type: "text", text: "hi" }]),
      message("a1", "assistant", [{ type: "text", text: "过程" }]),
      message("a2", "assistant", [{ type: "text", text: "结论" }]),
    ];
    const summary = parseTurnSummary(packTurnSummary(messages, "u1"));
    expect(summary.messageCount).toBe(3);
    expect(summary.answerText).toBe("结论");
  });

  test("timing 存在时给出本轮结束时刻；缺省为 null", () => {
    const started = 1_700_000_000_000;
    const messages = [
      message("u1", "user", [{ type: "text", text: "hi" }]),
      message("a1", "assistant", [{ type: "text", text: "ok" }], {
        timing: { streamStartTime: started, totalStreamTime: 12_000, totalChunks: 3 },
      }),
    ];
    expect(
      parseTurnSummary(packTurnSummary(messages, "u1")).timingEnd,
    ).toBe(started + 12_000);

    const history = [
      message("u2", "user", [{ type: "text", text: "hi" }]),
      message("a2", "assistant", [{ type: "text", text: "ok" }]),
    ];
    expect(parseTurnSummary(packTurnSummary(history, "u2")).timingEnd).toBeNull();
  });

  test("轮次键不存在时返回空串", () => {
    expect(packTurnSummary([msg("u1", "user")], "missing")).toBe("");
  });

  test("摘要打包是原始值：同一轮内容未变时字符串相等", () => {
    const messages = [
      message("u1", "user", [{ type: "text", text: "hi" }]),
      message("a1", "assistant", [{ type: "text", text: "ok" }]),
    ];
    expect(packTurnSummary(messages, "u1")).toBe(packTurnSummary(messages, "u1"));
  });
});

describe("collectProcessTexts", () => {
  const text = (t: string) => ({ type: "text", text: t });
  const tool = { type: "tool-call" };
  const reasoning = { type: "reasoning" };

  /** 断言哪些正文被判成「过程叙述」（按对象身份） */
  const collected = (parts: unknown[], opts?: { fallback?: boolean }) => {
    const set = collectProcessTexts(parts as never, opts);
    return parts
      .filter((p) => p && (p as { type?: string }).type === "text")
      .map((p) => {
        const t = (p as { text: string }).text;
        return set.has(p as object) ? `过程:${t}` : `回答:${t}`;
      });
  };

  test("纯聊天轮：整条消息都是回答，没有过程叙述", () => {
    expect(collected([text("你好呀")])).toEqual(["回答:你好呀"]);
  });

  test("合并轮：最后一次工具调用之前的正文归过程，之后的归回答", () => {
    expect(
      collected([
        text("开始动工。先查参数。"),
        tool,
        text("换个词搜一下。"),
        tool,
        text("## 结论\n\n改完了，测试全绿。"),
      ]),
    ).toEqual([
      "过程:开始动工。先查参数。",
      "过程:换个词搜一下。",
      "回答:## 结论\n\n改完了，测试全绿。",
    ]);
  });

  test("思考也算「动手」：思考之后的正文才是回答", () => {
    expect(collected([text("先想一下"), reasoning, text("答案是 42")])).toEqual([
      "过程:先想一下",
      "回答:答案是 42",
    ]);
  });

  test("停在工具调用上（中断）：退回最后一次开口说的话", () => {
    expect(
      collected([text("先扫一遍依赖图。"), tool, text("正在跑扫描…"), tool]),
    ).toEqual(["过程:先扫一遍依赖图。", "回答:正在跑扫描…"]);
  });

  test("只有一段正文且停在工具上：那段正文就是回答（不会被折走）", () => {
    expect(collected([text("我先跑一下测试"), tool])).toEqual([
      "回答:我先跑一下测试",
    ]);
  });

  test("流式中关掉兜底：停在工具上时叙述仍归过程面，不抬到答案面", () => {
    // 轮末流式期间就是 process/answer 两面结构，答案面排在过程面之后；
    // 兜底会把这段叙述搬到工具行下面（交错顺序被重排）
    expect(
      collected([text("先扫一遍依赖图。"), tool, text("正在跑扫描…"), tool], {
        fallback: false,
      }),
    ).toEqual(["过程:先扫一遍依赖图。", "过程:正在跑扫描…"]);
  });

  test("整轮没写过正文：没有过程叙述，收起后只剩摘要行", () => {
    expect(collected([tool, tool])).toEqual([]);
  });

  test("只有空白的正文不算回答（工具间隙的换行）", () => {
    expect(collected([text("真话"), tool, text("\n\n  ")])).toEqual([
      "回答:真话",
      "过程:\n\n  ",
    ]);
  });

  test("相邻正文合并后的结果不受影响：多段回答段按位置切", () => {
    const parts = [text("过程一"), tool, text("回答一"), reasoning, text("回答二")];
    expect(collected(parts)).toEqual(["过程:过程一", "过程:回答一", "回答:回答二"]);
  });
});

describe("turnHasPendingAction", () => {
  test("轮内任一 assistant 切块 requires-action 都算挂起", () => {
    const messages = [
      msg("u1", "user"),
      textMsg("a1", "第一段", "complete"),
      textMsg("a2", "第二段", "requires-action"),
      textMsg("a3", "第三段", "complete"),
    ];
    const key = getTurnIndex(messages).turns[0]!.key;
    expect(turnHasPendingAction(messages, key)).toBe(true);
  });

  test("整轮都 complete 时不挂起", () => {
    const messages = [
      msg("u1", "user"),
      textMsg("a1", "第一段", "complete"),
      textMsg("a2", "第二段", "complete"),
    ];
    const key = getTurnIndex(messages).turns[0]!.key;
    expect(turnHasPendingAction(messages, key)).toBe(false);
  });
});

describe("并入续段的耗时作用域（完成时间不重算）", () => {
  const at = (base: number, offset: number) => new Date(base + offset);
  const base = Date.UTC(2026, 0, 2, 3, 0, 0);
  const user = (id: string, createdAt: Date) =>
    ({ id, role: "user", content: [{ type: "text", text: "x" }], createdAt, metadata: {} }) as unknown as ThreadMessage;
  const steeredUser = (id: string, createdAt: Date) =>
    ({
      id,
      role: "user",
      content: [{ type: "data", name: "steeredNote", data: {} }],
      createdAt,
      metadata: {},
    }) as unknown as ThreadMessage;
  const answered = (id: string, createdAt: Date) =>
    ({
      id,
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      createdAt,
      metadata: {},
    }) as unknown as ThreadMessage;

  test("并入链共用链首轮键：timingKey 指向任务起点、摘要起点取链首时间", () => {
    const messages = [
      user("u1", at(base, 0)),
      answered("a1", at(base, 1000)),
      steeredUser("u2", at(base, 5000)),
      answered("a2", at(base, 6000)),
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns[0]?.timingKey).toBe("u1");
    // 前段是同一任务的中间段：只有过程行，不显示完成耗时
    expect(index.turns[0]?.followedBySteer).toBe(true);
    // 续段不另起计时作用域：链首键
    expect(index.turns[1]?.timingKey).toBe("u1");

    const summary = parseTurnSummary(packTurnSummary(messages, "u2"));
    expect(summary.timingKey).toBe("u1");
    // 兜底起点是链首 user 行（不是并入消息那刻）
    expect(summary.timingStart).toBe(base);
    // 链尾段承担累计耗时（不再是「本轮过程」占位）
    expect(summary.followedBySteer).toBe(false);

    // 直播打点作用域：链首键 + 跨段内容计数（a1、a2 两条 assistant）
    expect(packTurnTimingScope(messages, true)).toBe("u1|1|2");
  });

  test("普通新轮（非并入）不共享耗时作用域", () => {
    const messages = [
      user("u1", at(base, 0)),
      answered("a1", at(base, 1000)),
      user("u2", at(base, 5000)),
      answered("a2", at(base, 6000)),
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns[1]?.timingKey).toBe("u2");
    expect(index.turns[0]?.followedBySteer).toBeUndefined();
    expect(packTurnTimingScope(messages, false)).toBe("u2|0|1");
  });

  test("多次并入：中间续段标 followedBySteer，只有链尾段显示累计耗时", () => {
    const messages = [
      user("u1", at(base, 0)),
      answered("a1", at(base, 1000)),
      steeredUser("u2", at(base, 5000)),
      answered("a2", at(base, 6000)),
      steeredUser("u3", at(base, 9000)),
      answered("a3", at(base, 10000)),
    ];
    const index = buildTurnIndex(messages);
    expect(index.turns.map((turn) => turn.timingKey)).toEqual(["u1", "u1", "u1"]);
    expect(index.turns.map((turn) => turn.followedBySteer === true)).toEqual([
      true,
      true,
      false,
    ]);
    // 中间段（u2 轮）仍按链首取时间戳兜底，但 UI 只显示过程行
    const mid = parseTurnSummary(packTurnSummary(messages, "u2"));
    expect(mid.timingKey).toBe("u1");
    expect(mid.followedBySteer).toBe(true);
    const tail = parseTurnSummary(packTurnSummary(messages, "u3"));
    expect(tail.timingKey).toBe("u1");
    expect(tail.followedBySteer).toBe(false);
    expect(tail.timingStart).toBe(base);
    // 直播打点作用域始终是链首：完成时间跨三次并入累计
    expect(packTurnTimingScope(messages, true)).toBe("u1|1|3");
  });
});
