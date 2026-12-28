"use client";

/**
 * PTC（run_code）卡片：活卡片 + 展开详情。
 *
 * 设计对齐两个参照：
 * - MiniMax：收起态 = 一行标题（模型给的 description）；正常输出不铺在聊天卡里；
 *   子调用计数聚合，不逐条铺。
 * - Kova Task 卡（子智能体）：运行中每秒 elapsed 心跳、状态徽标实时点亮——
 *   run_code 与 Task 同构（一次委派、内部 N 个子动作），复用同一交互心智。
 *
 * 展开区：脚本 Shiki 高亮（复用 @streamdown/code 的模块级 highlighter 缓存，
 * 与 markdown 渲染共享预热，不额外建实例）、失败子调用逐条、输出头尾 1 KiB、
 * 外置回执只留一句路径。
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FC,
} from "react";
import { code as shikiCode, type HighlightResult } from "@streamdown/code";
import {
  CheckIcon,
  Code2Icon,
  LoaderCircleIcon,
  SquareTerminalIcon,
  XIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { FOLD_EASE } from "@/lib/motion/fold";
import { CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ReasoningChevron, ReasoningRoot } from "./reasoning";
import type { RunCodeOutputSection } from "./run-code-output";

export type PtcChildCallView = {
  id?: string;
  name: string;
  args?: string;
  status: "running" | "ok" | "error" | "cancelled";
  error?: string;
};

export type PtcDetailsView = {
  calls?: PtcChildCallView[];
  wallTimeMs?: number;
  description?: string;
};

/** 展开区的输出预览：头尾各 1 KiB，中间省略（超长/外置场景同款）。 */
function runCodeOutputPreview(text: string, half = 1024): string {
  if (text.length <= half * 2) return text;
  return `${text.slice(0, half)}\n\n[… 中间 ${text.length - half * 2} 字符已省略，全文已存盘 …]\n\n${text.slice(-half)}`;
}

/* ------------------------------ elapsed 心跳 ------------------------------ */

/**
 * 运行中每秒一拍（Task 卡同款）：以 `Date.now() - 锚点` 现算，不依赖 props 里的
 * 静态 wallTimeMs —— 那是 sidecar 最后一次 onUpdate 的快照，两次 update 之间
 * 不变，直接渲染它数字不会跳。
 *
 * 锚点 = running 起点的时刻：wallTimeMs 是「脚本已运行多久」的最近快照，所以
 * running 首次出现（或从 pause 类中断恢复）时记 `Date.now() - wallTimeMs`；
 * wallTimeMs 缺席（首个 update 之前）就记当下。结算后停止跳动，回落显示
 * sidecar 的最终 wallTimeMs（与结果头部的 Wall time 同源）。
 */
export function useRunCodeElapsed(
  running: boolean,
  wallTimeMs: number | undefined,
): string | undefined {
  const [, setTick] = useState(0);
  const anchorRef = useRef<number | undefined>(undefined);
  const wasRunning = useRef(false);

  useEffect(() => {
    if (running) {
      // running 开始/恢复：锚定一次。wallTimeMs 已知时反推起点，保证多轮
      // run_code 之间互不串表（每张卡自己的 wallTimeMs 各自归零）。
      anchorRef.current = Date.now() - (wallTimeMs ?? 0);
      wasRunning.current = true;
      const timer = setInterval(() => setTick((x) => x + 1), 1000);
      return () => clearInterval(timer);
    }
    // 结算：清锚点，让回落路径读 sidecar 的终值
    if (wasRunning.current) {
      wasRunning.current = false;
      anchorRef.current = undefined;
    }
    return undefined;
    // wallTimeMs 变化不重建定时器：锚点只在 running 边沿设置一次
  }, [running]);

  if (!running) return undefined;
  const anchor =
    anchorRef.current ?? Date.now() - (wallTimeMs ?? 0);
  return `${((Date.now() - anchor) / 1000).toFixed(1)}s`;
}

/* ------------------------------ 状态徽标条 ------------------------------ */

/** `✓2 ⟳1` 式迷你状态条：不展开也能看到子调用进度。全 0 时不渲染。 */
export const RunCodeStatusPips: FC<{ calls: PtcChildCallView[] }> = ({
  calls,
}) => {
  if (calls.length === 0) return null;
  const ok = calls.filter((c) => c.status === "ok").length;
  const running = calls.filter((c) => c.status === "running").length;
  const error = calls.filter(
    (c) => c.status === "error" || c.status === "cancelled",
  ).length;
  return (
    <span className="flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
      {ok > 0 ? (
        <span className="flex items-center gap-0.5 text-emerald-600/80 dark:text-emerald-400/80">
          <CheckIcon className="size-3" />
          {ok}
        </span>
      ) : null}
      {running > 0 ? (
        <span className="flex items-center gap-0.5 text-muted-foreground">
          <LoaderCircleIcon className="size-3 animate-spin" />
          {running}
        </span>
      ) : null}
      {error > 0 ? (
        <span className="flex items-center gap-0.5 text-destructive">
          <XIcon className="size-3" />
          {error}
        </span>
      ) : null}
    </span>
  );
};

/* --------------------------- 脚本 Shiki 高亮块 --------------------------- */

type HighlightState =
  | { kind: "pending" }
  | { kind: "ready"; tokens: HighlightResult }
  | { kind: "fallback" };

/**
 * 用 @streamdown/code 的模块级 highlighter（与 markdown 渲染共享缓存与预热，
 * 不新建 Shiki 实例）把脚本染成 token。javascript 已在 prewarm 名单里，
 * 首个 run_code 卡大概率同步/近同步命中。
 */
function useShikiTokens(code: string): HighlightState {
  const [state, setState] = useState<HighlightState>({ kind: "pending" });
  useEffect(() => {
    let alive = true;
    setState({ kind: "pending" });
    const trimmed = code.trimEnd();
    if (!trimmed) {
      setState({ kind: "fallback" });
      return;
    }
    const themes = shikiCode.getThemes();
    const result = shikiCode.highlight(
      { code: trimmed, language: "javascript", themes },
      (tokens) => {
        if (alive) setState({ kind: "ready", tokens });
      },
    );
    // 同步命中（缓存已有）直接用
    if (result) {
      if (alive) setState({ kind: "ready", tokens: result });
      return;
    }
    return () => {
      alive = false;
    };
  }, [code]);
  return state;
}

const HIGHLIGHT_MAX_CHARS = 8 * 1024;

/**
 * Shiki 多主题 token 的颜色在 `htmlStyle` 里：浅色是 `color`，深色是
 * `--shiki-dark`（顶层 `token.color` 在多主题模式下不存在，直接读它等于
 * 没有高亮）。这里把两者转成 CSS 变量，配色规则与 Streamdown 的代码块一致
 * （浅色 var(--sdm-c)，深色 var(--shiki-dark)）。
 */
function shikiTokenStyle(token: HighlightResult["tokens"][number][number]) {
  const style: Record<string, string> = {};
  let hasLightColor = false;
  for (const [key, value] of Object.entries(token.htmlStyle ?? {})) {
    if (key === "color") {
      style["--sdm-c"] = value;
      hasLightColor = true;
    } else if (key.startsWith("--")) style[key] = value;
    else style[key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
  }
  // 单主题 token 只有顶层 color（多主题时 color 在 htmlStyle 里）；两条路径都兜住。
  if (!hasLightColor && token.color) style["--sdm-c"] = token.color;
  return style as CSSProperties;
}

const TOKEN_COLOR_CLASS =
  "text-[var(--sdm-c,inherit)] dark:text-[var(--shiki-dark,var(--sdm-c,inherit))]";

/** 高亮脚本块：高亮范围恒为前 8 KiB（超长全文 tokenize 会顿主线程），
 *  其余行以灰文本接在同一个 pre 里。脚本框自身不做折叠——整张卡片由
 *  工具行标题收起；框内 max-h 滚动下改行数/文案的「折叠」只会显得像假按钮。 */
export const RunCodeScriptBlock: FC<{ code: string }> = ({ code }) => {
  // 高亮窗口：前 HIGHLIGHT_MAX_CHARS 字符（按行对齐，不把半行切开）
  const highlightLimit = useMemo(() => {
    let end = Math.min(code.length, HIGHLIGHT_MAX_CHARS);
    const nl = code.indexOf("\n", end);
    if (nl !== -1) end = nl;
    return end;
  }, [code]);
  const highlightedSource = code.slice(0, highlightLimit);
  const tailSource = code.slice(highlightLimit);
  const state = useShikiTokens(highlightedSource);

  return (
    <div className="bg-background overflow-hidden rounded-md border">
      <pre className="max-h-60 overflow-auto px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
        {state.kind === "ready" ? (
          <>
            {state.tokens.tokens.map((line, i) => (
              <span key={i}>
                {line.length > 0 ? (
                  line.map((token, j) => (
                    <span
                      key={j}
                      className={TOKEN_COLOR_CLASS}
                      style={shikiTokenStyle(token)}
                    >
                      {token.content}
                    </span>
                  ))
                ) : (
                  <br />
                )}
                {i < state.tokens.tokens.length - 1 ? "\n" : null}
              </span>
            ))}
            {tailSource ? <span className="text-muted-foreground">{tailSource}</span> : null}
          </>
        ) : (
          code
        )}
      </pre>
    </div>
  );
};

/* ------------------------------ 展开详情 ------------------------------ */

/** 脚本/输出组头：与「思考」触发行同款（图标 + 标题 + 悬浮箭头） */
const SECTION_TRIGGER_CLASS =
  "group/trigger text-muted-foreground hover:text-foreground flex max-w-[85%] origin-left items-center gap-2 py-1.5 text-sm transition-[color,scale]";

/** 组内容折叠：与 reasoning/tool-group 同款高度动画 */
const SECTION_FOLD_CLASS = cn(
  "relative overflow-hidden outline-none",
  `${FOLD_EASE} motion-reduce:animate-none`,
  "data-closed:animate-collapsible-up data-open:animate-collapsible-down",
  "data-closed:fill-mode-forwards data-closed:pointer-events-none",
  "[--tw-duration:var(--animation-duration)]",
);

/** 输出组内容：失败子调用明细 + 分段结果。
 *  多段共用一个外框、整体 max-h 滚动——一段一框会在长输出里堆出十几个
 *  圆角盒子，逐段 max-h 又会叠出多层滚动条。 */
const RunCodeOutputDetails: FC<{
  failedCalls: PtcChildCallView[];
  sections: RunCodeOutputSection[];
  failed: boolean;
}> = ({ failedCalls, sections, failed }) => (
  <div className="flex flex-col gap-1.5 pt-1.5">
    {failedCalls.length > 0 ? (
      <div className="flex flex-col gap-1">
        {failedCalls.map((call, callIndex) => (
          <div
            key={call.id ?? `${call.name}-${call.args ?? ""}-${callIndex}`}
            className="flex min-w-0 items-start gap-2"
          >
            <span className="mt-0.5">
              <XIcon className="text-destructive size-3 shrink-0" />
            </span>
            <span className="shrink-0 font-mono text-xs">{call.name}</span>
            <span className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-xs">
              {call.args ?? ""}
            </span>
            {/* 报错文本只给「图标 + 工具名 + 参数」让出 14rem，其余宽度都给它：
                45% 在宽列里会让常见的一两行报错被过早省略 */}
            <span className="text-destructive min-w-0 max-w-[calc(100%-14rem)] truncate text-xs">
              {call.error ?? (call.status === "cancelled" ? "已取消" : "")}
            </span>
          </div>
        ))}
      </div>
    ) : null}

    {sections.length > 0 ? (
      <div className="bg-background divide-border/60 flex max-h-80 flex-col divide-y overflow-auto overscroll-contain rounded-md border">
        {sections.map((section, index) => (
          <div key={index} className="flex flex-col">
            {section.kind === "console" ? (
              <div className="text-muted-foreground px-3 pt-2 text-sm">
                控制台
              </div>
            ) : null}
            <pre
              className={cn(
                "px-3 font-mono text-xs whitespace-pre-wrap break-words",
                section.kind === "console" ? "py-1.5" : "py-2",
                failed ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {runCodeOutputPreview(section.text)}
            </pre>
          </div>
        ))}
      </div>
    ) : null}
  </div>
);

export const RunCodeExpanded: FC<{
  code: string;
  calls: PtcChildCallView[];
  sections: RunCodeOutputSection[];
  references: string[];
  failed: boolean;
}> = ({ code, calls, sections, references, failed }) => {
  const failedCalls = calls.filter(
    (call) => call.status === "error" || call.status === "cancelled",
  );
  const summaryParts: string[] = [];
  const ok = calls.filter((c) => c.status === "ok").length;
  if (ok > 0) summaryParts.push(`${ok} 成功`);
  const errorCount = failedCalls.length;
  if (errorCount > 0) summaryParts.push(`${errorCount} 失败/取消`);

  // 子调用摘要并进输出组头：展开卡里少一行灰字，失败计数仍能在组头看到；
  // 失败明细随输出一起收在组内，展开才铺开
  const detailsTitle = [
    sections.length > 0 ? `输出 · ${sections.length} 段` : null,
    calls.length > 0
      ? `子调用 ${calls.length} 次${summaryParts.length > 0 ? ` · ${summaryParts.join(" · ")}` : ""}`
      : null,
  ]
    .filter((part): part is string => part != null)
    .join(" · ");
  // 没有可展开的内容（只有全部成功的子调用汇总）时不要做成空折叠：
  // 一律降级成普通摘要行，点开是空的比不折叠更糟
  const hasDetails = failedCalls.length > 0 || sections.length > 0;

  return (
    <div className="border-border/60 flex flex-col gap-1 border-s ps-3">
      {/* 脚本区与「思考」同构：图标 + 标题 + 悬浮箭头，默认收起，点标题展开 */}
      <ReasoningRoot variant="ghost" data-slot="run-code-script">
        <CollapsibleTrigger className={SECTION_TRIGGER_CLASS}>
          <Code2Icon className="size-4 shrink-0" />
          <span className="inline-block leading-none tabular-nums">
            脚本{code ? ` · ${code.split("\n").length} 行` : ""}
          </span>
          <ReasoningChevron />
        </CollapsibleTrigger>
        <CollapsibleContent className={SECTION_FOLD_CLASS}>
          <div className="pt-1.5">
            <RunCodeScriptBlock code={code} />
          </div>
        </CollapsibleContent>
      </ReasoningRoot>

      {detailsTitle ? (
        hasDetails ? (
          <ReasoningRoot variant="ghost" data-slot="run-code-output">
            <CollapsibleTrigger className={SECTION_TRIGGER_CLASS}>
              <SquareTerminalIcon className="size-4 shrink-0" />
              <span
                className="inline-block min-w-0 truncate leading-none tabular-nums"
                title={detailsTitle}
              >
                {detailsTitle}
              </span>
              <ReasoningChevron />
            </CollapsibleTrigger>
            <CollapsibleContent className={SECTION_FOLD_CLASS}>
              <RunCodeOutputDetails
                failedCalls={failedCalls}
                sections={sections}
                failed={failed}
              />
            </CollapsibleContent>
          </ReasoningRoot>
        ) : (
          <div className="text-muted-foreground flex items-center gap-2 py-1.5 text-sm">
            <SquareTerminalIcon className="size-4 shrink-0" />
            <span className="min-w-0 truncate tabular-nums" title={detailsTitle}>
              {detailsTitle}
            </span>
          </div>
        )
      ) : null}

      {references.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          {references.map((reference, index) => (
            <p
              key={index}
              className="text-muted-foreground truncate font-mono text-xs"
            >
              全文已存盘：{reference}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
};

