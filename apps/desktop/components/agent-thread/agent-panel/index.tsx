"use client";

import { memo, useEffect, useRef, useState, type FC, type ReactNode } from "react";
import { RenderProbe } from "@/components/debug/render-probe";
import {
  Maximize2Icon,
  Minimize2Icon,
  PanelRightCloseIcon,
  SearchIcon,
} from "lucide-react";
import {
  closePanelTab,
  getCurrentPanelThreadId,
  openPanelTab,
  usePanelTabs,
  useAllThreadTabs,
  isBrowserTabKept,
  getPanelTabsFor,
} from "@/lib/panels/panel-tabs";
import { newTerminalTab } from "@/lib/shell";
import { withScheme } from "@/lib/panels/browser-url";
import { isDesktop } from "@/lib/desktop-env";
import { useT } from "@/lib/i18n";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { WindowControls } from "@/components/window-controls";
import { cn } from "@/lib/utils";
import { NewTabMenu, TabBar } from "./tab-bar";
import {
  TAB_META,
  TabContentView,
  tabDescription,
  tabLabel,
  tabTitle,
  useComputerPanelAvailability,
  useGitPanelAvailability,
  useVisiblePanelTabTypes,
} from "./tab-registry";
import { BrowserView } from "./browser-view";
import { ErrorBoundary } from "@/components/ui/error-boundary";
import { PanelIcon } from "@/components/icons/panel-icons";

/**
 * Codex 桌面端风格的右侧 Agent 面板:一个可拖宽、可折叠的标签容器。
 * 标签类型(活动/计划/审查/文件树/终端/浏览器/Git)见 tab-registry,全部支持多开
 * (终端一个标签=一个会话,会话列表并入顶部标签栏);
 * 无标签时展示「新标签页」空态（搜索/URL 输入框 + 打开卡片，对齐 Codex 同形），
 * 此时标签栏不渲染，只保留顶栏（拖拽区 + 新标签菜单 + 右缘动作）。
 * 标签集合与激活项持久化;宽度/折叠由 base.tsx 管(收起走 Header 开关)。
 */

/**
 * 空态（对齐 Codex 的「新标签页」）：上方一个「输入网址或搜索」输入框，
 * 下方「打开」横排卡片；窄面板单列、宽面板 @sm+ 两列。
 *
 * 输入框的两种语义：
 * - 看起来像 URL（带 scheme、域名形态、localhost:端口 或 IP 字面量）→ 回车直接
 *   开浏览器标签；
 * - 其余当关键词过滤卡片（中文标签 / 类型名包含即命中），回车开第一个命中项；
 *   一个都没命中就去网上搜。
 * 没有文件检索后端，所以这里刻意不假装能搜文件——输入框只承诺"网址或搜索"，
 * 卡片区只承诺"选择下方的面板"。
 */
const looksLikeUrl = (raw: string): boolean => {
  const q = raw.trim();
  if (q.length === 0 || /\s/.test(q)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(q)) return true;
  if (/^localhost(:\d+)?(\/|$)/i.test(q)) return true;
  // IP 字面量（IPv4 或 [::1] 形式，端口/路径可选）：本地服务几乎只会是这类地址，
  // 不当 URL 就会被当成关键词去网上搜
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#]|$)/.test(q)) return true;
  if (/^\[[0-9a-f:]+\](:\d+)?([/?#]|$)/i.test(q)) return true;
  // 域名形态：至少一个点且顶域是字母（避免把「1.2」这类数字当 URL）
  return /^[\w-]+(\.[\w-]+)*\.[a-z]{2,}([:/?#]|$)/i.test(q);
};

/**
 * 默认搜索入口（面板内的「在网上搜索」建议行用它）。选 Bing 是因为它在
 * 国内可直连；要换成别家只改这一行。
 */
const WEB_SEARCH_URL = "https://www.bing.com/search?q=";

const EmptyTabsScreen: FC = () => {
  const t = useT();
  const types = useVisiblePanelTabTypes();
  const [query, setQuery] = useState("");
  const raw = query.trim();
  const keyword = raw.toLowerCase();
  const urlLike = raw.length > 0 && looksLikeUrl(raw);
  const matches = keyword
    ? types.filter(
        (type) =>
          tabLabel(type, t).toLowerCase().includes(keyword) ||
          type.toLowerCase().includes(keyword),
      )
    : types;
  const open = (type: (typeof types)[number]) =>
    type === "shell" ? newTerminalTab() : openPanelTab(type);
  // 建议行（对齐 Codex 的 omnibox）：像 URL 给「打开」，否则给「在网上搜索」。
  // 只有"没有任何面板卡片命中"时才出搜索建议——否则用户输「终端」会看到一条
  // 「在网上搜索终端」，回车还抢在卡片前面，纯属误导。
  const suggestion = !raw
    ? null
    : urlLike
      ? {
          kind: "open" as const,
          label: t("chat.agentPanel.openUrl", { url: withScheme(raw) }),
        }
      : matches.length === 0
        ? {
            kind: "search" as const,
            label: t("chat.agentPanel.webSearch", { query: raw }),
          }
        : null;
  const submit = () => {
    if (!raw) return;
    if (urlLike) {
      openPanelTab("browser", { url: withScheme(raw), title: raw });
      return;
    }
    if (matches.length > 0) {
      open(matches[0]);
      return;
    }
    openPanelTab("browser", {
      url: `${WEB_SEARCH_URL}${encodeURIComponent(raw)}`,
      title: t("chat.agentPanel.searchTabTitle", { query: raw }),
    });
  };

  return (
  // 内容不垂直居中：贴着上方（16vh 起），大屏下面板很高时居中会显得空得发飘
  <div className="@container relative isolate flex h-full flex-col items-center justify-start gap-5 overflow-hidden px-6 pt-[16vh] pb-6">
    <div className="relative z-10 flex w-full max-w-96 flex-col gap-3">
      <div className="relative">
        <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // 输入法组合中（中文候选词还没上屏）的回车是"确认候选"，不是"提交"：
            // 直接放行给 IME，否则打拼音按回车就开出一个标签
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") submit();
            if (e.key === "Escape") setQuery("");
          }}
          placeholder={t("chat.agentPanel.searchPlaceholder")}
          spellCheck={false}
          autoComplete="off"
          className="bg-background placeholder:text-muted-foreground/80 focus-visible:border-border h-10 w-full rounded-full border border-border/60 pr-4 pl-10 text-sm outline-none"
        />
      </div>
      {suggestion ? (
        // 与输入框同形的胶囊，点/回车即执行；文案里的 URL 用等宽感的中性色
        <button
          type="button"
          onClick={submit}
          className="bg-background hover:bg-muted/60 flex h-10 w-full items-center gap-3 rounded-full border border-border/60 px-3.5 text-left text-sm transition-colors"
        >
          <SearchIcon className="text-muted-foreground size-4 shrink-0" />
          <span className="truncate">{suggestion.label}</span>
        </button>
      ) : null}
      {matches.length > 0 ? (
        <div className="flex items-baseline justify-between px-1">
          <span className="text-muted-foreground text-xs">{t("chat.agentPanel.open")}</span>
        </div>
      ) : null}
      {/* 关键词一个面板都没命中：如实说一句，别让用户以为卡片区加载失败 */}
      {raw && !urlLike && matches.length === 0 ? (
        <p className="text-muted-foreground px-1 text-xs">{t("chat.agentPanel.noMatch")}</p>
      ) : null}
      {/* 窄面板单列一行一个；宽面板 @sm+ 两列。卡片样式照 Codex：浅底圆角、
          图标在上、文字在下，鼠标悬停才显出底色变化。没有命中项时整段收起——
          只剩上面那条「在网上搜索」，避免空标题 + 空网格 */}
      {matches.length > 0 ? (
        <div className="grid w-full grid-cols-2 gap-2">
          {matches.map((type) => {
            const meta = TAB_META[type];
            const Icon = meta.icon;
            return (
              <button
                key={type}
                type="button"
                title={tabDescription(type, t)}
                onClick={() => open(type)}
                className="bg-muted/50 hover:bg-muted flex h-16 flex-col items-start justify-between rounded-xl px-3 py-2.5 text-left transition-colors"
              >
                <Icon className="text-muted-foreground size-4" />
                <span className="text-sm text-foreground/90">
                  {tabLabel(type, t)}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  </div>
  );
};

/**
 * @param onCollapse 顶栏「收起面板」入口；省略则不渲染（面板不再需要自收起时）
 * @param showWindowControls 停靠为右列时面板顶栏右缘与窗口右缘重合：
 *        渲染窗口控件占位，与 Header 的常驻浮层同槽对齐（浮层仍由
 *        Header 的实例绘制，本实例只留占位）
 * @param fullscreen 面板全屏中（聊天列已收起，面板平铺主区；状态由 base.tsx 持有）
 * @param onToggleFullscreen 切换全屏；省略则不渲染按钮（窄屏浮层无全屏概念）
 * @param contentFrozenPx 把手拖拽中内容区的冻结宽度（px；null = 跟手）。
 *        只冻内容区、不冻卡片与标签栏：面板外框实时跟手，xterm/webview/diff
 *        等重排大户在拖拽期间零 relayout，松手一次落位。
 */
const AgentPanelImpl: FC<{
  onCollapse?: () => void;
  showWindowControls?: boolean;
  fullscreen?: boolean;
  contentFrozenPx?: number | null;
  onToggleFullscreen?: () => void;
  /** 宽屏右列：与聊天卡片贴边，去掉左描边并用左侧阴影分隔 */
  flush?: boolean;
}> = ({
  onCollapse,
  showWindowControls = false,
  fullscreen = false,
  contentFrozenPx = null,
  onToggleFullscreen,
  flush = false,
}) => {
  const { tabs, activeId } = usePanelTabs();
  const active = tabs.find((t) => t.id === activeId) ?? null;
  // Git 标签的可见性与「+」菜单同源：切到非编码/问答档时连同已打开的
  // Git 标签一起关掉（后台标签也要关，不能只靠活动标签里的 GitTab 卸载）。
  // loading 期间不关：首次仓库扫描未回/失败时不能判定「没有仓库」，
  // 否则会话恢复/启动瞬间会把已恢复的 Git 标签误关。
  const git = useGitPanelAvailability();
  useEffect(() => {
    if (git.visible || git.loading) return;
    for (const tab of tabs) {
      if (tab.type === "git") closePanelTab(tab.id);
    }
  }, [git.visible, git.loading, tabs]);

  // 电脑控制总开关关闭（或切到问答档）时，入口隐藏之外还要把已恢复/已打开的
  // 「电脑」标签收掉；配置未水合时先不动，避免启动瞬间误关已启用用户的标签。
  const computer = useComputerPanelAvailability();
  useEffect(() => {
    if (!computer.hydrated || computer.visible) return;
    for (const tab of tabs) {
      if (tab.type === "computer") closePanelTab(tab.id);
    }
  }, [computer.hydrated, computer.visible, tabs]);

  return (
    // 渲染耗时自检（仅开发构建）：与消息流各挂一个 label，见 render-probe.tsx
    <RenderProbe label="右侧面板">
    <PanelShell
      tabs={tabs}
      activeId={activeId}
      active={active}
      onCollapse={onCollapse}
      showWindowControls={showWindowControls}
      fullscreen={fullscreen}
      contentFrozenPx={contentFrozenPx}
      onToggleFullscreen={onToggleFullscreen}
      flush={flush}
    />
    </RenderProbe>
  );
};

/**
 * memo：Base 的任何状态翻转（侧边栏开合、动画冻结位等）不再牵连面板子树
 * （终端/浏览器/文件树）重渲染；标签与会话状态经内部 store 订阅照常更新，
 * fullscreen/showWindowControls 等 prop 变化时照常重渲染。
 */
export const AgentPanel = memo(AgentPanelImpl);

/**
 * 面板壳 + 浏览器 webview 生命周期:最后一个浏览器 tab 关闭即销毁子 webview
 * （不销毁会常驻占内存,且重新打开空 tab 时残留上一页——原生层盖在 React 之上,
 * 空态覆盖层挡不住它）。tab 切换仍只隐藏,保留页面状态。
 * 生命周期判定用**全部会话桶的并集**：标签按会话分桶后,只看当前会话会在
 * 切走会话时把别的会话正开着的 webview 误销毁。
 */
const PanelShell: FC<{
  tabs: ReturnType<typeof usePanelTabs>["tabs"];
  activeId: string | null;
  active: ReturnType<typeof usePanelTabs>["tabs"][number] | null;
  onCollapse?: () => void;
  showWindowControls: boolean;
  fullscreen?: boolean;
  contentFrozenPx?: number | null;
  onToggleFullscreen?: () => void;
  flush?: boolean;
}> = ({
  tabs,
  activeId,
  active,
  onCollapse,
  showWindowControls,
  fullscreen = false,
  contentFrozenPx = null,
  onToggleFullscreen,
  flush = false,
}) => {
  const t = useT();
  // 浏览器面板已迁 `<webview>`：guest 随元素走，切标签/关标签/页面刷新都由
  // DOM 生命周期接管，旧的「browser_detach {destroy}」兜底（防原生子视图
  // 悬浮残留）整段退役。
  // 面板宽度感知：收起动画/拖窄时顶栏按钮会被移动的左缘硬裁"吃掉"，
  // 宽度不足以容纳按钮（含右缘留白）就整体淡出并禁点，消失干净利落。
  // 只在布尔翻转时 setState，动画逐帧 resize 不触发重渲染
  const shellRef = useRef<HTMLDivElement>(null);
  const [barHidden, setBarHidden] = useState(false);
  const barHiddenRef = useRef(false);
  /** MCP App pane 的「首次激活」台账：激活过一次就常驻隐藏，切走标签不卸载
   *  （iframe 里的表单/画布状态得以保留，对齐浏览器 pane 的生命周期）。
   *  没有台账会让恢复/切会话时把从未看过的 app 全部拉起来。 */
  const seenMcpTabsRef = useRef<Set<string>>(new Set());
  if (active?.type === "mcp-app") seenMcpTabsRef.current.add(active.id);
  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      // 拖拽调宽时 shell 每帧都在变：只在布尔翻转时 setState，
      // 避免逐帧调用把面板子树白白重渲染一遍
      const next = (entries[0]?.contentRect.width ?? 999) < 56;
      if (next === barHiddenRef.current) return;
      barHiddenRef.current = next;
      setBarHidden(next);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // shell 标签关闭【会】回收会话：lib/shell.ts 的标签桥订阅 panel-tabs,
  // 任何途径关掉 shell 标签(×/中键/右键批量)都杀掉绑定的 PTY + dispose
  // xterm——不留孤儿进程占内存;会话本体(缓冲/宿主元素)活在 store,标签
  // 只是入口。页面刷新后标签从 localStorage 恢复但会话已随 webview 消失,
  // ShellTab 检测到 sessionId 悬空即出"重新启动"卡片重建

  // 顶栏右缘动作：收起按钮（TRAE 式；mac/网页端面板展开时收起入口从
  // Header 移到这里；Win/Linux 由标题栏右上角的同一个开关兼作收起，这里
  // 不重复）+ 停靠态窗口控件占位（浮层由 Header 常驻实例绘制，这里只留
  // 同槽 100px）。空标签态也保留顶栏：拖拽区/收起/占位不能随标签栏一起消失
  const desktop = isDesktop();
  // 顶栏动作不做位移动画：内容在开合动画期间右锚定（见 base.tsx 冻结容器），
  // 这组按钮钉在面板右缘、随面板左缘扫过被自然裁切进出；只在面板窄到放不下
  // 时（barHidden）整体淡出。不再按落位信号延迟淡入——那样动画期间整组按钮
  // 都是隐形的，收起按钮会"凭空冒出来"（实报观感奇怪）
  const barActions: ReactNode =
    onCollapse || onToggleFullscreen || showWindowControls ? (
      <div
        className={cn(
          "flex items-center transition-opacity duration-150",
          barHidden && "pointer-events-none opacity-0",
        )}
      >
        {/* 终端开关不在这里：它始终贴在聊天列右上角（面板展开后即两列
            分割线旁，见 agent-thread/header），不随面板顶栏走 */}
        {onCollapse ? (
          <TooltipIconButton
            variant="ghost"
            size="icon"
            tooltip="收起 Agent 面板"
            side="bottom"
            onClick={onCollapse}
            className="size-8 shrink-0"
          >
            <PanelIcon className="size-4" />
          </TooltipIconButton>
        ) : null}
        {onToggleFullscreen ? (
          <TooltipIconButton
            variant="ghost"
            size="icon"
            tooltip={
              fullscreen ? "退出全屏（恢复消息列表）" : "全屏面板（收起消息列表）"
            }
            side="bottom"
            aria-pressed={fullscreen}
            onClick={onToggleFullscreen}
            className={cn(
              "size-8 shrink-0",
              fullscreen && "bg-muted text-foreground",
            )}
          >
            {fullscreen ? (
              <Minimize2Icon className="size-4" />
            ) : (
              <Maximize2Icon className="size-4" />
            )}
          </TooltipIconButton>
        ) : null}
        {/* 面板顶栏 pr-4 → 16，与 Header 常驻浮层同槽；本实例只留占位 */}
        {showWindowControls ? <WindowControls right={16} /> : null}
      </div>
    ) : null;

  const panelThreadId = getCurrentPanelThreadId();
  const threadTabs = useAllThreadTabs();

  return (
    // 宽屏 flush：左缘贴住聊天卡片（0 宽分隔条），去掉左描边和左侧圆角，
    // 用左侧阴影做分隔；窄屏浮层仍保留完整卡片描边 + 圆角
    <div
      ref={shellRef}
      className={cn(
        "bg-background flex h-full min-w-0 flex-col overflow-hidden",
        flush
          ? "rounded-r-lg border-y border-r border-border/60"
          : "rounded-lg border border-border/60",
      )}
    >
      {tabs.length > 0 ? (
        <TabBar tabs={tabs} activeId={activeId} actions={barActions} />
      ) : (
        // 无标签时不渲染标签条:默认即「新标签页」空态(搜索/URL 框 + 打开卡片,
        // Codex 同形)，但顶栏（拖拽区 + "+"新标签菜单 + 右缘动作）常驻——
        // 零标签也能直接开标签/插件面板,不必先靠下方卡片
        <div
          data-drag-region={desktop ? "deep" : undefined}
          className="border-border/80 flex h-12 shrink-0 items-center justify-end gap-1 border-none pr-4"
        >
          <div
            className={cn(
              "flex items-center transition-opacity duration-150",
              barHidden && "pointer-events-none opacity-0",
            )}
          >
            <NewTabMenu />
          </div>
          {barActions}
        </div>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {/* 拖拽期间内容区宽定格在起始像素（contentFrozenPx）：外框与标签栏
            照常跟手，xterm/webview/diff 等内容在拖拽中零重排；松手后 base
            清空冻结值，内容一次落位 */}
        <div
          className="relative h-full min-w-0"
          style={
            contentFrozenPx !== null ? { width: contentFrozenPx } : undefined
          }
        >
          {/* 活动标签非浏览器/非 MCP App：照常渲染该标签内容（key=tab.id 重挂载，
              组件内状态标签私有；边界接管同一个 key——某个标签崩了只坏那一个）。
              MCP App 走下面的常驻 pane，避免切标签销毁 iframe。 */}
          {active && active.type !== "browser" && active.type !== "mcp-app" ? (
            <ErrorBoundary key={active.id} label={`面板标签「${tabTitle(active, t)}」`}>
              <TabContentView tab={active} />
            </ErrorBoundary>
          ) : null}
          {/* 常驻 MCP App pane：激活过一次就留在树上，切走只隐藏不卸载。
              与浏览器 pane 同款：非活动时绝对覆盖 + visibility 隐藏。 */}
          {tabs
            .filter(
              (tab) => tab.type === "mcp-app" && seenMcpTabsRef.current.has(tab.id),
            )
            .map((tab) => {
              const hidden = !active || active.id !== tab.id;
              return (
                <div
                  key={tab.id}
                  inert={hidden}
                  className={cn(
                    "h-full",
                    hidden && "invisible pointer-events-none absolute inset-0",
                  )}
                >
                  <ErrorBoundary label={`面板标签「${tabTitle(tab, t)}」`}>
                    <TabContentView tab={tab} />
                  </ErrorBoundary>
                </div>
              );
            })}
          {/* 常驻浏览器 pane（按会话保活）：会话桶里有浏览器标签就挂载，与它是否
              正在显示无关——后台会话的 agent 也要有 guest 可打。非当前显示时绝对
              覆盖 + visibility 隐藏（不销毁元素，guest 页面状态得以保留；切回即原
              样显示，无需重新加载）。保活上限与 LRU 驱逐见 panel-tabs 的保活台账 */}
          {threadTabs.slice().sort((a, b) => a.threadId.localeCompare(b.threadId)).flatMap(({ threadId, tabs: ownedTabs }) => {
            const selected = getPanelTabsFor(threadId).activeId;
            const browsers = ownedTabs.filter((tab) => tab.type === "browser" && isBrowserTabKept(tab.id));
            const target = browsers.find((tab) => tab.id === selected) ?? browsers[0];
            return browsers.map((tab) => {
              const hidden = threadId !== panelThreadId || active?.id !== tab.id;
              return (
                <div key={`${threadId}:${tab.id}`} inert={hidden} className={cn("h-full", hidden && "invisible pointer-events-none absolute inset-0")}>
                  <ErrorBoundary label="浏览器面板">
                    <BrowserView tab={tab} hidden={hidden} ownerThreadId={threadId}
                      selected={target?.id === tab.id} />
                  </ErrorBoundary>
                </div>
              );
            });
          })}
          {!active ? <EmptyTabsScreen /> : null}
        </div>
      </div>
    </div>
  );
};
