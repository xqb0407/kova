"use client";

import { useSyncExternalStore } from "react";
import { getPiChannel } from "@/lib/pi/pi-channel";
import { clearPendingSideChatQuote } from "@/lib/side-chat/pending-quote";
import type { McpAppLaunch } from "@/lib/mcp/mcp";
import {
  createTerminalPane,
  findTerminalPane,
  firstTerminalPane,
  normalizeTerminalPaneNode,
  type TerminalPaneNode,
} from "@/lib/terminal/layout";

/**
 * Agent 面板标签页 store(Codex 侧边面板同款形态),**按会话(线程)分桶**:
 * 每个会话拥有自己独立的一套标签与激活项——切换会话时整组切换,互不可见;
 * 「当前会话」由常驻的 Base 经 setCurrentPanelThread 登记,lib 层的
 * openPanelTab/focusPanelTab 等一律落进当前会话的桶。
 * 全部会话的桶与各自激活项持久化到 localStorage(键 agent-panel-tabs-v2,
 * 按 LRU 限量),重启恢复。浏览器标签的当前 URL/标题也挂在 tab 记录上
 * (updatePanelTab),保证恢复后继续显示。
 * 例外:页面「刷新」(reload)不恢复浏览器标签——刷新应回到干净态,残留的
 * 原生 webview 由 agent-panel 启动兜底销毁;冷启动(重启应用)仍恢复。
 * 迁移:v1(键 agent-panel-tabs,全局一套标签)直接清除不做迁移——
 * 所有会话从空面板开始。
 *
 * 跨会话生命周期口径(shell 桥回收 PTY、浏览器 webview「最后一个标签关闭
 * 才销毁」)以**全部桶的并集**为准:某会话不在前台不代表它的终端/浏览器
 * 可以被回收,只有标签真正关闭/会话被删除(purgeThreadPanelTabs)才算。
 */
export type PanelTabType =
  | "activity"
  | "review"
  /** 真终端：PTY 交互会话（仅 桌面端,见 tab-registry 可见性过滤） */
  | "shell"
  | "browser"
  | "git"
  /** 会话产物汇总：当前线程 write 出的交付文件清单，随时重新打开预览 */
  | "artifacts"
  /** 文件内容预览：消息 read 工具行唤起（快照），文件树标签唤起（tab.path=磁盘
   *  实时），或消息附件芯片/粘贴文本唤起（tab.absPath=附件绝对路径） */
  | "file"
  /** 图片预览：用户消息里的图片点击唤起（不进 + 菜单；data URL 不持久化） */
  | "image"
  /** 工作区文件树浏览（仅 桌面端,见 tab-registry 的可见性过滤） */
  | "explorer"
  /** 子智能体运行过程：消息里 Task 委派行唤起（不进 + 菜单,只能从行进入） */
  | "subagent"
  /** Agent 团队：队长会话的团队盘面（成员/任务/验收合并状态；+ 菜单与 /team 命令） */
  | "team"
  /** Agent 循环视图（trace_query 按迭代切）：header「更多」唤起（不进 + 菜单），sessionId 绑定 sidecar 会话 */
  | "loop"
  /** UI 插件面板：已装启用插件的面板贡献（agent open_plugin_panel 工具 / + 菜单 / 产物卡唤起） */
  | "plugin"
  /** MCP App：工具结果 _meta.ui.resourceUri 对应的交互界面（工具行唤起，不进 + 菜单） */
  | "mcp-app"
  /** 划词辅助会话：右侧并排一个隐藏子会话（区分/沿用父会话标签桶） */
  | "side-chat"
  /** 电脑控制：把本机某个窗口的实时画面投到面板里（默认只读，M1） */
  | "computer";

export type PanelTab = {
  id: string;
  type: PanelTabType;
  /** 覆盖默认标题(浏览器标签用域名) */
  title?: string;
  url?: string;
  /** 视图数据上下文：审查标签可定向到某次运行检查点（本回合改动） */
  cwd?: string;
  checkpoint?: string;
  /** 检查点 v2 的 after 快照：审查视图读取 base → after，而不是当前工作区 */
  checkpointToHash?: string;
  /** 检查点的归属文件清单（结算刻定格）：审查视图只显示本轮自己的改动 */
  checkpointPaths?: string[];
  /** 非 git 工作目录的审查视图：按本轮 turnId 直接读所有权层的 before/after 原文对 */
  turnId?: string;
  /** 同渲染轮多段续跑的全部 turnId（所有权记录按段分桶存储） */
  turnIds?: string[];
  /**
   * 定位上下文（工具行点击唤起时携带）：
   * activity/file = 目标 toolCallId；review = 目标文件路径。
   * 视图侧据此展开对应卡片并滚动到位。
   */
  focus?: string;
  /** file 标签磁盘模式：workspace（tab.cwd）相对路径,实时读盘渲染（文件树点击） */
  path?: string;
  /**
   * file 标签的「附件」模式：绝对路径（数据目录附件区里的粘贴文本、消息里的
   * 文档附件）。这类文件不在 workspace 可信根内，读盘走 attachment_read_base64，
   * 只读展示。与 path/cwd 互斥（唤起方各自清对面残留）。
   */
  absPath?: string;
  /**
   * 预览标签（VS Code 语义）：文件树单击开出的临时标签，下一次单击会原地
   * 替换它的内容；双击/右键「在新标签页中打开」转为常驻（preview 清掉）。
   * 每个会话最多一个；恢复会话时统一按常驻处理（不跨重启保留临时态）。
   */
  preview?: boolean;
  /**
   * shell 标签绑定的终端会话 id（lib/shell.ts）。标签是会话生命周期的
   * 单一事实源：关标签即回收会话，刷新后 id 悬空则视图提示重启。
   */
  sessionId?: string;
  /** shell 标签的窗格树：一个标签内可左右/上下分屏；旧存档只有 sessionId
   *  时由 load 迁移成单 leaf。非 shell 标签不填。 */
  panes?: TerminalPaneNode;
  /** shell 标签当前聚焦窗格 id（分屏/关闭/新建都作用于它） */
  activePaneId?: string;
  /** subagent 标签绑定的委派 id（lib/subagent-runs store 的键） */
  delegationId?: string;
  /** plugin 标签：面板所属插件 id（`<name>@<mktId>`），与 panelId 组成复合定位键 */
  pluginId?: string;
  /** plugin 标签：面板声明 id（panels.json 里的 id）；path = 绑定的 workspace 相对文档 */
  panelId?: string;
  /** side-chat 标签：父会话 id（创建来源） */
  parentSessionId?: string;
  /** side-chat 标签：隐藏子会话 id（运行时/历史都指向它） */
  childSessionId?: string;
  /** side-chat 标签：同一父会话内的编号（标题「辅助会话 N」） */
  ordinal?: number;
  /** file 标签：打开后滚动定位到的行（知识引用「跳到行」用） */
  line?: number;
  /** file 标签：行定位的非ce（同一行重复点击也重新滚动） */
  lineNonce?: number;
  /** mcp-app 标签：工具结果携带的 MCP App 启动参数（server/ui:// resourceUri/
   *  参数/工具结果）。只活在当前进程：工具结果快照不落 localStorage（参数可
   *  能含敏感值，且过期结果不该回放），重启后从工具行重新打开。 */
  mcpApp?: McpAppLaunch;
  /** computer 标签：投屏的目标窗口 id（desktopCapturer 的 `window:<id>:0`）。
   *  只记窗口，不记流——streamId 是进程内资源，重启后由视图重新申请。 */
  rootId?: string;
};

export type PanelTabsState = { tabs: PanelTab[]; activeId: string | null };

/** 跨会话全量视图条目：shell 桥 / 浏览器 webview 生命周期等按全部桶统计 */
export type ThreadTabs = { threadId: string; tabs: PanelTab[] };

/** 持久化形状 v2：会话 id → 各自标签组；order 为 LRU（最近使用在前） */
type PersistedPanels = {
  byThread: Record<string, PanelTabsState>;
  order: string[];
};

const STORAGE_KEY = "agent-panel-tabs-v2";
const LEGACY_STORAGE_KEY = "agent-panel-tabs";
/** 持久化的会话桶上限（LRU，最近使用在前，超出截断）：防 localStorage 无界膨胀 */
const MAX_THREADS = 30;

const VALID_TYPES = new Set<PanelTabType>([
  "activity",
  "review",
  "shell",
  "browser",
  "git",
  "artifacts",
  "file",
  "image",
  "explorer",
  "subagent",
  "team",
  "loop",
  "plugin",
  "side-chat",
  "mcp-app",
  "computer",
]);

function validTab(raw: unknown): raw is PanelTab {
  const t = raw as Partial<PanelTab>;
  return (
    typeof t?.id === "string" &&
    typeof t?.type === "string" &&
    VALID_TYPES.has(t.type as PanelTabType)
  );
}

/** 旧 shell 存档只有 sessionId：水合成单 leaf；坏 panes 静默回退。
 *  迁移只在 load 时做一次，运行时以 panes 为准。 */
function migrateShellTab(tab: PanelTab): PanelTab {
  if (tab.type !== "shell") return tab;
  const panes =
    normalizeTerminalPaneNode(tab.panes) ??
    createTerminalPane(tab.sessionId ?? null);
  const activePane =
    findTerminalPane(panes, tab.activePaneId) ?? firstTerminalPane(panes);
  return {
    ...tab,
    panes,
    activePaneId: activePane.id,
    sessionId: firstTerminalPane(panes).sessionId ?? tab.sessionId,
  };
}

/** 本次页面加载是否为「刷新」(reload)而非冷启动/首次进入。
 *  sessionStorage 哨兵在模块求值时判定：同一 webview 会话内 reload 会保留
 *  sessionStorage，冷启动/重启应用则是全新会话。不用 PerformanceNavigation
 *  Timing——WKWebView 下 自定义协议导航的 timing type 不稳定为 "reload"。
 *  sessionStorage 不可用（隐私模式等）时按非刷新处理（保守回退原设计） */
const RELOAD_FLAG = "agent-panel-reloaded";
const pageReloaded: boolean = (() => {
  try {
    const hit = sessionStorage.getItem(RELOAD_FLAG) === "1";
    sessionStorage.setItem(RELOAD_FLAG, "1");
    return hit;
  } catch {
    return false;
  }
})();

export function isPageReload(): boolean {
  return pageReloaded;
}

// ---------------------------------------------------------------------------
// 模块级 store：分桶 + 当前会话指针
// ---------------------------------------------------------------------------

/** 稳定空态：缺失桶/未登记会话统一返回它，保证 useSyncExternalStore 快照稳定 */
const EMPTY_STATE: PanelTabsState = { tabs: [], activeId: null };

let byThread: Record<string, PanelTabsState> = {};
/** LRU 顺序（最近使用在前）；包含空桶的会话 id（空桶只影响顺序不落盘） */
let order: string[] = [];
/** 当前会话指针：Base 随 mainThreadId 登记；null 期间所有 mutator no-op */
let currentThreadId: string | null = null;
/** 跨会话全量视图缓存（commit 时重建，引用稳定） */
let allSnapshot: ThreadTabs[] = [];
let hydrated = false;
const listeners = new Set<() => void>();

function ensureHydrated(): void {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  load();
  rebuildAllSnapshot();
}

function load(): void {
  if (typeof window === "undefined") return;
  // v1 全局标签存档按用户决策不迁移：清掉旧键，所有会话从空面板开始
  try {
    window.localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {}
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return;
    const parsed = JSON.parse(raw) as Partial<PersistedPanels>;
    if (!parsed.byThread || typeof parsed.byThread !== "object") return;
    const loaded: Record<string, PanelTabsState> = {};
    for (const [id, bucket] of Object.entries(parsed.byThread)) {
      if (!bucket || !Array.isArray(bucket.tabs)) continue;
      const tabs = (bucket.tabs as unknown[]).filter(validTab);
      // 刷新不恢复浏览器标签(见文件头注释);其余类型照常恢复。
      // preview 是会话内临时态：恢复后统一按常驻处理——不保留「下次单击
      // 就会被顶掉」的半脏状态（关掉应用时正在看的文件应稳定留在标签里）
      const restored = (
        isPageReload() ? tabs.filter((t) => t.type !== "browser") : tabs
      ).map((t) =>
        t.preview ? migrateShellTab({ ...t, preview: undefined }) : migrateShellTab(t),
      );
      if (restored.length === 0) continue;
      const activeId =
        typeof bucket.activeId === "string" &&
        restored.some((t) => t.id === bucket.activeId)
          ? bucket.activeId
          : (restored[0]?.id ?? null);
      loaded[id] = { tabs: restored, activeId };
    }
    byThread = loaded;
    const rawOrder = Array.isArray(parsed.order)
      ? parsed.order.filter(
          (id): id is string => typeof id === "string" && id in loaded,
        )
      : [];
    const rest = Object.keys(loaded).filter((id) => !rawOrder.includes(id));
    order = [...rawOrder, ...rest];
  } catch {
    byThread = {};
    order = [];
  }
}

/** 只持久化非空桶，按 LRU 顺序截断到上限（超出者即被驱逐） */
function persist(): void {
  if (typeof window === "undefined") return;
  try {
    const out: PersistedPanels = { byThread: {}, order: [] };
    for (const id of order) {
      const bucket = byThread[id];
      if (!bucket || bucket.tabs.length === 0) continue;
      // image 标签承载内联 data URL（单张可达数 MB），全量落盘会瞬间撑爆
      // localStorage 配额；图片预览是临时态，重启后重新点击消息图片即可。
      // mcp-app 同理且还带工具参数/结果（可能含敏感值）：它是某次工具结果的
      // 交互视图，过期后也不该继续回放；重启后从工具行重新打开即可。
      const tabs = bucket.tabs.filter(
        (t) => t.type !== "image" && t.type !== "mcp-app",
      );
      if (tabs.length === 0) continue;
      const activeId = tabs.some((t) => t.id === bucket.activeId)
        ? bucket.activeId
        : (tabs[0]?.id ?? null);
      out.byThread[id] = { tabs, activeId };
      out.order.push(id);
      if (out.order.length >= MAX_THREADS) break;
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
  } catch {}
}

// ---------------------------------------------------------------------------
// 浏览器 webview 保活(P0)
//
// 语义:会话桶里有 browser 标签就保活(常驻挂载 `<webview>`),与「该会话是否
// 正在显示」解耦。后台会话的 agent 调 browser_navigate 时既有落桶(见
// pi-client-base 的 data-panelOpen 消费),又必须有 guest 可打——旧实现把
// 「存活」读成「当前显示且激活」,恢复出来的后台标签永远等不到 webview,
// 主进程等满 PANEL_WAIT_MS 后只能报 panel is not open。
//
// 进保活集合只有三个来源(其余时刻集合不动,避免启动时把所有历史站点拉起来):
//   1. 新开 / 聚焦浏览器标签(openTabIn / focusTabIn,含 agent 每个动作的
//      data-panelOpen 定靶);
//   2. 会话成为当前显示会话(setCurrentPanelThread 恢复它整组浏览器标签);
//   3. 当前显示会话里被激活的标签(rebuildAllSnapshot 兜底,绝不给用户看白板)。
//
// 预算:每个保活 webview 是一个渲染进程,无上限会随会话数线性吃内存。超出
// MAX_KEEP_ALIVE_BROWSER_TABS 按 LRU 驱逐——摘掉集合项,pane 卸载、guest 随
// 元素销毁(标签本身留着,url/title 仍在,复活即按记录重新加载)。被驱逐的标签
// 不会自动复活,只有重新打开/聚焦或所属会话回到前台才重新进集合。
// 同一会话同样有上限(MAX_KEEP_ALIVE_BROWSER_TABS_PER_THREAD):当前显示会话
// 不是豁免区——否则 agent 反复 browser_open_tab 就能让渲染进程无上限增长。
// 唯一免驱逐的是**当前显示会话的激活标签**:用户正看着它,摘掉就是一块白板。
// 最近 keepAliveProtectMs 内被驱动过的标签只在排序上优先保留(它是主进程
// actionBusy 的渲染端近似),但不再是无上限的免死金牌——预算必须先守住。
// ---------------------------------------------------------------------------

const MAX_KEEP_ALIVE_BROWSER_TABS = 4;
/** 单个会话的保活上限：同一会话的浏览器标签也要遵守预算 */
const MAX_KEEP_ALIVE_BROWSER_TABS_PER_THREAD = 4;
/** in-flight 优先窗口:最近这个窗口内被打开/聚焦/写回过的标签优先保留 */
let keepAliveProtectMs = 30_000;

const keepAliveBrowserTabs = new Set<string>();
/** 最近使用台账(seq 排序 LRU,at 判 in-flight 保护) */
const browserTabTouched = new Map<string, { at: number; seq: number }>();
let browserTouchSeq = 0;

/** 保活判定:pane 是否常驻挂载(与是否正在显示无关) */
export function isBrowserTabKept(id: string): boolean {
  return keepAliveBrowserTabs.has(id);
}

/** 测试用:压窄 in-flight 保护窗口(默认 30s 内刚碰过的标签不驱逐,用例里
 *  的连续操作都落在窗口内,不压窄就测不出驱逐) */
export function setKeepAliveProtectMsForTest(ms: number): void {
  keepAliveProtectMs = ms;
}

function touchBrowserTab(id: string): void {
  browserTabTouched.set(id, { at: Date.now(), seq: ++browserTouchSeq });
}

/** 进保活并刷新使用台账(重新打开 = 撤销此前的驱逐) */
function keepBrowserTabAlive(id: string): void {
  keepAliveBrowserTabs.add(id);
  touchBrowserTab(id);
}

/** 预算执行:按 LRU 摘掉超出上限的保活标签,摘掉的进驱逐台账。
 *  当前显示会话的激活标签绝对保留;其余(含同一会话的其他标签)一律参与预算,
 *  最近使用/在 in-flight 窗口内的排在前面优先保留。 */
function enforceKeepAliveBudget(present: Map<string, string>): void {
  const now = Date.now();
  const activeId = currentThreadId ? (byThread[currentThreadId]?.activeId ?? null) : null;
  const keep = new Set<string>();
  const candidates: string[] = [];
  for (const id of keepAliveBrowserTabs) {
    if (!present.has(id)) continue; // rebuild 里已随桶收敛,防御
    if (id === activeId) keep.add(id);
    else candidates.push(id);
  }
  const inFlight = (id: string): boolean => {
    const touched = browserTabTouched.get(id);
    return !!touched && now - touched.at < keepAliveProtectMs;
  };
  const seqOf = (id: string): number => browserTabTouched.get(id)?.seq ?? 0;
  // 保留优先级:刚被驱动过的 > 最近使用过的;越靠后越先被驱逐
  candidates.sort((a, b) => {
    const fa = inFlight(a) ? 1 : 0;
    const fb = inFlight(b) ? 1 : 0;
    if (fa !== fb) return fb - fa;
    return seqOf(b) - seqOf(a);
  });
  // 激活标签已占一个名额(它属于当前会话)
  const perThread = new Map<string, number>();
  if (currentThreadId && activeId) perThread.set(currentThreadId, 1);
  for (const id of candidates) {
    const threadId = present.get(id) ?? "";
    const used = perThread.get(threadId) ?? 0;
    if (
      keep.size >= MAX_KEEP_ALIVE_BROWSER_TABS ||
      used >= MAX_KEEP_ALIVE_BROWSER_TABS_PER_THREAD
    ) {
      keepAliveBrowserTabs.delete(id);
      continue;
    }
    keep.add(id);
    perThread.set(threadId, used + 1);
  }
}

function rebuildAllSnapshot(): void {
  const next: ThreadTabs[] = [];
  for (const id of order) {
    const bucket = byThread[id];
    if (bucket && bucket.tabs.length > 0)
      next.push({ threadId: id, tabs: bucket.tabs });
  }
  // 台账随桶收敛:关标签 / 会话删除后不留幽灵条目(否则驱逐预算被死 id 占住)
  const present = new Map<string, string>();
  for (const bucket of next) {
    for (const tab of bucket.tabs) {
      if (tab.type === "browser") present.set(tab.id, bucket.threadId);
    }
  }
  for (const id of keepAliveBrowserTabs) if (!present.has(id)) keepAliveBrowserTabs.delete(id);
  for (const id of browserTabTouched.keys()) if (!present.has(id)) browserTabTouched.delete(id);

  // 当前显示会话的激活浏览器标签一律保活:用户正看着它,驱逐了就是一块白板
  if (currentThreadId) {
    const bucket = byThread[currentThreadId];
    const active = bucket?.tabs.find((t) => t.id === bucket.activeId);
    if (active?.type === "browser") {
      keepAliveBrowserTabs.add(active.id);
    }
  }
  enforceKeepAliveBudget(present);
  allSnapshot = next;
}

function commit(): void {
  rebuildAllSnapshot();
  persist();
  for (const l of listeners) l();
}

/** LRU touch：置顶（已在顶部则不动） */
function touch(threadId: string): void {
  const i = order.indexOf(threadId);
  if (i > 0) order.splice(i, 1);
  if (i !== 0) order.unshift(threadId);
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function getSnapshot(): PanelTabsState {
  ensureHydrated();
  if (!currentThreadId) return EMPTY_STATE;
  return byThread[currentThreadId] ?? EMPTY_STATE;
}

/**
 * 任意会话桶的变更通道（按属主定靶的核心）：目标桶缺失即新建——后台会话
 * 的首个标签不必等它被查看。结果与原桶引用相等则不提交（保持「无变化不
 * 通知」的既有语义）；写入会 LRU touch 属主线程（它在被使用，不该被驱逐）。
 */
function mutateThread(
  threadId: string,
  next: (state: PanelTabsState) => PanelTabsState,
): void {
  ensureHydrated();
  const prev = byThread[threadId] ?? EMPTY_STATE;
  const value = next(prev);
  if (value === prev) return;
  byThread[threadId] = value;
  touch(threadId);
  commit();
}

/**
 * 当前会话桶的变更通道：指针未登记（Base effect 尚未跑）时 no-op 防御。
 */
function mutateCurrent(next: (state: PanelTabsState) => PanelTabsState): void {
  ensureHydrated();
  if (!currentThreadId) return;
  mutateThread(currentThreadId, next);
}

// ---- 桶内原语（指针版与按属主定向版共用）----

function openTabIn(threadId: string, type: PanelTabType, extra?: PanelTabExtra): string {
  const id = `tab-${crypto.randomUUID()}`;
  if (type === "browser") keepBrowserTabAlive(id);
  mutateThread(threadId, (s) => ({
    tabs: [...s.tabs, { id, type, ...extra }],
    activeId: id,
  }));
  return id;
}

function focusTabIn(threadId: string, type: PanelTabType, extra?: PanelTabExtra): string {
  // 优先复用**当前活动**的同型标签：浏览器标签天然有多个，`.find()` 会永远选中
  // 桶里第一个，导致"省略 tabId = 当前活动标签"实际跳回第一个（agent 新建并激活
  // 了 tab B，随后的无 tabId 动作却打到 tab A）。没有活动同型标签时才退回第一项。
  const state = getPanelTabsFor(threadId);
  const existing =
    state.tabs.find((t) => t.id === state.activeId && t.type === type) ??
    state.tabs.find((t) => t.type === type);
  if (existing) {
    if (type === "browser") keepBrowserTabAlive(existing.id);
    mutateThread(threadId, (s) => ({
      tabs: s.tabs.map((t) => (t.id === existing.id ? { ...t, ...extra } : t)),
      activeId: existing.id,
    }));
    return existing.id;
  }
  return openTabIn(threadId, type, extra);
}

function focusPluginIn(
  threadId: string,
  pluginId: string,
  panelId: string,
  extra?: PanelTabExtra,
): string {
  const existing = getPanelTabsFor(threadId).tabs.find(
    (t) =>
      t.type === "plugin" && t.pluginId === pluginId && t.panelId === panelId,
  );
  if (existing) {
    mutateThread(threadId, (s) => ({
      tabs: s.tabs.map((t) =>
        t.id === existing.id ? { ...t, pluginId, panelId, ...extra } : t,
      ),
      activeId: existing.id,
    }));
    return existing.id;
  }
  return openTabIn(threadId, "plugin", { ...extra, pluginId, panelId });
}

/** 关闭即停（产品决策）：辅助会话标签关闭时中止后台生成——sidecar abort
 *  会让在飞轮次把 partial 结算落盘并取消该会话全部排队项，重开标签可见半截
 *  回答；待应用引用一并作废。失败静默：标签照常关闭。
 *  opts.stopSideChat=false：只作废待应用引用、不发 abort——「置顶到侧边栏」把
 *  同一条会话原样搬到主视图继续，而 abortRun 对空闲 run 也会把挂起的审批/提问
 *  按拒绝/取消结算，那不是「搬家」的意图（待应用引用只有副屏会消费，照常清）。 */
function stopClosedSideChatTab(
  tab: PanelTab,
  opts?: { stopSideChat?: boolean },
): void {
  if (tab.type !== "side-chat" || !tab.childSessionId) return;
  clearPendingSideChatQuote(tab.childSessionId);
  if (opts?.stopSideChat === false) return;
  try {
    void getPiChannel()
      .abort(tab.childSessionId)
      .catch(() => {});
  } catch {
    /* 通道未就绪：无在跑轮次可停 */
  }
}

function closeTabIn(
  threadId: string,
  id: string,
  opts?: { stopSideChat?: boolean },
): void {
  const victim = getPanelTabsFor(threadId).tabs.find((t) => t.id === id);
  if (victim) stopClosedSideChatTab(victim, opts);
  mutateThread(threadId, (s) => {
    const index = s.tabs.findIndex((t) => t.id === id);
    if (index < 0) return s;
    const tabs = s.tabs.filter((t) => t.id !== id);
    let activeId = s.activeId;
    if (activeId === id) {
      const neighbor = tabs[Math.min(index, tabs.length - 1)];
      activeId = neighbor?.id ?? null;
    }
    return { tabs, activeId };
  });
}

function updateTabIn(threadId: string, id: string, patch: Partial<PanelTab>): void {
  // 目标标签不在该桶：no-op 早退——既无变更通知，也不为后台属主凭空建空桶
  const target = getPanelTabsFor(threadId).tabs.find((t) => t.id === id);
  if (!target) return;
  // 浏览器标签的 url/title 写回即「这个页面在被使用」:刷新 LRU 与 in-flight 窗口
  if (target.type === "browser") touchBrowserTab(id);
  mutateThread(threadId, (s) => ({
    ...s,
    tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)),
  }));
}

export function usePanelTabs(): PanelTabsState {
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_STATE);
}

/** 非 hook 读取当前会话的标签组（触发水合）；lib 层桥接逻辑用 */
export function getPanelTabs(): PanelTabsState {
  return getSnapshot();
}

/** 非 hook 订阅标签集合变更；同样只供 lib 层桥接（如 shell 会话回收）使用 */
export function subscribePanelTabs(cb: () => void): () => void {
  return subscribe(cb);
}

// ---------------------------------------------------------------------------
// 当前会话指针
// ---------------------------------------------------------------------------

/**
 * 登记当前会话（Base 随 assistant-ui mainThreadId 调用）。切换即整组换桶：
 * usePanelTabs 的快照随之指向新会话，各 mutator 也落到新会话的桶。
 */
export function setCurrentPanelThread(threadId: string | null): void {
  ensureHydrated();
  if (currentThreadId === threadId) return;
  currentThreadId = threadId;
  if (threadId) {
    touch(threadId);
    // 切到这个会话 = 用户要看它的标签组：浏览器标签一律复活(含此前被预算
    // 驱逐的),重建的 guest 按标签记录里的 url 自己加载回原页面
    for (const tab of byThread[threadId]?.tabs ?? []) {
      if (tab.type === "browser") keepBrowserTabAlive(tab.id);
    }
  }
  commit();
}

/** 全部会话桶的快照（非 hook，触发水合）；shell 桥等 lib 层用 */
export function getAllThreadTabs(): ThreadTabs[] {
  ensureHydrated();
  return allSnapshot;
}

/**
 * 按线程读取标签组（非 hook）：缺失桶返回稳定空态常量、不建桶。
 * 给按属主定靶的读取方与桶内原语复用判定用。
 */
export function getPanelTabsFor(threadId: string): PanelTabsState {
  ensureHydrated();
  return byThread[threadId] ?? EMPTY_STATE;
}

/**
 * 当前显示会话指针：agent 工具帧/后台进程在属主未知时的兜底靶，
 * 以及「属主=显示会话」的事件门控判定用。
 */
export function getCurrentPanelThreadId(): string | null {
  return currentThreadId;
}

/** 全部会话桶的快照（hook，引用稳定）；浏览器 webview 生命周期等 UI 判定用 */
export function useAllThreadTabs(): ThreadTabs[] {
  return useSyncExternalStore(subscribe, getAllSnapshot, () => allSnapshot);
}

function getAllSnapshot(): ThreadTabs[] {
  ensureHydrated();
  return allSnapshot;
}

/**
 * 会话获得稳定 id 时的桶迁移：本会话内新建的线程在发送首条消息前是
 * `__LOCALID_` 草稿 id，initialize 绑定 sessionId 后由 usePiRuntime 调用
 * 这里把桶（含当前指针）搬到 sessionId 键下——刷新/重启后线程行 id 就是
 * sessionId，桶才接得上。from 桶缺失即只清理指针；to 已有桶（理论不该
 * 发生）以 to 为准。
 */
export function rekeyPanelThread(from: string, to: string): void {
  ensureHydrated();
  if (from === to) return;
  if (byThread[from] && !byThread[to]) byThread[to] = byThread[from]!;
  delete byThread[from];
  const i = order.indexOf(from);
  if (i >= 0) {
    order.splice(i, 1);
    if (!order.includes(to)) order.splice(i, 0, to);
  }
  if (currentThreadId === from) currentThreadId = to;
  commit();
}

/**
 * 会话被删除时清掉它的桶并广播：shell 桥随即回收该会话绑定的 PTY，
 * 浏览器计数重估（归零则销毁 webview）。与删除它的 UI 入口无关——
 * 统一挂在 usePiRuntime 的线程删除漏斗上。
 */
export function purgeThreadPanelTabs(threadId: string): void {
  ensureHydrated();
  if (!(threadId in byThread) && !order.includes(threadId)) return;
  delete byThread[threadId];
  order = order.filter((id) => id !== threadId);
  commit();
}

// ---------------------------------------------------------------------------
// 标签操作：指针版作用于当前显示的会话桶；按属主定靶的 For 版见本节末尾
// ---------------------------------------------------------------------------

export type PanelTabExtra = Pick<
  PanelTab,
  | "title"
  | "url"
  | "cwd"
  | "checkpoint"
  | "checkpointToHash"
  | "checkpointPaths"
  | "turnId"
  | "turnIds"
  | "focus"
  | "path"
  | "absPath"
  | "line"
  | "lineNonce"
  | "sessionId"
  | "panes"
  | "activePaneId"
  | "delegationId"
  | "pluginId"
  | "panelId"
  | "preview"
  | "mcpApp"
  | "rootId"
>;

/** 打开一个新标签并激活(所有类型均可多开)；extra 携带视图数据上下文 */
export function openPanelTab(
  type: PanelTabType,
  extra?: PanelTabExtra,
): string {
  ensureHydrated();
  // 指针未登记：保持旧 no-op 语义——返回 id 但不落任何桶
  if (!currentThreadId) return `tab-${crypto.randomUUID()}`;
  return openTabIn(currentThreadId, type, extra);
}

/** 激活指定标签（不改动标签集合）；供「同文件已开则聚焦」类精确复用 */
export function activatePanelTab(id: string): void {
  mutateCurrent((s) =>
    s.activeId === id || !s.tabs.some((t) => t.id === id)
      ? s
      : { tabs: s.tabs, activeId: id },
  );
}

/**
 * 定位式打开：当前会话已存在同类型标签则复用第一个（改写 extra 并激活），
 * 否则新开。工具行点击走这里，避免每点一行就堆一个标签。
 */
export function focusPanelTab(type: PanelTabType, extra?: PanelTabExtra): string {
  ensureHydrated();
  if (!currentThreadId) return `tab-${crypto.randomUUID()}`;
  return focusTabIn(currentThreadId, type, extra);
}

/**
 * 面板标签的定位式打开：按 (pluginId, panelId) 复合键在当前会话内复用
 * （同一插件的不同面板各自多开，同面板复写 extra 并激活），否则新开。
 * agent 的 open_plugin_panel、+ 菜单、产物卡"在画布中打开"统一走这里。
 */
export function focusPluginPanel(
  pluginId: string,
  panelId: string,
  extra?: PanelTabExtra,
): string {
  ensureHydrated();
  if (!currentThreadId) return `tab-${crypto.randomUUID()}`;
  return focusPluginIn(currentThreadId, pluginId, panelId, extra);
}

/**
 * 打开文件标签：同 (cwd, path) 已有标签则聚焦（并更新行号），否则新开——
 * 面板标签允许同类型多开（不同文件并存），不能走 focusPanelTab 的按类型复用
 * 第一个，否则每点一个文件都把同一个标签覆盖掉。文件树标签与文件预览右栏共用。
 */
export function openOrFocusFileTab(
  cwd: string,
  rel: string,
  name: string,
  line?: number,
): void {
  const existing = getPanelTabs().tabs.find(
    (t) => t.type === "file" && t.cwd === cwd && t.path === rel,
  );
  if (existing) {
    const lineNonce = line ? Date.now() : existing.lineNonce;
    mutateCurrent((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === existing.id
          ? {
              ...t,
              // 显式打开 = 常驻：预览标签被链接/「打开」命中时转正，避免
              // 下一次文件树单击就把用户要看的文件顶掉
              preview: undefined,
              ...(line ? { line, lineNonce } : {}),
            }
          : t,
      ),
      activeId: existing.id,
    }));
    return;
  }
  openPanelTab("file", {
    cwd,
    path: rel,
    title: name,
    focus: undefined,
    line,
    ...(line ? { lineNonce: Date.now() } : {}),
  });
}

/**
 * 打开「附件」查看（file 标签的 absPath 模式）：消息气泡里的文档附件芯片、
 * 粘贴超长文本转成的附件芯片都指向数据目录附件区里的绝对路径——不在
 * workspace 可信根内，用不了文件树的磁盘模式，改走 attachment_read_base64
 * 只读渲染。同路径已开则聚焦；不新增任何常驻入口（+ 菜单与空态卡片网格都
 * 不出现这个模式），只能从芯片点进来。
 */
export function openAttachmentFileTab(absPath: string, name: string): void {
  ensureHydrated();
  if (!currentThreadId) return;
  const existing = getPanelTabs().tabs.find(
    (t) => t.type === "file" && t.absPath === absPath,
  );
  if (existing) {
    activatePanelTab(existing.id);
    return;
  }
  openPanelTab("file", {
    absPath,
    title: name,
    path: undefined,
    cwd: undefined,
    focus: undefined,
  });
}

/**
 * 预览式打开文件（文件树**单击**，VS Code 语义）：同文件已开则直接激活；
 * 否则复用当前会话里唯一的 preview 标签**原地替换**内容（不再每点一个文件
 * 就多一个标签）；没有 preview 标签时新开一个。双击/右键「在新标签页中打开」
 * 会转成常驻（见 pinFileTab / openOrFocusFileTab）。
 */
export function previewFileTab(cwd: string, rel: string, name: string): void {
  ensureHydrated();
  if (!currentThreadId) return;
  const state = getSnapshot();
  const same = state.tabs.find(
    (t) => t.type === "file" && t.cwd === cwd && t.path === rel,
  );
  if (same) {
    if (state.activeId !== same.id) {
      mutateCurrent((s) => ({ tabs: s.tabs, activeId: same.id }));
    }
    return;
  }
  const preview = state.tabs.find(
    (t) => t.type === "file" && t.preview === true,
  );
  if (preview) {
    mutateCurrent((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === preview.id
          ? {
              ...t,
              cwd,
              path: rel,
              title: name,
              // 定位上下文属于上一个文件：一并清掉，避免审查/行定位串味
              focus: undefined,
              line: undefined,
              lineNonce: undefined,
            }
          : t,
      ),
      activeId: preview.id,
    }));
    return;
  }
  openTabIn(currentThreadId, "file", {
    cwd,
    path: rel,
    title: name,
    focus: undefined,
    preview: true,
  });
}

/**
 * 把文件标签转为常驻（文件树**双击** /「在新标签页中打开」）：
 * 已开则去 preview 标记并激活；未开则新开常驻标签（等价 openOrFocusFileTab）。
 */
export function pinFileTab(cwd: string, rel: string, name: string): void {
  ensureHydrated();
  if (!currentThreadId) return;
  const existing = getPanelTabs().tabs.find(
    (t) => t.type === "file" && t.cwd === cwd && t.path === rel,
  );
  if (!existing) {
    openOrFocusFileTab(cwd, rel, name);
    return;
  }
  if (!existing.preview) {
    if (getSnapshot().activeId !== existing.id) activatePanelTab(existing.id);
    return;
  }
  mutateCurrent((s) => ({
    tabs: s.tabs.map((t) =>
      t.id === existing.id ? { ...t, preview: undefined } : t,
    ),
    activeId: existing.id,
  }));
}

/**
 * 打开划词辅助会话标签：同一子会话已开则只激活；否则按父会话内最小空闲序号
 * 新开（标题「辅助会话 N」）。父会话切换时标签桶自动隔离，由现有分桶机制兜住。
 */
export function openSideChatTab(input: {
  parentSessionId: string;
  childSessionId: string;
}): string | null {
  ensureHydrated();
  if (!currentThreadId) return null;
  const threadId = currentThreadId;
  const tabs = getPanelTabsFor(threadId).tabs;
  const existing = tabs.find(
    (t) => t.type === "side-chat" && t.childSessionId === input.childSessionId,
  );
  if (existing) {
    mutateThread(threadId, (s) => ({ tabs: s.tabs, activeId: existing.id }));
    return existing.id;
  }
  const used = new Set(
    tabs.flatMap((t) =>
      t.type === "side-chat" && t.parentSessionId === input.parentSessionId
        ? [t.ordinal ?? 0]
        : [],
    ),
  );
  let ordinal = 1;
  while (used.has(ordinal)) ordinal += 1;
  const id = `tab-${crypto.randomUUID()}`;
  mutateThread(threadId, (s) => ({
    tabs: [
      ...s.tabs,
      {
        id,
        type: "side-chat" as const,
        parentSessionId: input.parentSessionId,
        childSessionId: input.childSessionId,
        ordinal,
      },
    ],
    activeId: id,
  }));
  return id;
}

/** 关闭标签:激活项被关时就近切到相邻标签。
 *  opts.stopSideChat=false：辅助会话标签只摘不「停」（置顶到侧边栏用，见
 *  stopClosedSideChatTab）。 */
export function closePanelTab(
  id: string,
  opts?: { stopSideChat?: boolean },
): void {
  ensureHydrated();
  if (!currentThreadId) return;
  closeTabIn(currentThreadId, id, opts);
}

/** 批量关闭的公共收尾:激活项幸存则不动,被关则切到 fallback */
function pruneTabs(
  keep: (tab: PanelTab, index: number) => boolean,
  fallback: string | null,
): void {
  for (const tab of getPanelTabs().tabs) {
    // 快照上先算被移除集合：关闭即停对批量关闭（全部/其他/左右）同样生效
    const index = getPanelTabs().tabs.indexOf(tab);
    if (!keep(tab, index)) stopClosedSideChatTab(tab);
  }
  mutateCurrent((s) => {
    const tabs = s.tabs.filter(keep);
    const activeId = tabs.some((t) => t.id === s.activeId)
      ? s.activeId
      : fallback;
    return { tabs, activeId };
  });
}

/** 关闭全部标签(IDEA「关闭所有选项」):当前会话的面板回到空态 */
export function closeAllPanelTabs(): void {
  for (const tab of getPanelTabs().tabs) stopClosedSideChatTab(tab);
  mutateCurrent(() => ({ tabs: [], activeId: null }));
}

/** 关闭其他标签(只保留 id),目标顺带激活 */
export function closeOtherPanelTabs(id: string): void {
  for (const tab of getPanelTabs().tabs) {
    if (tab.id !== id) stopClosedSideChatTab(tab);
  }
  mutateCurrent((s) => {
    const tab = s.tabs.find((t) => t.id === id);
    if (!tab) return s;
    return { tabs: [tab], activeId: id };
  });
}

/** 关闭右侧标签:目标幸存时激活项不变,否则回落目标 */
export function closePanelTabsToRight(id: string): void {
  ensureHydrated();
  const index = getSnapshot().tabs.findIndex((t) => t.id === id);
  if (index < 0) return;
  pruneTabs((_, i) => i <= index, id);
}

/** 关闭左侧标签:同 closePanelTabsToRight 的镜像 */
export function closePanelTabsToLeft(id: string): void {
  ensureHydrated();
  const index = getSnapshot().tabs.findIndex((t) => t.id === id);
  if (index < 0) return;
  pruneTabs((_, i) => i >= index, id);
}

export function setActivePanelTab(id: string): void {
  mutateCurrent((s) =>
    s.activeId === id || !s.tabs.some((t) => t.id === id)
      ? s
      : { ...s, activeId: id },
  );
}

/** 局部更新标签(浏览器标签写回 url/标题) */
export function updatePanelTab(id: string, patch: Partial<PanelTab>): void {
  ensureHydrated();
  if (!currentThreadId) return;
  updateTabIn(currentThreadId, id, patch);
}

// ---------------------------------------------------------------------------
// 按属主线程定靶的标签操作
//
// 给「可能发生在非显示会话」的写入方用：agent 工具帧（pi-client-base 按帧
// 的 sessionId 归属）、后台终端进程退出/标题回写（shell 记录 ownerThread）。
// 与指针版语义相同，只是靶是传入的属主桶；桶缺失即新建。
// ---------------------------------------------------------------------------

/** 属主版 openPanelTab */
export function openPanelTabFor(
  threadId: string,
  type: PanelTabType,
  extra?: PanelTabExtra,
): string {
  return openTabIn(threadId, type, extra);
}

/** 属主版 focusPanelTab */
export function focusPanelTabFor(
  threadId: string,
  type: PanelTabType,
  extra?: PanelTabExtra,
): string {
  return focusTabIn(threadId, type, extra);
}

/** 属主版 focusPluginPanel */
export function focusPluginPanelFor(
  threadId: string,
  pluginId: string,
  panelId: string,
  extra?: PanelTabExtra,
): string {
  return focusPluginIn(threadId, pluginId, panelId, extra);
}

/** 属主版 closePanelTab */
export function closePanelTabFor(threadId: string, id: string): void {
  closeTabIn(threadId, id);
}

/**
 * 属主版激活（P1 tab 定靶的落点）：主进程 browser_tab_op 让 agent 指定某个
 * 后台会话的某个标签成为活动项，用户在切回该会话时看到的就是它。浏览器标签
 * 顺带进保活（被预算驱逐过的标签先复活再激活，避免"激活了却没页面"）。
 */
export function setActivePanelTabFor(threadId: string, id: string): void {
  ensureHydrated();
  const tab = byThread[threadId]?.tabs.find((t) => t.id === id);
  if (!tab) return;
  if (tab.type === "browser") keepBrowserTabAlive(id);
  // 恒提交一次：即使已是活动项，保活台账刚被刷新也要重建跨会话快照
  mutateThread(threadId, (s) => ({ tabs: s.tabs, activeId: id }));
}

/** 属主版 updatePanelTab */
export function updatePanelTabFor(
  threadId: string,
  id: string,
  patch: Partial<PanelTab>,
): void {
  updateTabIn(threadId, id, patch);
}
