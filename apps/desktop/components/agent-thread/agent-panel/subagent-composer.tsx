"use client";

import { useId, useRef, useState, type FC } from "react";
import { ArrowUpIcon, LoaderCircleIcon } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useModelDisplayName } from "@/lib/pi/pi-models";
import {
  sendSubagentMessage,
  type SubagentRunState,
} from "@/lib/subagent/subagent-runs";

/**
 * 子智能体面板的输入 Composer（独立组件，不复用主会话 Composer）。
 *
 * 为什么独立：主 Composer 绑死主 thread 的 AUI runtime（composer 状态、模型
 * 选择、审批档位、附件/@提及/命令、队列语义），而这里的发送目标是子代理：
 * - running = steer（下一个模型边界消费）；
 * - 终态 = 带存档历史 resume 续聊；
 * - 模型/审批/附件都由子代理定义与父会话决定，不该出现对应控件。
 *
 * 视觉规格对齐主对话 Composer（`composer.tsx`）：卡片圆角/边框/投影一致，
 * 底栏「左提示 + 右圆形发送」，输入区自动增高（field-sizing）。纯展示层，
 * 状态与语义都在本组件内，tab 只负责挂载。
 */

const SendButton: FC<{
  sending: boolean;
  disabled: boolean;
  onClick: () => void;
}> = ({ sending, disabled, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-label="发送"
    title="发送（Enter）"
    className="bg-primary text-primary-foreground hover:bg-primary/85 focus-visible:ring-ring/40 inline-flex size-7 shrink-0 items-center justify-center rounded-full shadow-sm transition-[background-color,opacity,transform] focus-visible:ring-2 focus-visible:outline-none active:scale-95 disabled:pointer-events-none disabled:opacity-40"
  >
    {sending ? (
      <LoaderCircleIcon className="size-4 animate-spin" />
    ) : (
      <ArrowUpIcon className="size-4" />
    )}
  </button>
);

export const SubagentComposer: FC<{ run: SubagentRunState }> = ({ run }) => {
  const t = useT();
  const [text, setText] = useState("");
  // 本次委派实际使用的模型（快照/绑定带回）：发送键左侧只读展示——
  // 子代理模型由定义固定，不可在此切换
  const modelLabel = useModelDisplayName(run.modelId);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const expired = run.expired;
  const running = run.status === "running";
  // 终态但没留下历史 = 续聊只会凭空重开（模型看不到之前做过什么），
  // 输入行禁用并说清原因，而不是发出去才在下面报错。
  const cannotResume = !running && !run.canResume;

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    setError(undefined);
    try {
      await sendSubagentMessage(run.delegationId, body);
      setText("");
      inputRef.current?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  const hint = running
    ? "发送后将在子智能体下一步送达"
    : "发送将以此会话的上下文继续运行";

  // 终态但无存档 / 记录已过期：不摆一个发不出去的输入框，直接说明无法续聊
  if (expired || (!running && cannotResume)) {
    return (
      <div className="px-3 py-2">
        <div className="mx-auto w-full max-w-[var(--thread-max-width,52.5rem)]">
          <p className="text-muted-foreground text-xs">
            {expired
              ? "运行记录已过期，无法继续对话"
              : run.status === "interrupted"
                ? "运行被中断且上下文未存档，无法续聊；请重新派发子任务"
                : "此委派没有可续聊的存档历史；请重新派发子任务"}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="px-3 py-2">
      {/* 提示挪到卡片上方一行小字（底栏只留发送键，与主 Composer 的底栏
          分工一致）；卡内不再放说明文案。面板里没有 --thread-max-width 时
          回退主对话默认宽度，窄面板下自然收缩 */}
      <div className="mx-auto w-full max-w-[var(--thread-max-width,52.5rem)]">
        <p
          id={hintId}
          className="text-muted-foreground mb-1 px-1 text-[0.6875rem] leading-4"
        >
          {hint}
        </p>
        <div
          className="cursor-text rounded-[var(--composer-radius,var(--radius-xl,1rem))] border border-border bg-background p-2 shadow-[0_2px_12px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04)] focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/30"
          onClick={() => inputRef.current?.focus()}
        >
          <textarea
            ref={inputRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            disabled={sending}
            rows={1}
            aria-label="给子智能体发送消息"
            aria-describedby={hintId}
            placeholder={running ? "插话给子智能体…" : "继续对话…"}
            className="placeholder:text-muted-foreground max-h-48 min-h-14 w-full resize-none bg-transparent px-2 py-1 text-base leading-6 outline-none [field-sizing:content] disabled:opacity-50"
          />
          <div className="mt-0.5 flex items-center gap-2">
            {modelLabel ? (
              <span
                className="text-muted-foreground min-w-0 truncate text-xs"
                title={run.modelId}
              >
                {modelLabel}
              </span>
            ) : null}
            <span className="min-w-0 flex-1" />
            <SendButton
              sending={sending}
              disabled={sending || !text.trim()}
              onClick={() => void send()}
            />
          </div>
        </div>
        {error ? <p className="text-destructive mt-1 px-1 text-xs">{error}</p> : null}
        <p
          data-slot="ai-disclaimer"
          className="text-muted-foreground mx-auto mt-1 w-full max-w-[var(--thread-max-width,52.5rem)] px-1 pt-1 text-center text-xs"
        >
          {t("chat.disclaimer")}
        </p>
      </div>
    </div>
  );
};
