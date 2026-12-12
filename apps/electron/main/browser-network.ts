/**
 * 面板浏览器的网络摘要缓冲（P2）：只存摘要（方法 / URL / 状态 / MIME / 耗时 /
 * 失败原因），不存响应体与请求头——模型要的是"哪个请求失败了、慢在哪"，
 * 而不是把整站流量塞进上下文。
 *
 * 数据来源是 CDP 的 Network 域（browser-cdp.ts 的 attach 里 enable，事件在
 * 统一的 debugger message 监听里转进来）。缓冲按 guest（WebContents）分桶，
 * 有界环形（MAX_NETWORK_ENTRIES），页面上限自己滚掉最老的条目。
 */
export type NetworkRecord = {
  id: number;
  /** Network.requestWillBeSent 的 requestId（response/failed 回填同一记录） */
  requestId: string;
  method: string;
  url: string;
  /** url 是否因超长被截断（输出侧据此在头部标注，不逐条加噪音） */
  urlTruncated: boolean;
  resourceType: string;
  status: number | null;
  mime: string;
  failed: string | null;
  startedAt: number;
  durationMs: number | null;
};

const MAX_NETWORK_ENTRIES = 200;

/** 单条 URL 的字符上限：埋点/带巨型 query 的请求（data:、长 base64）动辄几十 KB，
 *  整条进缓冲再进上下文会直接吃掉预算。 */
export const NETWORK_URL_MAX_CHARS = 2_000;

function urlOriginPrefix(url: string): string {
  const schemeAt = url.indexOf("://");
  if (schemeAt < 0) return "";
  const pathAt = url.indexOf("/", schemeAt + 3);
  return pathAt < 0 ? url : url.slice(0, pathAt);
}

/** 截断到 max 字符并补省略号：scheme+host 必须完整保留（否则看不出是哪个站），
 *  只在路径/查询部分截断。 */
export function truncateNetworkUrl(url: string, max = NETWORK_URL_MAX_CHARS): string {
  if (url.length <= max) return url;
  const prefix = urlOriginPrefix(url);
  const budget = max - prefix.length - 1; // 末尾省略号占一位
  if (budget <= 0) return `${url.slice(0, max - 1)}…`;
  return `${prefix}${url.slice(prefix.length, prefix.length + budget)}…`;
}

type NetworkState = {
  entries: NetworkRecord[];
  byRequest: Map<string, NetworkRecord>;
  seq: number;
};

const states = new WeakMap<object, NetworkState>();

function stateFor(host: object): NetworkState {
  const existing = states.get(host);
  if (existing) return existing;
  const state: NetworkState = { entries: [], byRequest: new Map(), seq: 0 };
  states.set(host, state);
  return state;
}

function push(state: NetworkState, record: NetworkRecord): void {
  state.entries.push(record);
  state.byRequest.set(record.requestId, record);
  if (state.entries.length <= MAX_NETWORK_ENTRIES) return;
  const dropped = state.entries.splice(0, state.entries.length - MAX_NETWORK_ENTRIES);
  for (const item of dropped) {
    if (state.byRequest.get(item.requestId) === item) state.byRequest.delete(item.requestId);
  }
}

/** 统一入口：CDP 的 Network.* 事件转成摘要记录（非 Network 事件直接忽略） */
export function recordNetworkEvent(host: object, method: string, params: unknown): void {
  if (!method.startsWith("Network.")) return;
  const data = (params ?? {}) as {
    requestId?: unknown;
    type?: unknown;
    request?: { method?: unknown; url?: unknown };
    response?: { status?: unknown; mimeType?: unknown };
    errorText?: unknown;
  };
  const requestId = typeof data.requestId === "string" ? data.requestId : "";
  if (!requestId) return;
  const state = stateFor(host);
  if (method === "Network.requestWillBeSent") {
    const rawUrl = typeof data.request?.url === "string" ? data.request.url : "";
    const url = truncateNetworkUrl(rawUrl);
    push(state, {
      id: ++state.seq,
      requestId,
      method: typeof data.request?.method === "string" ? data.request.method : "GET",
      url,
      urlTruncated: url !== rawUrl,
      resourceType: typeof data.type === "string" ? data.type : "",
      status: null,
      mime: "",
      failed: null,
      startedAt: Date.now(),
      durationMs: null,
    });
    return;
  }
  const record = state.byRequest.get(requestId);
  if (!record) return;
  if (method === "Network.responseReceived") {
    record.status = typeof data.response?.status === "number" ? data.response.status : null;
    record.mime = typeof data.response?.mimeType === "string" ? data.response.mimeType : "";
    record.durationMs = Date.now() - record.startedAt;
    return;
  }
  if (method === "Network.loadingFailed") {
    record.failed = typeof data.errorText === "string" && data.errorText ? data.errorText : "failed";
    record.durationMs = Date.now() - record.startedAt;
  }
}

/** 当前缓冲（最老 → 最新）。调用方自己 slice 尾部。 */
export function networkEntries(host: object): NetworkRecord[] {
  return stateFor(host).entries.slice();
}

/** 清空（页面导航/清缓存/手动重置时用） */
export function clearNetworkEntries(host: object): void {
  const state = states.get(host);
  if (!state) return;
  state.entries.length = 0;
  state.byRequest.clear();
}
