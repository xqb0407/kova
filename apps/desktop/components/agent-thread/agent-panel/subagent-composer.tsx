"use client";

import { useRef, useState, type FC } from "react";
import { ArrowUpIcon, LoaderCircleIcon } from "lucide-react";
import { useT } from "@/lib/i18n";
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
 * 视觉规格对齐主对话 Composer（`composer.tsx`）：单行胶囊输入 + 右侧圆形发送，
 * 输入区自动增高（field-sizing），超过 `max-h-40` 后内部滚动，避免长文本把
 * 右侧面板顶掉。纯展示层，状态与语义都在本组件内，tab 只负责挂载。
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
    // mb-0.5：单行时输入区 36px、按钮 32px，items-end 贴底会让按钮中心比胶囊
    // 中心低 2px（肉眼看得出来「没居中」）；上提 2px 后单行严格居中，多行时
    // 仍然是贴底（只差 2px 的内缩，不影响「发送键始终贴底」的语义）
    className="bg-primary text-primary-foreground hover:bg-primary/85 focus-visible:ring-ring/40 mb-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-full shadow-sm transition-[background-color,opacity,transform] focus-visible:ring-2 focus-visible:outline-none active:scale-95 disabled:pointer-events-none disabled:opacity-40"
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
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const inputRef = useRef<HTMLTextAreaElement>(null);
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
      {/* 卡内不放说明文案：底栏只留发送键，与主 Composer 的分工一致；
          面板里没有 --thread-max-width 时回退主对话默认宽度，窄面板下自然收缩 */}
      <div className="mx-auto w-full max-w-[var(--thread-max-width,52.5rem)]">
        {/* 与搜索框同一产品要求：聚焦不显示 focus ring/边框高亮（光标即提示）。
            单行胶囊：输入区与发送键同排，输入变长时只向上撑高，发送键始终贴底 */}
        <div
          className="flex cursor-text items-end gap-1.5 rounded-[var(--composer-radius,24px)] border border-(--composer-hairline) bg-background p-1.5 shadow-[0_1px_1px_rgb(0_0_0/0.03)] focus-within:border-(--composer-hairline-focus)"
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
            placeholder={running ? "插话给子智能体…" : "继续对话…"}
            className="placeholder:text-(--placeholder) max-h-40 min-h-9 w-full flex-1 resize-none overflow-y-auto overscroll-contain bg-transparent px-2 py-1.5 text-[0.9375rem] leading-6 outline-none [field-sizing:content] disabled:opacity-50"
          />
          <SendButton
            sending={sending}
            disabled={sending || !text.trim()}
            onClick={() => void send()}
          />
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
