"use client";

/**
 * 团队面板视觉原型（mock 数据，不连 sidecar）。
 *
 * 方向：Agent Tree 的横向层级 + Agent Monitor 的运行卡。
 * - 灰托盘承托白卡：结构靠底色分层，卡片只留一圈极淡的边，不再用黑线描框；
 * - 每个成员是一张可读的运行卡：状态、任务、用时、token、当前命令、步骤时间条；
 * - 选择成员后在下方展开运行详情，控制件留在托盘/卡片底部；
 * - 640px 用横向树（队长在左、成员在右），420px 回退为缩进树；
 * - 深色预览直接切 .dark，验证两套 token 都成立。
 */
import { useState } from "react";
import {
  ActivityIcon,
  CheckIcon,
  ChevronRightIcon,
  Clock3Icon,
  FileTextIcon,
  GitBranchIcon,
  GitMergeIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  MoonIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  SearchIcon,
  SquareIcon,
  SunIcon,
  TerminalIcon,
  UsersIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { TeamAgentAvatar } from "@/components/teams/team-agent-avatar-lazy";

type MemberStatus = "completed" | "running" | "paused" | "needs_attention";
type StepState = "done" | "running" | "queued";
type StepKind = "read" | "search" | "run" | "write";

type Step = {
  kind: StepKind;
  label: string;
  time: string;
  seconds: number;
  state: StepState;
};

type Member = {
  name: string;
  role: string;
  status: MemberStatus;
  task: string;
  branch: string;
  elapsed: string;
  tokens: string;
  current?: string;
  steps: Step[];
  outcome?: { commit: string; stat: string; accepted?: boolean };
  note?: string;
};

const GOAL = "为 v0.5.3 的三个独立模块并行修复类型、性能与安全问题，各自补测试，最后统一验收合并";
const REPO = "kova-electron";
const BRANCH = "main";

const MEMBERS: Member[] = [
  {
    name: "researcher",
    role: "调研",
    status: "completed",
    task: "修复类型错误并补测试",
    branch: "kova/team/fix-researcher",
    elapsed: "2m 04s",
    tokens: "154k",
    steps: [
      { kind: "read", label: "read src/types/*.ts", time: "1.2s", seconds: 1.2, state: "done" },
      { kind: "search", label: "tsc --noEmit", time: "4.8s", seconds: 4.8, state: "done" },
      { kind: "write", label: "write type fixes + tests", time: "31s", seconds: 31, state: "done" },
    ],
    outcome: { commit: "9f2c1ab", stat: "+124 −38 · 3 files", accepted: true },
  },
  {
    name: "analyst",
    role: "性能",
    status: "running",
    task: "优化热点查询路径",
    branch: "kova/team/fix-analyst",
    elapsed: "2m 14s",
    tokens: "121k",
    current: 'grep "rate limit" src/server/**',
    steps: [
      { kind: "read", label: "read package.json", time: "1.2s", seconds: 1.2, state: "done" },
      { kind: "search", label: "search rate limit", time: "4.8s", seconds: 4.8, state: "done" },
      { kind: "run", label: "grep src/server/**", time: "2m 14s", seconds: 134, state: "running" },
    ],
  },
  {
    name: "security",
    role: "安全",
    status: "running",
    task: "修复会话路由校验",
    branch: "kova/team/fix-security",
    elapsed: "1m 48s",
    tokens: "88k",
    current: "read src/auth/session.ts",
    steps: [
      { kind: "search", label: "grep auth routes", time: "9s", seconds: 9, state: "done" },
      { kind: "run", label: "read src/auth/session.ts", time: "1m 48s", seconds: 108, state: "running" },
    ],
  },
  {
    name: "writer",
    role: "成稿",
    status: "paused",
    task: "更新变更说明",
    branch: "kova/team/fix-writer",
    elapsed: "34s",
    tokens: "12k",
    current: "等待 analyst、security 完成",
    steps: [],
    note: "依赖 2 个上游成员；继续后会把修复写进变更说明。",
  },
];

const STATUS_META: Record<
  MemberStatus,
  { label: string; pill: string; dot: string }
> = {
  completed: {
    label: "已完成",
    pill: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    dot: "bg-emerald-500",
  },
  running: {
    label: "运行中",
    pill: "bg-foreground/[0.06] text-foreground",
    dot: "bg-foreground animate-pulse",
  },
  paused: {
    label: "已暂停",
    pill: "bg-muted text-muted-foreground",
    dot: "bg-muted-foreground",
  },
  needs_attention: {
    label: "需确认",
    pill: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
    dot: "bg-amber-500",
  },
};

const STEP_ICON: Record<StepKind, typeof FileTextIcon> = {
  read: FileTextIcon,
  search: SearchIcon,
  run: TerminalIcon,
  write: FileTextIcon,
};

const GHOST_BUTTON =
  "inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none";

function StatusPill({ status }: { status: MemberStatus }) {
  const meta = STATUS_META[status];
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 text-2xs font-medium",
        meta.pill,
      )}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", meta.dot)} />
      {meta.label}
    </span>
  );
}

function TimeStrip({ steps }: { steps: Step[] }) {
  const total = steps.reduce((sum, step) => sum + step.seconds, 0);
  if (!total) return null;
  return (
    <div
      className="bg-muted flex h-1 gap-0.5 overflow-hidden rounded-full"
      role="img"
      aria-label={steps.map((step) => `${step.label} ${step.time}`).join("，")}
    >
      {steps.map((step, index) => (
        <span
          key={`${step.label}-${index}`}
          title={`${step.label} · ${step.time}`}
          className={cn(
            "h-full first:rounded-l-full last:rounded-r-full",
            step.state === "running"
              ? "bg-foreground/70"
              : step.state === "done"
                ? "bg-foreground/20"
                : "bg-border",
          )}
          style={{ flexGrow: Math.max(step.seconds, 0.8) }}
        />
      ))}
    </div>
  );
}

function StepRow({ step }: { step: Step }) {
  const Icon = STEP_ICON[step.kind];
  const running = step.state === "running";
  return (
    <div className="flex h-7 min-w-0 items-center gap-2">
      <span
        className={cn(
          "flex size-4 shrink-0 items-center justify-center rounded-xs",
          running ? "bg-foreground text-background" : "bg-muted text-muted-foreground",
        )}
      >
        <Icon className="size-2.5" />
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-2xs",
          running ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {step.label}
      </span>
      {running ? (
        <span aria-hidden className="bg-foreground size-1.5 shrink-0 animate-pulse rounded-full" />
      ) : null}
      <span className="text-muted-foreground shrink-0 font-mono text-3xs tabular-nums">
        {step.time}
      </span>
    </div>
  );
}

function LeadCard() {
  return (
    <article className="border-border/60 bg-background flex h-[286px] w-[196px] shrink-0 flex-col rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <TeamAgentAvatar name="team-lead" status="running" size={36} animated />
        <div className="min-w-0">
          <p className="truncate font-mono text-ui font-semibold">team-lead</p>
          <p className="text-muted-foreground mt-0.5 text-2xs">队长 · 本会话</p>
        </div>
      </div>
      <p className="mt-3 line-clamp-4 text-ui-lg leading-6">{GOAL}</p>
      <div className="mt-auto">
        <div className="flex items-end justify-between">
          <span className="text-muted-foreground text-2xs">任务完成</span>
          <span className="font-mono text-xl leading-none font-semibold tabular-nums">
            3<span className="text-muted-foreground text-ui">/4</span>
          </span>
        </div>
        <div className="bg-muted mt-2 h-1.5 overflow-hidden rounded-full">
          <div className="bg-foreground h-full w-3/4 rounded-full" />
        </div>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-3xs">
          <dt className="text-muted-foreground">仓库</dt>
          <dd className="truncate text-right font-mono">{REPO}</dd>
          <dt className="text-muted-foreground">分支</dt>
          <dd className="text-right font-mono">{BRANCH}</dd>
          <dt className="text-muted-foreground">上下文</dt>
          <dd className="text-right font-mono tabular-nums">375k</dd>
        </dl>
      </div>
    </article>
  );
}

function MemberCard({
  member,
  selected,
  onSelect,
}: {
  member: Member;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        "bg-background focus-visible:ring-ring/40 flex h-16 w-full min-w-0 items-center gap-2.5 rounded-lg border px-3 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none",
        selected
          ? "border-foreground/25"
          : "border-border/60 hover:border-border",
      )}
    >
      <TeamAgentAvatar
        name={member.name}
        status={member.status}
        size={28}
        animated={member.status === "running"}
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-ui font-medium">{member.name}</span>
          <StatusPill status={member.status} />
        </span>
        <span className="text-muted-foreground mt-0.5 block truncate text-2xs">
          {member.task}
        </span>
      </span>
      <span className="text-muted-foreground flex shrink-0 flex-col items-end gap-0.5 font-mono text-3xs tabular-nums">
        <span>{member.elapsed}</span>
        <span className="inline-flex items-center gap-1">
          <Clock3Icon className="size-2.5" />
          {member.tokens}
        </span>
      </span>
      <ChevronRightIcon
        className={cn(
          "text-muted-foreground/60 size-3.5 shrink-0",
          selected && "text-foreground",
        )}
      />
    </button>
  );
}

function MonitorCard({ member }: { member: Member }) {
  const running = member.status === "running" || member.status === "needs_attention";
  const paused = member.status === "paused";
  return (
    <article className="border-border/60 bg-background overflow-hidden rounded-lg border">
      <div className="flex items-center gap-2 px-3 pt-3">
        <TeamAgentAvatar
          name={member.name}
          status={member.status}
          size={30}
          animated={running}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-mono text-ui font-medium">{member.name}</span>
            <StatusPill status={member.status} />
            <span className="text-muted-foreground ml-auto shrink-0 font-mono text-3xs tabular-nums">
              {member.elapsed} · {member.tokens}
            </span>
          </div>
          <p className="text-muted-foreground mt-0.5 truncate text-2xs">{member.task}</p>
          <p className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1 font-mono text-3xs">
            <GitBranchIcon className="size-2.5 shrink-0" />
            <span className="truncate">{member.branch}</span>
          </p>
        </div>
      </div>

      <div className="px-3 pt-2.5">
        <div className="bg-muted/70 flex h-8 items-center gap-2 rounded-md px-2.5">
          {running ? (
            <LoaderCircleIcon className="text-muted-foreground size-3.5 shrink-0 animate-spin" />
          ) : paused ? (
            <PauseIcon className="text-muted-foreground size-3.5 shrink-0" />
          ) : (
            <CheckIcon className="text-muted-foreground size-3.5 shrink-0" />
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-2xs">
            {member.current ?? member.task}
          </span>
          {member.steps.length ? (
            <span className="text-muted-foreground shrink-0 font-mono text-2xs tabular-nums">
              {member.steps.length} 步
            </span>
          ) : null}
        </div>
        {member.steps.length ? (
          <div className="mt-2">
            <TimeStrip steps={member.steps} />
          </div>
        ) : null}
      </div>

      {member.steps.length ? (
        <div className="px-3 pt-1.5">
          {member.steps.map((step, index) => (
            <StepRow key={`${step.label}-${index}`} step={step} />
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground px-3 pt-2 text-2xs leading-5">{member.note}</p>
      )}

      {member.outcome ? (
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 px-3 pt-1.5 text-2xs">
          <span className="text-foreground font-mono text-3xs">{member.outcome.commit}</span>
          <span className="font-mono text-3xs">{member.outcome.stat}</span>
          {member.outcome.accepted ? (
            <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
              <CheckIcon className="size-3" />
              已验收
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="border-border/60 mt-2 flex items-center gap-1 border-t px-3 py-2">
        <button type="button" className={GHOST_BUTTON}>
          <MessageSquareIcon className="size-3.5" />
          发消息
        </button>
        {paused ? (
          <>
            <button type="button" className={GHOST_BUTTON}>
              <PlayIcon className="size-3" />
              继续
            </button>
            <button type="button" className={GHOST_BUTTON}>
              <RotateCcwIcon className="size-3" />
              重试
            </button>
          </>
        ) : (
          <>
            <button type="button" className={GHOST_BUTTON}>
              <PauseIcon className="size-3" />
              暂停
            </button>
            <button type="button" className={GHOST_BUTTON}>
              <SquareIcon className="size-2.5" />
              停止
            </button>
          </>
        )}
        {member.outcome && !member.outcome.accepted ? (
          <button
            type="button"
            className={cn(GHOST_BUTTON, "text-foreground ml-auto")}
          >
            <CheckIcon className="size-3.5" />
            验收
          </button>
        ) : null}
      </div>
    </article>
  );
}

function MergeShelf() {
  return (
    <section className="bg-foreground text-background mt-4 overflow-hidden rounded-lg">
      <div className="flex items-center gap-2 px-3 pt-2.5">
        <GitMergeIcon className="size-4 shrink-0" />
        <h3 className="text-ui font-medium">合并队列</h3>
        <span className="text-background text-2xs">1 已验收 · 1 可合并</span>
        <button
          type="button"
          className="bg-background text-foreground hover:bg-background/90 focus-visible:ring-background/40 ml-auto inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-2xs font-medium focus-visible:ring-2 focus-visible:outline-none"
        >
          <GitMergeIcon className="size-3" />
          合并分支
        </button>
      </div>
      <div className="text-background flex items-center gap-2 px-3 pt-2 pb-2.5">
        <TeamAgentAvatar name="researcher" status="completed" size={18} animated={false} />
        <span className="font-mono text-2xs">researcher</span>
        <span className="truncate font-mono text-3xs">9f2c1ab · +124 −38</span>
        <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-2xs">
          <CheckIcon className="size-3" />
          已验收
        </span>
      </div>
    </section>
  );
}

const ICON_BUTTON =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none";

function PanelBar({ compact = false }: { compact?: boolean }) {
  return (
    <div className="bg-background flex h-10 shrink-0 items-center gap-2 px-3">
      <UsersIcon className="text-muted-foreground size-4 shrink-0" />
      <span className="shrink-0 text-ui font-medium">团队</span>
      <StatusPill status="running" />
      <span className="text-muted-foreground ml-auto truncate font-mono text-3xs">
        {compact ? "3/4 TASKS" : `${REPO} @ ${BRANCH}`}
      </span>
      <button type="button" aria-label="暂停团队" title="暂停团队" className={ICON_BUTTON}>
        <PauseIcon className="size-3.5" />
      </button>
      <button
        type="button"
        aria-label="结束团队"
        title="结束团队"
        className={cn(ICON_BUTTON, "hover:bg-destructive/10 hover:text-destructive")}
      >
        <SquareIcon className="size-3" />
      </button>
    </div>
  );
}

function WidePanel({
  selected,
  onSelect,
}: {
  selected: string;
  onSelect: (name: string) => void;
}) {
  const focus = MEMBERS.find((member) => member.name === selected) ?? MEMBERS[1]!;
  return (
    <div className="bg-muted/40 flex h-full flex-col">
      <PanelBar />

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {/* 横向树：队长在左，成员在右；连接线由托盘上的细线画，不围卡片 */}
        <div className="relative flex items-stretch">
          <LeadCard />
          <div aria-hidden className="relative w-6 shrink-0">
            <span className="bg-border absolute top-1/2 left-0 h-px w-full" />
          </div>
          <div className="relative flex min-w-0 flex-1 flex-col gap-2.5">
            <span
              aria-hidden
              className="bg-border absolute top-8 bottom-8 left-0 w-px"
            />
            {MEMBERS.map((member) => (
              <div key={member.name} className="relative pl-4">
                <span
                  aria-hidden
                  className="bg-border absolute top-1/2 left-0 h-px w-4"
                />
                <MemberCard
                  member={member}
                  selected={member.name === selected}
                  onSelect={() => onSelect(member.name)}
                />
              </div>
            ))}
          </div>
        </div>

        <div className="mt-4 mb-2 flex items-center gap-2">
          <ActivityIcon className="text-muted-foreground size-3.5" />
          <h3 className="text-muted-foreground text-2xs font-medium">运行详情</h3>
          <span className="text-muted-foreground font-mono text-3xs">{focus.name}</span>
          <span className="bg-border ml-1 h-px flex-1" />
        </div>
        <MonitorCard key={focus.name} member={focus} />
        <MergeShelf />
      </div>
    </div>
  );
}

function NarrowPanel({
  selected,
  onSelect,
}: {
  selected: string;
  onSelect: (name: string) => void;
}) {
  const focus = MEMBERS.find((member) => member.name === selected) ?? MEMBERS[1]!;
  return (
    <div className="bg-muted/40 flex h-full flex-col">
      <PanelBar compact />

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <article className="border-border/60 bg-background rounded-lg border p-3">
          <div className="flex items-center gap-2">
            <TeamAgentAvatar name="team-lead" status="running" size={30} animated />
            <div className="min-w-0 flex-1">
              <p className="truncate font-mono text-ui font-semibold">team-lead</p>
              <p className="text-muted-foreground text-2xs">队长 · 2/4 活跃</p>
            </div>
          </div>
          <p className="mt-2 line-clamp-2 text-ui-lg leading-6">{GOAL}</p>
          <div className="mt-2 flex items-center gap-2">
            <div className="bg-muted h-1 flex-1 overflow-hidden rounded-full">
              <div className="bg-foreground h-full w-3/4 rounded-full" />
            </div>
            <span className="text-muted-foreground font-mono text-3xs tabular-nums">3/4</span>
          </div>
        </article>

        {/* 窄面板：缩进树，左侧一条主干 + 每张卡一根短枝 */}
        <div className="relative mt-2 pl-9">
          <span
            aria-hidden
            className="bg-border absolute -top-2 bottom-8 left-4 w-px"
          />
          {MEMBERS.map((member) => (
            <div key={member.name} className="relative pb-2.5 last:pb-0">
              <span
                aria-hidden
                className="bg-border absolute top-1/2 -left-5 h-px w-5"
              />
              <MemberCard
                member={member}
                selected={member.name === selected}
                onSelect={() => onSelect(member.name)}
              />
            </div>
          ))}
        </div>

        <div className="mt-4 mb-2 flex items-center gap-2">
          <ActivityIcon className="text-muted-foreground size-3.5" />
          <h3 className="text-muted-foreground text-2xs font-medium">运行详情</h3>
          <span className="text-muted-foreground font-mono text-3xs">{focus.name}</span>
          <span className="bg-border ml-1 h-px flex-1" />
        </div>
        <MonitorCard key={focus.name} member={focus} />
        <MergeShelf />
      </div>
    </div>
  );
}

function PanelFrame({
  title,
  size,
  hint,
  width,
  height,
  children,
}: {
  title: string;
  size: string;
  hint: string;
  width: number;
  height: number;
  children: React.ReactNode;
}) {
  return (
    <section className="shrink-0" style={{ width }}>
      <div className="mb-2 flex min-w-0 items-baseline gap-2 px-1">
        <h2 className="text-2xs font-medium">{title}</h2>
        <span className="text-muted-foreground truncate text-2xs">{hint}</span>
        <span className="text-muted-foreground ml-auto shrink-0 font-mono text-3xs">
          {size}
        </span>
      </div>
      <div className="overflow-hidden rounded-lg" style={{ height }}>
        {children}
      </div>
    </section>
  );
}

export default function TeamPrototypePage() {
  const [dark, setDark] = useState(false);
  const [selected, setSelected] = useState("analyst");

  return (
    <main
      className={cn(
        "bg-muted/30 text-foreground min-h-dvh",
        dark && "dark bg-background",
      )}
    >
      <div className="mx-auto w-full max-w-[1200px] px-6 py-8">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <p className="text-muted-foreground font-mono text-3xs tracking-wider">
              TEAM WORKSPACE / PROTOTYPE
            </p>
            <h1 className="mt-1 text-xl leading-7 font-semibold">团队面板 · 作战室</h1>
            <p className="text-muted-foreground mt-1 text-2xs leading-5">
              横向 Agent Tree + Agent Monitor 运行卡；灰托盘承托白卡，控制件留在托盘和卡片底部。
            </p>
          </div>
          <button
            type="button"
            onClick={() => setDark((value) => !value)}
            className="border-border/60 bg-background hover:bg-muted focus-visible:ring-ring/40 inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-2xs focus-visible:ring-2 focus-visible:outline-none"
          >
            {dark ? <SunIcon className="size-3.5" /> : <MoonIcon className="size-3.5" />}
            {dark ? "浅色预览" : "深色预览"}
          </button>
        </header>

        <div className="mt-6 flex flex-wrap items-start gap-6">
          <PanelFrame
            title="横向树"
            hint="队长在左，四个成员在右；选中成员在下方展开运行详情"
            size="640 × 760"
            width={640}
            height={760}
          >
            <WidePanel selected={selected} onSelect={setSelected} />
          </PanelFrame>
          <PanelFrame
            title="窄面板回退"
            hint="420px 下改为缩进树，卡片占满宽度"
            size="420 × 900"
            width={420}
            height={900}
          >
            <NarrowPanel selected={selected} onSelect={setSelected} />
          </PanelFrame>
        </div>

        <footer className="text-muted-foreground mt-6 grid gap-4 text-2xs leading-5 sm:grid-cols-3">
          <div>
            <h2 className="text-foreground font-medium">为什么是横向树</h2>
            <p className="mt-1">
              队长是唯一的根节点，成员是并列子节点；横向排布让「谁在替谁干活」一眼可见，
              比纯列表更容易看出层级，又比自由画布好扫描。
            </p>
          </div>
          <div>
            <h2 className="text-foreground font-medium">宽屏焦点卡，窄屏内联</h2>
            <p className="mt-1">
              640px 用下方焦点卡展开选中成员；真实 420px 面板把运行详情内联在每张成员卡里，
              避免选中态和重复卡片。步骤时间条需要 harness 记录步骤历史，当前先不伪造。
            </p>
          </div>
          <div>
            <h2 className="text-foreground font-medium">已落到真实面板</h2>
            <p className="mt-1">
              TeamTab 已采用缩进树 + 白卡灰托盘 + 反色验收栏；数据仍来自
              team_snapshot / team_changed，发消息、暂停、继续、验收、合并仍走现有 team_* 动作。
            </p>
          </div>
        </footer>
      </div>
    </main>
  );
}
