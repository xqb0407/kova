/**
 * 流式事件：把 pi-agent-core 的 Agent 事件转换为 AI SDK UIMessageChunk，
 * 以 {"id":reqId,"chunk":...} 的 NDJSON 行写到 stdout。
 * 事件按线程路由：activeReqByThread 记录每个线程当前活跃 prompt 请求，
 * 多线程并行跑 turn 时事件互不串流（每线程一个 Agent 实例是天然边界）。
 */
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ErrorPayload } from "pi-protocol";
import { logAt, logErr } from "../log";
import { runTurnEndHooks } from "../agent/assembly";
import { classifyAgentError, toWireError } from "../agent/agent-errors";
import { calibrateContextWindowFromError } from "../model/context-limit";
import { projectToolResult, type ProjectableContentBlock } from "../tools/image-parts";
import { normalizeToolResultImages } from "../tools/image-normalize";
import { persist } from "../sessions/transcript";
import { recordRunState } from "../durability/run-state";
import { EFFECT_FREE_TOOL_NAMES } from "../agent/tool-diagnostics";
import { nextEventSeq } from "./event-seq";
import { createTraceRunRecorder } from "./trace";
import {
  failedToolCallNames,
  makeAutoContinueMessage,
  messageUsageTokens,
  MAX_LENGTH_CONTINUES,
  needsLengthContinuation,
  needsStreamBreakContinuation,
  type ContinuationReason,
} from "../agent/context";
import {
  createRepetitionLoopDetector,
  REPETITION_LOOP_MAX_RESENDS,
} from "../agent/repetition-loop";
import { continueGoalTurn } from "../goal/goal";
import { captureBrowserTurnShot } from "./turn-shot-capture";
import type { Running, UIMessageChunk } from "../types";

/**
 * 帧出口：默认写 stdout NDJSON（Electron 宿主协议）。
 * ACP 模式用 setFrameSink 接管，内部帧改由 ACP 适配层翻译，绝不污染
 * JSON-RPC 的 stdout。
 */
export type WireFrameSink = (frame: unknown) => void;
let frameSink: WireFrameSink | null = null;

export function setFrameSink(sink: WireFrameSink | null): void {
  frameSink = sink;
}

type StdoutLike = typeof process.stdout;

/**
 * 大帧流式写 stdout 期间，其它 send() 小帧先排队，等大帧结束后按序补写，
 * 避免 NDJSON 帧交错；大帧之间也串行化（同一时刻只有一个流式帧写 stdout）。
 */
let deferredStdoutFrames: string[] | null = null;
let streamedFrameChain: Promise<void> = Promise.resolve();

export const send = (line: unknown) => {
  if (frameSink) {
    frameSink(line);
    return;
  }
  // 父进程关闭 stdin 后 exit.ts 会 end(stdout)；automation/hooks 等异步尾巴
  // 仍可能补发迟到帧。ended/destroyed 直接丢弃，同步写入异常也吞掉；
  // 异步 'error' 由 index.ts 的 stdout error 监听兜底，不能变成 uncaughtException。
  const stdout = process.stdout;
  if (stdout.destroyed || stdout.writableEnded) return;
  let payload: string;
  try {
    payload = JSON.stringify(line) + "\n";
  } catch {
    return;
  }
  if (deferredStdoutFrames !== null) {
    deferredStdoutFrames.push(payload);
    return;
  }
  try {
    stdout.write(payload);
  } catch {
    /* 管道已断：迟到帧丢弃 */
  }
};

export const sendChunk = (id: string, chunk: UIMessageChunk) =>
  send({ id, chunk });

function safeStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function waitForDrain(stdout: StdoutLike, state: { broken: boolean }): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      stdout.off("drain", onDrain);
      stdout.off("close", onClose);
      stdout.off("error", onError);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onDrain = () => finish();
    const onClose = () => {
      state.broken = true;
      finish();
    };
    const onError = () => {
      state.broken = true;
      finish();
    };
    stdout.once("drain", onDrain);
    stdout.once("close", onClose);
    stdout.once("error", onError);
  });
}

function streamFrameToStdout(
  build: (
    write: (chunk: string) => Promise<void> | null,
    broken: () => boolean,
  ) => Promise<void>,
): Promise<void> {
  const run = streamedFrameChain.then(async () => {
    const stdout = process.stdout;
    if (stdout.destroyed || stdout.writableEnded) return;
    const state = { broken: false };
    deferredStdoutFrames = [];
    const write = (chunk: string): Promise<void> | null => {
      if (state.broken) return null;
      if (stdout.destroyed || stdout.writableEnded) {
        state.broken = true;
        return null;
      }
      try {
        const result = stdout.write(chunk);
        if (result !== false) return null;
      } catch {
        state.broken = true;
        return null;
      }
      return waitForDrain(stdout, state);
    };
    try {
      await build(write, () => state.broken);
    } finally {
      const queued = deferredStdoutFrames;
      deferredStdoutFrames = null;
      if (!state.broken && queued) {
        for (const payload of queued) {
          if (stdout.destroyed || stdout.writableEnded) break;
          try {
            stdout.write(payload);
          } catch {
            break;
          }
        }
      }
    }
  });
  streamedFrameChain = run.catch(() => {});
  return run;
}

/** 逐条写大数组帧（stdout 直写，不给整份响应再拼一个几十 MB 字符串） */
function writeFrameWithArray(
  head: Record<string, unknown>,
  key: string,
  items: readonly unknown[],
  tail: Record<string, unknown>,
): Promise<void> {
  const headJson = safeStringify(head);
  if (headJson === undefined) return Promise.resolve();
  return streamFrameToStdout(async (write, broken) => {
    const emit = async (chunk: string) => {
      if (broken()) return;
      const pending = write(chunk);
      if (pending) await pending;
    };
    // 去掉 head 的收口 }，在对象里流式写数组，再补尾部字段与收口
    const headBody = headJson.slice(0, -1);
    await emit(headBody);
    if (broken()) return;
    if (headBody.length > 1) {
      await emit(",");
      if (broken()) return;
    }
    await emit(`${JSON.stringify(key)}:[`);
    let wrote = false;
    for (const item of items) {
      if (broken()) return;
      const json = safeStringify(item);
      if (json === undefined) continue; // undefined/function/symbol/不可序列化项不能进数组
      if (wrote) await emit(",");
      wrote = true;
      await emit(json);
      if (broken()) return;
    }
    if (broken()) return;
    await emit("]");
    for (const [k, v] of Object.entries(tail)) {
      if (broken()) return;
      if (v === undefined) continue;
      const json = safeStringify(v);
      if (json !== undefined) {
        await emit(`,${JSON.stringify(k)}:${json}`);
        if (broken()) return;
      }
    }
    await emit("}\n");
  });
}

/** history 帧：messages 数组可能很大，逐条 stringify 直写 stdout（带背压等待） */
export function sendHistoryFrame(
  id: string,
  messages: readonly unknown[],
  rest: Record<string, unknown>,
): Promise<void> {
  if (frameSink) {
    frameSink({ id, type: "history", messages, ...rest });
    return Promise.resolve();
  }
  return writeFrameWithArray({ id, type: "history" }, "messages", messages, rest);
}

/**
 * thread_snapshot 帧：messages 是整个会话转录（长会话 20~30MB），逐条序列化
 * 直写 stdout，避免 JSON.stringify 一次性生成几十 MB 字符串（实测 30MB 会话
 * 单次 stringify 让 Bun 进程 RSS 多涨 ~150MB）；stdout 背压时等待 drain，
 * 期间其它小帧排队到本帧结束后再按序发送。
 */
export function sendThreadSnapshotFrame(
  id: string,
  snapshotRest: Record<string, unknown>,
  messages: readonly unknown[],
): Promise<void> {
  if (frameSink) {
    frameSink({ id, type: "thread_snapshot", snapshot: { ...snapshotRest, messages } });
    return Promise.resolve();
  }
  return streamFrameToStdout(async (write, broken) => {
    const emit = async (chunk: string) => {
      if (broken()) return;
      const pending = write(chunk);
      if (pending) await pending;
    };
    await emit(
      `{"id":${JSON.stringify(id)},"type":"thread_snapshot","snapshot":{"messages":[`,
    );
    if (broken()) return;
    let wrote = false;
    for (const message of messages) {
      if (broken()) return;
      const json = safeStringify(message);
      if (json === undefined) continue; // 先 stringify 再决定逗号，避免悬空逗号
      if (wrote) await emit(",");
      wrote = true;
      await emit(json);
      if (broken()) return;
    }
    if (broken()) return;
    await emit("]");
    for (const [k, v] of Object.entries(snapshotRest)) {
      if (broken()) return;
      if (v === undefined) continue;
      const json = safeStringify(v);
      if (json !== undefined) {
        await emit(`,${JSON.stringify(k)}:${json}`);
        if (broken()) return;
      }
    }
    await emit("}}\n");
  });
}

/** 会话清单变更广播（sessions_changed 自发通知帧，契约见 pi-protocol notifications）：
 *  会话在索引表里的可见集合/标题/归档态发生变化时发（新建、首条消息落盘、分叉、
 *  删除、改名、归档、截断、换目录）。宿主原样转发给所有前端（桌面 webview +
 *  WS 网关白名单），前端据此防抖整表 reload——跨端（移动↔桌面↔网页）列表实时同步。 */
export const sendSessionsChanged = (
  op: "created" | "updated" | "deleted",
  sessionId: string,
) => send({ type: "sessions_changed", op, sessionId });

/** 项目实体变更广播：名称/外观/目录/归档态变化后发（无 id 自发行）。
 *  宿主原样转发给所有前端；各端据此 refresh 项目注册表，避免多窗口
 *  侧栏/胶囊停留在旧名称与旧图标。 */
export const sendProjectsChanged = (
  op: "saved" | "deleted",
  projectId: string,
) => send({ type: "projects_changed", op, projectId });

/**
 * error chunk + 结构化归因（设计文档 §8）：AI SDK 的 error chunk 类型只有
 * errorText，`error` 字段是加性扩展（线形 = JSON，两端 passthrough）；
 * 桌面 transport 读到后先入一个 data-errorAttribution part 再转发 error
 * chunk，让归因随消息 part 持久进 assistant-ui 状态、错误卡片据此渲染重试。
 * 不传 error 时退化为旧线形。
 */
export const sendErrorChunk = (
  id: string,
  errorText: string,
  error?: ErrorPayload,
) =>
  sendChunk(
    id,
    {
      type: "error",
      errorText,
      ...(error ? { error } : {}),
    } as unknown as UIMessageChunk,
  );

/** threadId -> 该线程当前活跃 prompt 请求 id（协议层在 turn 起止时设置） */
const activeReqByThread = new Map<string, string>();

/** 协议层在 prompt 开始/结束时设置，事件据此路由到该线程的当前请求 */
export function setActiveReqId(threadId: string, id: string | null) {
  if (id) {
    activeReqByThread.set(threadId, id);
  } else {
    activeReqByThread.delete(threadId);
    streamStates.delete(threadId);
  }
}

/** 该线程是否有 prompt 长任务在跑（compact 等按线程拒绝忙会话用） */
export function isPromptActive(threadId: string) {
  return activeReqByThread.has(threadId);
}

/**
 * 线程内发一条额外 chunk（如 planning_state）；该线程无活跃请求时静默丢弃。
 * 传 sessionId 时该行盖事件水印（设计文档 §3）：{id, chunk, sessionId, eventSeq}
 * 线形，供桌面 seq-guard 检缺口回拉；盖章发生在确认写出之后（丢弃不占号）。
 */
export function sendEventChunk(threadId: string, chunk: UIMessageChunk, sessionId?: string) {
  const reqId = activeReqByThread.get(threadId);
  if (!reqId) return;
  if (sessionId) {
    send({ id: reqId, chunk, sessionId, eventSeq: nextEventSeq(sessionId) });
    return;
  }
  sendChunk(reqId, chunk);
}

/** 每线程流式状态：runSeq（轮次序号）、contentIndex -> 内容 id、updateCount 计数 */
type ThreadStreamState = {
  runSeq: number;
  contentIds: Map<number, { text: string; reasoning: string }>;
  updateCount: number;
};

const streamStates = new Map<string, ThreadStreamState>();

/**
 * 本轮用过 browser_* 工具的线程（浏览器轮尾截图打标，见 turn-shot-capture.ts）：
 * agent_start 清残留（崩溃轮的标记不串场），agent_end 无条件消费——Stop/错误
 * 收尾的轮也不保留，避免标记漂到后续无关轮次上。
 */
const browserTurnThreads = new Set<string>();

function stateFor(threadId: string): ThreadStreamState {
  let s = streamStates.get(threadId);
  if (!s) {
    s = { runSeq: 0, contentIds: new Map(), updateCount: 0 };
    streamStates.set(threadId, s);
  }
  return s;
}

/** 开始新一轮流式输出：递增 runSeq 并重置内容 id 映射（每线程独立） */
export function beginRun(threadId: string) {
  const s = stateFor(threadId);
  s.runSeq += 1;
  s.contentIds = new Map();
  s.updateCount = 0;
}

function contentIdFor(threadId: string, index: number) {
  const s = stateFor(threadId);
  let ids = s.contentIds.get(index);
  if (!ids) {
    ids = { text: `text-${s.runSeq}-${index}`, reasoning: `reasoning-${s.runSeq}-${index}` };
    s.contentIds.set(index, ids);
  }
  return ids;
}

/** Agent 事件 -> UIMessageChunk 流（reqId 取该线程当前活跃请求） */
export async function onAgentEvent(event: AgentEvent, run: Running): Promise<void> {
  const reqId = run.threadId ? activeReqByThread.get(run.threadId) : undefined;
  const threadId = run.threadId;
  // 轨迹（trace.ts）：agent_start 开新 run（上一轮异常残留先按 error 强制落盘），
  // 其余事件喂给记录器；结算在 agent_end 的 persist 之后。旁路/automation run
  // 无协议 reqId，source 据此区分
  if (event.type === "agent_start") {
    run.trace?.settle("error");
    run.trace = createTraceRunRecorder(run.sessionId, reqId ? "ui" : "automation");
    browserTurnThreads.delete(threadId);
  }
  run.trace?.handle(event);
  // 首响应打点：大折叠耗时从 AI 真正开始回复起算（不含「连接中」等待）。
  // 判据与前端 hasContent 同一：assistant 消息出现非 data 的实质内容。
  // 注意 message_update 的首个事件是 {type:"start"} 的空 partial（消息创建），
  // 不能算「开始回复」，否则首 token 等待又被算回耗时，且直播计时与
  // 结束后的标签不一致（直播从内容起算、结束标签从消息创建起算）。
  if (run.turnFirstResponseAt === undefined) {
    const hasReplyContent = (content: unknown): boolean =>
      Array.isArray(content) &&
      content.some((part) => (part as { type?: string })?.type !== "data");
    if (event.type === "message_update") {
      const message = (event as { message?: { role?: string; content?: unknown } }).message;
      if (message?.role === "assistant" && hasReplyContent(message.content)) {
        run.turnFirstResponseAt = Date.now();
      }
    } else if (event.type === "message_start" || event.type === "message_end") {
      const message = event.message as {
        role?: string;
        content?: unknown;
        timestamp?: number;
      };
      if (message.role === "assistant" && hasReplyContent(message.content)) {
        run.turnFirstResponseAt =
          typeof message.timestamp === "number" ? message.timestamp : Date.now();
      }
    }
  }
  // 迭代3（P3）：message_update 属 token 级噪音，计数不落日志（PI_LOG_LEVEL=delta
  // 可恢复逐条）；其余事件轮级低频，event 级日志。轮末在 agent_end 打一行摘要。
  if (event.type === "message_update") {
    stateFor(threadId).updateCount += 1;
    logAt(
      "delta",
      "event: message_update/",
      (event as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent?.type,
    );
  } else {
    logAt("event", "event:", event.type);
  }
  switch (event.type) {
    case "message_start": {
      const startedMessage = (
        event as { message?: { role?: string } }
      ).message;
      if (startedMessage?.role === "assistant") {
        run.repetitionLoopDetector = createRepetitionLoopDetector();
        run.repetitionLoopAbort = null;
        run.repetitionLoopYield = false;
      }
      // 运行账本：assistant 开始流式。崩溃时最后相位就是 model_stream，恢复
      // 分类据此自动重试模型请求（partial 本身不落盘，重发是唯一正确解）。
      if (!run.stopRequested && startedMessage?.role === "assistant") {
        recordRunState(run, { phase: "model_stream" });
      }
      break;
    }
    case "message_end": {
      // 用户消息（含 steer/followUp）进入 state 的当场落盘（增量 persist 此刻
      // 只会补上这一条）：轮中刷新后 get_history 才带得出这条气泡；earlyUser
      // 模式只补录+touch、跳过智能标题，见 transcript.persist
      if ((event.message as { role?: string }).role === "user") {
        await persist(run, { earlyUser: true });
        break;
      }
      if ((event.message as { role?: string }).role === "assistant") {
        const endedAssistant = event.message as {
          stopReason?: string;
          errorMessage?: string;
        };
        if (run.repetitionLoopAbort) {
          // 重复循环触发的中止：丢弃本次 partial（不进转录、不回灌上下文），
          // 同上下文重发由 prompt-pipeline 的 recoverStreamBreak 接管。
          const pending = run.repetitionLoopAbort;
          run.repetitionLoopAbort = null;
          run.repetitionLoopDetector = undefined;
          const stateMessages = run.agent.state.messages;
          const partialIndex = stateMessages.lastIndexOf(event.message as never);
          if (partialIndex >= 0) stateMessages.splice(partialIndex, 1);
          if (!run.stopRequested) {
            const resends = (run.repetitionLoopResends ?? 0) + 1;
            run.repetitionLoopResends = resends;
            const { queueSnapshot } = await import("../sessions/prompt-queue");
            const queued = queueSnapshot(run.threadId).length > 0;
            const willResend =
              resends <= REPETITION_LOOP_MAX_RESENDS && !queued;
            if (willResend) {
              run.streamRetryPending = {
                mode: "continue",
                attempt: resends,
                errorMessage: `model repetition loop (${pending.path})`,
                code: "MODEL_REPETITION_LOOP",
              };
              run.deferredStreamError = undefined;
            }
            run.repetitionLoopYield = true;
            logAt(
              "event",
              `model repetition loop: discarded partial assistant ` +
                `(path=${pending.path} ratio=${pending.ratio.toFixed(4)} chars=${pending.chars}) ` +
                `resend=${willResend ? resends : "none"} queued=${queued} -> ${run.sessionId}`,
            );
            run.trace?.noteOutcome({
              reason: "completed",
              detail: willResend
                ? `重复循环重发 #${resends}`
                : queued
                  ? "重复循环让位给排队输入"
                  : "重复循环重发预算耗尽",
            });
            break;
          }
          // Stop 竞态：不重发，按停止轮正常收尾（partial 已从上下文移除）
        }
        // 正常完成的模型请求重置每请求重发预算
        if (
          endedAssistant.stopReason !== "error" &&
          endedAssistant.stopReason !== "aborted"
        ) {
          run.repetitionLoopResends = 0;
        }
        run.repetitionLoopDetector = undefined;
      }
      // 目标 token 账：现累而不是事后从转录重算（理由见 Running.usagePending）。
      // 放在这里是因为 message_end 是 usage 唯一的到达点，且早于 turn_end 的结算
      run.usagePending += messageUsageTokens(event.message);
      // 缓存保活的健康门控数据源：最近几次真实请求的命中率。错误/中止轮的
      // usage 是虚账，不喂（与 usage 统计同口径，见 agent/cache-warmer.ts）
      const endedMessage = event.message as {
        stopReason?: string;
        usage?: { input?: number; cacheRead?: number; cacheWrite?: number };
      };
      if (endedMessage.stopReason !== "error" && endedMessage.stopReason !== "aborted") {
        run.cacheWarmer?.observeUsage(endedMessage.usage);
      }
      // assistant/toolResult 落定即持久化：agent_end 不再是唯一提交点，进程异常退出
      // （崩溃/dev 热重载进程组被杀）最多丢正在流式的那一条，不再丢整轮已完成消息。
      // 放在 reqId 短路之前：不带协议 reqId 的旁路/automation run 同样要落盘。
      // 时序前提：agent-core 在 await 监听器之前已把该消息 push 进 state.messages
      // （agent.js processEvents 先行），增量 persist 恰好收进这一条
      await persist(run);
      // 裸 Agent 的 stream 异常（网络/401 等）会合成 stopReason:"error" 的失败消息
      if (!reqId) break;
      const m = event.message as { stopReason?: string; errorMessage?: string };
      // 用户 Stop 与模型错误在 trace 里必须分开：前者不是错误，混进去污染错误率
      if (m?.stopReason === "aborted") {
        run.trace?.noteOutcome({ reason: "user-stop", detail: "用户按 Stop 中断" });
      }
      if (m?.stopReason === "error") {
        // 上下文溢出：不发 error chunk（会终结本条消息流），置位交给
        // dispatchPrompt 压缩后同文本重跑；非溢出错误照常上报
        const model = run.agent.state.model;
        if (isContextOverflow(event.message as AssistantMessage, model?.contextWindow)) {
          // 服务端报了真实上限就顺手校准模型窗口；后续压缩/重试用新预算，
          // 自定义模型不再永远停在 128K 默认值。校准失败绝不能盖掉溢出恢复。
          try {
            await calibrateContextWindowFromError(run, m.errorMessage);
          } catch (err) {
            logErr("context-window calibration failed:", err);
          }
          run.pendingOverflowRecovery = true;
          run.trace?.noteOutcome({
            reason: "context-overflow",
            detail: "上下文溢出，协议层压缩后重跑本轮",
          });
          logErr("event: message_end context overflow, recovery deferred to protocol");
        } else if (
          !run.stopRequested &&
          needsStreamBreakContinuation(event.message) &&
          (run.lengthContinues ?? 0) < MAX_LENGTH_CONTINUES
        ) {
          // 暂缓 error chunk：turn_end 决定是否真的重试。错误文本存在 run 上，
          // 由 runTurnBody 的重试循环在放弃/让位时补报。error chunk 是前端的
          // 终结信号（pi-client-base 收到即删 inflight），重试期间发了它续跑
          // 输出会被整段丢弃。
          run.deferredStreamError = { message: m.errorMessage || "pi agent error" };
          logAt("event", "stream error deferred to auto-continue");
        } else {
          // provider 流出路：含糊串按最可能来源（供应商）归因
          const errorText = m.errorMessage || "pi agent error";
          sendErrorChunk(reqId, errorText, toWireError(classifyAgentError(errorText)));
        }
      }
      break;
    }
    case "turn_end": {
      // 重复循环中止轮已由 message_end 置位 streamRetryPending / 让位，跳过
      // goal 续跑、长度续跑与能力收尾钩子（partial 已丢弃，不是有效完成轮）
      if (run.repetitionLoopYield) {
        run.repetitionLoopYield = false;
        break;
      }
      // 能力收尾钩子：只观察/至多注入一条提醒，失败由 helper 吞掉；
      // 必须在 goal 续跑判定之前，保证本轮工具结果已经可见。
      if (run.turnCapabilities && run.turnCapabilities.hooks.turnEnd.length > 0) {
        // 本回合 assistant 可见文本：行为纠偏能力（silent-turn 等）判定
        // 「模型是否连续闷头干活」用；text 块拼接，无文本回合为空串。
        // content 按协议恒为块数组，string 形状（provider 畸形输出）也兜住
        const messageContent: unknown = event.message?.content;
        const assistantParts = (
          Array.isArray(messageContent) ? messageContent : []
        ) as ReadonlyArray<{ type: string; text?: string }>;
        await runTurnEndHooks(run.turnCapabilities, {
          stopRequested: run.stopRequested,
          assistantText: assistantParts
            .filter((part) => part.type === "text")
            .map((part) => part.text ?? "")
            .join("\n"),
          toolResults: (event.toolResults ?? []).map((result) => ({
            toolName: result.toolName,
            isError: result.isError,
            text: result.content
              .filter((part): part is { type: "text"; text: string } => part.type === "text")
              .map((part) => part.text)
              .join("\n"),
          })),
          queueReminder: (text) => {
            // 只排队，不直接 steer：最终轮的提醒不能留到下一次用户 prompt
            // （pi 的 steeringQueue 在 run 结束后不会被清空）。
            (run.capabilityReminders ??= []).push(text);
          },
        });
      }
      // Claude Code 式 Stop 钩子在整轮收尾时触发（见 prompt-pipeline 的
      // runTurnBody finally）：这里只是内部 turn 边界，工具续跑/委派恢复
      // 还会继续，不能在此触发。
      // 长度截断且本轮零 toolCall：vendor 循环把这视为自然收尾（它只对"截断+带
      // tool call"的轮失败重试），任务会"到一半停下"。补一条续跑消息进 followUp
      // 队列——循环在 turn_end 监听 settle 之后、退出之前恰好轮询该队列，时序是
      // vendor 契约。不依赖 reqId：无前端旁路跑（远程触发/刷新空窗）同样要续。
      //
      // goal 档不走这条路：目标续跑注入的那条消息本身会把目标原文重述一遍，
      // 严格强于长度续跑的「继续」；而且 lengthContinues 是按用户轮重置的
      // （dispatchPrompt 每轮清零），一个跑 25 轮的目标会在第 4 轮左右撞上
      // MAX_LENGTH_CONTINUES 被误杀。两条路都是「本轮自然收尾 → 补一条续跑」，
      // 目标档选信息量更大的那条。
      if (run.mode === "goal") {
        // 队列里还有用户消息：goal 的 followUp 会把整个 run 一直续下去，而协议
        // 队列要等 run 结束才出队——用户发了消息却像没反应。这里把本轮让给用户：
        // continueGoalTurn 会暂停目标、不再注入，排队项随 run 收尾接棒。
        // 动态 import 避开 stream ↔ prompt-queue 的静态环（后者静态 import 本模块）。
        const { queueSnapshot } = await import("../sessions/prompt-queue");
        const queuedUserInput = queueSnapshot(run.threadId).length > 0;
        // 可重试的流中断（网络/限流/5xx、零 toolCall）：非 goal 档会自动续 3 次，
        // goal 档同样不该因一次抖动暂停整个目标。复用按用户轮重置的续跑预算。
        let retryableStreamBreak = false;
        if (
          !queuedUserInput &&
          !run.stopRequested &&
          !run.pendingOverflowRecovery &&
          needsStreamBreakContinuation(event.message)
        ) {
          if ((run.lengthContinues ?? 0) < MAX_LENGTH_CONTINUES) {
            run.lengthContinues = (run.lengthContinues ?? 0) + 1;
            retryableStreamBreak = true;
          }
        }
        run.trace?.noteOutcome({
          reason: "completed",
          detail: queuedUserInput
            ? "goal 档：有排队消息，目标让位"
            : retryableStreamBreak
              ? "goal 档：可重试流中断，目标继续"
              : "goal 档：目标续跑中",
        });
        const deferredGoalMessage = continueGoalTurn(
          run,
          event.message,
          event.toolResults,
          { queuedUserInput, retryableStreamBreak },
        );
        if (retryableStreamBreak && deferredGoalMessage) {
          run.streamRetryPending = {
            message: deferredGoalMessage,
            attempt: run.lengthContinues ?? 1,
            errorMessage: (
              event.message as { errorMessage?: string } | undefined
            )?.errorMessage,
          };
        }
        break;
      }
      // 两种中断走两条路径：
      //  - length 截断：仍走 followUp。stopReason=length 的轮会正常进入
      //    agent-loop 的外层 follow-up 轮询，不依赖 error 分支的 core 补丁。
      //  - provider 流中断：收口到 harness——只置位 streamRetryPending，由
      //    runTurnBody 在 agent run 返回后重跑（B 方案，不再改写 pi-agent-core）。
      // 用户已点 Stop：不再注入任何续跑。
      if (run.stopRequested) break;
      const contReason: ContinuationReason | null = needsLengthContinuation(
        event.message,
      )
        ? "length"
        : needsStreamBreakContinuation(event.message)
          ? "stream"
          : null;
      if (!contReason) break;
      if (contReason === "stream") {
        if ((run.lengthContinues ?? 0) >= MAX_LENGTH_CONTINUES) {
          // 预算耗尽：不再重试。message_end 暂缓的 error chunk 由 runTurnBody 补报。
          run.trace?.noteOutcome({
            reason: "length-budget-exhausted",
            detail: `连续 ${MAX_LENGTH_CONTINUES} 次流中断续跑仍未收尾，本轮中止`,
          });
          logErr(
            `stream-interrupted turn: auto-continue budget exhausted, ending run ` +
              "(流中断多为 free 中转/代理超时)",
          );
          break;
        }
        // 协议队列里已有用户消息：本轮不再重试，直接收尾让排队项接棒。
        // 暂缓的 error chunk 同样由 runTurnBody 补报。
        // 动态 import 避开 stream ↔ prompt-queue 的静态循环依赖。
        const { queueSnapshot } = await import("../sessions/prompt-queue");
        if (queueSnapshot(run.threadId).length > 0) {
          logAt("event", "stream-interrupted turn: yielding to queued user input");
          run.trace?.noteOutcome({
            reason: "completed",
            detail: "续跑让位：有排队用户消息",
          });
          break;
        }
        run.lengthContinues = (run.lengthContinues ?? 0) + 1;
        const failedTools = failedToolCallNames(event.message);
        logAt(
          "event",
          `stream-interrupted turn: queueing harness retry #${run.lengthContinues}` +
            (failedTools.length ? ` (unexecuted tools: ${failedTools.join(",")})` : ""),
        );
        run.streamRetryPending = {
          message: makeAutoContinueMessage(
            run.lengthContinues,
            "stream",
            failedTools,
          ),
          attempt: run.lengthContinues,
          errorMessage: (
            event.message as { errorMessage?: string } | undefined
          )?.errorMessage,
        };
        break;
      }
      if ((run.lengthContinues ?? 0) >= MAX_LENGTH_CONTINUES) {
        // 续跑预算烧完：这是编排层的决定，记录器只能靠这里知道
        run.trace?.noteOutcome({
          reason: "length-budget-exhausted",
          detail: `连续 ${MAX_LENGTH_CONTINUES} 次长度续跑仍未收尾，本轮中止`,
        });
        logErr(
          `length-interrupted turn: auto-continue budget exhausted, ending run ` +
            "(length 反复撞顶就调大该模型 maxTokens——自定义端点默认 8192)",
        );
        // 静默中止补信号：桌面据此渲染「连续输出截断，任务已中止」分隔线
        //（data-stopped 同款机制；快照/历史侧由 thread_snapshot 标注与
        // historyToUiMessages 同构重建，见 transcript.isTruncationStoppedRow）
        if (reqId) {
          sendChunk(reqId, {
            type: "data-truncation-stopped",
            id: "truncation-stopped",
            data: {},
          });
        }
        break;
      }
      // 协议队列里已有用户消息：本轮不再注入自动续跑，直接收尾让排队项接棒。
      // 自动续跑对用户不可见，一次流抖动最多会连跑 3 次；显式用户输入优先于
      // 不可见的自动续跑；与 goal 档 queuedUserInput 让位同口径。
      const { queueSnapshot } = await import("../sessions/prompt-queue");
      if (queueSnapshot(run.threadId).length > 0) {
        logAt("event", `${contReason}-interrupted turn: yielding to queued user input`);
        run.trace?.noteOutcome({
          reason: "completed",
          detail: "续跑让位：有排队用户消息",
        });
        break;
      }
      run.lengthContinues = (run.lengthContinues ?? 0) + 1;
      logAt(
        "event",
        `${contReason}-interrupted turn: injecting auto-continue #${run.lengthContinues}`,
      );
      run.agent.followUp(
        makeAutoContinueMessage(run.lengthContinues, contReason, []),
      );
      break;
    }
    case "message_update": {
      const e = event.assistantMessageEvent;
      if (run.repetitionLoopAbort) break;
      if (e?.type && typeof (e as { delta?: unknown }).delta === "string") {
        const deltaEvent = e as unknown as {
          type: string;
          delta: string;
          contentIndex?: number;
        };
        if (
          run.repetitionLoopDetector &&
          !run.stopRequested &&
          (run.repetitionLoopResends ?? 0) < REPETITION_LOOP_MAX_RESENDS &&
          (deltaEvent.type === "text_delta" ||
            deltaEvent.type === "thinking_delta" ||
            deltaEvent.type === "toolcall_delta")
        ) {
          const path =
            deltaEvent.type === "text_delta"
              ? "text"
              : deltaEvent.type === "thinking_delta"
                ? "thinking"
                : `tool:${String(deltaEvent.contentIndex ?? 0)}`;
          const hit = run.repetitionLoopDetector.feed(path, deltaEvent.delta);
          if (hit) {
            run.repetitionLoopAbort = {
              path: hit.path,
              ratio: hit.ratio,
              chars: hit.chars,
            };
            logAt(
              "event",
              `model repetition loop detected: path=${hit.path} ` +
                `ratio=${hit.ratio.toFixed(4)} chars=${hit.chars} ` +
                `sample=${JSON.stringify(hit.sample)} -> ${run.sessionId}`,
            );
            // 只中止当前 provider 流（不置 stopRequested）；partial 丢弃与重发
            // 由 message_end + recoverStreamBreak 接管
            run.agent.abort();
            break;
          }
        }
      }
      // 块刚要建立（text_start/thinking_start）时可能还没有任何正文；
      // 只有 delta/end/toolcall 才算「重试已产出可见内容」，此后不再允许
      // 用户消息抢占。否则一次空 text_start 就会把抢占窗口提前关掉。
      if (e?.type !== "text_start" && e?.type !== "thinking_start") {
        run.activeTurnIsStreamRetry = false;
      }
      if (!reqId) break;
      switch (e.type) {
        case "text_start": {
          const { text } = contentIdFor(threadId, e.contentIndex);
          sendChunk(reqId, { type: "text-start", id: text });
          break;
        }
        case "text_delta": {
          const { text } = contentIdFor(threadId, e.contentIndex);
          sendChunk(reqId, { type: "text-delta", id: text, delta: e.delta });
          break;
        }
        case "text_end": {
          const { text } = contentIdFor(threadId, e.contentIndex);
          sendChunk(reqId, { type: "text-end", id: text });
          break;
        }
        case "thinking_start": {
          const { reasoning } = contentIdFor(threadId, e.contentIndex);
          sendChunk(reqId, { type: "reasoning-start", id: reasoning });
          break;
        }
        case "thinking_delta": {
          const { reasoning } = contentIdFor(threadId, e.contentIndex);
          sendChunk(reqId, { type: "reasoning-delta", id: reasoning, delta: e.delta });
          break;
        }
        case "thinking_end": {
          const { reasoning } = contentIdFor(threadId, e.contentIndex);
          sendChunk(reqId, { type: "reasoning-end", id: reasoning });
          break;
        }
        case "error": {
          const detail = String(
            (e as { error?: { errorMessage?: string } }).error?.errorMessage ?? "pi agent error",
          );
          sendErrorChunk(reqId, detail, toWireError(classifyAgentError(detail)));
          break;
        }
      }
      break;
    }
    case "tool_execution_start": {
      // 工具开始执行说明重试轮已进入正常可见工作，不再允许用户消息抢占。
      run.activeTurnIsStreamRetry = false;
      // 浏览器轮尾截图打标：本轮驱动过内置浏览器 → 轮末对激活标签补最终状态图
      if (event.toolName.startsWith("browser_")) {
        browserTurnThreads.add(threadId);
      }
      // 运行账本：记录在飞工具与 replay 分类。崩溃发生在工具执行中时，
      // 恢复分类只会提示「继续」，绝不自动重跑副作用工具。
      if (!run.stopRequested) {
        (run.activeToolCalls ??= new Set()).add(event.toolCallId);
        const replay = EFFECT_FREE_TOOL_NAMES.has(event.toolName)
          ? ("safe" as const)
          : ("unsafe" as const);
        recordRunState(run, {
          phase: "tool_exec",
          tool: {
            toolCallId: event.toolCallId,
            name: event.toolName,
            replay,
          },
          // 本步只要出现过 unsafe 工具，between_steps 也只能人工确认。
          ...(replay === "unsafe" ? { unsafeTool: true } : {}),
        });
      }
      if (!reqId) break;
      sendChunk(reqId, {
        type: "tool-input-available",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.args ?? null,
      });
      break;
    }
    case "tool_execution_end": {
      // 并行工具全部结束才进入 between_steps；被 Stop 的轮次保持 interrupted。
      run.activeToolCalls?.delete(event.toolCallId);
      if (!run.stopRequested && (run.activeToolCalls?.size ?? 0) === 0) {
        recordRunState(run, { phase: "between_steps" });
      }
      // 先"处理到合规"再投影/落盘：超限图按当前模型 inputLimits.images.resize
      // 缩放/转码到内联闸门内，处理不了才折成 text 说明。必须放在 reqId 短路
      // 之前——旁路/automation run 没有协议流，但模型上下文同样要拿到合规图。
      // 时序保证：agent-core 在 await 本监听器之后才用 event.result.content
      // 构造 toolResult 消息（agent-loop.js createToolResultMessage），原地改
      // result.content 对模型与持久化同时生效。
      const result = event.result as { content?: ProjectableContentBlock[] } | undefined;
      if (result?.content) {
        const normalized = await normalizeToolResultImages(
          result.content,
          run.agent.state.model,
        );
        if (normalized) {
          try {
            result.content = normalized as ProjectableContentBlock[];
          } catch (err) {
            // 扩展返回的 frozen 结果：改不动就退回投影闸门，别让事件处理崩掉
            logErr("tool result image normalize: content is not writable:", err);
          }
        }
      }
      if (!reqId) break;
      // 图片投影与历史侧共用 projectToolResult（image-parts.ts），保证直播=刷新同构；
      // 顺序契约：tool-output-available → data-image×n，part 落进对应 tool part 之后
      const { output, images } = projectToolResult(
        result?.content,
        { toolCallId: event.toolCallId, toolName: event.toolName },
      );
      // 失败/被拒的结果走 AI SDK 标准 tool-output-error：前端据此把 part 的
      // isError 置真（工具行失败态、产物过滤、面板 failed 都依赖它——此前
      // 标记在映射时丢失，被拒的 write 也被当成成功产物渲染）
      if (event.isError) {
        sendChunk(reqId, {
          type: "tool-output-error",
          toolCallId: event.toolCallId,
          errorText: output,
        });
      } else {
        sendChunk(reqId, {
          type: "tool-output-available",
          toolCallId: event.toolCallId,
          output,
        });
      }
      for (const img of images) {
        sendChunk(reqId, { type: "data-image", id: img.id, data: img.data });
      }
      break;
    }
    case "agent_end": {
      logAt("event", `run summary: ${stateFor(threadId).updateCount} message_update events`);
      // persist 变 async（索引表经 hostdb 走宿主 RPC）；subscribe 会 await 监听器
      await persist(run);
      const lastAssistant = [...run.agent.state.messages]
        .reverse()
        .find((m) => (m as { role?: string }).role === "assistant") as
        | { stopReason?: string }
        | undefined;
      const settledOk =
        run.mode !== "goal" &&
        !run.stopRequested &&
        (lastAssistant === undefined ||
          lastAssistant.stopReason === undefined ||
          lastAssistant.stopReason === "stop");
      // 失败/中止轮（尾部 assistant stopReason ≠ stop）不做轮尾产物采集：
      // Stop/错误轮不采集，也不让标记漂到后续轮次
      const browserTurn = browserTurnThreads.delete(threadId);
      if (reqId && settledOk && browserTurn && typeof run.turnId === "string" && run.turnId) {
        await captureBrowserTurnShot({ threadId, sessionId: run.sessionId, turnId: run.turnId });
      }
      // 轨迹结算：handle(agent_end) 已记账完，这里落盘并清引用
      run.trace?.settle();
      run.trace = undefined;
      break;
    }
  }
}
