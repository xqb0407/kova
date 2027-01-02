"use client";

import { useAui } from "@assistant-ui/react";
import { useEffect, useRef, type FC, type ReactNode } from "react";
import { toast } from "@/components/ui/toast";
import {
  matchesShortcut,
  type ShortcutConfig,
} from "@/lib/shortcuts";
import { notifyNoModelSelected } from "@/lib/pi/pi-model-gate";
import { blockSendIfQueueFull } from "@/lib/pi/pi-queue-limit";
import { useT } from "@/lib/i18n";
import { sendAnnotationsOnly } from "@/components/agent-thread/composer-annotations-send";

/**
 * 输入框键盘守卫：
 * 1) 输入法回车守卫——WKWebView 下回车确认候选词的 keydown 常带 isComposing=false
 *    （或紧随 compositionend 之后送达），库内建的 composing 检查拦不住，导致误发送。
 *    display:contents 包装层上以捕获阶段监听：组合中的 Enter 记入「以 Enter 提交」
 *    标记并只拦传递（候选词确认走默认）；组合结束后 120ms 内的 Enter 仅当该标记
 *    在（= 确实是 Enter 提交的回声）才拦下。无差别时间窗会把「空格/数字选词后
 *    快速按回车发送」的真实按键一并吞掉——按两下才发出去的根源。
 * 2) 自定义发送——「发送消息」被绑成非 Enter 组合时（submitMode="none"），库不会在
 *    Enter 提交，这里捕获命中绑定即 aui.composer.send({ steer: false })（运行中
 *    = 排队）；Enter 落回库默认→换行。
 * 3) 模型不可用闸门——noModel 时有内容的发送组合不提交（toast 说明原因）；
 *    空草稿照旧放行，让 Enter 保持换行语义。
 * 用原生 DOM 而非 lexical 命令：app 与库解析到的 @lexical/react 是两份模块实例，
 * useLexicalComposerContext 拿不到库内的 Composer 上下文。
 */
export const ImeEnterGuard: FC<{
  children: ReactNode;
  send: ShortcutConfig;
  interceptSend: boolean;
  noModel: boolean;
  noModelHint: string | null;
  /** 当前线程草稿里有失效的资料库引用：任何发送路径都拦下 */
  hasMissingRefs: boolean;
  /** 优化进行中：Enter/Escape 全吞，自定义发送组合只拦键不发送 */
  blocked?: boolean;
  /** 排队条用户可见条数：队列容量守卫用（见 pi-queue-limit） */
  queueCount: number;
  /** 队列里是否有任意条目（含不可见的内部报告）：决定发送是否会进排队车道 */
  queueHasAny: boolean;
  /** 草稿里有划词注释：空正文也可发送（空闲直接发、运行中按排队车道） */
  hasAnnotations: boolean;
}> = ({
  children,
  send,
  interceptSend,
  noModel,
  noModelHint,
  hasMissingRefs,
  blocked = false,
  queueCount,
  queueHasAny,
  hasAnnotations,
}) => {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const aui = useAui();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let compositionEndedAt = 0;
    let composingEnterSeen = false;
    const onCompositionStart = () => {
      composingEnterSeen = false;
    };
    const onCompositionEnd = () => {
      compositionEndedAt = performance.now();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const composing = event.isComposing || event.keyCode === 229;
      if (composing) {
        if (event.key === "Enter") composingEnterSeen = true;
        // 组合中的 Enter 只拦传递（preventDefault 可能拦掉候选词提交，候选词
        // 确认仍走默认）
        event.stopPropagation();
        return;
      }
      // 外部锁定态（提示词优化进行中）：Enter/Escape 连默认行为一起吞
      if (blocked && (event.key === "Enter" || event.key === "Escape")) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (
        event.key === "Enter" &&
        composingEnterSeen &&
        performance.now() - compositionEndedAt <= 120
      ) {
        // 组合刚结束的回声 Enter 已是普通按键，浏览器默认行为
        // 就是往 contenteditable 插一个换行——必须连默认行为一起吞掉，
        // 否则字确认了、行也白换
        composingEnterSeen = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      // 自定义发送组合（如 ⌘Enter 之外的绑定）：组合态不劫持，交由 IME 逻辑处理。
      // 「仅注释、无正文」时库原生发送会被 canSend 挡住，任何绑定都由此接管；
      // 运行中 Shift+⌘/Ctrl+Enter 同正文口径 = 并入当前轮（空正文同样生效）
      const composerCanSend = aui.composer.getState().canSend;
      const annotationOnly = !composerCanSend && hasAnnotations;
      const threadRunning = aui.thread.getState().isRunning;
      const annotationSteer =
        annotationOnly &&
        threadRunning &&
        event.key === "Enter" &&
        event.shiftKey &&
        (event.ctrlKey || event.metaKey);
      if (
        !composing &&
        (annotationSteer ||
          (matchesShortcut(event, send) && (interceptSend || annotationOnly)))
      ) {
        event.preventDefault();
        event.stopPropagation();
        // 锁定态：自定义发送组合只拦键，不发送
        if (blocked) return;
        // 模型不可用：有草稿才拦（空草稿本就没得发，组合键等价于无操作）
        if (noModel && noModelHint && (composerCanSend || annotationOnly)) {
          notifyNoModelSelected(noModelHint);
          return;
        }
        // 资料库引用失效守卫：有失效引用就不发（与 Enter / 发送按钮同一口径）
        if (composerCanSend && hasMissingRefs) {
          toast.error(t("chat.composer.staleRef"));
          return;
        }
        // 队列容量守卫（见 pi-queue-limit）：显式 followUp 车道会进排队，
        // 排队已满则拦下提示——sidecar 静默拒绝 + 草稿已清 = 丢一条消息。
        // steer 分支（并入）不占队列容量，不走这道守卫
        if (
          composerCanSend &&
          blockSendIfQueueFull(
            threadRunning || queueHasAny,
            queueCount,
          )
        ) {
          return;
        }
        if (annotationOnly) {
          // 空正文仅划词注释：运行中可并入（Shift+⌘/Ctrl+Enter）或显式 followUp
          // 进排队车道；空闲时无需声明车道
          if (annotationSteer) {
            sendAnnotationsOnly(aui, "steer");
            return;
          }
          if (blockSendIfQueueFull(threadRunning || queueHasAny, queueCount)) return;
          sendAnnotationsOnly(aui, threadRunning ? "followUp" : undefined);
          return;
        }
        // 显式排队车道：store 暴露 queue adapter 后，运行中不带 steer 选项的
        // 发送会被 core 默认路由成并入当前轮（append 里 message.steer ??
        // isRunning），自定义绑定语义（普通发送）必须显式声明 followUp
        aui.composer.send({ steer: false });
      }
    };
    el.addEventListener("keydown", onKeyDown, true);
    el.addEventListener("compositionstart", onCompositionStart, true);
    el.addEventListener("compositionend", onCompositionEnd, true);
    return () => {
      el.removeEventListener("keydown", onKeyDown, true);
      el.removeEventListener("compositionstart", onCompositionStart, true);
      el.removeEventListener("compositionend", onCompositionEnd, true);
    };
  }, [aui, interceptSend, noModel, noModelHint, hasMissingRefs, send, blocked, queueCount, queueHasAny, hasAnnotations, t]);
  return (
    <div ref={ref} style={{ display: "contents" }}>
      {children}
    </div>
  );
};
