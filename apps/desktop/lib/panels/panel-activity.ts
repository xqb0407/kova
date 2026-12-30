"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useAui, type ThreadMessage } from "@assistant-ui/react";
import { parseWebSearchResults } from "@/lib/pi/web-search";

/**
 * Agent 活动派生层：把当前线程消息流里的 tool-call parts 归并为
 * Codex 风格右侧面板（components/agent-thread/agent-panel）需要的三路数据：
 * - terminal：bash 命令流水（命令 / 输出 / 运行中 / 失败）
 * - files：edit/write 按文件聚合的变更（逐次 diff 条目 + 累计 ±行数）
 * - citations：WebSearch 结果条目 + WebFetch 抓取页的引用资料流水
 *   （WebSearch 解析成多条目；WebFetch 每页一条，标题从结果正文提取；
 *    均按 url 全线程去重）。另有 citationsAll（不去重全量）供消息来源条
 *   按轮归因，见 PanelActivity 注释
 *
 * 数据源就是 runtime 消息本身：实时流（stream.ts 的 tool-input/output chunk）
 * 与历史重建（transcript.ts 回填 args/result）形状一致，刷新/切线程零成本恢复，
 * sidecar 无需新增任何协议事件。read/glob/grep 属查询噪音，不收录。
 *
 * 性能（性能迭代计划·迭代1）：派生为**增量**——
 * 1. 消息级缓存：assistant-ui 消息对象不可变，引用相等 ⇒ 贡献直接复用；
 *    流式期间只有最后一条消息会被替换，历史消息零重算（旧实现每个 token
 *    全量重扫 + 重跑所有 edit 的 LCS diff）。
 * 2. part 级缓存：消息被替换时逐 part 比对（args/result 字符串值相等即复用
 *    entry 与 diff 统计），文本 delta 不再牵动已完成工具调用的重算。
 * 3. 派生结果引用稳定：内容未变时返回同一 PanelActivity 对象，配合
 *    useSyncExternalStore 的 Object.is 比较，纯文本流式期间四个消费方
 *    （header 角标 / files / terminal 标签 / activity 视图）零重渲染。
 */

/** sidecar bash 失败标记：非零退出码 `\n[exit code: N]`、超时 `\n[timeout]`（同 ToolFallback 的判定）。
 *  拒绝文本兜底：审批拒绝/hook block 的 reason 会原样成为工具结果（isError 标记
 *  在侧车未升级/旧转录等路径可能缺失），前缀匹配保证这类结果仍判失败。
 *  **必须锚在行首**：标记由 runBash 以 `\n` 前缀追加在输出末尾，而「引用」这段文本的
 *  输出（cat/grep 本文件、git diff、翻日志）不该被判失败——没有 `^` 时 diff 正文里
 *  的 `[exit code: 1]` 会把一次成功的 git diff 亮成红的（实测踩过）。 */
export const FAILED_RE = /^\[exit code: \d+\]|^\[timeout\]|^User rejected this tool call\./m;

/** 失败判定：**结构化信号优先**，文本标记只当兜底。
 *  - `isError === true` ⇒ 失败；
 *  - `isError === false` ⇒ 明确的成功，不再扫文本（输出里可能引用标记）；
 *  - `isError === undefined`（旧转录 / 侧车未升级 / 审批拒绝文本）才退回文本标记。 */
function toolFailed(
  isError: boolean | undefined,
  result: string | null,
  interrupted: boolean,
): boolean {
  if (interrupted || isError === true) return true;
  if (isError === false) return false;
  return result !== null && FAILED_RE.test(result);
}

export type TerminalEntry = {
  toolCallId: string;
  command: string;
  /** 已完成时才有：合并后的 stdout/stderr */
  output: string | null;
  running: boolean;
  failed: boolean;
};

export type FileChangeEntry = {
  toolCallId: string;
  op: "edit" | "write";
  oldText: string | null;
  newText: string;
  running: boolean;
  failed: boolean;
  /** 失败时展示的错误输出 */
  output: string | null;
  /** 本次变更的行级统计（write 为全增） */
  added: number;
  removed: number;
};

export type FileChangeGroup = {
  path: string;
  entries: FileChangeEntry[];
  added: number;
  removed: number;
  running: boolean;
  failed: boolean;
};

/** 一条网络搜索引用：来自某次 WebSearch 结果解析出的资料条目 */
export type CitationEntry = {
  toolCallId: string;
  /** 产出该条引用的搜索词（面板悬浮/分组用）；WebFetch 为目标 url */
  query: string;
  title: string;
  /** 部分代理结果可能没有链接，保留纯文字条目 */
  url: string | null;
  snippet: string | null;
};

export type PanelActivity = {
  terminal: TerminalEntry[];
  files: FileChangeGroup[];
  /** 面板「引用资料」列表：全线程按 url 去重（首现保留） */
  citations: CitationEntry[];
  /**
   * 同上但**不做跨 url 去重**（消息序 × 条目序，条目引用与 citations 共享
   * 缓存、身份稳定）：消息来源条按轮归因用——全局去重把重复 url 记在首现
   * toolCallId 名下，后轮重抓早先轮已列过的 url 时按 toolCallId 过滤会空手
   * 而归，来源条消费这份全量列表、自行做轮内去重
   */
  citationsAll: CitationEntry[];
  /** 面板关闭时 Header 角标用：在途未完成的收录工具数 */
  runningCount: number;
};

const EMPTY_ACTIVITY: PanelActivity = {
  terminal: [],
  files: [],
  citations: [],
  citationsAll: [],
  runningCount: 0,
};

function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/**
 * edit/write 的 ±行数统计（面板「变更」卡片与消息行尾部共用一份语义）：
 * oldText=null ⇒ 全文新增（write）；否则 LCS diffLines 数 add/del（edit）。
 */
export function fileChangeStats(
  oldText: string | null,
  newText: string,
): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  if (oldText !== null) {
    for (const line of diffLines(oldText, newText)) {
      if (line.kind === "add") added += 1;
      else if (line.kind === "del") removed += 1;
    }
  } else {
    added = newText.length ? newText.split("\n").length : 0;
  }
  return { added, removed };
}

/** 单个变更块：write 的 oldText 为 null（全文新增） */
export type FileChangeHunk = { oldText: string | null; newText: string };

/**
 * edit/write 入参 → (path, 变更块列表)。语义唯一定义处：
 * - 批量 edit：edits[] 每个成员一块（成员级 old_string/new_string 别名也认）
 * - 旧形态 edit：old_string→new_string 一块
 * - write：全文一块（oldText=null）
 * 参数未成形（流式早期 args 缺字段）返回 null。
 */
export function fileChangeHunks(
  toolName: "edit" | "write",
  args: unknown,
): { path: string; hunks: FileChangeHunk[] } | null {
  const a = (args ?? {}) as Record<string, unknown>;
  const path = asString(a.file_path);
  if (!path) return null;
  if (toolName === "write") {
    const content = asString(a.content);
    return content === null ? null : { path, hunks: [{ oldText: null, newText: content }] };
  }
  const hunks: FileChangeHunk[] = [];
  if (Array.isArray(a.edits)) {
    for (const member of a.edits) {
      if (!member || typeof member !== "object") continue;
      const m = member as Record<string, unknown>;
      const oldText = asString(m.oldText) ?? asString(m.old_string);
      const newText = asString(m.newText) ?? asString(m.new_string);
      if (oldText !== null && newText !== null) hunks.push({ oldText, newText });
    }
  }
  if (hunks.length === 0) {
    const oldText = asString(a.old_string);
    const newText = asString(a.new_string);
    if (oldText !== null && newText !== null) hunks.push({ oldText, newText });
  }
  return hunks.length > 0 ? { path, hunks } : null;
}

/** 变更块列表的 ± 行数合计。**每块独立做 LCS 再求和**——把不相干的块拼起来
 *  做一次 LCS 会把相同行误配成"未变"，数字就错了 */
export function fileChangeStatsFor(hunks: readonly FileChangeHunk[]): {
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    const stats = fileChangeStats(hunk.oldText, hunk.newText);
    added += stats.added;
    removed += stats.removed;
  }
  return { added, removed };
}

/**
 * edit/write 入参 → (path, oldText, newText) 变更对（单块预览）。
 * 单块（write / 旧形态 / 单成员批量）与块本身逐字节一致；多成员批量返回
 * 各块按 \n 拼接的预览对——**统计不要用它**（拼接后 LCS 会误配），走
 * {@link fileChangeStatsFor}。路径类消费（artifacts）不受影响。
 * 面板 store 与消息行展开区（tool-row）共用，两边永远同一份语义。
 */
export function fileChangePair(
  toolName: "edit" | "write",
  args: unknown,
): { path: string; oldText: string | null; newText: string } | null {
  const change = fileChangeHunks(toolName, args);
  if (!change) return null;
  const { path, hunks } = change;
  if (hunks.length === 1) {
    const only = hunks[0]!;
    return { path, oldText: only.oldText, newText: only.newText };
  }
  return {
    path,
    oldText: hunks.map((hunk) => hunk.oldText ?? "").join("\n"),
    newText: hunks.map((hunk) => hunk.newText).join("\n"),
  };
}

/** tool-call part 的 result（output-available 回填的字符串） */
/** 工具 part.result → 展示/判定的文本；非字符串（对象/错误信封）JSON 化 */
export function resultText(result: unknown): string | null {
  if (result == null) return null;
  if (typeof result === "string") return result;
  // convertMessage 对错误输出（state=output-error）包成 {error: errorText}：
  // 剥出原文，失败判定（FAILED_RE）与展示才不丢前缀信息
  if (typeof result === "object" && "error" in result) {
    const err = (result as { error?: unknown }).error;
    if (typeof err === "string") return err;
  }
  return JSON.stringify(result, null, 2);
}

/** WebFetch 引用标题的截断长度：面板/悬浮一行能读完整信息即可 */
const WEB_FETCH_TITLE_MAX = 80;

/**
 * WebFetch result（整页 markdown/纯文本）→ 展示标题：首个 markdown 标题行
 * 或首个非空文本行；跳过纯链接行（抓取结果常以地址行开头，没有信息量）。
 * 正文里取不出任何可读行时回退 hostname。
 * （导出供 panel-activity.test.ts 的 oracle 复用——与 diffLines/
 *  parseWebSearchResults 同口径：两侧共用的既有导出纯函数。）
 */
export function webFetchTitle(result: string, url: string): string {
  let host = url;
  try {
    host = new URL(url).hostname;
  } catch {
    // 非法 url（不该发生，args 侧已过滤）：原样兜底
  }
  for (const line of result.split("\n")) {
    const t = line.replace(/^#+\s*/, "").trim();
    if (!t || /^https?:\/\//i.test(t)) continue;
    // 纯 markdown 链接行取链接文字（[标题](url) → 标题），别把原始语法当标题；
    // 空链接文字（[](url)）取不出可读内容，落到下一行
    const md = /^\[([^\]]*)\]\([^)]*\)$/.exec(t);
    const title = md ? md[1].trim() : t;
    if (!title) continue;
    return title.length > WEB_FETCH_TITLE_MAX
      ? `${title.slice(0, WEB_FETCH_TITLE_MAX)}…`
      : title;
  }
  return host;
}

/* ------------------------------ 行级 diff ------------------------------ */

export type DiffLine = { kind: "ctx" | "add" | "del"; text: string };

const MAX_DIFF_CELLS = 400 * 400; // LCS 动态表预算，超限退化为"删旧增新"

/**
 * LCS 行级 diff：先掐公共前后缀，再对中段做动态规划；规模超限直接
 * 整块替换（旧全删、新全增）。edit 的 old/new 一般只有几行到几十行，够用。
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = oldText.length ? oldText.split("\n") : [];
  const b = newText.length ? newText.split("\n") : [];

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix])
    prefix += 1;
  let suffixA = a.length;
  let suffixB = b.length;
  while (
    suffixA > prefix &&
    suffixB > prefix &&
    a[suffixA - 1] === b[suffixB - 1]
  ) {
    suffixA -= 1;
    suffixB -= 1;
  }
  const midA = a.slice(prefix, suffixA);
  const midB = b.slice(prefix, suffixB);

  const out: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) out.push({ kind: "ctx", text: a[i] });

  if (midA.length * midB.length > MAX_DIFF_CELLS) {
    for (const line of midA) out.push({ kind: "del", text: line });
    for (const line of midB) out.push({ kind: "add", text: line });
  } else if (midA.length === 0 || midB.length === 0) {
    for (const line of midA) out.push({ kind: "del", text: line });
    for (const line of midB) out.push({ kind: "add", text: line });
  } else {
    // LCS DP（行号短于对侧才可能匹配；Uint32 一维表）
    const m = midA.length;
    const n = midB.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const at = (i: number, j: number) => dp[i * (n + 1) + j];
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * (n + 1) + j] =
          midA[i] === midB[j]
            ? at(i + 1, j + 1) + 1
            : Math.max(at(i + 1, j), at(i, j + 1));
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        out.push({ kind: "ctx", text: midA[i] });
        i += 1;
        j += 1;
      } else if (at(i + 1, j) >= at(i, j + 1)) {
        out.push({ kind: "del", text: midA[i] });
        i += 1;
      } else {
        out.push({ kind: "add", text: midB[j] });
        j += 1;
      }
    }
    while (i < m) out.push({ kind: "del", text: midA[i++] });
    while (j < n) out.push({ kind: "add", text: midB[j++] });
  }

  for (let k = suffixB; k < b.length; k++) out.push({ kind: "ctx", text: b[k] });
  return out;
}

/* ------------------------------ 增量派生 store ------------------------------ */

/** 单条消息的派生贡献（消息引用不变 ⇒ 直接复用） */
type MessageContribution = {
  ref: ThreadMessage;
  /** 派生时的在途判定（是否末条消息且线程运行中）：翻转 ⇒ 重算本消息 */
  live: boolean;
  terminal: TerminalEntry[];
  /** 按消息序出现：path + 共享缓存的 entry 引用 */
  files: { path: string; entry: FileChangeEntry }[];
  citations: CitationEntry[];
  running: number;
  /** 本消息登记的 toolCallId（缓存驱逐用） */
  toolCallIds: string[];
};

export type PanelActivityStore = {
  /**
   * 从消息数组派生；内容未变时返回同一引用（快照稳定性所在）。
   * isRunning：线程是否在跑。result 缺失的工具调用只有在
   * 「末条消息 + 线程运行中」才算在途（转圈），其余一律视为
   * 「已中断」（中止/崩溃/重启导致结果永不到达的死态，显示失败点）。
   */
  derive(messages: readonly ThreadMessage[], isRunning?: boolean): PanelActivity;
  stats(): { messages: number; parts: number };
  reset(): void;
};

/**
 * 建一个派生 store（生产侧每个 runtime 客户端一份，见 usePanelActivity；
 * 测试可独立建）。
 * 缓存全部按"当前消息集合"驱逐：线程切换 = 消息 id 全换 → 旧缓存清零，
 * 不会跨线程累积。
 */
export function createPanelActivityStore(): PanelActivityStore {
  const byMessage = new Map<string, MessageContribution>();
  /** toolCallId → 内容指纹 + 派生结果（消息被替换时逐 part 命中） */
  const byToolCall = new Map<
    string,
    {
      /** bash：command + 终态指纹；edit/write：old/new/result/err 指纹（err 是 isError 三态） */
      a: string | null;
      b: string | null;
      c: string | null;
      err: boolean | undefined;
      /** 在途/中断分类指纹：分类翻转 ⇒ entry 重建 */
      itp: boolean;
      /** 指纹一致 ⇒ entry 与统计直接复用（含 LCS diff 结果） */
      entry: TerminalEntry | FileChangeEntry;
    }
  >();
  /** 引用专用（WebSearch/WebFetch）：toolCallId →（query/url+result 指纹，条目数组）。
   * WebSearch 一次产多条、WebFetch 恒一条，与 byToolCall 的单 entry 形状不同，分表存。 */
  const citeByToolCall = new Map<
    string,
    { q: string; c: string; entries: CitationEntry[] }
  >();
  let lastMessages: readonly ThreadMessage[] | null = null;
  let lastIsRunning: boolean | undefined;
  let lastActivity: PanelActivity = EMPTY_ACTIVITY;
  /**
   * 同一 messages 快照（+ 运行态）的派生结果必须恒定：useSyncExternalStore 的
   * getSnapshot 会在渲染与提交检查里被反复调用，第二次读取换新引用就会触发
   * forceStoreRerender，叠加成 #185（Maximum update depth）。
   *
   * 只有 lastActivity 兜不住跨 scope 的交替读取——主会话 header 与辅助会话
   * （嵌套 runtime）的两个 getSnapshot 共用一个 store 时，A 读、B 读、A 再读
   * 会依次覆盖 lastMessages/lastActivity，A 每次都被迫重算并拿到新对象。按
   * messages 数组身份钉住派生结果后，无论谁插进来读，同一快照都返回同一引用。
   */
  let activityByMessages = new WeakMap<
    readonly ThreadMessage[],
    { running?: PanelActivity; idle?: PanelActivity }
  >();

  function rememberActivity(
    messages: readonly ThreadMessage[],
    isRunning: boolean,
    activity: PanelActivity,
  ): void {
    let entry = activityByMessages.get(messages);
    if (!entry) {
      entry = {};
      activityByMessages.set(messages, entry);
    }
    if (isRunning) entry.running = activity;
    else entry.idle = activity;
  }

  /** 指纹四槽 = (旧文/命令, 新文, result, 在途分类)；字符串 === 为值比较 */
  function cachedTerminal(
    toolCallId: string,
    command: string,
    result: string | null,
    err: boolean | undefined,
    interrupted: boolean,
  ): TerminalEntry {
    const hit = byToolCall.get(toolCallId);
    if (
      hit &&
      hit.a === command &&
      hit.c === result &&
      hit.err === err &&
      hit.itp === interrupted
    ) {
      return hit.entry as TerminalEntry;
    }
    const entry: TerminalEntry = {
      toolCallId,
      command,
      output: result,
      running: !interrupted && result === null,
      failed: toolFailed(err, result, interrupted),
    };
    if (hit) {
      hit.a = command;
      hit.c = result;
      hit.err = err;
      hit.itp = interrupted;
      hit.entry = entry;
    } else {
      byToolCall.set(toolCallId, {
        a: command,
        b: null,
        c: result,
        err,
        itp: interrupted,
        entry,
      });
    }
    return entry;
  }

  function cachedFile(
    toolCallId: string,
    op: "edit" | "write",
    change: ReturnType<typeof fileChangeHunks> & {},
    result: string | null,
    err: boolean | undefined,
    interrupted: boolean,
  ): { entry: FileChangeEntry } {
    // 预览对：单块即块本身；多块拼接仅供行内 diff 展示（统计按块求和）
    const oldText =
      change.hunks.length === 1
        ? change.hunks[0]!.oldText
        : change.hunks.map((hunk) => hunk.oldText ?? "").join("\n");
    const newText =
      change.hunks.length === 1
        ? change.hunks[0]!.newText
        : change.hunks.map((hunk) => hunk.newText).join("\n");
    const hit = byToolCall.get(toolCallId);
    if (
      hit &&
      hit.a === oldText &&
      hit.b === newText &&
      hit.c === result &&
      hit.err === err &&
      hit.itp === interrupted
    ) {
      return { entry: hit.entry as FileChangeEntry };
    }
    const { added, removed } = fileChangeStatsFor(change.hunks);
    const entry: FileChangeEntry = {
      toolCallId,
      op,
      oldText,
      newText,
      running: !interrupted && result === null,
      failed: toolFailed(err, result, interrupted),
      output: result,
      added,
      removed,
    };
    if (hit) {
      hit.a = oldText;
      hit.b = newText;
      hit.c = result;
      hit.err = err;
      hit.itp = interrupted;
      hit.entry = entry;
    } else {
      byToolCall.set(toolCallId, {
        a: oldText,
        b: newText,
        c: result,
        err,
        itp: interrupted,
        entry,
      });
    }
    return { entry };
  }

  /**
   * WebSearch result → 引用条目数组（文本格式解析只在指纹变化时重跑；
   * 解析不出条目（API 错误兜底/纯文本）⇒ 空数组，行渲染仍走原始输出）。
   */
  function cachedCitations(
    toolCallId: string,
    query: string,
    result: string,
  ): CitationEntry[] {
    const hit = citeByToolCall.get(toolCallId);
    if (hit && hit.q === query && hit.c === result) return hit.entries;
    const items = parseWebSearchResults(result);
    const entries: CitationEntry[] = (items ?? []).map((it) => ({
      toolCallId,
      query,
      title: it.title,
      url: it.url ?? null,
      snippet: it.snippet ?? null,
    }));
    if (hit) {
      hit.q = query;
      hit.c = result;
      hit.entries = entries;
    } else {
      citeByToolCall.set(toolCallId, { q: query, c: result, entries });
    }
    return entries;
  }

  /**
   * WebFetch result → 单条引用（每次抓取一页一条；标题提取只在
   * url+result 指纹变化时重跑，整页正文只在缓存未命中时扫一遍）。
   */
  function cachedWebFetchCitation(
    toolCallId: string,
    url: string,
    result: string,
  ): CitationEntry {
    const hit = citeByToolCall.get(toolCallId);
    if (hit && hit.q === url && hit.c === result) return hit.entries[0]!;
    const entry: CitationEntry = {
      toolCallId,
      query: url,
      title: webFetchTitle(result, url),
      url,
      snippet: null,
    };
    if (hit) {
      hit.q = url;
      hit.c = result;
      hit.entries = [entry];
    } else {
      citeByToolCall.set(toolCallId, { q: url, c: result, entries: [entry] });
    }
    return entry;
  }

  /**
   * live = 末条消息且线程运行中：只有这种消息里的无结果工具调用才是在途
   * （转圈）。历史重建的中止残留、以及任何非末条消息里的无结果调用，
   * 结果永远不会再到达 ⇒ 一律按「已中断」展示（红点、不计在途角标）。
   */
  function computeMessage(message: ThreadMessage, live: boolean): MessageContribution {
    const terminal: TerminalEntry[] = [];
    const files: { path: string; entry: FileChangeEntry }[] = [];
    const citations: CitationEntry[] = [];
    const toolCallIds: string[] = [];
    let running = 0;
    if (message.role !== "assistant") {
      return { ref: message, live, terminal, files, citations, running, toolCallIds };
    }
    for (const part of message.content) {
      if (part.type !== "tool-call") continue;
      const args = (part.args ?? {}) as Record<string, unknown>;
      const result = resultText(part.result);
      const done = result !== null;
      const interrupted = !done && !live;
      // 三态直接传到判定处：false（明确成功）不再扫文本，见 toolFailed
      const err = part.isError;
      const id = part.toolCallId;

      if (part.toolName === "bash") {
        // 流式参数未成形前（args.command 还没解析出来）不展示，避免半截命令闪烁
        const command = asString(args.command);
        if (!command) continue;
        const entry = cachedTerminal(id, command, result, err, interrupted);
        terminal.push(entry);
        toolCallIds.push(id);
        if (done || !live) continue;
        running += 1;
        continue;
      }

      if (part.toolName === "edit" || part.toolName === "write") {
        const change = fileChangeHunks(part.toolName, args);
        if (!change) continue;
        const { entry } = cachedFile(id, part.toolName, change, result, err, interrupted);
        files.push({ path: change.path, entry });
        toolCallIds.push(id);
        if (done || !live) continue;
        running += 1;
        continue;
      }

      if (part.toolName === "WebSearch") {
        // 只收成功且能解析出条目的搜索；在途不产引用（结果一次性回填），
        // 不计入 runningCount（查询类不进在途角标，维持原语义）。
        if (!done || err) continue;
        const query = asString(args.query) ?? "";
        for (const c of cachedCitations(id, query, result!))
          citations.push(c);
        toolCallIds.push(id);
      }

      if (part.toolName === "WebFetch") {
        // 同 WebSearch 口径：成功完成的抓取每页一条引用（标题从结果正文提取）；
        // 无 url（args 未成形）不收录
        if (!done || err) continue;
        const url = asString(args.url);
        if (!url) continue;
        citations.push(cachedWebFetchCitation(id, url, result!));
        toolCallIds.push(id);
      }
    }
    return { ref: message, live, terminal, files, citations, running, toolCallIds };
  }

  function groupsEqual(a: FileChangeGroup[], b: FileChangeGroup[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      const y = b[i];
      if (
        x.path !== y.path ||
        x.added !== y.added ||
        x.removed !== y.removed ||
        x.running !== y.running ||
        x.failed !== y.failed ||
        x.entries.length !== y.entries.length
      )
        return false;
      for (let k = 0; k < x.entries.length; k++)
        if (x.entries[k] !== y.entries[k]) return false;
    }
    return true;
  }

  function derive(messages: readonly ThreadMessage[], isRunning = true): PanelActivity {
    // 同一快照 + 同一运行态已算过：无论中间被别的 scope 插进来读过什么，
    // 都原样返回（运行态翻转会改变在途分类，两种结果各存一份）
    const memoized = activityByMessages.get(messages);
    const memo = isRunning ? memoized?.running : memoized?.idle;
    if (memo) {
      lastMessages = messages;
      lastIsRunning = isRunning;
      lastActivity = memo;
      return memo;
    }
    // 引用与在途态均未变（含非消息类 store 更新触发的 getSnapshot）⇒ 零工作直返
    if (messages === lastMessages && isRunning === lastIsRunning) return lastActivity;
    lastMessages = messages;
    lastIsRunning = isRunning;
    /** 末条消息引用：无结果工具调用只有挂在它上面才可能是在途（见 computeMessage） */
    const lastRef = messages.length ? messages[messages.length - 1] : null;

    const terminal: TerminalEntry[] = [];
    const groupOrder: string[] = [];
    const groupEntries = new Map<string, FileChangeEntry[]>();
    const citations: CitationEntry[] = [];
    /** 来源条用：去重前的全量序列（见 PanelActivity.citationsAll 注释） */
    const citationsAll: CitationEntry[] = [];
    /** 同一链接常被多次搜索命中：全线程按 url 去重，保留首次出现的条目 */
    const seenCitation = new Set<string>();
    let runningCount = 0;

    for (const message of messages) {
      const live = isRunning && message === lastRef;
      let c = byMessage.get(message.id);
      if (!c || c.ref !== message || c.live !== live) {
        c = computeMessage(message, live);
        byMessage.set(message.id, c);
      }
      for (const t of c.terminal) terminal.push(t);
      runningCount += c.running;
      for (const ci of c.citations) {
        citationsAll.push(ci);
        const key = ci.url
          ? `u:${ci.url}`
          : `n:${ci.query}\u0000${ci.title}`;
        if (seenCitation.has(key)) continue;
        seenCitation.add(key);
        citations.push(ci);
      }
      for (const f of c.files) {
        let list = groupEntries.get(f.path);
        if (!list) {
          list = [];
          groupOrder.push(f.path);
          groupEntries.set(f.path, list);
        }
        list.push(f.entry);
      }
    }

    const files: FileChangeGroup[] = groupOrder.map((path) => {
      const entries = groupEntries.get(path)!;
      let added = 0;
      let removed = 0;
      let running = false;
      let failed = false;
      for (const e of entries) {
        added += e.added;
        removed += e.removed;
        if (e.running) running = true;
        if (e.failed) failed = true;
      }
      return { path, entries, added, removed, running, failed };
    });

    // 线程切换/历史替换：被移除的消息与工具调用缓存即刻驱逐，不跨线程累积
    const activeMsg = new Set(messages.map((m) => m.id));
    for (const id of [...byMessage.keys()])
      if (!activeMsg.has(id)) byMessage.delete(id);
    const activeTools = new Set<string>();
    for (const id of activeMsg) {
      const c = byMessage.get(id);
      for (const t of c?.toolCallIds ?? []) activeTools.add(t);
    }
    for (const id of [...byToolCall.keys()])
      if (!activeTools.has(id)) byToolCall.delete(id);
    for (const id of [...citeByToolCall.keys()])
      if (!activeTools.has(id)) citeByToolCall.delete(id);

    // 内容未变（纯文本流式）⇒ 保持引用，消费方不重渲染
    const same =
      lastActivity.runningCount === runningCount &&
      groupsEqual(lastActivity.files, files) &&
      lastActivity.terminal.length === terminal.length &&
      lastActivity.terminal.every((e, i) => e === terminal[i]) &&
      lastActivity.citations.length === citations.length &&
      lastActivity.citations.every((e, i) => e === citations[i]) &&
      lastActivity.citationsAll.length === citationsAll.length &&
      lastActivity.citationsAll.every((e, i) => e === citationsAll[i]);
    if (same) {
      rememberActivity(messages, isRunning, lastActivity);
      return lastActivity;
    }

    lastActivity = { terminal, files, citations, citationsAll, runningCount };
    rememberActivity(messages, isRunning, lastActivity);
    return lastActivity;
  }

  return {
    derive,
    stats: () => ({
      messages: byMessage.size,
      parts: byToolCall.size + citeByToolCall.size,
    }),
    reset: () => {
      byMessage.clear();
      byToolCall.clear();
      citeByToolCall.clear();
      activityByMessages = new WeakMap();
      lastMessages = null;
      lastIsRunning = undefined;
      lastActivity = EMPTY_ACTIVITY;
    },
  };
}

/* ------------------------------ React 绑定 ------------------------------ */

/**
 * 每个 runtime 客户端一份派生 store。主会话与辅助会话是两棵独立的
 * AssistantRuntimeProvider（辅助会话是嵌套的 pinned runtime），消息集合
 * 互不相干；共用一份 store 会让两边的 getSnapshot 交替改写 lastActivity，
 * 快照引用每次都变 → useSyncExternalStore 自环（#185，Header 角标与
 * 消息来源条同时崩）。按 aui 隔离后，同一 scope 内的多个消费方仍共用
 * 一份增量缓存（派生只算一次），跨 scope 互不干扰。
 */
const storesByClient = new WeakMap<object, PanelActivityStore>();

function storeFor(client: object): PanelActivityStore {
  let store = storesByClient.get(client);
  if (!store) {
    store = createPanelActivityStore();
    storesByClient.set(client, store);
  }
  return store;
}

/**
 * 订阅当前线程的工具活动（terminal + files + citations）。同一 runtime 内
 * 的消费方共享增量 store：派生只算一次（谁先被 store 事件驱动谁摊到计算）；
 * 派生结果引用稳定时 useSyncExternalStore 按 Object.is 短路，
 * 纯文本流式期间消费方零重渲染。
 */
export function usePanelActivity(): PanelActivity {
  const aui = useAui();
  const store = useMemo(() => storeFor(aui), [aui]);
  const getSnapshot = useCallback(() => {
    const state = aui.thread.getState();
    return store.derive(state.messages, state.isRunning === true);
  }, [aui, store]);
  return useSyncExternalStore(
    aui.subscribe,
    getSnapshot,
    () => EMPTY_ACTIVITY,
  );
}
