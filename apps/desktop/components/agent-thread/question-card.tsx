"use client";

import { useCallback, useEffect, useRef, useState, type FC } from "react";
import {
  AskUserQuestions,
  type AskUserAnswer,
  type AskUserQuestion,
} from "@/components/ui/ask-user-questions";
import { useT } from "@/lib/i18n";
import { useInteractionSessionId } from "@/lib/pi/pi-interaction-session";
import {
  answerQuestion,
  removePendingQuestion,
  sendQuestionPartial,
  usePendingQuestions,
  type PendingQuestionView,
  type QuestionAnswerItem,
  type QuestionView,
} from "@/lib/pi/pi-question";

/**
 * Question 提问卡片：sidecar 的 Question 工具挂起等答时**独占 composer 位**
 * （Composer 组件在有待答提问时直接渲染本卡片，输入框隐藏）。整流经 onComplete
 * 一次性把全部答案经 question_answer 回传 sidecar，execute 解开挂起、模型收到
 * 格式化答案；Stop/新 prompt 由 sidecar 按取消结算，finish chunk 清空后 composer 复原。
 *
 * 关闭（header X 或 Esc）＝ **不回答**，不是停止：按取消结算提问，模型收到
 * 「用户取消了这次提问，自行判断是否继续」后把这一轮走完。它**不能**走 cancelRun——
 * 那会 abort 整轮，而目标模式把 abort 当终局，于是「收起一张卡」把整条自治目标停了。
 * 要停整条运行，composer 上的 Stop 是明确入口，不该由 X 顺带完成。
 *
 * 目标模式的宽限卡（expiresAt 有值）另走两条路：
 * - 作答过程中每 400ms 把当前答案快照经 question_partial 推给 sidecar，宽限
 *   按最后一次活动重新计时；超时结算时已答内容会被保留，只有未答的题按推荐项补齐。
 * - 卡片上方显示倒计时与「继续等待」，用户即使只是在阅读也能主动续期。
 */

/** 中间答案的防抖：每次按键都发请求没必要，400ms 足够覆盖正常作答节奏 */
const PARTIAL_DEBOUNCE_MS = 400;

/** 线格式 → 组件形态；id 按数组下标回落 q-<i>/o-<i>（与 sidecar 格式化端同约定） */
function toComponentQuestion(
  q: QuestionView,
  i: number,
  nextLabel: string,
): AskUserQuestion {
  return {
    id: `q-${i}`,
    title: q.title,
    options: q.options?.map((o, j) => ({
      id: `o-${j}`,
      title: o.title,
      description: o.description,
    })),
    multiSelect: q.multiSelect,
    // 选择题默认给"其它"输入行（freeText 本身就是整框 textarea，不再叠加）
    allowOther: q.freeText ? false : (q.allowOther ?? true),
    otherPlaceholder: q.otherPlaceholder,
    freeText: q.freeText,
    freeTextPlaceholder: q.freeTextPlaceholder,
    nextLabel,
  };
}

/** 组件答案 → 线格式；question_partial 与 question_answer 共用 */
function toAnswerItems(answers: Record<string, AskUserAnswer>): QuestionAnswerItem[] {
  return Object.values(answers).map((a) => ({
    questionId: a.questionId,
    selectedIds: a.selectedIds ?? [],
    ...(a.otherText ? { otherText: a.otherText } : {}),
    ...(a.skipped ? { skipped: true } : {}),
  }));
}

/** 宽限倒计时：role=timer 但不逐秒播报；「继续等待」给它一个键盘可达的续期入口 */
const QuestionDeadline: FC<{ expiresAt: string; onExtend: () => void }> = ({
  expiresAt,
  onExtend,
}) => {
  const t = useT();
  const deadline = Date.parse(expiresAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  if (!Number.isFinite(deadline)) return null;
  const remaining = Math.max(0, Math.ceil((deadline - now) / 1000));
  return (
    <div
      data-slot="aui-question-deadline"
      className="text-muted-foreground flex items-center justify-between gap-2 px-1 text-3xs"
    >
      <span role="timer" aria-live="off" className="tabular-nums">
        {remaining > 0
          ? t("chat.question.deadlineRemaining", { seconds: remaining })
          : t("chat.question.deadlineExpired")}
      </span>
      <button
        type="button"
        onClick={onExtend}
        className="hover:text-foreground shrink-0 underline underline-offset-2"
      >
        {t("chat.question.keepWaiting")}
      </button>
    </div>
  );
};

const QuestionFlow: FC<{ threadId: string; pending: PendingQuestionView }> = ({
  threadId,
  pending,
}) => {
  const t = useT();
  // onComplete 后先本地隐藏：结算回环（sidecar 恢复流式输出）期间不该再允许重复提交
  const [answered, setAnswered] = useState(false);
  // 关闭后同样本地隐藏（结算请求自己会把条目从挂起列表里摘掉，这里只是先一步收卡）
  const [dismissed, setDismissed] = useState(false);
  // 受控答案：中间答案、续期按钮和最终提交都读同一份事实
  const [answers, setAnswers] = useState<Record<string, AskUserAnswer>>({});
  const [expiresAt, setExpiresAt] = useState<string | undefined>(pending.expiresAt);
  const answersRef = useRef(answers);
  const partialTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    answersRef.current = answers;
  }, [answers]);

  // 回拉/重放可能带来新的截止时间（例如刷新后重建卡片）。只接受更晚的截止：
  // 快照里的 expiresAt 是发起时的值，用户续期后不该被旧快照拉回去
  useEffect(() => {
    const incoming = pending.expiresAt;
    setExpiresAt((prev) => {
      if (!incoming) return prev;
      if (!prev) return incoming;
      return Date.parse(incoming) > Date.parse(prev) ? incoming : prev;
    });
  }, [pending.questionId, pending.expiresAt]);

  useEffect(
    () => () => {
      mountedRef.current = false;
      if (partialTimer.current) clearTimeout(partialTimer.current);
    },
    [],
  );

  const flushPartial = useCallback(
    async (next: Record<string, AskUserAnswer>) => {
      // 只有带截止时间的卡（目标宽限）需要中间答案；阻塞卡没有超时逻辑
      if (!expiresAt) return;
      try {
        const res = await sendQuestionPartial(threadId, pending.questionId, toAnswerItems(next));
        if (!mountedRef.current) return;
        if (res.ok && res.expiresAt) setExpiresAt(res.expiresAt);
        // ok=false = 提问已结算/已超时：卡片即将被 resolved 帧移除，停掉倒计时
        else if (!res.ok) setExpiresAt(undefined);
      } catch {
        // 中间答案尽力而为：失败不阻塞作答，服务端仍按自己的宽限计时
      }
    },
    [expiresAt, threadId, pending.questionId],
  );

  const handleAnswersChange = (next: Record<string, AskUserAnswer>) => {
    setAnswers(next);
    if (!expiresAt) return;
    if (partialTimer.current) clearTimeout(partialTimer.current);
    partialTimer.current = setTimeout(() => {
      partialTimer.current = null;
      void flushPartial(next);
    }, PARTIAL_DEBOUNCE_MS);
  };

  const keepWaiting = () => {
    if (partialTimer.current) {
      clearTimeout(partialTimer.current);
      partialTimer.current = null;
    }
    void flushPartial(answersRef.current);
  };

  if (answered || dismissed) return null;

  return (
    <div className="flex w-full flex-col gap-1">
      {pending.source?.kind === "mcp" ? (
        <div className="text-muted-foreground px-1 text-3xs" data-slot="aui-question-source">
          MCP · {pending.source.server ?? "server"}
        </div>
      ) : null}
      {expiresAt ? <QuestionDeadline expiresAt={expiresAt} onExtend={keepWaiting} /> : null}
      <AskUserQuestions
        questions={pending.questions.map((q, i) =>
          toComponentQuestion(q, i, t("chat.question.continue")),
        )}
        answers={answers}
        onAnswersChange={handleAnswersChange}
        skipLabel={t("chat.question.skip")}
        dismissLabel={t("chat.question.dismiss")}
        progressLabel={(index, total) =>
          t("chat.question.progress", { index: index + 1, total })
        }
        onDismiss={() => {
          setDismissed(true);
          if (partialTimer.current) clearTimeout(partialTimer.current);
          removePendingQuestion(threadId, pending.questionId);
          const fallbackCancel = () =>
            answerQuestion(threadId, pending.questionId, [], { cancelled: true }).catch(
              () => {},
            );
          // question_answer 走管理队列，可能被慢命令堵住；先经快通道取消，
          // 避免宽限在取消之前触发、把「关闭」变成「按推荐项继续」。快通道
          // 已结算/确认陈旧时不再发权威取消（否则侧车会记一条无挂起项的错误）；
          // 只有请求本身失败才走权威兜底。
          if (!expiresAt) {
            fallbackCancel();
            return;
          }
          void sendQuestionPartial(threadId, pending.questionId, [], {
            cancelled: true,
          }).catch(fallbackCancel);
        }}
        onComplete={(completed: Record<string, AskUserAnswer>) => {
          setAnswered(true);
          if (partialTimer.current) clearTimeout(partialTimer.current);
          const items = toAnswerItems(completed);
          // 同上：最终答案先落快通道。这样即使 question_answer 在管理队列里
          // 等过 60 秒宽限，超时结算也能保留用户刚提交的答案，而不是用推荐项
          // 覆盖它；随后到达的 question_answer 会按陈旧条目结算
          if (expiresAt) {
            void sendQuestionPartial(threadId, pending.questionId, items).catch(() => {});
          }
          answerQuestion(threadId, pending.questionId, items).catch(() => {});
        }}
      />
    </div>
  );
};

export const QuestionCard: FC = () => {
  // 台账键 = pi sessionId（不是 mainThreadId：本会话新建的线程是 __LOCALID_
  // 草稿 id，拿它查永远 miss，卡片不上屏），作答/就地移除也用同一键
  const sessionId = useInteractionSessionId();
  const pending = usePendingQuestions(sessionId);

  if (!sessionId || pending.length === 0) return null;

  return (
    <div
      data-slot="aui-question-card"
      className="flex w-full flex-col items-center gap-2"
    >
      {pending.map((q) => (
        <QuestionFlow key={q.questionId} threadId={sessionId} pending={q} />
      ))}
    </div>
  );
};
