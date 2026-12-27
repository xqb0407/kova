"use client";

import { ComposerAttachments } from "@/components/assistant-ui/elements/attachment.aui";
import { ComposerQuotePreview } from "@/components/assistant-ui/elements/quote.aui";
import { ComposerAnnotations } from "@/components/agent-thread/composer-annotations";
import { useChatAnnotations } from "@/lib/composer/use-chat-annotations";
import { GroupedTriggerPopover } from "@/components/agent-thread/composer-grouped-popover";
import { LibraryAutoHintsBar } from "@/components/agent-thread/library-auto-hints-bar";
import {
  useComposerSlashMenu,
  useComposerMention,
} from "@/components/agent-thread/composer-commands";
import {
  CmComposerInput,
  focusComposer,
} from "@/components/agent-thread/cm-composer-input";
import { PromptOptimizeOverlay } from "@/components/agent-thread/prompt-optimize-overlay";
import { toast } from "@/components/ui/toast";
import { hydrateCodeComments } from "@/lib/composer/code-comment-store";
import { withoutInternalReportEntries } from "@/lib/pi/queue-rows";
import { codeCommentsFromContent } from "./code-comment-message";
import { useT } from "@/lib/i18n";
import { directiveChipVariants } from "@/components/assistant-ui/elements/directive-text.aui";
import { ElementRefDialogHost } from "./element-ref-dialog";
import { CodeCommentDialogHost } from "./code-comment-dialog";
import { McpPromptDialog } from "@/components/agent-thread/mcp-prompt-dialog";
import { useModelGate } from "@/lib/pi/pi-model-gate";
import { usePiQueue } from "@/lib/pi/pi-runtime";
import { piSessionIdForThread } from "@/lib/pi/pi-thread-adapter";
import { cancelOptimize, optimizePrompt } from "@/lib/pi/pi-prompt-optimize";
import {
  useLibraryRefGuard,
  useMissingLibraryRefs,
} from "@/lib/workspace/library-ref-guard";
import { usePendingQuestions } from "@/lib/pi/pi-question";
import { useInteractionSessionId } from "@/lib/pi/pi-interaction-session";
import { Button } from "@/components/ui/button";
import {
  ComposerPrimitive,
  MessagePrimitive,
  useAui,
  useAuiState,
} from "@assistant-ui/react";
import {
  resolveComposerSubmitMode,
  useShortcuts,
} from "@/lib/shortcuts";
import { useEffect, useMemo, useRef, useState, type FC } from "react";
import { QuestionCard } from "@/components/agent-thread/question-card";
import { ImeEnterGuard } from "@/components/agent-thread/composer-ime-guard";
import { ComposerToolbar } from "@/components/agent-thread/composer-toolbar";
import { ComposerSections } from "@/components/agent-thread/composer-sections";
import { ComposerWorkspaceFooter } from "@/components/agent-thread/composer-footer";
import {
  resolveComposerFeatures,
  type ComposerFeatureOverrides,
  type ComposerPreset,
} from "@/components/agent-thread/composer-features";
import { cn } from "@/lib/utils";

/** 草稿失效引用守卫的订阅边界：草稿文本每按一个键就变，但只有这条校验需要它。
 *  挂在 Composer 顶层会让整张输入卡（附件条/菜单/模式与模型选择器）随每次
 *  按键重渲，这部分开销直接算进键盘交互的 INP processing。 */
const LibraryRefGuard: FC<{ threadId: string }> = ({ threadId }) => {
  const draftText = useAuiState((s) => s.composer.text);
  useLibraryRefGuard(threadId, draftText);
  return null;
};

export type ComposerProps = {
  /** 空会话（欢迎页）形态：实心底 + 不启用玻璃底纱 */
  empty?: boolean;
  /** 能力预设；默认 main。副屏/其他智能体页面用 side-chat 或自定义 features */
  preset?: ComposerPreset;
  /** 逐组覆盖 preset 的能力位（对象需稳定引用，配合上层 memo 使用） */
  features?: ComposerFeatureOverrides;
  /** 覆盖输入占位；不传按 preset 选主对话/追问文案 */
  placeholder?: string;
};

/**
 * 输入卡组合根。
 *
 * 能力差异全部走 `preset` / `features`，组件内部不再读副屏 scope 做视觉裁剪：
 * - `preset="main"`：主对话全集；
 * - `preset="side-chat"`：同一套工具行，收掉工作目录/能力档/设计主题/任务胶囊；
 * - 其他智能体页面可以继续覆盖 features，或由 `<Thread composer={...} />`
 *   整块替换输入区。
 */
export const Composer: FC<ComposerProps> = ({
  empty = false,
  preset = "main",
  features: featureOverrides,
  placeholder: placeholderProp,
}) => {
  const features = useMemo(
    () => resolveComposerFeatures(preset, featureOverrides),
    [preset, featureOverrides],
  );
  // / 指令菜单（命令/技能/MCP 工具三分类）与 @ 提及（子智能体 + 资料库），
  // 数据聚合见 composer-commands.ts。能力档入口按 features 开关（副屏不承载
  // plan/goal/team，菜单里也不出现）。
  const mention = useComposerMention();
  const slash = useComposerSlashMenu({
    includeCapabilityModes: features.toolbar.capabilityModes,
  });
  // 提问卡片与输入框互斥：Question 工具挂起期间整条 composer 让位给卡片
  // （作答/跳过 → question_answer 结算 → finish chunk 清空，composer 复原）
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  // 划词注释草稿：决定「仅注释」时是否允许空正文发送
  const annotations = useChatAnnotations(threadId);
  const hasAnnotations =
    features.input.annotations && annotations.length > 0;
  // 队列容量守卫的数据源：排队条已满时拦截发送（ImeEnterGuard 同口径）
  const { queue: queueState } = usePiQueue();
  // 发送拦截只看当前线程：旧线程残留的失效状态不阻塞当前对话
  const missingRefs = useMissingLibraryRefs(threadId).length > 0;
  // 查询键必须是 sessionId：本会话新建的线程 mainThreadId 是 __LOCALID_ 草稿
  // id，拿它查挂起台账永远 miss（卡片不上屏），见 pi-interaction-session
  const interactionSessionId = useInteractionSessionId();
  const questions = usePendingQuestions(interactionSessionId);
  // 发送键：Enter / ⌘Enter 交库原生提交；其余组合 submitMode="none"，由守卫拦截
  const { sendMessage } = useShortcuts();
  const submitMode = resolveComposerSubmitMode(sendMessage);
  const interceptSend = submitMode === "none";
  // 模型不可用（没选 / 选的那个已被删）：发送入口整体关停，占位文案同步指向
  // 模型选择器（见 pi-model-gate）
  const gate = useModelGate();
  const noModel = !gate.usable;

  // 提示词优化：当前草稿交给会话模型做独立 one-shot 改写（芯片保护在
  // sidecar 表驱动还原），进行中全锁、结果回填、toast 可撤销（⌘Z 同效）
  const aui = useAui();
  const t = useT();
  const [optimizing, setOptimizing] = useState(false);
  const jobIdRef = useRef<string | null>(null);
  const prevTextRef = useRef<string | null>(null);
  const draftHasText = useAuiState((s) => s.composer.text.trim().length > 0);
  // 新对话页的 @// 弹层固定向上：下方是推荐入口，向下弹会把它整块盖住；
  // 对话页保持 auto（输入框贴底时本来就只会向上翻，小窗也还有向下兜底）
  const isNewChat = useAuiState((s) => s.thread.messages.length === 0);

  const handleOptimize = async () => {
    const draft = aui.composer.getState().text;
    if (!draft.trim() || jobIdRef.current) return;
    const jobId = crypto.randomUUID();
    jobIdRef.current = jobId;
    prevTextRef.current = draft;
    setOptimizing(true);
    // UI 线程 id ≠ 会话 id：本会话内新建的线程 id 恒为草稿 id（__LOCALID_…），
    // 只有刷新恢复后才相等。sidecar 要用真会话 id 才能读到会话模型真值——
    // 传草稿 id 会查不到会话、回落到全局默认模型（界面显示 A、优化却跑 B 的根因）。
    const sessionId = threadId ? piSessionIdForThread(threadId) : undefined;
    try {
      const res = await optimizePrompt({
        threadId: threadId ?? "default",
        ...(sessionId ? { sessionId } : {}),
        // 界面当前显示的模型：草稿期（会话行还不存在）sidecar 取不到会话模型，
        // 这份 hint 是让「看到的模型 = 优化用的模型」成立的唯一通道
        ...(gate.selected ? { model: gate.selected } : {}),
        jobId,
        text: draft,
      });
      // jobId 失配 = 已本地取消或被覆盖，晚到的应答作废、不回填
      if (res === "cancelled" || jobIdRef.current !== jobId) return;
      aui.composer.setText(res.text);
      focusComposer();
      toast.success({
        title: t("chat.composer.optimizedToast"),
        // description: res.chipCount > 0 ? `${res.chipCount} 个芯片保持原样` : undefined,
        duration: 6000,
        action: {
          label: t("chat.composer.undo"),
          onClick: () => {
            aui.composer.setText(prevTextRef.current ?? draft);
            focusComposer();
          },
        },
      });
    } catch (err) {
      if (jobIdRef.current === jobId) {
        toast.error(
          t("chat.composer.optimizeFailed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    } finally {
      if (jobIdRef.current === jobId) {
        jobIdRef.current = null;
        setOptimizing(false);
      }
    }
  };

  const handleCancelOptimize = () => {
    const jobId = jobIdRef.current;
    if (!jobId) return;
    // 先作废 jobId 再解锁：后续任何应答帧都在 try 的失配检查里被丢弃
    jobIdRef.current = null;
    setOptimizing(false);
    void cancelOptimize(jobId);
  };

  if (interactionSessionId && questions.length > 0) return <QuestionCard />;

  const placeholder =
    placeholderProp ??
    (preset === "side-chat"
      ? t("chat.composer.followUpPlaceholder")
      : (gate.hint ?? t("chat.composer.mainPlaceholder")));

  return (
    <ComposerPrimitive.TriggerPopoverRoot>
      {/* 元素引用详情 Dialog 宿主：浏览器面板「选择元素」插入的芯片被点击时，
          由它弹出元素详情（截图/选择器/HTML，见 lib/element-refs） */}
      <ElementRefDialogHost />
      <CodeCommentDialogHost />
      <McpPromptDialog />
      <ComposerPrimitive.Root className="aui-composer-root relative flex w-full flex-col">
        {/* 输入框上方四条悬浮条的间距约定：各自带
            mb-2，满宽不缩边，与输入框同宽对齐。不给父级 gap——队列条是常驻挂载、
            靠 grid-template-rows 0fr↔1fr 折叠的容器，父级 gap 会在它折叠时留下
            幽灵间距。新加悬浮条请沿用 mb-2，别再引出第三种间距。
            层级约定：根元素必须 relative z-10——队列条的连体灰背板是定位元素，
            非定位的兄弟条会被它盖住顶边（composer 卡同样 z-10） */}
        <ComposerSections features={features} />
        {/* 拖拽附件反馈由整窗全屏遮罩承担（chat-file-drop.tsx）：别在这里挂
            AttachmentDropzone——它靠自己的 drop/dragleave 复位 data-dragging，
            而整窗 capture 会先拦下文件 drop，状态会卡住、虚线描边不消失。 */}
        {/* 磨砂卡：有消息时底色用 --composer-bg（会话根上合成的浅灰玻璃）+
            背景模糊，消息滚到卡片下方时透出虚化的毛玻璃，而不是在卡沿被硬切
            一刀；与排队条/目标条/分享条同一套底纱口径。
            空态（欢迎页）没有正文会滚到卡片下方：底纱只会把欢迎页的点阵底纹
            糊成一块灰，看起来像无端多了一层磨砂；空态改为实心 --background，
            开聊后才启用玻璃。模糊只发生在卡片自身范围内，卡外正文保持清晰。 */}
        <div
          data-slot="aui_composer-shell"
          data-optimizing={optimizing ? "true" : undefined}
          className={cn(
            // z-10：底栏灰带向上垫到卡片圆角后面（见下方 footer 的 -mt），
            // 卡片必须盖在灰带上，圆角缺口里透出的才是灰而不是被灰盖住
            "relative z-10 flex w-full cursor-text flex-col rounded-(--composer-radius) transition-[background-color,border-color,box-shadow]",
            // 只留 1px 近影：弥散影在 24px 圆角外侧会沿下沿晕出一圈灰边
            // （下面还贴着灰底栏，等于把影子画在灰上），这里把外扩直接砍掉。
            // 别为了"悬浮感"加大投影——白卡 + 白底上，扩散开的影子会在左下/右下
            // 圆角外侧糊出两块脏灰；层次交给底纱的模糊和描边承担。
            // 描边走 --composer-hairline（前景 6% 透明黑），聚焦**不**再提一档：
            // 那一下提深在白卡上就是一道"聚焦环"，产品上只要光标提示，不要描边响应。
            // 底纱半透明后，卡内所有留白处的正文都要能被"哈气"蒙住，所以
            // backdrop-blur 挂在 shell 上（内容区/工具行都是它的子节点）。
            // 模糊半径只给 xl、不加 saturate：这张卡长期压在滚动正文上，每帧都在
            // 重新采样底下的内容，半径与滤镜条数都直接是流式时的合成成本
            // （与折叠动画里删掉 blur 的理由同一个）。
            empty
              ? "bg-background shadow-[0_1px_1px_rgb(0_0_0/0.04)]"
              : "bg-(--composer-bg) shadow-[0_1px_1px_rgb(0_0_0/0.03)] backdrop-blur-xl",
            "gap-2 border border-(--composer-hairline) p-[7px_6px_9px]",
          )}
        >
          {/* 内层面板：display:contents，盒子不生成，正文照旧归外壳的 flex/gap 排。
              但圆角要留着：优化遮罩与光团是 border-radius: inherit，从面板取，取到 0
              会在卡片圆角处切出直角 */}
          <div
            data-slot="aui_composer-panel"
            className="contents rounded-(--composer-radius)"
          >
            {/* 优化进行中的卡内多色晕染（三个模糊光团各自漂移，样式见 globals.css）：
                必须是面板首个子节点——它绝对定位垫底，后面的输入区/底栏都是
                relative 定位元素、按 DOM 顺序盖在它上面，正文因此完全不被染色 */}
            {optimizing && (
              <div aria-hidden className="aui-optimize-flow">
                <div className="aui-optimize-blob aui-optimize-blob-1" />
                <div className="aui-optimize-blob aui-optimize-blob-2" />
                <div className="aui-optimize-blob aui-optimize-blob-3" />
              </div>
            )}
            {features.input.missingRefs ? (
              <LibraryRefGuard threadId={threadId} />
            ) : null}
            {features.input.quote ? <ComposerQuotePreview /> : null}
            {features.input.annotations ? <ComposerAnnotations /> : null}
            {features.input.attachments ? <ComposerAttachments /> : null}
            {features.input.libraryHints ? (
              <LibraryAutoHintsBar hidden={optimizing} />
            ) : null}
            <ImeEnterGuard
              send={sendMessage}
              interceptSend={interceptSend}
              noModel={noModel}
              noModelHint={gate.hint}
              hasMissingRefs={
                features.input.missingRefs && missingRefs
              }
              blocked={optimizing}
              queueCount={withoutInternalReportEntries(queueState.followUp).length}
              queueHasAny={queueState.followUp.length > 0}
              hasAnnotations={hasAnnotations}
            >
              <CmComposerInput
                submitMode={submitMode}
                blocked={optimizing}
                queueGuard
                recallHistory
                placeholder={placeholder}
                className={`aui-composer-input relative min-h-11 w-full px-2 py-1 text-[0.9375rem] leading-6 [&_.cm-editor]:bg-transparent [&_.cm-editor]:outline-none [&_.cm-content]:outline-none [&_.cm-editor]:max-h-48 [&_.cm-scroller]:overscroll-contain [&_.cm-scroller]:overflow-y-auto [&_.cm-placeholder]:pointer-events-none [&_.cm-placeholder]:truncate ${directiveChipVariants}`}
              />
            </ImeEnterGuard>
            <ComposerToolbar
              features={features}
              optimizing={optimizing}
              canOptimize={
                features.input.optimize && draftHasText && !noModel && !optimizing
              }
              onOptimize={handleOptimize}
            />
            {optimizing && <PromptOptimizeOverlay onCancel={handleCancelOptimize} />}
          </div>
        </div>
        {features.footer.workspace ? <ComposerWorkspaceFooter /> : null}

        {/* 触发弹层与输入卡同宽：它挂在整张卡下沿，窄于卡片会像飘出来的
            悬浮块，而不是输入框的延伸 */}
        {features.input.mentions ? (
          <GroupedTriggerPopover
            char="@"
            {...mention}
            emptyLabel={t("chat.composer.agentEmpty")}
            placement={isNewChat ? "up" : "auto"}
            className="w-full"
          />
        ) : null}

        {features.input.slashCommands ? (
          <GroupedTriggerPopover
            char="/"
            {...slash}
            emptyLabel={t("chat.composer.noMatch")}
            placement={isNewChat ? "up" : "auto"}
            className="w-full"
          />
        ) : null}
      </ComposerPrimitive.Root>
    </ComposerPrimitive.TriggerPopoverRoot>
  );
};

/** 编辑已发送消息时，把消息里的代码评论回填进 store：编辑框里的评论芯片
 *  能打开详情，重发时 `buildCodeCommentsBlockForText` 也能拿到完整正文。 */
const CodeCommentEditHydrator: FC = () => {
  const comments = useAuiState((s) =>
    codeCommentsFromContent(s.message.content),
  );
  useEffect(() => {
    if (comments.length > 0) hydrateCodeComments(comments);
  }, [comments]);
  return null;
};

export const EditComposer: FC = () => {
  const t = useT();
  return (
    <MessagePrimitive.Root
      data-slot="aui_edit-composer-wrapper"
      className="mx-auto flex w-full max-w-(--thread-max-width) flex-col px-2"
    >
      <CodeCommentEditHydrator />
      <ComposerPrimitive.TriggerPopoverRoot>
        <ComposerPrimitive.Root className="aui-edit-composer-root border-border/60 ml-auto flex w-full max-w-[85%] cursor-text flex-col rounded-(--composer-radius) border bg-(--composer-bg) backdrop-blur-xl">
          <CmComposerInput
            autoFocus
            className={`aui-edit-composer-input min-h-14 w-full px-4 pt-3 pb-1 text-foreground text-base outline-none [&_.cm-editor]:bg-transparent [&_.cm-editor]:outline-none [&_.cm-scroller]:overscroll-contain ${directiveChipVariants}`}
          />
          <div className="aui-edit-composer-footer mx-2.5 mb-2.5 flex items-center gap-1.5 self-end">
            <ComposerPrimitive.Cancel asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 rounded-lg px-3.5"
              >
                {t("common.action.cancel")}
              </Button>
            </ComposerPrimitive.Cancel>
            <ComposerPrimitive.Send asChild>
              <Button size="sm" className="h-8 rounded-lg px-3.5">
                {t("common.action.save")}
              </Button>
            </ComposerPrimitive.Send>
          </div>
        </ComposerPrimitive.Root>
      </ComposerPrimitive.TriggerPopoverRoot>
    </MessagePrimitive.Root>
  );
};
