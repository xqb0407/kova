"use client";

/**
 * 【dev-preview】收件箱布局原型（静态数据，不接 sidecar）。
 *
 * 要验证的分工：侧栏选「队列」，列表选「哪一条」，主区读「这一条」。
 * - 侧栏只放队列目录 + 来源，不再塞搜索/筛选/刷新三行控件；
 * - 列表列 360px（可拖宽的位置留好了），阅读区吃满剩余宽度；
 * - 队列为空时列表列直接不渲染，主区只留一处空态；
 * - <1024：列表占满，点一条整页替换成详情（带返回），不做上下分栏。
 *
 * 访问：http://localhost:3000/dev-preview/inbox-proto
 */
import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Blocks,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  Database,
  GitPullRequest,
  Inbox as InboxIcon,
  MessageCircleQuestion,
  MonitorSmartphone,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  SquarePen,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { EmptyState } from "@/components/ui/empty-state";
import { InboxEmptyArt } from "@/components/ui/empty-illustrations";
import { cn } from "@/lib/utils";

type Kind = "approval" | "question" | "result";
type QueueId = "attention" | "history" | "archived";

type Item = {
  id: string;
  kind: Kind;
  title: string;
  source: string;
  project?: string;
  time: string;
  unread?: boolean;
  body: string[];
  action?: { primary: string; secondary?: string };
};

const QUEUES: { id: QueueId; label: string; count: number }[] = [
  { id: "attention", label: "待关注", count: 3 },
  { id: "history", label: "历史", count: 2 },
  { id: "archived", label: "已归档", count: 0 },
];

const SOURCES = [
  { id: "all", label: "全部", count: 5, icon: InboxIcon },
  { id: "task", label: "任务", count: 2, icon: CheckCircle2 },
  { id: "jira", label: "Jira", count: 2, icon: Blocks },
  { id: "github", label: "GitHub", count: 1, icon: GitPullRequest },
];

const ITEMS: Record<QueueId, Item[]> = {
  attention: [
    {
      id: "a1",
      kind: "approval",
      title: "删除 dist/ 并重新生成产物，继续吗？",
      source: "会话 · 扣瓦",
      project: "kova-electron",
      time: "2 分钟前",
      unread: true,
      body: [
        "构建脚本会先清空 dist/ 再重新生成。目录里有 3 个未提交的中间产物（source map 与类型声明），删除后需要重新生成。",
        "已确认这些文件不在 git 跟踪里。",
      ],
      action: { primary: "允许执行", secondary: "拒绝" },
    },
    {
      id: "a2",
      kind: "question",
      title: "KOVA-12 的错误日志要一起贴进 PR 描述吗？",
      source: "GitHub #88",
      project: "kova-electron",
      time: "10 分钟前",
      unread: true,
      body: [
        "PR 目前只写了修复思路。仓库约定：涉及回归的改动要在描述里附失败日志摘要。",
      ],
      action: { primary: "贴上去", secondary: "跳过" },
    },
    {
      id: "a3",
      kind: "result",
      title: "夜间回归跑完：3 个用例失败，已生成报告",
      source: "自动化 · 夜间回归",
      time: "1 小时前",
      body: [
        "失败集中在文件树拖拽与收件箱分页两处，报告里带了复现步骤与截图。",
        "需要你确认是先修回归还是继续手上的改动。",
      ],
      action: { primary: "打开报告" },
    },
  ],
  history: [
    {
      id: "h1",
      kind: "approval",
      title: "允许在 worktree 里执行 bun install",
      source: "会话 · 扣瓦",
      time: "昨天 18:42",
      body: ["依赖已安装，会话继续执行。"],
    },
    {
      id: "h2",
      kind: "result",
      title: "周报草稿已生成并发送",
      source: "自动化 · 周报",
      time: "周一 09:00",
      body: ["共 12 条事项，已归档到资料库。"],
    },
  ],
  archived: [],
};

const KIND_META: Record<Kind, { label: string; icon: typeof ShieldCheck; tone: string }> = {
  approval: { label: "审批", icon: ShieldCheck, tone: "text-foreground" },
  question: { label: "提问", icon: MessageCircleQuestion, tone: "text-foreground" },
  result: { label: "结果", icon: CheckCircle2, tone: "text-foreground" },
};

function Rail() {
  const top = [InboxIcon, SquarePen, Blocks, Database, MonitorSmartphone];
  const bottom = [BarChart3, Settings];
  return (
    <nav className="flex w-14 shrink-0 flex-col items-center gap-1 pt-1 pb-3">
      {top.map((Icon, index) => (
        <button
          key={index}
          type="button"
          aria-label={`导航 ${index + 1}`}
          className={cn(
            "grid size-9 place-items-center rounded-lg text-muted-foreground transition-colors",
            index === 0 ? "bg-selected text-foreground" : "hover:bg-hover hover:text-foreground",
          )}
        >
          <Icon className="size-[18px]" strokeWidth={1.75} />
        </button>
      ))}
      <div className="mt-auto flex flex-col gap-1">
        {bottom.map((Icon, index) => (
          <button
            key={index}
            type="button"
            aria-label={`工具 ${index + 1}`}
            className="text-muted-foreground hover:bg-hover hover:text-foreground grid size-9 place-items-center rounded-lg transition-colors"
          >
            <Icon className="size-[18px]" strokeWidth={1.75} />
          </button>
        ))}
      </div>
    </nav>
  );
}

function QueueSidebar({
  queue,
  onQueue,
  className,
}: {
  queue: QueueId;
  onQueue: (next: QueueId) => void;
  className?: string;
}) {
  const [source, setSource] = useState("all");
  return (
    <aside
      className={cn(
        "flex w-[18.25rem] shrink-0 flex-col border-r border-border/60",
        className,
      )}
    >
      <div className="flex h-12 shrink-0 items-center gap-2 px-4">
        <span className="text-sm font-semibold tracking-tight">收件箱</span>
        <span className="text-muted-foreground text-2xs">5 条待处理</span>
      </div>

      <div className="flex flex-col gap-1 px-3 pt-2">
        {QUEUES.map((entry) => {
          const active = queue === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              aria-current={active}
              onClick={() => onQueue(entry.id)}
              className={cn(
                "flex h-8 items-center gap-2 rounded-lg px-2.5 text-left text-ui transition-colors",
                active
                  ? "bg-selected text-foreground font-medium"
                  : "text-muted-foreground hover:bg-hover hover:text-foreground",
              )}
            >
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              <span className="text-muted-foreground text-2xs tabular-nums">
                {entry.count}
              </span>
            </button>
          );
        })}
      </div>

      <div className="border-border/60 mx-4 my-4 border-t" />

      <div className="px-3">
        <div className="text-muted-foreground px-2.5 pb-1.5 text-2xs">来源</div>
        {SOURCES.map((entry) => {
          const Icon = entry.icon;
          const active = source === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              aria-current={active}
              onClick={() => setSource(entry.id)}
              className={cn(
                "flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-ui transition-colors",
                active
                  ? "bg-selected text-foreground font-medium"
                  : "text-muted-foreground hover:bg-hover hover:text-foreground",
              )}
            >
              <Icon className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              <span className="text-muted-foreground text-2xs tabular-nums">
                {entry.count}
              </span>
            </button>
          );
        })}
      </div>

      <div className="mt-auto p-3">
        <button
          type="button"
          className="text-muted-foreground hover:bg-hover hover:text-foreground flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-ui transition-colors"
        >
          <Plus className="size-3.5" />
          管理来源
        </button>
      </div>
    </aside>
  );
}

function ListColumn({
  queue,
  items,
  activeId,
  onSelect,
  onSearch,
}: {
  queue: QueueId;
  items: Item[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onSearch?: () => void;
}) {
  const label = QUEUES.find((entry) => entry.id === queue)?.label ?? "收件箱";
  return (
    <div className="flex w-[clamp(20rem,26vw,26rem)] shrink-0 flex-col border-r border-border/60 max-[1023px]:w-full max-[1023px]:border-r-0">
      {/* 一行工具条：标题 + 只在需要时出现的图标；空队列不会渲染这一列 */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 px-4">
        <span className="text-sm font-semibold tracking-tight">{label}</span>
        <span className="text-muted-foreground text-2xs tabular-nums">
          {items.length}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <button
            type="button"
            aria-label="搜索"
            onClick={onSearch}
            className="text-muted-foreground hover:bg-hover hover:text-foreground grid size-7 place-items-center rounded-md transition-colors"
          >
            <Search className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="筛选"
            className="text-muted-foreground hover:bg-hover hover:text-foreground grid size-7 place-items-center rounded-md transition-colors"
          >
            <SlidersHorizontal className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="刷新"
            className="text-muted-foreground hover:bg-hover hover:text-foreground grid size-7 place-items-center rounded-md transition-colors"
          >
            <RefreshCw className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {items.map((item) => {
          const meta = KIND_META[item.kind];
          const Icon = meta.icon;
          const active = item.id === activeId;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active}
              onClick={() => onSelect(item.id)}
              className={cn(
                "group flex w-full flex-col gap-1.5 rounded-lg px-3 py-3 text-left transition-colors",
                active ? "bg-selected" : "hover:bg-hover",
              )}
            >
              <div className="flex items-start gap-2">
                <Icon
                  className={cn("mt-0.5 size-4 shrink-0", meta.tone)}
                  strokeWidth={1.75}
                />
                <span
                  className={cn(
                    "line-clamp-2 min-w-0 flex-1 text-ui leading-5",
                    item.unread ? "text-foreground font-medium" : "text-foreground/90",
                  )}
                >
                  {item.title}
                </span>
                {item.unread ? (
                  <span className="bg-foreground mt-1.5 size-1.5 shrink-0 rounded-full" />
                ) : null}
              </div>
              <div className="text-muted-foreground flex items-center gap-1.5 pl-6 text-2xs">
                <span className="truncate">{item.source}</span>
                {item.project ? (
                  <>
                    <span aria-hidden>·</span>
                    <span className="truncate">{item.project}</span>
                  </>
                ) : null}
                <span className="ml-auto shrink-0 tabular-nums">{item.time}</span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Detail({
  item,
  onBack,
  onClose,
}: {
  item: Item | null;
  onBack?: () => void;
  onClose?: () => void;
}) {
  if (!item) {
    return (
      <div className="flex min-w-0 flex-1 flex-col max-[1023px]:hidden">
        <EmptyState title="选择一条事项" description="左侧列表里点一条，详情会出现在这里。" />
      </div>
    );
  }
  const meta = KIND_META[item.kind];
  const Icon = meta.icon;
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 px-4">
        {onBack ? (
          <button
            type="button"
            onClick={onBack}
            className="text-muted-foreground hover:bg-hover hover:text-foreground -ml-1 flex h-7 items-center gap-1 rounded-md px-1.5 text-ui transition-colors max-[1023px]:flex hidden"
          >
            <ArrowLeft className="size-3.5" />
            返回
          </button>
        ) : null}
        <span className="text-muted-foreground flex items-center gap-1.5 text-2xs">
          <Icon className="size-3.5" strokeWidth={1.75} />
          {meta.label}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <button
            type="button"
            aria-label="标记已读"
            className="text-muted-foreground hover:bg-hover hover:text-foreground grid size-7 place-items-center rounded-md transition-colors"
          >
            <CheckCheck className="size-3.5" />
          </button>
          {onClose ? (
            <button
              type="button"
              aria-label="关闭详情"
              onClick={onClose}
              className="text-muted-foreground hover:bg-hover hover:text-foreground grid size-7 place-items-center rounded-md transition-colors"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[44rem] flex-col gap-5 px-8 py-8">
          <h1 className="text-lg font-semibold leading-7 tracking-tight">
            {item.title}
          </h1>
          <div className="text-muted-foreground flex items-center gap-2 text-2xs">
            <span>{item.source}</span>
            {item.project ? (
              <>
                <span aria-hidden>·</span>
                <span>{item.project}</span>
              </>
            ) : null}
            <span aria-hidden>·</span>
            <span className="tabular-nums">{item.time}</span>
          </div>

          <div className="flex flex-col gap-3 pt-1 text-ui leading-6 text-foreground/90">
            {item.body.map((paragraph, index) => (
              <p key={index}>{paragraph}</p>
            ))}
          </div>

          <div className="bg-muted/50 rounded-lg p-3">
            <div className="text-muted-foreground flex items-center gap-1.5 text-2xs">
              {item.kind === "approval" ? (
                <>
                  <ShieldCheck className="size-3.5" />
                  这是 agent 发起的一次审批，批准后会话会继续执行。
                </>
              ) : item.kind === "question" ? (
                <>
                  <MessageCircleQuestion className="size-3.5" />
                  回答会直接回到原会话，agent 会按你的选择继续。
                </>
              ) : (
                <>
                  <CheckCircle2 className="size-3.5" />
                  结果来自后台任务，处理完会进入历史。
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {item.action ? (
        <div className="border-border/60 flex shrink-0 items-center gap-2 border-t px-8 py-4">
          {item.action.secondary ? (
            <button
              type="button"
              className="text-muted-foreground hover:bg-hover hover:text-foreground ml-auto h-8 rounded-md px-3 text-ui transition-colors"
            >
              {item.action.secondary}
            </button>
          ) : null}
          <button
            type="button"
            className={cn(
              "bg-primary text-primary-foreground hover:bg-primary/80 h-8 rounded-md px-3 text-ui font-medium transition-colors",
              !item.action.secondary && "ml-auto",
            )}
          >
            {item.action.primary}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default function InboxProtoPage() {
  const [queue, setQueue] = useState<QueueId>("attention");
  const items = useMemo(() => ITEMS[queue], [queue]);
  const [activeId, setActiveId] = useState<string | null>("a1");
  const [narrowDetail, setNarrowDetail] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 899px)");
    const sync = () => setNarrow(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // 切队列时回到第一条（历史/已归档的 id 不同，不能沿用上一条）
  useEffect(() => {
    setActiveId(items[0]?.id ?? null);
    setNarrowDetail(false);
  }, [items]);

  const active = items.find((item) => item.id === activeId) ?? null;
  const emptyQueue = items.length === 0;

  return (
    <div className="flex h-dvh flex-col bg-[var(--shell-veil)] text-foreground">
      {/* 窗口顶条：原型里只保留拖拽带语义 */}
      <div className="flex h-11 shrink-0 items-center gap-3 px-3">
        <div className="flex items-center gap-2">
          <span className="size-3 rounded-full bg-[#ff5f57]" />
          <span className="size-3 rounded-full bg-[#febc2e]" />
          <span className="size-3 rounded-full bg-[#28c840]" />
        </div>
        <div className="flex items-center gap-0.5 pl-2">
          <button
            type="button"
            aria-label="后退"
            className="text-muted-foreground grid size-7 place-items-center rounded-md hover:bg-hover"
          >
            <ArrowLeft className="size-4" />
          </button>
          <button
            type="button"
            aria-label="前进"
            className="text-muted-foreground/50 grid size-7 place-items-center rounded-md"
          >
            <ArrowRight className="size-4" />
          </button>
        </div>
        <span className="text-sm font-semibold tracking-tight">收件箱</span>
        <span
          className="text-muted-foreground rounded-full border border-border/60 px-2 py-0.5 text-2xs"
          title="缩窄窗口 <1024 试整页替换；切到「已归档」看空态"
        >
          布局原型
        </span>
        <button
          type="button"
          className="text-muted-foreground hover:bg-hover hover:text-foreground ml-auto grid size-7 place-items-center rounded-md"
          aria-label="打开队列目录"
          onClick={() => {
            if (narrow) setDrawerOpen(true);
          }}
        >
          <ChevronRight className="size-4 rotate-180" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 pr-2 pb-2">
        <Rail />
        <div className="relative flex min-w-0 flex-1 overflow-hidden rounded-3xl border border-border/60 bg-background">
          <QueueSidebar
            queue={queue}
            onQueue={setQueue}
            className="max-[899px]:hidden"
          />

          {/* <900：队列目录收进抽屉，从顶条右侧按钮打开 */}
          {drawerOpen && narrow ? (
            <div className="absolute inset-0 z-30 flex">
              <button
                type="button"
                aria-label="关闭队列目录"
                className="bg-foreground/10 absolute inset-0"
                onClick={() => setDrawerOpen(false)}
              />
              <QueueSidebar
                queue={queue}
                onQueue={(next) => {
                  setQueue(next);
                  setDrawerOpen(false);
                }}
                className="relative z-10 h-full bg-background shadow-xl"
              />
            </div>
          ) : null}

          {emptyQueue ? (
            <div className="flex min-w-0 flex-1 flex-col">
              <EmptyState
                size="panel"
                illustration={<InboxEmptyArt className="w-56" />}
                title="这里还没有归档的条目"
                description="归档的条目会留在这里，随时可以恢复或删除。"
                action={
                  <button
                    type="button"
                    className="text-muted-foreground hover:bg-hover hover:text-foreground h-8 rounded-md px-3 text-ui transition-colors"
                    onClick={() => setQueue("attention")}
                  >
                    回到待关注
                  </button>
                }
              />
            </div>
          ) : (
            <>
              <div
                className={cn(
                  "flex min-w-0 flex-1",
                  narrowDetail && "max-[1023px]:hidden",
                )}
              >
                <ListColumn
                  queue={queue}
                  items={items}
                  activeId={activeId}
                  onSelect={(id) => {
                    setActiveId(id);
                    setNarrowDetail(true);
                  }}
                />
                <Detail item={active} />
              </div>
              {narrowDetail ? (
                <div className="hidden min-w-0 flex-1 max-[1023px]:flex">
                  <Detail
                    item={active}
                    onBack={() => setNarrowDetail(false)}
                  />
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>

    </div>
  );
}
