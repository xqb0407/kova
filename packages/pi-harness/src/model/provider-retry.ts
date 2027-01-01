/**
 * Provider 请求自动重试（移植自 PI-Desktop agent-runtime，pi-ai 同为 0.85.1）。
 *
 * 只消费「流建立前」的失败（未收到 start 事件的 error）：429/5xx/网络抖动/超时
 * 按退避重发同一请求；流已经开始后出错仍按现状上报（手动 Reload 兜底）。
 * SDK 内置重试（OpenAI/Anthropic 客户端默认 2 次）由本层以 maxRetries: 0 关闭，
 * 换成本控制器可记账、可发 UI 事件的显式重试。
 *
 * 相对参考项目的扩展：controller 增加 onSettled 钩子 + 会话级 claim/事件控制器
 * （makeUiRetryController），重试过程以 data-retry chunk 推给前端渲染倒计时卡片。
 */
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type FetchFunction,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
  classifyAgentError,
  type ClassifiedAgentError,
} from "../agent/agent-errors";
import { logAt, logErr } from "../log";
import {
  shouldAttemptImageRepair,
  stripImagesFromContext,
} from "./image-rejection";
import { sendEventChunk } from "../protocol/stream";
import type { Running } from "../types";
import {
  acquireModelRequestSlot,
  type GateQueueInfo,
} from "./concurrency-gate";

/** 一个逻辑轮次内共享的重试预算上限（429 与瞬时错误各自一条）。 */
export const PROVIDER_RETRY_MAX_RETRIES = 10;

/**
 * 生效的重试预算上限。`PI_PROVIDER_RETRY_MAX` 环境变量可下调（0 = 完全关闭，
 * 恢复单次失败即报错的旧行为），供测试与用户兜底用；缺省 10。
 */
export function providerRetryMaxRetries(): number {
  const raw = Number(process.env.PI_PROVIDER_RETRY_MAX);
  if (!Number.isFinite(raw) || raw < 0) return PROVIDER_RETRY_MAX_RETRIES;
  return Math.min(PROVIDER_RETRY_MAX_RETRIES, Math.floor(raw));
}
export const PROVIDER_RATE_LIMIT_MAX_RETRIES = PROVIDER_RETRY_MAX_RETRIES;
export const PROVIDER_RATE_LIMIT_INITIAL_DELAY_MS = 2_000;
export const PROVIDER_RATE_LIMIT_JITTER_FACTOR = 0.25;
/** provider 给出离谱的 Retry-After 时也要给故障封顶，别把一轮挂死。 */
export const PROVIDER_RATE_LIMIT_MAX_DELAY_MS = 30_000;
/**
 * 非限流的瞬时失败按 1s、2s、4s、8s 等待；后续重试停在 8s 封顶，
 * 十次预算的总时长因此可预期。
 */
export const PROVIDER_SETUP_RETRY_INITIAL_DELAY_MS = 1_000;
export const PROVIDER_SETUP_MAX_RETRY_DELAY_MS = 8_000;
export const PROVIDER_TRANSIENT_MAX_RETRIES = PROVIDER_RETRY_MAX_RETRIES;

export type ProviderRetryPhase = "request" | "stream";

/**
 * 允许认领「非 429 瞬时预算」的错误码。集合之外的码即使 retriable 也保持终止，
 * 因为它们要靠别的恢复路径修，而不是重发同一请求。
 */
const TRANSIENT_RETRY_CODES = new Set([
  "NETWORK_ERROR",
  "TIMEOUT",
  "STREAM_FAILED",
  "PROVIDER_ERROR",
]);

/** 该错误码可否认领共享瞬时预算。 */
export function isTransientProviderRetryCode(code: string): boolean {
  return TRANSIENT_RETRY_CODES.has(code);
}

/**
 * 哪些响应的头里可能带可用的重试延迟。网关 5xx 与 408/409 常发 `Retry-After`，
 * 留住这些头，瞬时重试就能按服务端节奏等，而不是瞎猜退避。
 */
export function carriesRetryDelayHeaders(status: number | undefined): boolean {
  if (status === undefined) return false;
  return status === 429 || status === 408 || status === 409 || status >= 500;
}

/** OpenAI 风格 SDK 客户端把读不出来的失败归纳成 "<status> status code (no body)"。 */
const OPAQUE_ERROR_BODY_PATTERN = /\(\s*no\s+body\s*\)\s*$/i;

/**
 * 流建立前的 400/422 且 body 为空，调用方拿不到任何可行动信息。分类器把这类
 * status 判为终止，正因为重发同一请求没用——但请求本身是按目录推导值拼出来的
 * （尤其自动填充的 output limit），OpenAI 兼容网关完全可能一言不发地拒掉。
 * 识别出这个不透明形状，重试环就能做一次有依据的修补，而不是抛
 * "400 status code (no body)" 这种死路。
 */
export function isOpaqueBadRequest(error: ClassifiedAgentError): boolean {
  const providerStatus = error.details?.providerStatus;
  return (
    error.code === "PROVIDER_ERROR" &&
    !error.retriable &&
    (providerStatus === 400 || providerStatus === 422) &&
    OPAQUE_ERROR_BODY_PATTERN.test(error.message)
  );
}

const OUTPUT_LIMIT_FIELDS = [
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
] as const;

/** 去掉自动推导的 output-limit 字段，让 provider 用自家默认值。 */
export function stripOutputLimitFields(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return payload;
  const rest = { ...(payload as Record<string, unknown>) };
  for (const field of OUTPUT_LIMIT_FIELDS) delete rest[field];
  return rest;
}

/**
 * 那次修补请求的选项：出发的 payload 保留调用方与目录推导的全部字段、只去掉
 * output limit；调用方的 `onPayload` 钩子照常执行（以其结果为基础做剥离）。
 */
export function withoutDerivedOutputLimit(
  options: SimpleStreamOptions,
): SimpleStreamOptions {
  return {
    ...options,
    onPayload: async (payload, model) => {
      const rewritten = await options.onPayload?.(payload, model);
      return stripOutputLimitFields(rewritten ?? payload);
    },
  };
}

export type ProviderResponseSnapshot = {
  status: number;
  headers: Record<string, string>;
};

/** 每次 provider 调用开始时清掉的上一次响应捕获位。 */
export type ProviderRetryCapture = {
  status?: number;
  headers?: Readonly<Record<string, string>>;
};

export type ProviderRetryController = {
  /** 从逻辑轮共享预算里认领一次重试；返回第几次尝试，undefined = 不重试 */
  claim: (
    error: ClassifiedAgentError,
    phase: ProviderRetryPhase,
  ) => number | undefined;
  /** 失败响应上捕获到的头（若有）。 */
  headers: () => Readonly<Record<string, string>> | undefined;
  /** provider body 不带 HTTP code 时也要能捕获到 status。 */
  status?: () => number | undefined;
  /** 决定重试、开始退避之前。 */
  onRetry?: (input: {
    error: ClassifiedAgentError;
    phase: ProviderRetryPhase;
    attempt: number;
    delayMs: number;
  }) => void;
  /**
   * 本轮重试周期结束：新请求成功建立流（start）、终态错误被转发、或等待被中止。
   * 每次重试周期恰好触发一次（本项目扩展，用于收起前端重试卡片）。
   */
  onSettled?: () => void;
  /** 全局模型并发闸门排队状态变化（主代理链路接前端「等待模型槽位」提示） */
  onGateChange?: (info: GateQueueInfo) => void;
  /**
   * 拒图修复的请求真正出流（见到 start）时恰好回调一次：调用方把该模型记入
   * sticky 集合（Running.imageRejectionModels），后续轮次入口预剥图免必败首请求。
   */
  onImageFallbackRecovered?: () => void;
  /**
   * 首个内容增量（text/thinking/toolcall delta 任意一个）到达时回调，每次
   * 尝试至多一次；sinceRequestMs 从本次尝试建立流算起。诊断「会话假死」用：
   * 请求出去多久才开始出料——深度思考端点的静默思考期与流卡死在 message
   * 生命周期日志（message_start/end）里区分不出来，靠这个打点对账。
   */
  onFirstDelta?: (input: {
    sinceRequestMs: number;
    deltaType: "text_delta" | "thinking_delta" | "toolcall_delta";
  }) => void;
  /**
   * 每次尝试（含首次与重试）建立流之前回调：调用方据此区分「逻辑请求总耗时
   * （含重试退避）」与「最后一次尝试的出料时延」——退避 sleep 会把前者撑大，
   * 全零出料的 total 大不再必然是流卡死。
   */
  onAttemptStart?: () => void;
  /** 测试钩子；生产走下面的可中止定时器。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * 在依赖 provider 错误措辞之前，先按捕获到的 HTTP 429 定性。有些 adapter
 * 明明响应是限流，却返回笼统 body（或 `fetch failed`）。认证、上下文这类
 * 明确不可重试的分类保持终止。
 */
export function classifyProviderError(
  error: unknown,
  providerStatus?: number,
): ClassifiedAgentError {
  const classified = classifyAgentError(error);
  if (
    providerStatus === 429 &&
    classified.code !== "PROVIDER_RATE_LIMITED" &&
    classified.retriable
  ) {
    return {
      ...classified,
      code: "PROVIDER_RATE_LIMITED",
      retriable: true,
      details: {
        ...classified.details,
        providerStatus,
      },
    };
  }
  return classified;
}

function headerValue(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === name,
  );
  return entry?.[1];
}

function boundedServerDelay(
  value: number,
  maxDelayMs = PROVIDER_RATE_LIMIT_MAX_DELAY_MS,
): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(maxDelayMs, Math.max(0, Math.ceil(value)));
}

/**
 * 请求体话术里的重试延迟：大量 OpenAI 兼容/Anthropic 网关只在 429 的
 * **body** 写 `retry after 12s` / `try again in 34s` / `{"retry_after":30}`，
 * 不给响应头。优先序仍是头优先（更接近权威），话术提取只作兜底；结果与
 * 头一样封顶——话术撒谎最多是白等，不会比默认退避更糟。
 */
export function bodyRetryDelayMs(
  message: string | undefined,
  maxDelayMs: number,
): number | undefined {
  if (!message) return undefined;
  const patterns: RegExp[] = [
    /"retry_after"\s*:\s*"?(\d+(?:\.\d+)?)(ms|milliseconds|s|secs?|seconds?)?/i,
    /retry(?:ing)?\s+after\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds|s|secs?|seconds?|mins?|minutes?)/i,
    /try again in (\d+(?:\.\d+)?)\s*(ms|milliseconds|s|secs?|seconds?|mins?|minutes?|m)/i,
    /please retry (?:your request )?in (\d+(?:\.\d+)?)\s*(ms|milliseconds|s|secs?|seconds?|mins?|minutes?)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(message);
    if (!m) continue;
    const value = Number.parseFloat(m[1]);
    if (!Number.isFinite(value)) continue;
    const unit = (m[2] ?? "s").toLowerCase();
    let ms: number;
    if (unit === "ms" || unit.startsWith("millisecond")) ms = value;
    else if (unit === "m" || unit.startsWith("min")) ms = value * 60_000;
    else ms = value * 1000;
    return boundedServerDelay(ms, maxDelayMs);
  }
  return undefined;
}

/**
 * 按 OpenCode 的优先序读服务端要求的延迟：provider 毫秒头 → `Retry-After`
 * 秒数 → `Retry-After` HTTP-date → 错误文本话术兜底。都没有时返回 undefined。
 */
function serverRetryDelayMs(
  headers: Readonly<Record<string, string>> | undefined,
  maxDelayMs: number,
  now: number,
  errorMessage?: string,
): number | undefined {
  const retryAfterMs = headerValue(headers, "retry-after-ms");
  if (retryAfterMs !== undefined && retryAfterMs.trim() !== "") {
    const parsed = Number.parseFloat(retryAfterMs);
    if (!Number.isNaN(parsed)) return boundedServerDelay(parsed, maxDelayMs);
  }

  const retryAfter = headerValue(headers, "retry-after");
  if (retryAfter !== undefined && retryAfter.trim() !== "") {
    const seconds = Number.parseFloat(retryAfter);
    if (!Number.isNaN(seconds)) {
      return boundedServerDelay(seconds * 1_000, maxDelayMs);
    }
    const dateMs = Date.parse(retryAfter) - now;
    if (!Number.isNaN(dateMs)) {
      return boundedServerDelay(dateMs, maxDelayMs);
    }
  }
  return bodyRetryDelayMs(errorMessage, maxDelayMs);
}

/**
 * OpenCode 的优先序：provider 毫秒 → Retry-After 秒 → HTTP-date → 带正向抖动的
 * 指数退避。头值会被封顶，坏掉或服务端过期的响应头不能把一轮挂死。
 */
export function providerRateLimitDelayMs(
  attempt: number,
  headers?: Readonly<Record<string, string>>,
  now = Date.now(),
  random = Math.random(),
  errorMessage?: string,
): number {
  const serverDelay = serverRetryDelayMs(
    headers,
    PROVIDER_RATE_LIMIT_MAX_DELAY_MS,
    now,
    errorMessage,
  );
  if (serverDelay !== undefined) return serverDelay;

  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = PROVIDER_RATE_LIMIT_INITIAL_DELAY_MS * 2 ** (safeAttempt - 1);
  const jitter = Math.min(1, Math.max(0, random));
  return Math.min(
    PROVIDER_RATE_LIMIT_MAX_DELAY_MS,
    Math.ceil(base + base * PROVIDER_RATE_LIMIT_JITTER_FACTOR * jitter),
  );
}

/**
 * 纯翻倍：每次尝试 1s、2s、4s、8s。自报 `Retry-After` 的网关直接说了算，
 * 上游 502/503 抖动按服务端要求等（封顶防挂死）就能清掉。
 *
 * `random` 只为与限流延迟保持签名兼容而保留，故意不使用：单条失败请求用可预测
 * 的节奏更好推理，这类重试也不像限流那样跨会话齐发。
 */
export function providerSetupRetryDelayMs(
  attempt: number,
  random?: number,
  headers?: Readonly<Record<string, string>>,
  now = Date.now(),
  errorMessage?: string,
): number {
  void random;
  const serverDelay = serverRetryDelayMs(
    headers,
    PROVIDER_SETUP_MAX_RETRY_DELAY_MS,
    now,
    errorMessage,
  );
  // 服务端自报的延迟无条件生效，哪怕短于调用方下限：网关知道自己何时恢复。
  if (serverDelay !== undefined) return serverDelay;
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = PROVIDER_SETUP_RETRY_INITIAL_DELAY_MS * 2 ** (safeAttempt - 1);
  return Math.min(PROVIDER_SETUP_MAX_RETRY_DELAY_MS, base);
}

function requestAbortedError(): Error {
  return Object.assign(new Error("Request aborted"), { name: "AbortError" });
}

export function delayWithAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(requestAbortedError());
      return;
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      reject(Object.assign(new Error("Request aborted"), { name: "AbortError" }));
    };
    timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 捕获 HTTP status/headers，包括失败 429 的响应（pi-ai 的 onResponse 回调
 * 故意不暴露这些）。
 */
export function captureProviderResponse(
  fetchFn: FetchFunction | undefined,
  onResponse: (response?: ProviderResponseSnapshot) => void,
): FetchFunction {
  const baseFetch = fetchFn ?? globalThis.fetch;
  // Bun 的 typeof fetch 带 preconnect 等平台扩展成员，包装函数只实现调用形状
  const wrapped = async (
    input: Parameters<FetchFunction>[0],
    init?: Parameters<FetchFunction>[1],
  ) => {
    // 新请求开始前先清掉上一次的响应。若本次在收到头之前就失败，
    // 不能被上一条 429 带偏分类。
    onResponse();
    const response = await baseFetch(input as never, init as never);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    onResponse({ status: response.status, headers });
    return response;
  };
  return wrapped as unknown as FetchFunction;
}

/**
 * 按 API 决定是否包装 fetch：Bedrock 适配器走 AWS SDK 自己的 request handler，
 * 从 1.9.0 起对自定义 fetch 直接报错（`Custom fetch is not supported by the
 * Amazon Bedrock adapter`）。该通道本来也拿不到响应头（包装函数从未被调用），
 * 跳过注入不改变任何既有行为，其余 API 照旧捕获。
 */
export function providerFetchForApi(
  model: Pick<Model<Api>, "api">,
  fetchFn: FetchFunction | undefined,
  onResponse: (response?: ProviderResponseSnapshot) => void,
): FetchFunction | undefined {
  if (model.api === "bedrock-converse-stream") return fetchFn;
  return captureProviderResponse(fetchFn, onResponse);
}

/**
 * OpenCode 网关在响应头里带 `x-opencode-log-id` 与 `cf-ray`。流中途被掐断时
 * 错误体拿不到，但这两个 id 足以让 OpenCode 侧定位具体请求/节点；记进
 * kova-worker.log 方便用户直接拿去找支持。
 */
export function logOpenCodeResponseHeaders(
  model: Model<Api>,
  response?: ProviderResponseSnapshot,
): void {
  if (!response) return;
  const isOpenCode =
    model.provider === "opencode" ||
    model.provider === "opencode-go" ||
    model.baseUrl?.includes("opencode.ai");
  if (!isOpenCode) return;
  const logId = response.headers["x-opencode-log-id"];
  const ray = response.headers["cf-ray"];
  if (!logId && !ray) return;
  logErr(
    "opencode-response:",
    `${model.provider}/${model.id}`,
    `status=${response.status}`,
    `log-id=${logId ?? "-"}`,
    `cf-ray=${ray ?? "-"}`,
  );
}

function normalizeRateLimitMessage(message: AssistantMessage): AssistantMessage {
  const errorMessage = message.errorMessage ?? "";
  if (/^\s*429\b/.test(errorMessage)) return message;
  return {
    ...message,
    errorMessage: `429: ${errorMessage || "provider rate limited"}`,
  };
}

function setupErrorMessage(
  model: Model<Api>,
  error: unknown,
  aborted: boolean,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
}

type StreamFactory = (
  options: SimpleStreamOptions,
  context: Context,
) => AssistantMessageEventStream;

/* ------------------------------ 预算与认领 ------------------------------ */

/** 一个逻辑轮次的重试记账（429 与瞬时各自封顶 PROVIDER_RETRY_MAX_RETRIES）。 */
export type RetryBudget = { rateLimit: number; transient: number };

export function createRetryBudget(): RetryBudget {
  return { rateLimit: 0, transient: 0 };
}

/**
 * 从预算里认领一次重试（移植自 PI-Desktop 的 claimProviderRetry）。
 * 流建立前的失败与（若接管的）流中断共用同一套预算。
 */
export function claimRetry(
  budget: RetryBudget,
  error: ClassifiedAgentError,
): number | undefined {
  const max = providerRetryMaxRetries();
  if (max <= 0) return undefined;
  if (!error.retriable) return undefined;
  if (error.code === "PROVIDER_RATE_LIMITED") {
    if (budget.rateLimit >= max) return undefined;
    return ++budget.rateLimit;
  }
  if (!isTransientProviderRetryCode(error.code)) return undefined;
  if (budget.transient >= max) return undefined;
  return ++budget.transient;
}

/**
 * 主代理的控制器：认领 run 上的预算，并把重试过程以 data-retry chunk 发到当前
 * 请求的消息流（同一 part id 原地更新，参照 data-compaction 生命周期）。
 * Stop 之后（stopRequested）不再打扰用户；卡片以 phase resolved 收起。
 * `onImageFallbackRecovered` 供拒图修复成功出流时记账（image-rejection.ts）。
 */
export function makeUiRetryController(
  run: Running,
  hooks?: {
    onImageFallbackRecovered?: () => void;
    onFirstDelta?: ProviderRetryController["onFirstDelta"];
    onAttemptStart?: ProviderRetryController["onAttemptStart"];
  },
): ProviderRetryController {
  const settle = () => {
    // 轨迹的重试区间收口：无论有没有 UI 卡片（providerRetryActive），只要有
    // 打开中的 retry span 都要闭合（noteRetrySettled 对无 span 情形是 no-op）
    run.trace?.noteRetrySettled();
    if (!run.providerRetryActive) return;
    run.providerRetryActive = false;
    sendEventChunk(
      run.threadId,
      {
        type: "data-retry",
        id: run.providerRetryChunkId,
        data: { phase: "resolved" },
      },
      // 盖 sessionId 章（§3 水印）：桌面把 data-retry 行拦成 per-thread store
      // 直更，行上没有 sessionId 就键不了桶
      run.sessionId,
    );
  };
  return {
    claim: (error) => claimRetry(run.providerRetry, error),
    headers: () => run.retryCapture.headers,
    status: () => run.retryCapture.status,
    onImageFallbackRecovered: hooks?.onImageFallbackRecovered,
    onFirstDelta: hooks?.onFirstDelta,
    onAttemptStart: hooks?.onAttemptStart,
    onRetry: ({ error, attempt, delayMs }) => {
      run.providerRetryActive = true;
      // 轨迹打点在 stopRequested 短路之前：Stop 抑制 UI 但重试事实照记
      run.trace?.noteRetry({
        attempt,
        delayMs,
        code: error.code,
        message: error.message,
      });
      if (run.stopRequested) return;
      sendEventChunk(
        run.threadId,
        {
          type: "data-retry",
          id: run.providerRetryChunkId,
          data: {
            phase: "retrying",
            attempt,
            maxRetries: providerRetryMaxRetries(),
            delayMs,
            code: error.code,
            error: error.message,
          },
        },
        run.sessionId,
      );
    },
    onSettled: settle,
    onGateChange: (info) => {
      // 排队状态旁路直更（data-modelGate）：入队/位置变化/放行/取消都要发，
      // 前端用它显示「等待模型槽位（第 N 位）」，而不是只转圈。
      sendEventChunk(
        run.threadId,
        {
          type: "data-modelGate",
          id: "model-gate",
          data: info,
        },
        run.sessionId,
      );
    },
  };
}

/* ------------------------------- 重试流包装 ------------------------------- */

/**
 * pi-ai 把建立期失败作为 error 事件返回而非抛出。这层适配只消费那些流建立前的
 * 失败，经共享控制器重试，其余事件原样转发——流已开始后的失败交给现状路径上报。
 *
 * 拒图修复（image-rejection.ts）：终态 400/422 且请求带图时剥图立即重试一次，
 * 不消耗共享预算、不向下游转发失败事件；修复后的尝试见到 start 即回调
 * onImageFallbackRecovered 记 sticky。与 limitRepair 一样每逻辑请求至多一次，
 * 修复后再失败原样上浮（不循环）。
 */
export function createProviderRetryStream(
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  createStream: StreamFactory,
  controller: ProviderRetryController,
): AssistantMessageEventStream {
  const outer = createAssistantMessageEventStream();
  const sleep = controller.sleep ?? delayWithAbort;

  void (async () => {
    // 一个逻辑轮只修补一次：不透明的 400/422 之后，下一次尝试剥掉推导的
    // output limit。修补不消耗共享瞬时预算，第二次不透明失败原样上浮。
    let limitRepairTried = false;
    // 拒图修复同款一次性记账；effectiveContext 只在剥图后变化，其余尝试原样
    let imageRepairTried = false;
    let imageRecoveryNoted = false;
    let effectiveContext = context;
    for (;;) {
      if (options.signal?.aborted) throw requestAbortedError();
      // 全局并发闸门：槽位只罩住实际 provider 流（不是整个 turn），流/重试
      // 空档即释放，父轮等子代理时不会互相占槽死锁；重试退避不占槽。
      const gateSessionId =
        typeof (options as { sessionId?: unknown }).sessionId === "string" &&
        (options as { sessionId?: string }).sessionId
          ? (options as { sessionId: string }).sessionId
          : undefined;
      const release = await acquireModelRequestSlot(options.signal, {
        sessionId: gateSessionId,
        onQueuedChange: controller.onGateChange,
      });
      let outcome: "opaque" | "image" | "done" | "retry" | undefined;
      let doneResult: AssistantMessage | undefined;
      let retryOutcome: { error: ClassifiedAgentError; attempt: number } | undefined;
      try {
        if (options.signal?.aborted) throw requestAbortedError();
        const attemptStartedAt = performance.now();
        controller.onAttemptStart?.();
        const inner = createStream(
          {
            ...(limitRepairTried ? withoutDerivedOutputLimit(options) : options),
            maxRetries: 0,
          },
          effectiveContext,
        );
        let sawStart = false;
        let firstDeltaSeen = false;
        let retry:
          | { error: ClassifiedAgentError; attempt: number }
          | undefined;
        let opaqueLimitRejection: ClassifiedAgentError | undefined;
        let imageRejection: ClassifiedAgentError | undefined;

        for await (const event of inner) {
          if (
            !firstDeltaSeen &&
            (event.type === "text_delta" ||
              event.type === "thinking_delta" ||
              event.type === "toolcall_delta")
          ) {
            firstDeltaSeen = true;
            controller.onFirstDelta?.({
              sinceRequestMs: Math.round(performance.now() - attemptStartedAt),
              deltaType: event.type,
            });
          }
          if (event.type === "start") {
            sawStart = true;
            // 新请求真的开始出流了：收起可能挂着倒计时的重试卡片
            controller.onSettled?.();
            // 拒图修复的请求出流成功：sticky 记账（每请求恰好一次）
            if (imageRepairTried && !imageRecoveryNoted) {
              imageRecoveryNoted = true;
              controller.onImageFallbackRecovered?.();
            }
          }
          if (
            !sawStart &&
            event.type === "error" &&
            event.reason === "error"
          ) {
            const errorMessage =
              typeof event.error.errorMessage === "string"
                ? event.error.errorMessage
                : event.error;
            const error = classifyProviderError(
              errorMessage,
              controller.status?.(),
            );
            if (!limitRepairTried && isOpaqueBadRequest(error)) {
              opaqueLimitRejection = error;
              break;
            }
            if (!imageRepairTried && shouldAttemptImageRepair(error, effectiveContext, controller.status?.())) {
              imageRejection = error;
              break;
            }
            const attempt = controller.claim(error, "request");
            if (attempt !== undefined) {
              retry = { error, attempt };
              break;
            }
          }
          const forwardedEvent =
            event.type === "error" &&
            event.reason === "error" &&
            controller.status?.() === 429
              ? { ...event, error: normalizeRateLimitMessage(event.error) }
              : event;
          if (event.type === "error") controller.onSettled?.();
          outer.push(forwardedEvent);
        }

        if (opaqueLimitRejection) {
          // 排空已结束的流，避免带延迟清理的 provider 与修补请求重叠，
          // 与下面的重试路径同理。
          await inner.result();
          outcome = "opaque";
        } else if (imageRejection) {
          await inner.result();
          outcome = "image";
        } else if (!retry) {
          doneResult = await inner.result();
          outcome = "done";
        } else {
          // 失败事件已经结束了这个内层流。await 它的 result，让带延迟清理的
          // provider 不与重试重叠。
          await inner.result();
          retryOutcome = retry;
          outcome = "retry";
        }
      } finally {
        release();
      }

      if (outcome === "opaque") {
        if (options.signal?.aborted) throw requestAbortedError();
        limitRepairTried = true;
        continue;
      }
      if (outcome === "image") {
        if (options.signal?.aborted) throw requestAbortedError();
        imageRepairTried = true;
        // 从原始 context 剥（幂等）：无论此前是否发生过其它修补
        effectiveContext = stripImagesFromContext(context);
        logAt(
          "event",
          `provider image rejection repair: ${model.provider}/${model.id} -> retry with images stripped`,
        );
        continue;
      }
      if (outcome === "done") {
        const result = doneResult!;
        const finalResult =
          result.stopReason === "error" && controller.status?.() === 429
            ? normalizeRateLimitMessage(result)
            : result;
        outer.end(finalResult);
        return;
      }
      if (outcome !== "retry" || !retryOutcome) continue;
      const delayMs =
        retryOutcome.error.code === "PROVIDER_RATE_LIMITED"
          ? providerRateLimitDelayMs(
              retryOutcome.attempt,
              controller.headers(),
              undefined,
              undefined,
              retryOutcome.error.message,
            )
          : providerSetupRetryDelayMs(
              retryOutcome.attempt,
              undefined,
              controller.headers(),
              undefined,
              retryOutcome.error.message,
            );
      controller.onRetry?.({
        error: retryOutcome.error,
        phase: "request",
        attempt: retryOutcome.attempt,
        delayMs,
      });
      try {
        await sleep(delayMs, options.signal);
      } catch (err) {
        // 退避等待被 Stop 打断：卡片不能再留着倒计时（外层 catch 里也有
        // onSettled 兜底，这里先行结算，保证顺序在 abort 错误事件之前）
        controller.onSettled?.();
        throw err;
      }
    }
  })().catch((error) => {
    const aborted =
      options.signal?.aborted ||
      (error instanceof Error && error.name === "AbortError");
    const message = setupErrorMessage(model, error, Boolean(aborted));
    controller.onSettled?.();
    outer.push({
      type: "error",
      reason: message.stopReason === "aborted" ? "aborted" : "error",
      error: message,
    });
    outer.end(message);
  });

  return outer;
}
