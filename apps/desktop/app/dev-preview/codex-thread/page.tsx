"use client";

/**
 * /dev-preview/codex-thread —— Codex thread 视觉复刻 + Kova 改造示例（纯 mock）。
 *
 * 对照 /Applications/ChatGPT.app 的 webview.asar 提取的样式：
 * - 消息列宽默认 48rem（可切 42 / 48 / 60），正文 14px，用户气泡右对齐；
 * - 轮次摘要行「用时 20 分钟 13 秒 >」，点击展开过程；
 * - 过程块（workflow）：12px/20px、左侧竖线连接、展开时头部才出下划线；
 * - 运行中的组头才扫光（loading-shimmer：background-clip: text + 渐变流动）；
 * - 最终回答下方是产物/改动卡片；
 * - 底部「Kova 改造示例」演示：过程行降字号 + 逐行竖线、checkpoint 文件行
 *   hover 才出操作按钮、卡片标题/副标题 + 图标块。
 */
import { useState, type ReactNode } from "react";
import {
  BrainIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  GitCompareArrowsIcon,
  GlobeIcon,
  PencilLineIcon,
  SquareArrowOutUpRightIcon,
  TerminalIcon,
  Undo2Icon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import "./codex-thread.css";

type Entry = {
  id: string;
  icon: ReactNode;
  title: string;
  /** 行尾次要信息（目录、耗时等） */
  meta?: string;
  added?: number;
  removed?: number;
  /** 行尾小圆点（Codex 文件变更行的状态点） */
  dot?: boolean;
  /** 点击条目展开的详情（例如命令输出） */
  detail?: string;
  /** 嵌套任务组的子条目 */
  children?: Entry[];
};

const FILE_ROWS: { name: string; added: number; removed: number }[] = [
  { name: "index.html", added: 17, removed: 0 },
  { name: "package.json", added: 31, removed: 0 },
  { name: "postcss.config.js", added: 6, removed: 0 },
  { name: "content.ts", added: 238, removed: 0 },
  { name: "index.css", added: 48, removed: 0 },
  { name: "tailwind.config.js", added: 61, removed: 0 },
  { name: "tsconfig.app.json", added: 22, removed: 0 },
  { name: "tsconfig.json", added: 7, removed: 0 },
  { name: "tsconfig.node.json", added: 11, removed: 0 },
  { name: "vite.config.ts", added: 23, removed: 0 },
];

const EDIT_ENTRIES: Entry[] = [
  {
    id: "thought",
    icon: <BrainIcon className="size-4" />,
    title: "思考了 4 秒",
  },
  ...FILE_ROWS.map((file) => ({
    id: file.name,
    icon: <PencilLineIcon className="size-4" />,
    title: `已创建 ${file.name}`,
    added: file.added,
    removed: file.removed,
    dot: true,
  })),
  {
    id: "npm-install",
    icon: <TerminalIcon className="size-4" />,
    title: "已在 19s 内运行 npm install",
    detail: "$ npm install\nadded 132 packages in 18s",
  },
];

const COMMAND_ENTRIES: Entry[] = [
  {
    id: "run-1",
    icon: <TerminalIcon className="size-4" />,
    title: "已运行 npm run dev",
    meta: "2.4s",
    detail: "$ npm run dev\n  VITE v7.0.0  ready in 412 ms\n  ➜  Local: http://localhost:5173/",
  },
];

const NESTED_PLAN_ENTRIES: Entry[] = [
  {
    id: "plan-group",
    icon: <FileTextIcon className="size-4" />,
    title: "计划：修复 3 个文件",
    children: [
      {
        id: "plan-1",
        icon: <PencilLineIcon className="size-4" />,
        title: "修复 settings.ts 提示语",
        added: 12,
        removed: 4,
        dot: true,
      },
      {
        id: "plan-2",
        icon: <PencilLineIcon className="size-4" />,
        title: "精简 sidebar.ts 文案",
        added: 8,
        removed: 11,
        dot: true,
      },
      {
        id: "plan-3",
        icon: <TerminalIcon className="size-4" />,
        title: "运行 i18n 测试",
        detail: "$ bun test i18n\n 12 pass · 0 fail",
      },
    ],
  },
  {
    id: "run-2",
    icon: <TerminalIcon className="size-4" />,
    title: "已在 19s 内运行 npm install",
  },
];

const CHECKPOINT_ROWS = [
  { status: "M", name: "Cargo.toml", dir: "", added: 1, removed: 1 },
  { status: "M", name: "tests.rs", dir: "crates/monocode-core/src/store/shared", added: 5, removed: 5 },
  { status: "A", name: "README.md", dir: "crates/monocode-core/tests/legacy", added: 11, removed: 0 },
  { status: "M", name: "build.rs", dir: "crates/monocode-gpui", added: 2, removed: 2 },
  { status: "M", name: "status.rs", dir: "crates/monocode-gpui/src/monos", added: 1, removed: 1 },
];

function DiffStat({
  added,
  removed,
  className,
}: {
  added?: number;
  removed?: number;
  className?: string;
}) {
  if (added === undefined && removed === undefined) return null;
  return (
    <span className={cn("cx-card-diff", className)}>
      <span className="cx-diff-add">+{added ?? 0}</span>
      <span className="cx-diff-del">-{removed ?? 0}</span>
    </span>
  );
}

function EntryRow({ entry }: { entry: Entry }) {
  const [open, setOpen] = useState(Boolean(entry.children?.length));
  const hasChildren = Boolean(entry.children?.length);
  const hasDetail = Boolean(entry.detail);
  const expandable = hasChildren || hasDetail;
  const isGroup = hasChildren;

  return (
    <div
      className="cx-workflow-entry"
      data-group={isGroup ? "true" : undefined}
      data-expanded={isGroup ? open : undefined}
    >
      <span className="cx-workflow-rail">
        <span className="cx-workflow-icon">{entry.icon}</span>
      </span>
      <div className="cx-workflow-entry-main">
        {expandable ? (
          <button
            type="button"
            className="cx-workflow-entry-button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            <span className="cx-workflow-entry-text">{entry.title}</span>
            {entry.meta ? (
              <span className="cx-workflow-entry-meta">{entry.meta}</span>
            ) : null}
            <DiffStat added={entry.added} removed={entry.removed} />
            {entry.dot ? <span className="cx-status-dot" /> : null}
            <ChevronRightIcon className="cx-workflow-entry-chevron" />
          </button>
        ) : (
          <>
            <span className="cx-workflow-entry-text">{entry.title}</span>
            {entry.meta ? (
              <span className="cx-workflow-entry-meta">{entry.meta}</span>
            ) : null}
            <DiffStat added={entry.added} removed={entry.removed} />
            {entry.dot ? <span className="cx-status-dot" /> : null}
          </>
        )}
        {hasDetail && open ? (
          <div className="cx-workflow-entry-detail">{entry.detail}</div>
        ) : null}
        {hasChildren && open ? (
          <div className="cx-workflow-children">
            {entry.children!.map((child) => (
              <EntryRow key={child.id} entry={child} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function WorkflowGroup({
  title,
  icon,
  entries,
  expanded,
  running,
  onToggle,
}: {
  title: string;
  icon: ReactNode;
  entries: Entry[];
  expanded: boolean;
  running?: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="cx-workflow" data-expanded={expanded}>
      <div className="cx-workflow-header">
        <button
          type="button"
          className="cx-workflow-title"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <span className="cx-workflow-title-icon inline-flex items-center justify-center">
            {icon}
          </span>
          <span
            className={cn(
              "cx-workflow-title-text",
              running && "cx-shimmer",
            )}
          >
            {title}
          </span>
          <ChevronRightIcon className="cx-workflow-arrow" />
        </button>
      </div>
      {expanded ? (
        <div className="cx-workflow-expanded">
          {entries.map((entry) => (
            <EntryRow key={entry.id} entry={entry} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export default function CodexThreadPreviewPage() {
  const [dark, setDark] = useState(false);
  const [turnOpen, setTurnOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(true);
  const [commandOpen, setCommandOpen] = useState(false);
  const [structureOpen, setStructureOpen] = useState(true);
  const [running, setRunning] = useState(true);
  const [width, setWidth] = useState<42 | 48 | 60>(48);

  return (
    <div className={cn("cx-root", dark && "dark")}>
      <div className="cx-toolbar">
        <span className="cx-toolbar-title">Codex Thread Preview</span>
        <button
          type="button"
          className="cx-toggle"
          aria-pressed={dark}
          onClick={() => setDark((v) => !v)}
        >
          {dark ? "浅色" : "深色"}
        </button>
        <button
          type="button"
          className="cx-toggle"
          aria-pressed={turnOpen}
          onClick={() => setTurnOpen((v) => !v)}
        >
          {turnOpen ? "收起过程" : "展开过程"}
        </button>
        <button
          type="button"
          className="cx-toggle"
          aria-pressed={running}
          onClick={() => setRunning((v) => !v)}
        >
          {running ? "运行中" : "已完成"}
        </button>
        <button
          type="button"
          className="cx-toggle"
          aria-pressed={editOpen}
          onClick={() => setEditOpen((v) => !v)}
        >
          展开工作块
        </button>
        <span className="cx-toolbar-group" aria-label="消息列宽">
          {([42, 48, 60] as const).map((w) => (
            <button
              key={w}
              type="button"
              className="cx-toggle"
              aria-pressed={width === w}
              onClick={() => setWidth(w)}
            >
              {w}rem
            </button>
          ))}
        </span>
        <span className="cx-toolbar-hint">
          点「用时 20 分钟 13 秒」也可以展开过程
        </span>
      </div>

      <div className="cx-scroll">
        <main
          className="cx-thread"
          style={{ ["--cx-thread-width" as string]: `${width}rem` }}
        >
          {/* 用户消息：右对齐胶囊气泡 */}
          <div className="cx-user-row">
            <div className="cx-user-bubble">
              <FileTextIcon className="cx-user-bubble-icon size-4" />
              <span className="cx-user-bubble-text">
                # 3D 极地特快雪国列车礼物 请严格按照以下...
              </span>
            </div>
          </div>

          {/* 轮次摘要行 */}
          <div className="cx-turn-summary">
            <button
              type="button"
              className="cx-turn-summary-button"
              aria-expanded={turnOpen}
              onClick={() => setTurnOpen((v) => !v)}
            >
              <span>用时 20 分钟 13 秒</span>
              <ChevronRightIcon className="cx-turn-summary-arrow size-4" />
            </button>
          </div>

          {/* 过程区：点摘要行展开 */}
          {turnOpen ? (
            <div className="cx-process">
              <WorkflowGroup
                title="编辑了 10 个文件执行了一条命令"
                icon={<PencilLineIcon className="size-4" />}
                entries={EDIT_ENTRIES}
                expanded={editOpen}
                onToggle={() => setEditOpen((v) => !v)}
              />
              <WorkflowGroup
                title={running ? "正在运行命令" : "已运行命令"}
                icon={<TerminalIcon className="size-4" />}
                entries={COMMAND_ENTRIES}
                expanded={commandOpen}
                running={running}
                onToggle={() => setCommandOpen((v) => !v)}
              />
            </div>
          ) : null}

          {/* 最终回答 */}
          <p className="cx-answer">
            我会接着现有实现继续做：先核对原始需求与当前代码，再完整跑一遍桌面端、移动端、交互、导出和降级测试，发现问题就直接修复。
          </p>

          {/* 产物卡 */}
          <div className="cx-card">
            <div className="cx-card-icon">
              <GlobeIcon className="size-5" />
            </div>
            <div className="cx-card-body">
              <div className="cx-card-title">北极星铁道 · 冬夜专列</div>
              <div className="cx-card-sub">网站</div>
            </div>
            <div className="cx-card-actions">
              <button type="button" className="cx-card-button">
                打开
                <ChevronDownIcon className="size-3.5" />
              </button>
            </div>
          </div>

          {/* 改动卡 */}
          <div className="cx-card">
            <div className="cx-card-icon">
              <PencilLineIcon className="size-5" />
            </div>
            <div className="cx-card-body">
              <div className="cx-card-title">已编辑 29 个文件</div>
              <div className="cx-card-sub">
                <DiffStat added={6198} removed={0} />
              </div>
            </div>
            <div className="cx-card-actions">
              <button
                type="button"
                className="cx-card-button"
                data-ghost="true"
              >
                <Undo2Icon className="size-4" />
                撤销
              </button>
              <button type="button" className="cx-card-button">
                查看变更
                <SquareArrowOutUpRightIcon className="size-3.5" />
              </button>
            </div>
          </div>

          <div className="cx-divider" />
          <div className="cx-section-label">
            Workflow 结构 · 嵌套任务组 / 条目详情
          </div>
          <WorkflowGroup
            title={running ? "正在执行命令" : "已执行命令"}
            icon={<TerminalIcon className="size-4" />}
            entries={NESTED_PLAN_ENTRIES}
            expanded={structureOpen}
            running={running}
            onToggle={() => setStructureOpen((v) => !v)}
          />

          <div className="cx-divider" />
          <div className="cx-section-label">
            Kova 改造示例 · Checkpoint 卡（hover 文件行显示操作）
          </div>
          <div className="cx-kova-card">
            <div className="cx-kova-card-head">
              <div className="cx-card-icon">
                <GitCompareArrowsIcon className="size-5" />
              </div>
              <div className="cx-card-body">
                <div className="cx-card-title">9 个文件已更改</div>
                <div className="cx-card-sub">
                  <DiffStat added={22} removed={17} /> · 另有 191 个工作区改动未归属
                </div>
              </div>
              <div className="cx-card-actions">
                <button
                  type="button"
                  className="cx-card-button"
                  data-ghost="true"
                >
                  <Undo2Icon className="size-4" />
                  撤销
                </button>
                <button type="button" className="cx-card-button">
                  审查
                </button>
              </div>
            </div>
            <div className="cx-kova-file-list">
              {CHECKPOINT_ROWS.map((file) => (
                <div key={file.name} className="cx-kova-file-row">
                  <span className="cx-file-letter">{file.status}</span>
                  <FileTextIcon className="size-4 shrink-0" />
                  <span className="cx-kova-file-name">{file.name}</span>
                  <span className="cx-kova-file-dir">{file.dir}</span>
                  <DiffStat added={file.added} removed={file.removed} />
                  <span className="cx-kova-file-actions">
                    <button type="button" className="cx-mini-button">
                      <Undo2Icon className="size-3" />
                      回滚
                    </button>
                    <button type="button" className="cx-mini-button">
                      打开
                      <ChevronDownIcon className="size-3" />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="cx-specs">
            <div>
              <strong>列宽</strong> 48rem（42 / 48 / 60 可选）
            </div>
            <div>
              <strong>正文</strong> 14px / 1.5
            </div>
            <div>
              <strong>过程行</strong> 12px / 20px
            </div>
            <div>
              <strong>展开过渡</strong> 300ms cubic-bezier(0.16,1,0.3,1)
            </div>
            <div>
              <strong>竖线</strong> 1px var(--border) · 圆角 2px
            </div>
            <div>
              <strong>扫光</strong> background-clip: text · 2.5s linear
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
