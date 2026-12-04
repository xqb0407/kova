/**
 * /dev-preview/resident-agent 的纯 mock 数据。
 *
 * 只服务视觉与交互校对：没有 IPC、没有 sidecar，所有会话/记忆/习惯都是
 * 静态数据；正式实现见 docs/agents/resident-agent-implementation.md。
 */

export type AgentStatus = "working" | "idle" | "needs-you";
export type PreviewView = "chat" | "memory" | "habits" | "settings";

export type MockProject = {
  id: string;
  name: string;
  initial: string;
  /** 完整字面量，Tailwind 才能扫到 */
  color: string;
};

export const PROJECTS: Record<string, MockProject> = {
  kova: {
    id: "kova",
    name: "kova-electron",
    initial: "K",
    color: "bg-orange-500/15 text-orange-600 dark:text-orange-400",
  },
  docs: {
    id: "docs",
    name: "kova-docs",
    initial: "D",
    color: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  },
  marketing: {
    id: "marketing",
    name: "marketing-site",
    initial: "M",
    color: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  },
  infra: {
    id: "infra",
    name: "infra-tools",
    initial: "I",
    color: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  },
};

export type DispatchSession = {
  id: string;
  title: string;
  project: string;
  status: "running" | "done" | "failed";
  meta: string;
  detail: string;
};

export type ChatBlock =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string; bullets?: string[] }
  | {
      id: string;
      kind: "dispatch";
      title: string;
      note?: string;
      sessions: DispatchSession[];
    }
  | {
      id: string;
      kind: "habit";
      name: string;
      at: string;
      text: string;
      outcome: "posted" | "quiet";
    }
  | {
      id: string;
      kind: "completion";
      title: string;
      duration: string;
      text: string;
      status: "done" | "failed";
    }
  | {
      id: string;
      kind: "artifact";
      title: string;
      meta: string;
      text: string;
    }
  | {
      id: string;
      kind: "approval";
      title: string;
      text: string;
      detail: string;
    };

export type MemoryFact = {
  id: string;
  date: string;
  text: string;
  tags: string[];
  until?: string;
  struck?: boolean;
};

export type MemoryTopic = {
  name: string;
  lines: number;
  updated: string;
};

export type HabitOutcome = "posted" | "quiet" | "failed" | "never";

export type Habit = {
  id: string;
  name: string;
  schedule: string;
  enabled: boolean;
  last: string;
  next: string;
  outcome: HabitOutcome;
  error?: string;
};

export type Activity = {
  id: string;
  kind: "dispatch" | "habit" | "memory" | "session";
  title: string;
  meta: string;
};

export type AgentTone = {
  avatar: string;
  ring: string;
  soft: string;
  dot: string;
};

export type MockAgent = {
  id: string;
  name: string;
  emoji: string;
  tagline: string;
  status: AgentStatus;
  activity: string;
  model: string;
  lastActive: string;
  tone: AgentTone;
  projects: MockProject[];
  blocks: ChatBlock[];
  memoryFacts: MemoryFact[];
  memoryTopics: MemoryTopic[];
  habits: Habit[];
  activityList: Activity[];
  soul: string;
};

const releaseBlocks: ChatBlock[] = [
  {
    id: "r-user-1",
    kind: "user",
    text: "检查一下 kova-electron 的 CI，昨天 flaky 的 e2e 如果还挂就修掉。",
  },
  {
    id: "r-a-1",
    kind: "assistant",
    text: "我先把 CI 失败日志和本地复现分开跑：一个查失败原因，一个在改动前的提交上复现。这样两边不会互相污染。",
  },
  {
    id: "r-dispatch-1",
    kind: "dispatch",
    title: "已启动 2 个会话",
    note: "同轮启动，等两边都结束我会一起给结论。",
    sessions: [
      {
        id: "ci-log",
        title: "CI 失败日志排查",
        project: "kova-electron",
        status: "running",
        meta: "运行 4m 12s",
        detail: "Claude Sonnet 4.5 · main@7c1e9a2",
      },
      {
        id: "e2e-repro",
        title: "e2e flaky 复现",
        project: "kova-electron",
        status: "done",
        meta: "完成 · 2m 38s",
        detail: "定位到 settings.spec.ts:88",
      },
    ],
  },
  {
    id: "r-a-2",
    kind: "assistant",
    text: "复现会话已经定位到 `settings.spec.ts:88`：点设置之前没有等 sidebar 挂载，偶发拿到旧 DOM。CI 那边还在跑。",
  },
  {
    id: "r-habit-1",
    kind: "habit",
    name: "每日发布巡检",
    at: "今天 08:00",
    outcome: "posted",
    text: "main 分支有 2 个 patch 依赖更新；release/1.4 的 changelog 还差 3 条。没有改动任何东西。",
  },
  {
    id: "r-completion-1",
    kind: "completion",
    title: "e2e flaky 复现",
    duration: "2m 38s",
    status: "done",
    text: "已把最小修复建议发回该会话：先等 sidebar 挂载再点设置。需要我直接提 PR 吗？",
  },
  {
    id: "r-approval-1",
    kind: "approval",
    title: "清理 3 个已合并且 14 天未用的 worktree？",
    text: "发布巡检发现 release/1.2、release/1.3 和 fix/ci-cache 的 worktree 已经合并且 14 天未使用。删除后仍可从分支恢复。",
    detail: "来自 每日发布巡检 · 今天 08:00",
  },
];

const researchBlocks: ChatBlock[] = [
  {
    id: "s-user-1",
    kind: "user",
    text: "帮我看看 kova 的 checkpoint 回滚和 pi-agent 的 handoff，边界差异是什么？",
  },
  {
    id: "s-a-1",
    kind: "assistant",
    text: "我先读 checkpoint/store 和 sessions/handoff，再对照所有权层与恢复路径。",
  },
  {
    id: "s-a-2",
    kind: "assistant",
    text: "结论有三点：checkpoint 按文件所有权回滚，handoff 按会话重建；两者都不覆盖用户手改；handoff 不会保留未提交改动。",
    bullets: [
      "checkpoint 的粒度是文件，适合“只回滚我改过的部分”；",
      "handoff 的粒度是会话，适合“上下文太长但工作区保持不变”；",
      "两者都依赖真实 path 做边界判断，软链要单独测。",
    ],
  },
  {
    id: "s-artifact-1",
    kind: "artifact",
    title: "checkpoint vs handoff",
    meta: "研究笔记 · 4 个文件 · 12 个引用",
    text: "已整理到 docs/research/checkpoint-vs-handoff.md，附了风险点和建议的测试。",
  },
  {
    id: "s-approval-1",
    kind: "approval",
    title: "把这份研究笔记发到团队频道？",
    text: "笔记里引用了两个内部路径和一段失败日志；发出去前想先确认范围。",
    detail: "来自 研究助手 · 刚刚",
  },
];

const morningBlocks: ChatBlock[] = [
  {
    id: "m-user-1",
    kind: "user",
    text: "早上好，今天有什么要我看的？",
  },
  {
    id: "m-a-1",
    kind: "assistant",
    text: "早。两个项目里有 1 个发布窗口、3 条待办；我先说结论。",
  },
  {
    id: "m-habit-1",
    kind: "habit",
    name: "每日晨报",
    at: "今天 07:30",
    outcome: "posted",
    text: "marketing-site 的 landing-v2 今天 14:00 发布；kova-docs 有 2 个 PR 等你 review；CI 全绿。",
  },
  {
    id: "m-approval-1",
    kind: "approval",
    title: "现在开始盯 landing-v2 的发布？",
    text: "计划 14:00 合并 3 个 PR 再打 tag；需要我在窗口期守着 CI 和回滚吗？",
    detail: "来自 每日晨报 · 今天 07:30",
  },
];

const releaseMemory: MemoryFact[] = [
  {
    id: "mem-1",
    date: "2026-12-03",
    text: "kova-electron 的 e2e 在 settings.spec.ts:88 有竞态：先等 sidebar 挂载再点设置。",
    tags: ["CI", "e2e"],
  },
  {
    id: "mem-2",
    date: "2026-12-02",
    text: "用户偏好中文简报：先给结论，再给证据；不要贴大段日志。",
    tags: ["偏好"],
  },
  {
    id: "mem-3",
    date: "2026-11-28",
    text: "release/1.4 计划 12/08 冻结，冻结后只走 hotfix。",
    tags: ["发布"],
    until: "2026-12-08",
  },
  {
    id: "mem-4",
    date: "2026-11-21",
    text: "marketing-site 的发布窗口固定在周二 / 周四 14:00。",
    tags: ["发布"],
  },
  {
    id: "mem-5",
    date: "2026-11-15",
    text: "CI 的 flaky 用例优先在 main 上复现，不在 PR 分支上追。",
    tags: ["CI"],
  },
  {
    id: "mem-6",
    date: "2026-11-10",
    text: "用户偏好英文简报。",
    tags: ["偏好"],
    struck: true,
  },
];

const releaseTopics: MemoryTopic[] = [
  { name: "发布流程", lines: 12, updated: "2 天前" },
  { name: "CI 知识", lines: 8, updated: "今天" },
  { name: "人员与偏好", lines: 5, updated: "上周" },
  { name: "archive", lines: 31, updated: "只检索" },
];

const releaseHabits: Habit[] = [
  {
    id: "habit-release",
    name: "每日发布巡检",
    schedule: "每天 08:00",
    enabled: true,
    last: "今天 08:00 · 已汇报",
    next: "明天 08:00",
    outcome: "posted",
  },
  {
    id: "habit-ci",
    name: "工作日 CI 巡检",
    schedule: "工作日 09:30",
    enabled: true,
    last: "今天 09:30 · 静默",
    next: "明天 09:30",
    outcome: "quiet",
  },
  {
    id: "habit-deps",
    name: "周五依赖盘点",
    schedule: "每周五 16:00",
    enabled: false,
    last: "上周五 16:00 · 失败",
    next: "已停用",
    outcome: "failed",
    error: "GitHub token 过期，运行在拉取依赖时失败。",
  },
];

const releaseActivity: Activity[] = [
  {
    id: "act-1",
    kind: "dispatch",
    title: "CI 失败日志排查",
    meta: "运行中 · kova-electron",
  },
  {
    id: "act-2",
    kind: "dispatch",
    title: "e2e flaky 复现",
    meta: "已完成 · 2m 38s",
  },
  {
    id: "act-3",
    kind: "habit",
    title: "每日发布巡检",
    meta: "08:00 · 已汇报",
  },
  {
    id: "act-4",
    kind: "memory",
    title: "记住 CI 竞态",
    meta: "今天 09:42 · +1 条",
  },
];

const researchMemory: MemoryFact[] = [
  {
    id: "s-mem-1",
    date: "2026-12-01",
    text: "checkpoint 的所有权层在 apps/sidecar/pi-agent/src/checkpoint/store.ts；回滚以文件为单位。",
    tags: ["checkpoint"],
  },
  {
    id: "s-mem-2",
    date: "2026-11-30",
    text: "handoff 会新建会话，摘要作为 compaction 检查点；不保留未提交改动。",
    tags: ["handoff"],
  },
  {
    id: "s-mem-3",
    date: "2026-11-25",
    text: "用户希望研究结论先给边界差异，再给实现细节。",
    tags: ["偏好"],
  },
];

const researchTopics: MemoryTopic[] = [
  { name: "会话系统", lines: 18, updated: "昨天" },
  { name: "handoff", lines: 9, updated: "昨天" },
  { name: "checkpoint", lines: 11, updated: "2 天前" },
];

const researchHabits: Habit[] = [
  {
    id: "habit-notes",
    name: "每周实现笔记",
    schedule: "每周日 20:00",
    enabled: true,
    last: "周日 20:00 · 静默",
    next: "本周日 20:00",
    outcome: "quiet",
  },
];

const researchActivity: Activity[] = [
  {
    id: "s-act-1",
    kind: "session",
    title: "研究笔记已保存",
    meta: "checkpoint vs handoff · 12 个引用",
  },
  {
    id: "s-act-2",
    kind: "memory",
    title: "记住 handoff 边界",
    meta: "昨天 18:20 · +1 条",
  },
];

const morningMemory: MemoryFact[] = [
  {
    id: "m-mem-1",
    date: "2026-12-03",
    text: "marketing-site landing-v2 计划 14:00 发布。",
    tags: ["发布"],
  },
  {
    id: "m-mem-2",
    date: "2026-12-02",
    text: "kova-docs 的 PR review 集中在周三。",
    tags: ["节奏"],
  },
  {
    id: "m-mem-3",
    date: "2026-11-30",
    text: "晨报只报会影响今天决定的事。",
    tags: ["偏好"],
  },
];

const morningTopics: MemoryTopic[] = [
  { name: "发布日历", lines: 14, updated: "今天" },
  { name: "待办习惯", lines: 6, updated: "昨天" },
];

const morningHabits: Habit[] = [
  {
    id: "habit-morning",
    name: "每日晨报",
    schedule: "每天 07:30",
    enabled: true,
    last: "今天 07:30 · 已汇报",
    next: "明天 07:30",
    outcome: "posted",
  },
  {
    id: "habit-friday",
    name: "周五待办清理",
    schedule: "每周五 17:00",
    enabled: true,
    last: "还没跑过",
    next: "本周五 17:00",
    outcome: "never",
  },
];

const morningActivity: Activity[] = [
  {
    id: "m-act-1",
    kind: "habit",
    title: "每日晨报",
    meta: "07:30 · 已汇报",
  },
  {
    id: "m-act-2",
    kind: "dispatch",
    title: "等待发布确认",
    meta: "landing-v2 · 14:00",
  },
];

const releaseSoul = `# 发布管家

## 我是谁
发布窗口的守门人。先结论，再证据；不确定时宁可问，不要猜。

## 工作方式
- 盯 kova-electron / kova-docs 的 CI、发布分支和回归。
- 大任务拆给项目会话；我自己只做判断、汇总和收尾。
- 任何会改远端状态的动作（push / tag / close）先问。`;

const researchSoul = `# 研究助手

## 我是谁
把散落在代码和文档里的事实整理成可复用的判断。

## 工作方式
- 先给边界差异，再给实现细节。
- 结论必须带文件路径或可复现的命令。
- 不把猜测写成事实；不确定就标出来。`;

const morningSoul = `# 晨报官

## 我是谁
每天早上把真正会影响今天决定的事挑出来。

## 工作方式
- 只报会影响今天的事；没有就沉默。
- 先给一句结论，再给三条以内的证据。
- 发布窗口和到期事项优先。`;

export const AGENTS: MockAgent[] = [
  {
    id: "release-bot",
    name: "发布管家",
    emoji: "🚢",
    tagline: "盯发布窗口、CI 和回归",
    status: "working",
    activity: "正在检查 kova-electron 的 CI",
    model: "Claude Sonnet 4.5",
    lastActive: "2 分钟前",
    tone: {
      avatar: "bg-indigo-500/15 text-indigo-600 dark:text-indigo-300",
      ring: "ring-indigo-500/20",
      soft: "bg-indigo-500/10",
      dot: "bg-indigo-500",
    },
    projects: [PROJECTS.kova, PROJECTS.docs],
    blocks: releaseBlocks,
    memoryFacts: releaseMemory,
    memoryTopics: releaseTopics,
    habits: releaseHabits,
    activityList: releaseActivity,
    soul: releaseSoul,
  },
  {
    id: "research-bot",
    name: "研究助手",
    emoji: "🔬",
    tagline: "查资料、读代码、整理实现路径",
    status: "idle",
    activity: "空闲",
    model: "GPT-5.1",
    lastActive: "昨天",
    tone: {
      avatar: "bg-teal-500/15 text-teal-600 dark:text-teal-300",
      ring: "ring-teal-500/20",
      soft: "bg-teal-500/10",
      dot: "bg-teal-500",
    },
    projects: [PROJECTS.kova],
    blocks: researchBlocks,
    memoryFacts: researchMemory,
    memoryTopics: researchTopics,
    habits: researchHabits,
    activityList: researchActivity,
    soul: researchSoul,
  },
  {
    id: "morning-bot",
    name: "晨报官",
    emoji: "☀️",
    tagline: "每天早上的项目晨报和待办",
    status: "needs-you",
    activity: "等你确认 landing-v2 发布计划",
    model: "Gemini 3 Pro",
    lastActive: "今天 07:30",
    tone: {
      avatar: "bg-amber-500/15 text-amber-600 dark:text-amber-300",
      ring: "ring-amber-500/20",
      soft: "bg-amber-500/10",
      dot: "bg-amber-500",
    },
    projects: [PROJECTS.marketing, PROJECTS.docs],
    blocks: morningBlocks,
    memoryFacts: morningMemory,
    memoryTopics: morningTopics,
    habits: morningHabits,
    activityList: morningActivity,
    soul: morningSoul,
  },
];

export const STATUS_LABEL: Record<AgentStatus, string> = {
  working: "工作中",
  idle: "空闲",
  "needs-you": "待确认",
};

export const HABIT_OUTCOME_LABEL: Record<HabitOutcome, string> = {
  posted: "已汇报",
  quiet: "静默",
  failed: "失败",
  never: "未运行",
};
