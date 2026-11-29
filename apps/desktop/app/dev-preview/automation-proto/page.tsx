"use client";

/**
 * 【dev-preview】自动化布局原型（静态数据，不接 sidecar）。
 *
 * 两栏：侧栏 = 任务列表（搜索/新建/启停都在行上），主区 = 直接可编辑的
 * 表单。不复制收件箱的「目录 + 列表 + 详情」三层——自动化的分类很少，
 * 任务本身就是要编辑的对象，点开即改，不该再隔一层只读详情。
 *
 * 访问：http://localhost:3000/dev-preview/automation-proto
 */
import {
  ActivityIcon,
  AlarmClockIcon,
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Blocks,
  CalendarClockIcon,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClockIcon,
  CpuIcon,
  Database,
  FileChartColumnIcon,
  FolderIcon,
  HistoryIcon,
  Inbox as InboxIcon,
  Link as LinkIcon,
  MessageSquareIcon,
  MonitorSmartphone,
  PlayIcon,
  Plus,
  RadarIcon,
  SearchIcon,
  Settings,
  ShieldCheckIcon,
  SparklesIcon,
  SquarePen,
  SunriseIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";

type Trigger = {
  id: string;
  kind: "schedule" | "webhook" | "connector";
  title: string;
  detail: string;
  meta?: string;
  enabled: boolean;
};

type Task = {
  id: string;
  name: string;
  prompt: string;
  when: string;
  cadence: string;
  enabled: boolean;
  error?: boolean;
  nextRun?: string;
  lastRun?: string;
  runCount: number;
  model: string;
  toolPolicy: string;
  workspace: string;
  timeout: string;
  history: { id: string; at: string; status: "ok" | "fail"; duration: string; note: string }[];
};

const TASKS: Task[] = [
  {
    id: "t1",
    name: "每日晨报",
    prompt:
      "汇总今天的日程、未读收件箱与仓库动态，生成一份不超过 400 字的晨报，按「今日重点 / 待处理 / 风险」三段输出。",
    when: "每天 08:30",
    cadence: "0 8 * * *",
    enabled: true,
    nextRun: "明天 08:30",
    lastRun: "今天 08:30",
    runCount: 23,
    model: "跟随默认模型",
    toolPolicy: "只读",
    workspace: "~/work/kova-electron",
    timeout: "10 分钟",
    history: [
      { id: "h1", at: "今天 08:30", status: "ok", duration: "42s", note: "12 条要点，已投递到收件箱" },
      { id: "h2", at: "昨天 08:30", status: "ok", duration: "38s", note: "11 条要点，已投递到收件箱" },
      { id: "h3", at: "周三 08:30", status: "fail", duration: "1m 06s", note: "GitHub 令牌失效，已跳过仓库动态" },
    ],
  },
  {
    id: "t2",
    name: "每周周报草稿",
    prompt:
      "回顾本周的会话、提交与自动化运行记录，按项目分组起草周报；每条结论附上来源链接，不要编造未发生的改动。",
    when: "每周五 17:00",
    cadence: "0 17 * * 5",
    enabled: true,
    nextRun: "周五 17:00",
    lastRun: "上周五 17:00",
    runCount: 6,
    model: "跟随默认模型",
    toolPolicy: "工作区可写",
    workspace: "~/work/kova-electron",
    timeout: "20 分钟",
    history: [
      { id: "h4", at: "上周五 17:00", status: "ok", duration: "2m 10s", note: "草稿已写入资料库" },
      { id: "h5", at: "两周前 17:00", status: "ok", duration: "1m 54s", note: "草稿已写入资料库" },
    ],
  },
  {
    id: "t3",
    name: "仓库每日体检",
    prompt: "跑一遍测试与构建，汇总失败项并给出最可能的根因；不要自动修复。",
    when: "每天 09:00",
    cadence: "0 9 * * *",
    enabled: true,
    error: true,
    nextRun: "明天 09:00",
    lastRun: "今天 09:00",
    runCount: 14,
    model: "跟随默认模型",
    toolPolicy: "工作区可写",
    workspace: "~/work/kova-electron",
    timeout: "30 分钟",
    history: [
      { id: "h6", at: "今天 09:00", status: "fail", duration: "8m 22s", note: "bun test 超时，3 个用例未结束" },
      { id: "h7", at: "昨天 09:00", status: "ok", duration: "6m 05s", note: "全部通过" },
    ],
  },
  {
    id: "t4",
    name: "清理下载目录",
    prompt: "把 30 天前的安装包与压缩包移入回收站，保留 recent/ 下的文件。",
    when: "每 2 小时",
    cadence: "2h",
    enabled: false,
    lastRun: "昨天 18:00",
    runCount: 41,
    model: "跟随默认模型",
    toolPolicy: "完全访问",
    workspace: "~/Downloads",
    timeout: "5 分钟",
    history: [
      { id: "h8", at: "昨天 18:00", status: "ok", duration: "6s", note: "移入回收站 4 项" },
    ],
  },
  {
    id: "t5",
    name: "依赖升级检查",
    prompt: "检查依赖的可用升级，列出 breaking change 与影响范围，不要直接改 package.json。",
    when: "每周一 10:00",
    cadence: "0 10 * * 1",
    enabled: true,
    nextRun: "周一 10:00",
    lastRun: "本周一 10:00",
    runCount: 4,
    model: "跟随默认模型",
    toolPolicy: "只读",
    workspace: "~/work/kova-electron",
    timeout: "15 分钟",
    history: [
      { id: "h9", at: "本周一 10:00", status: "ok", duration: "1m 12s", note: "发现 3 个 minor 升级" },
    ],
  },
];

type Template = {
  id: string;
  name: string;
  description: string;
  prompt: string;
  when: string;
  cadence: string;
  icon: typeof CalendarClockIcon;
};

/** 与 sidecar automation_templates 同口径的五张预置模板 */
const TEMPLATES: Template[] = [
  {
    id: "tpl-daily-briefing",
    name: "每日晨报",
    description: "每天早上汇总日程、未读与仓库动态",
    prompt: "汇总今天的日程、未读收件箱与仓库动态，生成晨报。",
    when: "每天 08:30",
    cadence: "0 8 * * *",
    icon: SunriseIcon,
  },
  {
    id: "tpl-weekly-report",
    name: "每周周报",
    description: "周五回顾一周工作，起草周报",
    prompt: "回顾本周的会话、提交与自动化运行记录，起草周报。",
    when: "每周五 17:00",
    cadence: "0 17 * * 5",
    icon: FileChartColumnIcon,
  },
  {
    id: "tpl-repo-check",
    name: "仓库每日体检",
    description: "跑测试与构建，汇总失败项",
    prompt: "跑一遍测试与构建，汇总失败项并给出最可能的根因。",
    when: "每天 09:00",
    cadence: "0 9 * * *",
    icon: ActivityIcon,
  },
  {
    id: "tpl-watch-scan",
    name: "变更巡检",
    description: "定时扫一遍关注的仓库与订阅源",
    prompt: "巡检关注的仓库与订阅源，列出需要跟进的变更。",
    when: "每 6 小时",
    cadence: "6h",
    icon: RadarIcon,
  },
  {
    id: "tpl-one-off",
    name: "定时提醒",
    description: "指定时刻执行一次，用于一次性任务",
    prompt: "到点执行一次，把结果投递到收件箱。",
    when: "指定时刻",
    cadence: "once",
    icon: AlarmClockIcon,
  },
];

/** 每个任务的触发器列表：定时 / Webhook / 平台事项可以同时挂在一个任务上 */
const TRIGGERS: Record<string, Trigger[]> = {
  t1: [
    { id: "tr1", kind: "schedule", title: "定时", detail: "每天 08:30", meta: "0 8 * * *", enabled: true },
    {
      id: "tr2",
      kind: "webhook",
      title: "Webhook",
      detail: "POST https://127.0.0.1:7788/hooks/inbox-9f2c",
      meta: "HMAC 签名",
      enabled: true,
    },
    { id: "tr3", kind: "connector", title: "平台事项", detail: "GitHub · 新指派", meta: "全部仓库", enabled: false },
  ],
  t2: [{ id: "tr4", kind: "schedule", title: "定时", detail: "每周五 17:00", meta: "0 17 * * 5", enabled: true }],
  t3: [
    { id: "tr5", kind: "schedule", title: "定时", detail: "每天 09:00", meta: "0 9 * * *", enabled: true },
    { id: "tr6", kind: "connector", title: "平台事项", detail: "GitHub · 检查失败", meta: "全部仓库", enabled: true },
  ],
  t4: [{ id: "tr7", kind: "schedule", title: "定时", detail: "每 2 小时", meta: "2h", enabled: true }],
  t5: [{ id: "tr8", kind: "schedule", title: "定时", detail: "每周一 10:00", meta: "0 10 * * 1", enabled: true }],
};

function Rail() {
  const top = [InboxIcon, SquarePen, Blocks, Database, CalendarClockIcon];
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
            index === 4 ? "bg-selected text-foreground" : "hover:bg-hover hover:text-foreground",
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

function Switch({
  on,
  onChange,
  label,
  size = "sm",
}: {
  on: boolean;
  onChange: () => void;
  label: string;
  size?: "sm" | "md";
}) {
  const small = size === "sm";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onChange}
      className={cn(
        "relative shrink-0 rounded-full transition-colors",
        small ? "h-4 w-7" : "h-5 w-9",
        on ? "bg-primary" : "bg-muted-foreground/30",
      )}
    >
      <span
        className={cn(
          "bg-background absolute rounded-full transition-transform",
          small ? "top-0.5 left-0.5 size-3" : "top-0.5 left-0.5 size-4",
          on && (small ? "translate-x-3" : "translate-x-4"),
        )}
      />
    </button>
  );
}

function NewTaskPane({
  onBlank,
  onChat,
  onTemplate,
}: {
  onBlank: () => void;
  onChat: () => void;
  onTemplate: (template: Template) => void;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 px-4">
        <span className="text-sm font-semibold tracking-tight">新建定时任务</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[44rem] flex-col gap-6 px-8 py-6">
          <p className="text-muted-foreground text-ui leading-6">
            到点后 Agent 会在独立会话里执行这条指令；也可以回到对话里让它帮你建。
          </p>

          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={onBlank}
              className="border-border/60 hover:bg-hover flex items-start gap-3 rounded-xl border p-4 text-left transition-colors"
            >
              <span className="bg-muted text-muted-foreground grid size-8 shrink-0 place-items-center rounded-lg">
                <Plus className="size-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-ui font-medium">手动创建</span>
                <span className="text-muted-foreground block text-2xs leading-5">
                  自己写执行指令，选好运行频率
                </span>
              </span>
            </button>
            <button
              type="button"
              onClick={onChat}
              className="border-border/60 hover:bg-hover flex items-start gap-3 rounded-xl border p-4 text-left transition-colors"
            >
              <span className="bg-muted text-muted-foreground grid size-8 shrink-0 place-items-center rounded-lg">
                <MessageSquareIcon className="size-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-ui font-medium">会话创建</span>
                <span className="text-muted-foreground block text-2xs leading-5">
                  回到对话，直接让 Agent 帮你建
                </span>
              </span>
            </button>
          </div>

          <section className="flex flex-col gap-2">
            <h2 className="text-muted-foreground text-2xs">或者从模板开始</h2>
            <div className="grid grid-cols-2 gap-3">
              {TEMPLATES.map((template) => {
                const Icon = template.icon;
                return (
                  <button
                    key={template.id}
                    type="button"
                    onClick={() => onTemplate(template)}
                    className="border-border/60 hover:bg-hover flex items-start gap-3 rounded-xl border p-3.5 text-left transition-colors"
                  >
                    <span className="bg-muted text-muted-foreground grid size-8 shrink-0 place-items-center rounded-lg">
                      <Icon className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2">
                        <span className="text-ui font-medium">{template.name}</span>
                        <span className="text-muted-foreground ml-auto shrink-0 text-2xs tabular-nums">
                          {template.when}
                        </span>
                      </span>
                      <span className="text-muted-foreground mt-0.5 block text-2xs leading-5">
                        {template.description}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

export default function AutomationProtoPage() {
  const [tasks, setTasks] = useState(TASKS);
  const [activeId, setActiveId] = useState("t1");
  const [view, setView] = useState<"form" | "new">("form");
  /** 非空 = 正在新建（草稿），表单用它而不是选中任务 */
  const [draft, setDraft] = useState<Task | null>(null);
  /** 触发器按任务 id 存：一个任务可以同时挂定时 / Webhook / 平台事项 */
  const [triggers, setTriggers] = useState<Record<string, Trigger[]>>(TRIGGERS);
  const [addTriggerOpen, setAddTriggerOpen] = useState(false);

  const active = tasks.find((task) => task.id === activeId) ?? tasks[0];
  const creating = draft !== null;
  const editing = draft ?? active;
  const editingTriggers = triggers[editing.id] ?? [];

  const toggleTrigger = (id: string) =>
    setTriggers((prev) => ({
      ...prev,
      [editing.id]: (prev[editing.id] ?? []).map((trigger) =>
        trigger.id === id ? { ...trigger, enabled: !trigger.enabled } : trigger,
      ),
    }));
  const addTrigger = (kind: Trigger["kind"]) => {
    const preset: Record<Trigger["kind"], Trigger> = {
      schedule: { id: `tr-${Date.now()}`, kind, title: "定时", detail: "每天 09:00", meta: "0 9 * * *", enabled: true },
      webhook: { id: `tr-${Date.now()}`, kind, title: "Webhook", detail: "保存后生成 URL 与密钥", meta: "HMAC", enabled: true },
      connector: { id: `tr-${Date.now()}`, kind, title: "平台事项", detail: "选择平台与来源", meta: "", enabled: true },
    };
    setTriggers((prev) => ({ ...prev, [editing.id]: [...(prev[editing.id] ?? []), preset[kind]] }));
    setAddTriggerOpen(false);
  };

  const toggle = (id: string) =>
    setTasks((prev) =>
      prev.map((task) => (task.id === id ? { ...task, enabled: !task.enabled } : task)),
    );

  const openTask = (id: string) => {
    setDraft(null);
    setActiveId(id);
    setView("form");
  };
  const openNew = () => {
    setDraft(null);
    setView("new");
  };
  const startBlank = () => {
    setDraft({
      id: "draft",
      name: "",
      prompt: "",
      when: "每天 08:30",
      cadence: "0 8 * * *",
      enabled: true,
      runCount: 0,
      model: "跟随默认模型",
      toolPolicy: "只读",
      workspace: "~/work/kova-electron",
      timeout: "10 分钟",
      history: [],
    });
    setTriggers((prev) => ({
      ...prev,
      draft: [
        { id: "tr-draft", kind: "schedule", title: "定时", detail: "每天 08:30", meta: "0 8 * * *", enabled: true },
      ],
    }));
    setView("form");
  };
  const startFromTemplate = (template: Template) => {
    setDraft({
      id: "draft",
      name: template.name,
      prompt: template.prompt,
      when: template.when,
      cadence: template.cadence,
      enabled: true,
      runCount: 0,
      model: "跟随默认模型",
      toolPolicy: "只读",
      workspace: "~/work/kova-electron",
      timeout: "10 分钟",
      history: [],
    });
    setTriggers((prev) => ({
      ...prev,
      draft: [
        {
          id: "tr-draft",
          kind: "schedule",
          title: "定时",
          detail: template.when,
          meta: template.cadence,
          enabled: true,
        },
      ],
    }));
    setView("form");
  };

  return (
    <div className="flex h-dvh flex-col bg-[var(--shell-veil)] text-foreground">
      <div className="flex h-11 shrink-0 items-center gap-3 px-3">
        <div className="flex items-center gap-2">
          <span className="size-3 rounded-full bg-[#ff5f57]" />
          <span className="size-3 rounded-full bg-[#febc2e]" />
          <span className="size-3 rounded-full bg-[#28c840]" />
        </div>
        <div className="flex items-center gap-0.5 pl-2">
          <button type="button" aria-label="后退" className="text-muted-foreground grid size-7 place-items-center rounded-md hover:bg-hover">
            <ArrowLeft className="size-4" />
          </button>
          <button type="button" aria-label="前进" className="text-muted-foreground/50 grid size-7 place-items-center rounded-md">
            <ArrowRight className="size-4" />
          </button>
        </div>
        <span className="text-muted-foreground rounded-full border border-border/60 px-2 py-0.5 text-2xs">
          布局原型
        </span>
        <button
          type="button"
          className="text-muted-foreground hover:bg-hover hover:text-foreground ml-auto grid size-7 place-items-center rounded-md"
          aria-label="收起侧边栏"
        >
          <ChevronRight className="size-4 rotate-180" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 pr-2 pb-2">
        <Rail />
        <div className="flex min-w-0 flex-1 overflow-hidden rounded-3xl border border-border/60 bg-background">
          {/* 侧栏：任务列表本身 */}
          <aside className="flex w-[18.25rem] shrink-0 flex-col border-r border-border/60">
            <div className="flex h-11 shrink-0 items-center gap-1 px-3">
              <span className="text-sm font-semibold tracking-tight">自动化</span>
              <button
                type="button"
                onClick={openNew}
                className="hover:bg-hover text-muted-foreground ml-auto grid size-7 place-items-center rounded-md"
                aria-label="新建定时任务"
              >
                <Plus className="size-4" />
              </button>
            </div>

            <div className="shrink-0 px-3 pb-2">
              <div className="border-border/60 bg-background relative flex h-7 items-center rounded-lg border px-2">
                <SearchIcon className="text-muted-foreground pointer-events-none absolute left-2 size-3.5" />
                <input
                  placeholder="搜索任务名称/指令…"
                  aria-label="搜索任务"
                  className="text-foreground placeholder:text-muted-foreground h-7 w-full min-w-0 bg-transparent pr-2 pl-6 text-xs outline-none"
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
              {tasks.map((task) => {
                const on = !creating && view === "form" && task.id === active?.id;
                return (
                  <div
                    key={task.id}
                    className={cn(
                      "flex items-start gap-2 rounded-lg px-2.5 py-2.5 transition-colors",
                      on ? "bg-selected" : "hover:bg-hover",
                    )}
                  >
                    <button
                      type="button"
                      aria-current={on}
                      onClick={() => openTask(task.id)}
                      className="flex min-w-0 flex-1 flex-col gap-1 text-left"
                    >
                      <span className="flex items-center gap-1.5">
                        <span
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            task.error
                              ? "bg-destructive"
                              : task.enabled
                                ? "bg-emerald-500"
                                : "bg-muted-foreground/40",
                          )}
                        />
                        <span className="truncate text-ui font-medium">{task.name}</span>
                      </span>
                      <span className="text-muted-foreground flex items-center gap-1.5 pl-3 text-2xs">
                        {task.enabled ? `下次 ${task.nextRun ?? "—"}` : "已暂停"}
                      </span>
                    </button>
                    <Switch
                      on={task.enabled}
                      onChange={() => toggle(task.id)}
                      label={`${task.enabled ? "暂停" : "启用"} ${task.name}`}
                    />
                  </div>
                );
              })}
            </div>

            <div className="shrink-0 p-2">
              <button
                type="button"
                onClick={openNew}
                className="text-muted-foreground hover:bg-hover hover:text-foreground flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-ui transition-colors"
              >
                <Plus className="size-3.5" />
                从模板新建
              </button>
            </div>
          </aside>

          {view === "new" ? (
            <NewTaskPane
              onBlank={startBlank}
              onChat={() => undefined}
              onTemplate={startFromTemplate}
            />
          ) : (
          /* 主区：直接编辑 */
          <div className="flex min-w-0 flex-1 flex-col">
            {/* 顶条与表单同一列宽：整页只有一条竖向对齐线，不留"右边按钮贴边、
                表单居中"的错位 */}
            <div className="flex h-11 shrink-0 items-center">
              <div className="mx-auto flex w-full max-w-[44rem] items-center gap-2 px-8">
                <span className="text-muted-foreground flex items-center gap-1.5 text-2xs">
                  {creating ? (
                    <>
                      <SparklesIcon className="size-3.5" />
                      新任务（未保存）
                    </>
                  ) : (
                    <>
                      <ClockIcon className="size-3.5" />
                      {editing.enabled ? "运行中" : "已暂停"}
                      <span aria-hidden>·</span>
                      {editingTriggers.length} 个触发器
                      {editing.error ? (
                        <span className="text-destructive flex items-center gap-1">
                          <span aria-hidden>·</span>
                          上次失败
                        </span>
                      ) : null}
                    </>
                  )}
                </span>
                <div className="ml-auto flex items-center gap-1">
                  {creating ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setView("new")}
                        className="text-muted-foreground hover:bg-hover flex h-7 items-center gap-1 rounded-md px-2 text-ui"
                      >
                        <ChevronLeft className="size-3.5" />
                        模板
                      </button>
                      <button
                        type="button"
                        className="bg-primary text-primary-foreground hover:bg-primary/80 h-7 rounded-md px-2.5 text-ui font-medium"
                      >
                        创建
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="text-muted-foreground hover:bg-hover flex h-7 items-center gap-1 rounded-md px-2 text-ui"
                      >
                        <PlayIcon className="size-3.5" />
                        立即运行
                      </button>
                      <button
                        type="button"
                        className="text-muted-foreground hover:bg-hover grid size-7 place-items-center rounded-md"
                        aria-label="删除任务"
                      >
                        <Trash2Icon className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        className="bg-primary text-primary-foreground hover:bg-primary/80 h-7 rounded-md px-2.5 text-ui font-medium"
                      >
                        保存
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto flex max-w-[44rem] flex-col gap-6 px-8 py-6">
                <div className="flex items-center gap-3">
                  <input
                    defaultValue={editing.name}
                    aria-label="任务名称"
                    className="text-foreground min-w-0 flex-1 bg-transparent text-xl font-semibold tracking-tight outline-none"
                  />
                  <Switch
                    on={editing.enabled}
                    onChange={() => toggle(editing.id)}
                    label={`${editing.enabled ? "暂停" : "启用"} ${editing.name}`}
                    size="md"
                  />
                </div>

                <section className="flex flex-col gap-2">
                  <div className="flex items-baseline gap-2">
                    <h2 className="text-muted-foreground text-2xs">触发器</h2>
                    <span className="text-muted-foreground text-2xs">
                      定时、Webhook、平台事项可以同时挂在一个任务上
                    </span>
                  </div>

                  <div className="divide-border/60 flex flex-col divide-y rounded-lg border border-border/60">
                    {editingTriggers.map((trigger) => {
                      const Icon =
                        trigger.kind === "webhook"
                          ? LinkIcon
                          : trigger.kind === "connector"
                            ? Blocks
                            : CalendarClockIcon;
                      return (
                        <div key={trigger.id} className="flex items-center gap-2.5 px-3 py-2.5">
                          <Icon className="text-muted-foreground size-3.5 shrink-0" />
                          <span className="shrink-0 text-ui font-medium">{trigger.title}</span>
                          <span className="text-muted-foreground min-w-0 flex-1 truncate text-2xs">
                            {trigger.detail}
                          </span>
                          {trigger.meta ? (
                            <code className="bg-muted/60 text-muted-foreground hidden shrink-0 rounded px-1.5 py-0.5 text-3xs tabular-nums sm:inline">
                              {trigger.meta}
                            </code>
                          ) : null}
                          {trigger.kind === "webhook" ? (
                            <button
                              type="button"
                              className="text-muted-foreground hover:bg-hover hover:text-foreground shrink-0 rounded px-1.5 py-0.5 text-2xs"
                            >
                              复制 URL
                            </button>
                          ) : null}
                          <Switch
                            on={trigger.enabled}
                            onChange={() => toggleTrigger(trigger.id)}
                            label={`${trigger.enabled ? "停用" : "启用"}${trigger.title}触发器`}
                          />
                        </div>
                      );
                    })}
                    {editingTriggers.length === 0 ? (
                      <p className="text-muted-foreground px-3 py-3 text-2xs">
                        还没有触发器：加一个定时或 Webhook，任务才会被触发。
                      </p>
                    ) : null}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setAddTriggerOpen((open) => !open)}
                      className="text-muted-foreground hover:bg-hover hover:text-foreground flex h-7 items-center gap-1 rounded-md px-2 text-ui"
                    >
                      <Plus className="size-3.5" />
                      添加触发器
                    </button>
                    {editingTriggers.some((trigger) => trigger.kind === "webhook") ? (
                      <button
                        type="button"
                        className="text-muted-foreground hover:bg-hover hover:text-foreground flex h-7 items-center gap-1 rounded-md px-2 text-ui"
                      >
                        <ShieldCheckIcon className="size-3.5" />
                        重置 Webhook 密钥
                      </button>
                    ) : null}
                    <span className="text-muted-foreground ml-auto text-2xs">
                      上次 {editing.lastRun ?? "从未运行"} · 共 {editing.runCount} 次
                    </span>
                  </div>

                  {addTriggerOpen ? (
                    <div className="bg-muted/40 flex flex-wrap items-center gap-1.5 rounded-lg p-2">
                      {[
                        { kind: "schedule" as const, icon: CalendarClockIcon, label: "定时" },
                        { kind: "webhook" as const, icon: LinkIcon, label: "Webhook" },
                        { kind: "connector" as const, icon: Blocks, label: "平台事项" },
                      ].map((option) => {
                        const Icon = option.icon;
                        return (
                          <button
                            key={option.kind}
                            type="button"
                            onClick={() => addTrigger(option.kind)}
                            className="border-border/60 bg-background hover:bg-hover flex h-7 items-center gap-1.5 rounded-md border px-2 text-ui"
                          >
                            <Icon className="size-3.5" />
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </section>

                <section className="flex flex-col gap-2">
                  <div className="flex items-baseline gap-2">
                    <h2 className="text-muted-foreground text-2xs">指令</h2>
                    <span className="text-muted-foreground text-2xs">
                      无人值守运行，按这条提示词投给 agent
                    </span>
                  </div>
                  <textarea
                    defaultValue={editing.prompt}
                    rows={4}
                    aria-label="执行指令"
                    className="border-border/60 bg-background text-foreground w-full resize-none rounded-lg border px-3 py-2 text-ui leading-6 outline-none focus:border-ring/60 focus:ring-2 focus:ring-ring/20"
                  />
                </section>

                <section className="flex flex-col gap-2">
                  <h2 className="text-muted-foreground text-2xs">运行设置</h2>
                  <div className="grid grid-cols-2 gap-3">
                    {[
                      { icon: CpuIcon, label: "模型", value: editing.model },
                      { icon: ShieldCheckIcon, label: "工具权限", value: editing.toolPolicy },
                      { icon: FolderIcon, label: "工作目录", value: editing.workspace },
                      { icon: ClockIcon, label: "超时", value: editing.timeout },
                    ].map((row) => {
                      const Icon = row.icon;
                      return (
                        <button
                          key={row.label}
                          type="button"
                          className="border-border/60 hover:bg-hover flex min-w-0 items-center gap-2 rounded-lg border px-2.5 py-2 text-left"
                        >
                          <Icon className="text-muted-foreground size-3.5 shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="text-muted-foreground block text-2xs">{row.label}</span>
                            <span className="block truncate text-ui">{row.value}</span>
                          </span>
                          <ChevronRight className="text-muted-foreground ml-auto size-3 shrink-0 rotate-90" />
                        </button>
                      );
                    })}
                  </div>
                </section>

                {editing.history.length > 0 ? (
                <section className="flex flex-col gap-2">
                  <h2 className="text-muted-foreground flex items-center gap-1.5 text-2xs">
                    <HistoryIcon className="size-3.5" />
                    运行历史
                  </h2>
                  <div className="divide-border/60 flex flex-col divide-y rounded-lg border border-border/60">
                    {editing.history.map((run) => (
                      <div key={run.id} className="flex items-start gap-2.5 px-3 py-2.5">
                        {run.status === "ok" ? (
                          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-500" />
                        ) : (
                          <XCircleIcon className="text-destructive mt-0.5 size-3.5 shrink-0" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 text-ui">
                            <span className="tabular-nums">{run.at}</span>
                            <span className="text-muted-foreground text-2xs tabular-nums">
                              {run.duration}
                            </span>
                          </div>
                          <p className="text-muted-foreground text-2xs leading-5">{run.note}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
                ) : (
                  <p className="text-muted-foreground text-2xs">
                    这个任务还没有运行记录；保存后可以先点「立即运行」试一次。
                  </p>
                )}
              </div>
            </div>
          </div>
          )}
        </div>
      </div>
    </div>
  );
}
