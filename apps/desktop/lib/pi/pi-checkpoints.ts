"use client";

import { useSyncExternalStore } from "react";

/**
 * 运行检查点 store（git 集成 M2）：每次 agent 运行前在影子仓库打快照
 * （见 原 Rust 宿主的 git.rs），运行结束 diff 出"本次改动"后写入这里，
 * 供消息尾部的检查点卡（components/agent-thread/checkpoint-card.tsx）消费。
 *
 * 每轮一条、互不覆盖：条目锚定"触发该轮的 user 消息下标"（anchorIndex），
 * 卡片渲染在该 user 消息之后第一条 assistant 消息的尾部——和产物卡一样
 * 各归各轮。锚点未知的条目（如刷新重挂后补结算）anchorIndex 为 null，
 * 兜底渲染在消息列表末尾。
 * 用位置而非消息 id：消息 id 在"live（ai-sdk 现造）"与"刷新后（侧车按
 * msg-N 重编）"两套命名下不一致，只有下标跨刷新稳定（手动压缩分隔线同理）。
 *
 * 列表持久化 localStorage（每会话一条 JSON 数组，键 = pi sessionId）：
 * 检查点卡属于会话历史，与转录同寿命——转录还在，卡片就必须还在。早先落
 * sessionStorage 是个 bug：它的命名空间每次应用启动都换新 GUID（见 Chromium
 * Session Storage 的 namespace-<uuid> 键），重启后新实例读不到旧数据，卡片
 * 整批消失（现场：重启后检查点卡不见）。localStorage 按 origin 存续，刷新与
 * 重启都能读回；上限 20 条，与影子仓库快照 LRU 对齐。
 * 读取侧一律经 useMainSessionId / sessionId 键（新建会话的 mainThreadId 是
 * __LOCALID_ 草稿 id，直接拿它读会 miss）。
 */
export type RunCheckpoint = {
  /** 快照所属工作目录 */
  cwd: string;
  /** 影子仓库 baseline commit hash。空串 = 没有快照（工作目录非 git）：这种卡
   *  只为附加根的逐文件回滚而落，没有审查与整轮撤销（见 turn-checkpoints） */
  hash: string;
  files: number;
  added: number;
  removed: number;
  /** 触发本轮的 prompt requestId（条目所有权层按它查逐文件回滚资格，
   *  见 lib/pi/pi-edits.ts）；老条目/桥缺失为 undefined——卡片退化为仅整轮撤销 */
  turnId?: string | null;
  /** 同一渲染轮多段续跑（goal 续跑等）的全部 prompt requestId（含 turnId 本身）。
   *  卡片查所有权/逐文件回滚时聚合这些段，避免后段覆盖掉前段编辑记录。 */
  turnIds?: string[];
  /**
   * v2：结算刻的 after 快照 commit hash。读取一律 `hash → afterHash`，
   * 不再对比当前工作区——旧卡不会随后来别的会话改动而变化。
   * undefined = v1 旧条目（只能 legacy 降级）或 after 快照创建失败。
   */
  afterHash?: string;
  /**
   * v2：本会话主根归属路径清单（write/edit 等结构化编辑证据，结算时定格）。
   * 卡片展开、审查、整轮撤销一律只认这份清单——共享工作区里别的会话、外部
   * 编辑器或 bash 脚本改的其它文件不进入本卡。空数组 = 主根无归属改动。
   * v1：整仓 diff 清单（legacy，不可归因）；undefined = 老条目。
   */
  paths?: string[];
  /**
   * v2 历史字段：base→after 过滤后的 diff 清单（含改名旧路径）。
   * 新版读侧不再用它扩大卡片作用域（统一看 paths）；仅作持久化兼容保留。
   */
  diffPaths?: string[];
  /**
   * v2 历史字段：旧版非 shared 全仓口径下不属于 write/edit 证据的路径。
   * 新版结算不再写入（非归属文件本就不进卡），读侧仅兼容老条目。
   */
  unattributedPaths?: string[];
  /**
   * v2：after 快照创建失败，只能回退现算 diff。读侧隐藏逐文件明细，
   * 避免把活工作区当成结算刻。
   */
  degraded?: boolean;
  /**
   * 本轮快照与同工作区其它会话并发过（shared）：整仓 diff 不可归因。
   * 卡片只展示本会话 write/edit 上报的文件，且不提供整轮撤销。
   */
  shared?: boolean;
  /** 本轮改动已整轮撤销：卡片保留在消息里显示「已撤销」徽标，撤销按钮禁用。
   *  只改标记不改统计——files/added/removed 仍是撤销前本轮改动的总量。 */
  rewound?: boolean;
  /** 数据版本；缺省 = v1 legacy 条目。 */
  version?: 2;
};

export type CheckpointEntry = RunCheckpoint & {
  /** 触发该轮的 user 消息在列表中的下标；null = 锚点未知（列表末尾兜底） */
  anchorIndex: number | null;
  /**
   * 触发 user 行的稳定投影 id（pi-msg:<seq>）。渲染端优先按它匹配：下标会随
   * compaction/model-change 分隔线插入、截断漂移，id 跨列表结构变化稳定。
   * 老条目/老调用方没有它，回落 anchorIndex。
   */
  anchorMessageId?: string;
};

/** 本卡在 base→after 快照上可见的文件作用域：一律收敛到本会话归属证据
 *  `paths`（write/edit 等结构化记录），不用 diffPaths 回退全仓改动——共享工作区
 *  里别人的文件、bash 脚本写的非证据文件绝不混进当前会话卡。同时剔除 .kova
 *  运行期内部状态文件（存量旧条目自愈）。 */
export function checkpointScopePaths(
  cp: Pick<CheckpointEntry, "paths" | "unattributedPaths">,
): string[] {
  // 存量兼容：旧版非 shared 条目把全仓快照 diff 写进了 paths，并用
  // unattributedPaths 标出其中的 bash/外部文件——读侧减掉这部分，同样只留证据文件。
  const unattributed = new Set(cp.unattributedPaths ?? []);
  return (cp.paths ?? []).filter(
    (p) =>
      p.length > 0 &&
      !unattributed.has(p) &&
      !p.replace(/\\/g, "/").split("/").includes(".kova"),
  );
}

/**
 * 条目是否值得出卡：只出「有本会话可归属改动」的卡。
 * - 主根归属路径 `paths`（剔除 .kova）非空 → 出卡；
 * - 附加根专属卡 / 降级 / 并发卡仅承载 ownership 逐文件回滚（paths 为空但
 *   ownership 聚合 files>0）→ 出卡（展示 ownership 记录，不碰全仓 diff）。
 * 其它一律不出卡（含存量旧条目：files=0 但 diffPaths 非空的外部/bash 改动、
 * 无 paths 的普通轮次）——没有可归属改动就不显示检查点卡。
 */
export function checkpointHasSessionEdits(cp: CheckpointEntry): boolean {
  if (checkpointScopePaths(cp).length > 0) return true;
  if ((cp.files ?? 0) <= 0) return false;
  if (cp.degraded === true || cp.shared === true) return true;
  return cp.hash === "";
}

/** 真正「锚点未知」的条目：anchorIndex 为 null 且没有稳定消息 id。
 *  v2 起 settle 走轻量 meta 路径时 anchorIndex 恒为 null、身份全靠
 *  anchorMessageId（pi-msg:<seq>）——这种条目由 MessageCheckpoint 按 id
 *  挂到对应轮，不能被 CheckpointTail 当成孤儿再渲染一遍（否则当前卡重复、
 *  旧轮卡全堆到列表末尾）。 */
export function isAnchorlessCheckpointEntry(
  cp: Pick<CheckpointEntry, "anchorIndex" | "anchorMessageId">,
): boolean {
  return cp.anchorIndex === null && !cp.anchorMessageId;
}

/** 条目渲染/清理用的稳定键：同一个 base hash 可能被多轮复用
 *  （工作区净零改动时 after 快照复用父 commit），不能再拿 hash 当身份。 */
export function checkpointEntryKey(entry: CheckpointEntry): string {
  return [
    entry.hash,
    entry.afterHash ?? "",
    entry.anchorMessageId ?? (entry.anchorIndex ?? "null"),
  ].join("|");
}

const MAX_ENTRIES = 20;
/** 内存缓存上限（LRU）：应用运行期看过的会话数不该无限累积。被淘汰的键
 *  只是回落到持久层，下次读取重新回灌、内容不变。 */
const SLOT_CACHE_LIMIT = 64;
/** 归档会话多久无活动后清掉其检查点卡（localStorage 不会随标签页销毁）。 */
const ARCHIVED_KEEP_DAYS = 30;

const slots = new Map<string, CheckpointEntry[]>();
const listeners = new Set<() => void>();

/** 写入并刷新 LRU 位置；超出上限时淘汰最久未访问的键（不淘汰刚写入的）。 */
function rememberSlot(threadId: string, list: CheckpointEntry[]): void {
  slots.delete(threadId);
  slots.set(threadId, list);
  while (slots.size > SLOT_CACHE_LIMIT) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined || oldest === threadId) break;
    slots.delete(oldest);
  }
}

/** 命中缓存也刷新 LRU 位置（只改插入序，不换数组引用） */
function touchSlot(threadId: string): void {
  const list = slots.get(threadId);
  if (!list) return;
  slots.delete(threadId);
  slots.set(threadId, list);
}

function notify() {
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** 结算结果落 localStorage：刷新/重启后卡片仍在；v2 展开列表凭
 *  base→afterHash 读不可变快照，撤销回放同键 patch（快照被 LRU 清掉时卡片
 *  降级为「读取不到逐文件变更」，头部统计不受影响）。 */
const RUN_CP_PREFIX = "pi-run-cp:";

function storageGet(scope: "localStorage" | "sessionStorage", key: string): string | null {
  try {
    return window[scope].getItem(key);
  } catch {
    /* 无 window（SSR）/存储被禁用 */
    return null;
  }
}

function writeStored(threadId: string, list: CheckpointEntry[]): void {
  try {
    window.localStorage.setItem(RUN_CP_PREFIX + threadId, JSON.stringify(list));
  } catch {
    /* 存储被禁用：静默降级为仅内存态 */
  }
}

function removeStored(threadId: string): void {
  try {
    window.localStorage.removeItem(RUN_CP_PREFIX + threadId);
  } catch {
    /* 同上 */
  }
  // 老版本落过 sessionStorage：一并清，避免下次读取把已撤销的条目迁回来
  try {
    window.sessionStorage.removeItem(RUN_CP_PREFIX + threadId);
  } catch {
    /* 同上 */
  }
}

/** 解析+校验持久层原文；空/脏数据一律 null（调用方按「无记录」处理） */
function parseStored(raw: string | null): CheckpointEntry[] | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return null;
    const list = v
      .filter(
        (e): e is CheckpointEntry =>
          !!e &&
          typeof (e as CheckpointEntry).cwd === "string" &&
          typeof (e as CheckpointEntry).hash === "string" &&
          Number.isFinite((e as CheckpointEntry).files) &&
          Number.isFinite((e as CheckpointEntry).added) &&
          Number.isFinite((e as CheckpointEntry).removed),
      )
      .map((e) => {
        // paths/diffPaths/unattributedPaths 都是结算时定格的清单：脏数据按
        // "无清单"降级，不因为一条坏路径把整张卡丢掉。空数组是合法语义
        // （shared 轮次无主根归属文件），必须原样保留——丢掉它会让刷新后的
        // 卡片退回全仓 diff。
        const next: CheckpointEntry = { ...e };
        const cleanPaths = (value: unknown): string[] | null =>
          Array.isArray(value)
            ? value.filter(
                (p): p is string => typeof p === "string" && p.length > 0,
              )
            : null;
        const paths = cleanPaths(e.paths);
        if (paths) next.paths = paths;
        else delete next.paths;
        const diffPaths = cleanPaths(e.diffPaths);
        if (diffPaths) next.diffPaths = diffPaths;
        else delete next.diffPaths;
        const unattributedPaths = cleanPaths(e.unattributedPaths);
        if (unattributedPaths) next.unattributedPaths = unattributedPaths;
        else delete next.unattributedPaths;
        if (typeof e.afterHash === "string" && e.afterHash) {
          next.afterHash = e.afterHash;
        } else {
          delete next.afterHash;
        }
        if (e.version === 2) next.version = 2;
        else delete next.version;
        if (e.degraded === true) next.degraded = true;
        else delete next.degraded;
        if (e.shared === true) next.shared = true;
        else delete next.shared;
        if (e.rewound === true) next.rewound = true;
        else delete next.rewound;
        return next;
      })
      .filter((entry, index, all) => {
        // 一个 turnId（prompt requestId）只属于一个渲染轮；同轮续段共享同一
        // anchorMessageId，push 时已按锚去重。同一 turnId 出现在多个不同锚点
        // = 旧版残留实例把旧轮 turnId 记到了后续轮（旧轮文件挂到没写文件的
        // 新轮卡上）。保留最早一条，自愈已污染的持久层。
        if (!entry.turnId) return true;
        for (let prev = 0; prev < index; prev += 1) {
          if (all[prev]?.turnId === entry.turnId) return false;
        }
        return true;
      });
    return list.length ? list : null;
  } catch {
    /* 脏数据按无处理，下次结算覆盖 */
  }
  return null;
}

/**
 * 读持久层。老版本把列表存在 sessionStorage（应用重启即失效），首次读取时
 * 迁到 localStorage：先读新键；新键缺失或脏数据时再看老键，且**只在解析出
 * 合法条目后才迁移**——先搬后校验会把损坏数据搬进新键、老键又已删除，等于
 * 把唯一的备份也毁了。迁移幂等：搬完删老键，之后都走新键。
 */
function readStored(threadId: string): CheckpointEntry[] | null {
  const key = RUN_CP_PREFIX + threadId;
  const stored = parseStored(storageGet("localStorage", key));
  if (stored) return stored;
  const legacyRaw = storageGet("sessionStorage", key);
  const legacy = parseStored(legacyRaw);
  if (!legacy) return null;
  try {
    window.localStorage.setItem(key, legacyRaw!);
    window.sessionStorage.removeItem(key);
  } catch {
    /* 迁移失败：本次仍按老数据渲染，下次再试 */
  }
  return legacy;
}

/** 内存 miss 时从持久层（localStorage）回灌并缓存；后续增删一律走本模块双写 */
function getList(threadId: string): CheckpointEntry[] {
  const hit = slots.get(threadId);
  if (hit) {
    touchSlot(threadId);
    return hit;
  }
  const stored = readStored(threadId);
  if (stored) {
    rememberSlot(threadId, stored);
    return stored;
  }
  return EMPTY;
}

const EMPTY: CheckpointEntry[] = [];

/** 结算锚点：下标 + 稳定消息 id（可选）。id 优先去重/匹配，见 CheckpointEntry。 */
export type CheckpointAnchor = {
  anchorIndex: number | null;
  anchorMessageId?: string | null;
};

/**
 * 结算一条检查点：同锚点（重跑/重试同一轮）替换旧条目；
 * 新条目锚点未知时清掉旧的未知锚点条目，避免末尾兜底堆叠。
 */
export function pushRunCheckpoint(
  threadId: string,
  anchor: CheckpointAnchor,
  cp: RunCheckpoint,
): void {
  const anchorMessageId =
    typeof anchor.anchorMessageId === "string" && anchor.anchorMessageId
      ? anchor.anchorMessageId
      : null;
  const kept = getList(threadId).filter((e) => {
    if (anchorMessageId) {
      // 同一轮重结算（同轮多段 run）替换旧条目；老条目没有 id，按旧规则
      // index 去重，防同轮新老并存出两张卡
      if (e.anchorMessageId) return e.anchorMessageId !== anchorMessageId;
      return e.anchorIndex !== anchor.anchorIndex;
    }
    return anchor.anchorIndex === null
      ? e.anchorIndex !== null
      : e.anchorIndex !== anchor.anchorIndex;
  });
  const next = [
    ...kept,
    {
      ...cp,
      anchorIndex: anchor.anchorIndex,
      ...(anchorMessageId ? { anchorMessageId } : {}),
    },
  ].slice(-MAX_ENTRIES);
  rememberSlot(threadId, next);
  writeStored(threadId, next);
  // 排查卡不出现时的对账线：结算是否发生、锚在第几条消息（console 可搜 "[checkpoint]"）
  console.debug(
    "[checkpoint] settle",
    threadId,
    "anchor:",
    anchorMessageId ?? anchor.anchorIndex,
    cp.files,
    "files",
  );
  notify();
}

/**
 * 往上翻历史（prepend）后整体平移锚点：下标锚定的代价是"前面插入旧消息"会让
 * 已有下标全部失效，装载方按「新并入的消息条数」调一次本函数即可。只动本线程、
 * 只动非空锚点。
 */
export function shiftRunCheckpointAnchors(threadId: string, delta: number): void {
  if (delta === 0) return;
  const list = getList(threadId);
  if (list.length === 0) return;
  const next = list.map((e) =>
    e.anchorIndex === null ? e : { ...e, anchorIndex: e.anchorIndex + delta },
  );
  rememberSlot(threadId, next);
  writeStored(threadId, next);
  notify();
}

/** 同一锚点重跑/重试后本轮确认无会话改动：清掉旧卡（否则旧轮改动清单仍挂在原锚点上）。
 *  匹配规则与 pushRunCheckpoint 的去重规则保持一致：有 anchorMessageId 时清掉同 id 条目
 *  以及同 anchorIndex 但无 id 的老条目；无 id 时仅按 anchorIndex 精确匹配（不碰 null 锚点）。 */
export function clearRunCheckpointAtAnchor(
  threadId: string,
  anchor: CheckpointAnchor,
): void {
  const anchorMessageId =
    typeof anchor.anchorMessageId === "string" && anchor.anchorMessageId
      ? anchor.anchorMessageId
      : null;
  const list = getList(threadId);
  const next = list.filter((e) => {
    if (anchorMessageId) {
      if (e.anchorMessageId) return e.anchorMessageId !== anchorMessageId;
      return e.anchorIndex !== anchor.anchorIndex;
    }
    return anchor.anchorIndex === null
      ? true
      : e.anchorIndex !== anchor.anchorIndex;
  });
  if (next.length === list.length) return;
  if (next.length === 0) {
    slots.delete(threadId);
    removeStored(threadId);
  } else {
    rememberSlot(threadId, next);
    writeStored(threadId, next);
  }
  notify();
}

/** 整轮撤销成功：给对应条目打 `rewound` 标记（卡片保留并显示「已撤销」），
 *  不再删除条目——撤销是不可逆操作的结果状态，历史轮次的卡不能凭空消失。
 *  按 (base hash, afterHash) 定位；空快照卡（hash 为空）按锚点定位。 */
export function markRunCheckpointRewound(
  threadId: string,
  match: {
    hash: string;
    afterHash?: string;
    anchorMessageId?: string | null;
    anchorIndex?: number | null;
  },
): void {
  const list = getList(threadId);
  const anchorMessageId =
    typeof match.anchorMessageId === "string" && match.anchorMessageId
      ? match.anchorMessageId
      : null;
  let changed = false;
  const next = list.map((e) => {
    if (e.rewound === true) return e;
    const sameHash = e.hash === match.hash && (e.afterHash ?? "") === (match.afterHash ?? "");
    const sameAnchor = anchorMessageId
      ? e.anchorMessageId === anchorMessageId
      : match.anchorIndex != null
        ? e.anchorIndex === match.anchorIndex
        : // 锚点未知的兜底卡（刷新重挂补结算）：两边都没有锚点才算同一条
          e.anchorIndex === null && !e.anchorMessageId;
    // 有锚点时哈希与锚点都要对上：同一个 base→after 可能被两轮复用（工作区净零
    // 改动时 after 复用了父 commit），只按哈希会把别的轮的卡一起标成已撤销。
    // 空 hash 卡（非 git 目录）没有快照身份，只能按锚点认定。
    const matched = match.hash === "" ? sameAnchor : sameHash && sameAnchor;
    if (!matched) return e;
    changed = true;
    return { ...e, rewound: true };
  });
  if (!changed) return;
  rememberSlot(threadId, next);
  writeStored(threadId, next);
  notify();
}

/** 撤销成功/放弃某一条：按 (base hash, afterHash) 精确移除，不动同线程其他轮次。
 *  同一个 base hash 可能被多轮复用（工作区净零改动时 after 快照复用父 commit），
 *  只按 base hash 删会把整批轮次一起误删；afterHash 缺省才回落旧行为。 */
export function clearRunCheckpoint(
  threadId: string,
  hash: string,
  afterHash?: string,
): void {
  const list = getList(threadId);
  const next = list.filter((e) => {
    if (e.hash !== hash) return true;
    if (!afterHash) return false;
    return e.afterHash !== afterHash;
  });
  if (next.length === list.length) return;
  if (next.length === 0) {
    slots.delete(threadId);
    removeStored(threadId);
  } else {
    rememberSlot(threadId, next);
    writeStored(threadId, next);
  }
  notify();
}

/** 订阅某线程的检查点条目列表（引用稳定：同一列表未变更时返回同一数组） */
export function useRunCheckpoints(
  threadId: string | undefined,
): CheckpointEntry[] {
  return useSyncExternalStore(
    subscribe,
    () => (threadId ? getList(threadId) : EMPTY),
    () => EMPTY,
  );
}

/** 测试钩子：直读某线程当前条目（与 useRunCheckpoints 同源数据，绕开 React） */
export const runCheckpointsForTest = (threadId: string): CheckpointEntry[] =>
  getList(threadId);

/** 测试钩子：清内存缓存（模拟应用重启后的冷读——数据只剩持久层） */
export function resetRunCheckpointsForTest(): void {
  slots.clear();
}

/**
 * 会话删除：整条清掉（内存 + 持久层双键）。检查点属于会话历史，会话行都删了
 * 不能把卡片留在持久层——localStorage 不随标签页销毁，不主动清就会永久残留
 * （旧实现落 sessionStorage，靠"关标签页即失效"兜底；改 localStorage 后必须
 * 显式清）。
 */
export function clearRunCheckpointsForSession(threadId: string): void {
  const had = slots.delete(threadId);
  removeStored(threadId);
  if (had) notify();
}

/**
 * 持久层垃圾回收（会话列表快照后调用）：
 * 只清「已归档且 ARCHIVED_KEEP_DAYS 天无活动」的会话卡片——归档可逆，但
 * transcript 还在，删卡片不影响消息历史。
 * 判据优先用 archivedAt（归档时刻，host 的 sessions.archived_at）；旧数据没有
 * 该列时回退 modified（最后活动）——否则「昨天刚归档、上次使用是一年前」会被
 * 误清。时间未知或存储不可用时保守保留。
 *
 * **不按「快照里不存在」清**：主列表 `list_sessions` 不含 side_chat 子会话，
 * 而副屏会话也走同一条检查点链路（side-chat-tab 渲染同一棵 Thread 树），按
 * 「缺失」清会把正在看的副屏卡片误删。已删会话由 deleteThread →
 * forgetSession 精确清理，不靠这里兜底。
 * 失败静默——GC 是旁路，绝不能反过来影响列表加载。
 */
export function pruneRunCheckpoints(
  sessions: ReadonlyArray<{
    sessionId: string;
    archived?: boolean;
    modified?: string;
    /** 归档时刻（ISO；旧数据缺省） */
    archivedAt?: string;
  }>,
  opts: { keepArchivedDays?: number; now?: number } = {},
): void {
  if (typeof window === "undefined") return;
  const keepDays = opts.keepArchivedDays ?? ARCHIVED_KEEP_DAYS;
  const cutoff = (opts.now ?? Date.now()) - keepDays * 24 * 60 * 60 * 1000;
  const byId = new Map<string, { archived: boolean; since: number }>();
  for (const s of sessions) {
    const modified = typeof s.modified === "string" ? Date.parse(s.modified) : NaN;
    const archivedAt =
      typeof s.archivedAt === "string" ? Date.parse(s.archivedAt) : NaN;
    byId.set(s.sessionId, {
      archived: s.archived === true,
      // 0 = 时间未知：保守保留
      since: Number.isFinite(archivedAt)
        ? archivedAt
        : Number.isFinite(modified)
          ? modified
          : 0,
    });
  }
  const doomed: string[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key?.startsWith(RUN_CP_PREFIX)) continue;
      const sessionId = key.slice(RUN_CP_PREFIX.length);
      if (!sessionId) continue;
      const info = byId.get(sessionId);
      if (!info) continue; // 不在主列表（副屏/分页外）：保守保留
      if (info.archived && info.since > 0 && info.since < cutoff) {
        doomed.push(sessionId);
      }
    }
  } catch {
    return;
  }
  if (doomed.length === 0) return;
  for (const sessionId of doomed) {
    try {
      window.localStorage.removeItem(RUN_CP_PREFIX + sessionId);
    } catch {
      /* 单条删失败：下次快照再试 */
    }
    slots.delete(sessionId);
  }
  notify();
}

/**
 * 进行中 turn 的检查点 hash 持久化（sessionStorage，**故意不跨重启**）：打快照
 * 与结算分属流的两端，页面刷新会丢掉原页面里的 Promise——把 {cwd, hash, 锚点}
 * 落盘，重挂后的流（reconnectToStream）在 finish 时照样能 diff 出检查点卡，
 * 且锚点随快照一起恢复（卡片仍钉回原轮次而不是掉到列表末尾）。
 * 与已结算列表（localStorage）分家的理由：这是"在飞 run"的桥，应用重启后
 * 那个 run 已经不存在（sidecar 也换代了），残留的 hash 只会在下一次 begin
 * 时被清掉；让它随会话作废比跨重启留下更安全。
 */
const RUN_HASH_PREFIX = "pi-run-hash:";

export type PersistedRunHash = {
  cwd: string;
  hash: string;
  anchorIndex?: number | null;
  /** 触发 user 行的稳定投影 id（pi-msg:<seq>）：渲染端优先按它匹配 */
  anchorMessageId?: string | null;
  turnId?: string | null;
};

export function saveRunHash(threadId: string, value: PersistedRunHash | null): void {
  try {
    const key = RUN_HASH_PREFIX + threadId;
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 无 window（SSR）或存储被禁用：静默降级为仅内存态 */
  }
}

export function loadRunHash(threadId: string): PersistedRunHash | null {
  try {
    const raw = window.sessionStorage.getItem(RUN_HASH_PREFIX + threadId);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<PersistedRunHash> | null;
    if (v && typeof v.cwd === "string" && typeof v.hash === "string") {
      return {
        cwd: v.cwd,
        hash: v.hash,
        anchorIndex: Number.isFinite(v.anchorIndex) ? (v.anchorIndex as number) : null,
        ...(typeof v.anchorMessageId === "string" && v.anchorMessageId
          ? { anchorMessageId: v.anchorMessageId }
          : {}),
        ...(typeof v.turnId === "string" ? { turnId: v.turnId } : {}),
      };
    }
  } catch {
    /* 脏数据按无处理 */
  }
  return null;
}
