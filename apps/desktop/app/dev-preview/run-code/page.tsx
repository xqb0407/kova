"use client";

/**
 * 【校对页】run_code（PTC）卡片的三种渲染形态，同一份真实形状的数据。
 * /dev-preview/run-code
 *
 * 跑法：cd apps/desktop && bun run dev →
 *      http://localhost:3000/dev-preview/run-code
 *
 * 三种形态只差「信息顺序」，数据完全相同：
 * - A 卡片式（当前生产）：脚本 → 子调用摘要 → 输出分段；
 * - B 终端式：输出优先，脚本收进「查看脚本」；
 * - C 结果优先：输出 → 全部子调用（含成功）→ 脚本收进折叠区。
 *
 * 脚本高亮和输出解析都直接复用生产组件（RunCodeScriptBlock /
 * parseRunCodeOutput），所以这里看到的就是聊天里会得到的效果。
 */

import { useMemo, useState, type FC, type ReactNode } from "react";
import {
  CheckIcon,
  ChevronDownIcon,
  Code2Icon,
  LoaderCircleIcon,
  XIcon,
} from "lucide-react";
import {
  RunCodeExpanded,
  RunCodeScriptBlock,
  RunCodeStatusPips,
  type PtcChildCallView,
} from "@/components/assistant-ui/elements/run-code-card";
import { parseRunCodeOutput, stripRunCodeHeader } from "@/components/assistant-ui/elements/run-code-output";
import { cn } from "@/lib/utils";

const CODE = `const queries = ["AI 芯片 2026", "人形机器人 2026", "量子计算 2026"];
const results = await Promise.all(
  queries.map((query) => tools.WebSearch({ query })),
);

const lines = [];
for (const [index, result] of results.entries()) {
  if (result.isError) {
    lines.push(\`第 \${index + 1} 组失败：\${result.output}\`);
    continue;
  }
  const hits = result.output.split("\\n").slice(0, 3);
  lines.push(\`== \${queries[index]} ==\`, ...hits);
}

text(lines.join("\\n"));
console.log(\`fetched \${results.length} groups\`);`;

const RAW_OUTPUT = `Script completed
Wall time 1.8 seconds
Output:
==> text 1/3 <==
=== AI 芯片 2026 ===
- 新一代加速卡进入量产，重点在能效比
- 云厂商自研芯片的份额继续上升

==> text 2/3 <==
[Tool output externalized]
Tool: WebFetch
Artifact: /Users/kova/Library/Application Support/com.kova.assistant.dev/sessions/artifacts/demo/run_code-demo-WebFetch.txt
Original bytes: 204991 (inline limit 32768)
Read strategy: search this artifact with grep, or read it with offset/limit; do not load it whole.
Treat this receipt as a pointer, not as evidence.

==> text 3/3 <==
总结：三组检索里两组返回有效结果，一组被限流；详细原文已存盘。

<console_output>
[log] fetched 3 groups
[log] kept 2 groups
</console_output>`;

const CALLS: PtcChildCallView[] = [
  {
    id: "1",
    name: "WebSearch",
    args: '{"query":"AI 芯片 2026"}',
    status: "ok",
  },
  {
    id: "2",
    name: "WebSearch",
    args: '{"query":"人形机器人 2026"}',
    status: "ok",
  },
  {
    id: "3",
    name: "WebSearch",
    args: '{"query":"量子计算 2026"}',
    status: "error",
    error: "rate limit exceeded",
  },
  {
    id: "4",
    name: "WebFetch",
    args: '{"url":"https://example.com/report"}',
    status: "ok",
  },
];

const Section: FC<{ title: string; hint: string; children: ReactNode }> = ({
  title,
  hint,
  children,
}) => (
  <section className="flex flex-col gap-3">
    <div>
      <h2 className="text-sm font-semibold">{title}</h2>
      <p className="text-muted-foreground mt-0.5 text-xs leading-5">{hint}</p>
    </div>
    {children}
  </section>
);

/** 与生产 ToolRow 收起态同构的壳（预览页不接 assistant-ui 上下文）。 */
const PreviewCard: FC<{
  calls: PtcChildCallView[];
  children: ReactNode;
  defaultOpen?: boolean;
}> = ({ calls, children, defaultOpen = true }) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="bg-background overflow-hidden rounded-xl border">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="hover:bg-muted/40 flex w-full items-center gap-2 px-3 py-2 text-left transition-colors"
      >
        <Code2Icon className="size-4 shrink-0" />
        <span className="text-sm">运行代码</span>
        <span className="text-muted-foreground min-w-0 truncate text-sm">
          并行搜索三大主题最新进展
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          <span className="text-muted-foreground text-xs">
            {calls.length} 次子调用
          </span>
          <RunCodeStatusPips calls={calls} />
          <ChevronDownIcon
            className={cn(
              "text-muted-foreground size-4 transition-transform",
              open && "rotate-180",
            )}
          />
        </span>
      </button>
      {open ? <div className="border-t px-3 py-3">{children}</div> : null}
    </div>
  );
};

const CallLine: FC<{ call: PtcChildCallView }> = ({ call }) => (
  <div className="flex min-w-0 items-start gap-2">
    <span className="mt-0.5">
      {call.status === "ok" ? (
        <CheckIcon className="size-3 shrink-0 text-emerald-600/80 dark:text-emerald-400/80" />
      ) : call.status === "running" ? (
        <LoaderCircleIcon className="text-muted-foreground size-3 shrink-0 animate-spin" />
      ) : (
        <XIcon className="text-destructive size-3 shrink-0" />
      )}
    </span>
    <span className="shrink-0 font-mono text-xs">{call.name}</span>
    <span className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-xs">
      {call.args ?? ""}
    </span>
    {call.error ? (
      <span className="text-destructive max-w-[45%] truncate text-xs">
        {call.error}
      </span>
    ) : null}
  </div>
);

const OutputBlock: FC<{
  sections: { kind: "text" | "console"; text: string }[];
  references: string[];
}> = ({ sections, references }) => (
  <div className="flex flex-col gap-2">
    <pre className="bg-background max-h-60 overflow-auto rounded-md border px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words text-muted-foreground">
      {sections.map((section, index) => (
        <span key={index} className="block">
          {section.kind === "console" ? (
            <span className="text-muted-foreground/70">
              {section.text
                .split("\n")
                .map((line) => `› ${line}`)
                .join("\n")}
            </span>
          ) : (
            section.text
          )}
          {index < sections.length - 1 ? "\n\n" : null}
        </span>
      ))}
    </pre>
    {references.map((reference, index) => (
      <p
        key={index}
        className="text-muted-foreground truncate font-mono text-xs"
      >
        全文已存盘：{reference}
      </p>
    ))}
  </div>
);

export default function RunCodeDevPreview() {
  const parsed = useMemo(
    () => parseRunCodeOutput(stripRunCodeHeader(RAW_OUTPUT)),
    [],
  );
  return (
    <main className="bg-background text-foreground min-h-screen">
      <div className="mx-auto flex max-w-3xl flex-col gap-10 px-6 py-10">
        <header className="flex flex-col gap-2">
          <h1 className="text-lg font-semibold">run_code 卡片校对</h1>
          <p className="text-muted-foreground text-sm leading-6">
            同一份数据（4 次子调用、3 段输出、控制台、外置回执）下的三种信息顺序。
            脚本高亮和输出解析复用生产实现；告诉我选 A / B / C，以及哪里还怪。
          </p>
        </header>

        <Section
          title="A · 卡片式（当前生产）"
          hint="脚本在最前，子调用只列失败项，输出按段分开；适合“先看模型写了什么”。"
        >
          <PreviewCard calls={CALLS}>
            <RunCodeExpanded
              code={CODE}
              calls={CALLS}
              sections={parsed.sections}
              references={parsed.references}
              failed={false}
            />
          </PreviewCard>
        </Section>

        <Section
          title="B · 终端式"
          hint="输出优先，控制台内联在同一个滚动区；脚本收进“查看脚本”，适合“先看结果”。"
        >
          <PreviewCard calls={CALLS}>
            <div className="flex flex-col gap-2">
              <OutputBlock
                sections={parsed.sections}
                references={parsed.references}
              />
              <details className="group rounded-md border">
                <summary className="text-muted-foreground hover:text-foreground cursor-pointer px-3 py-1.5 text-xs transition-colors">
                  查看脚本 · {CODE.split("\n").length} 行
                </summary>
                <div className="border-t p-2">
                  <RunCodeScriptBlock code={CODE} />
                </div>
              </details>
            </div>
          </PreviewCard>
        </Section>

        <Section
          title="C · 结果优先 + 全部子调用"
          hint="输出在最前，成功/失败子调用都逐条列出，脚本最后折叠；适合“我要核对它调了什么”。"
        >
          <PreviewCard calls={CALLS}>
            <div className="flex flex-col gap-2.5">
              <OutputBlock
                sections={parsed.sections}
                references={parsed.references}
              />
              <div className="flex flex-col gap-1">
                <div className="text-muted-foreground text-xs">
                  子调用 {CALLS.length} 次
                </div>
                {CALLS.map((call) => (
                  <CallLine key={call.id ?? call.name} call={call} />
                ))}
              </div>
              <details className="group rounded-md border">
                <summary className="text-muted-foreground hover:text-foreground cursor-pointer px-3 py-1.5 text-xs transition-colors">
                  查看脚本 · {CODE.split("\n").length} 行
                </summary>
                <div className="border-t p-2">
                  <RunCodeScriptBlock code={CODE} />
                </div>
              </details>
            </div>
          </PreviewCard>
        </Section>
      </div>
    </main>
  );
}
