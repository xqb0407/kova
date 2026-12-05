"use client";

import { CircleQuestionMark, MessageCircleIcon } from "lucide-react";
import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import { CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  ReasoningChevron,
  ReasoningContent,
  ReasoningRoot,
  ReasoningText,
} from "@/components/assistant-ui/elements/reasoning";
import { useT } from "@/lib/i18n";

/**
 * Question 工具在消息列表里的已答留痕：默认收起为「已询问 N 个问题」，
 * 展开显示每题与用户的回答（提问当下的交互仍归 composer 上方的卡片，
 * 见 question-card.tsx；回答完成后列表里以本条目留痕，刷新后随历史重建）。
 * 样式与 reasoning 折叠同构（同一套 Collapsible + 展开动画，无左边框）；
 * 输出文本格式由 sidecar question-tools.ts 的 formatAnswersForLLM 定义，
 * 此处按行宽松解析（Q<i>: 标题行开块，选择:/回答:/补充: 前缀剥掉）。
 */

type QaItem = { title: string; answer: string; autoFilled?: boolean };
type AutoContinued = "skip" | "timeout";

/** sidecar formatAnswersForLLM 的自动填充标记（线格式，不随界面语言变化） */
const AUTO_MARK = "（自动按推荐项）";

function parseAnswered(output: unknown): {
  cancelled: boolean;
  autoContinued: AutoContinued | null;
  items: QaItem[];
} {
  if (typeof output !== "string") return { cancelled: false, autoContinued: null, items: [] };
  const text = output.trim();
  if (!text) return { cancelled: false, autoContinued: null, items: [] };
  if (text.startsWith("用户取消了这次提问")) {
    return { cancelled: true, autoContinued: null, items: [] };
  }
  // 策略跳过/目标宽限超时（sidecar question-tools 的两条固定前缀）：没有人工
  // 答案，但仍按推荐项继续了，留痕要如实说明而不是伪装成用户已答
  const autoContinued: AutoContinued | null = text.startsWith("用户没有在限定时间内")
    ? "timeout"
    : text.startsWith("这次提问按当前提问设置跳过了")
      ? "skip"
      : null;
  const items: QaItem[] = [];
  let current: QaItem | null = null;
  for (const line of text.split("\n")) {
    const m = /^Q\d+: (.*)$/.exec(line);
    if (m) {
      current = { title: m[1].trim(), answer: "" };
      items.push(current);
      continue;
    }
    if (!current) continue;
    const stripped = line.replace(/^(?:选择|回答|补充):\s*/, "");
    const autoFilled = stripped.includes(AUTO_MARK);
    const value = stripped.split(AUTO_MARK).join("");
    current.answer = current.answer ? `${current.answer}\n${value}` : value;
    if (autoFilled) current.autoFilled = true;
  }
  return { cancelled: false, autoContinued, items };
}

export const QuestionToolRow: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
}) => {
  // Hook 必须无条件调用：工具部件会随 result 到达从「不渲染」切到「渲染」，
  // 早期 return 之后再取 useT 会造成 hook 数量前后不一致（React 19 直接报
  // 内部错误 Expected static flag was missing）。
  const t = useT();
  // 提问进行中不渲染（composer 卡片是交互面）；结果未到也不占位
  if (status?.type === "running" || result == null) return null;
  const asked = (args as { questions?: unknown[] } | undefined)?.questions;
  const count = Array.isArray(asked) ? asked.length : 0;
  const { cancelled, autoContinued, items } = parseAnswered(result);
  if (!cancelled && !autoContinued && items.length === 0) return null;
  const suffix = cancelled
    ? t("chat.question.cancelledSuffix")
    : autoContinued === "timeout"
      ? t("chat.question.timeoutSuffix")
      : autoContinued === "skip"
        ? t("chat.question.autoSkippedSuffix")
        : "";
  const displayAnswer = (item: QaItem): string => {
    if (!item.answer) return t("chat.question.emptyAnswer");
    if (item.answer === "（跳过未答）") return t("chat.question.skippedAnswer");
    if (item.answer === "（未作答，按最合理假设继续）") {
      return t("chat.question.notAnsweredAuto");
    }
    if (item.answer === "（空回答）") return t("chat.question.emptyAnswer");
    return item.autoFilled
      ? `${item.answer}${t("chat.question.autoFilled")}`
      : item.answer;
  };
  return (
    <ReasoningRoot variant="ghost" data-slot="question-tool-row">
      {/* 触发行与 reasoning-trigger 同款（chevron 随展开旋转） */}
      <CollapsibleTrigger
        className="group/trigger text-muted-foreground hover:text-foreground flex max-w-[75%] origin-left items-center gap-2 py-1.5 text-sm transition-[color,scale] "
      >
        <CircleQuestionMark className="size-4 shrink-0" />
        <span className="inline-block leading-none">
          {t("chat.question.askedCount", { count: count || items.length })}
          {suffix}
        </span>
        <ReasoningChevron />
      </CollapsibleTrigger>
      <ReasoningContent>
        <ReasoningText>
          <div className="space-y-3">
            {cancelled ? (
              <p>{t("chat.question.cancelledBody")}</p>
            ) : (
              <>
                {autoContinued ? (
                  <p>
                    {autoContinued === "timeout"
                      ? t("chat.question.timeoutBody")
                      : t("chat.question.skipBody")}
                  </p>
                ) : null}
                {items.map((it, i) => (
                  <div key={i}>
                    <p className="font-medium text-foreground/90">{it.title}</p>
                    <p className="whitespace-pre-wrap">{displayAnswer(it)}</p>
                  </div>
                ))}
              </>
            )}
          </div>
        </ReasoningText>
      </ReasoningContent>
    </ReasoningRoot>
  );
};
