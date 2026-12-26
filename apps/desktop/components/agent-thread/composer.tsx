"use client";

import { ComposerAttachments } from "@/components/assistant-ui/elements/attachment.aui";
import { ComposerQuotePreview } from "@/components/assistant-ui/elements/quote.aui";
import { ComposerAnnotations } from "@/components/agent-thread/composer-annotations";
import { useChatAnnotations } from "@/lib/composer/use-chat-annotations";
import { GroupedTriggerPopover } from "@/components/agent-thread/composer-grouped-popover";
import { MissingReferencesBar } from "@/components/agent-thread/missing-references-bar";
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
import { useSubagentSessionSummary } from "@/lib/subagent/subagent-runs";
import { useRunningBgTaskCount } from "@/lib/pi/pi-bg-tasks";
import { withoutInternalReportEntries } from "@/lib/pi/queue-rows";
import { codeCommentsFromContent } from "./code-comment-message";
import { useT } from "@/lib/i18n";
import { useSttSettings } from "@/lib/settings/stt-config";
import { motion, useReducedMotion } from "motion/react";
import { SPRING_LAYOUT, SPRING_SWAP } from "@/lib/motion/ease";
import { FOLD_DURATION_STYLE, FOLD_EASE } from "@/lib/motion/fold";
import { useVoiceRecording } from "@/lib/voice/recording-state";
import { directiveChipVariants } from "@/components/assistant-ui/elements/directive-text.aui";
import { ElementRefDialogHost } from "./element-ref-dialog";
import { CodeCommentDialogHost } from "./code-comment-dialog";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { MenuHint } from "@/components/ui/menu-hint";
import {
  notifyNoModelSelected,
  useModelGate,
} from "@/lib/pi/pi-model-gate";
import { PiModelPicker } from "@/components/agent-thread/model-picker";
import {
  CapabilityModeChip,
  ModePicker,
} from "@/components/agent-thread/mode-picker";
import { GoalStrip } from "@/components/agent-thread/goal-strip";
import { ComposerTaskCapsules } from "@/components/agent-thread/task-capsules";
import { ComposerPlusMenu } from "@/components/agent-thread/composer-plus-menu";
import { DesignThemePicker } from "@/components/agent-thread/design-theme-picker";
import { ContextButton } from "@/components/agent-thread/context-button";
import { setSessionMode } from "@/lib/pi/pi-session-mode";
import {
  clearAskNeedsWork,
  useAskNeedsWork,
} from "@/lib/pi/pi-ask-needs-work";
import { PromptQueueBar } from "@/components/agent-thread/prompt-queue-bar";
import { usePiQueue } from "@/lib/pi/pi-runtime";
import { blockSendIfQueueFull } from "@/lib/pi/pi-queue-limit";
import {
  piSessionIdForThread,
} from "@/lib/pi/pi-thread-adapter";
import { cancelOptimize, optimizePrompt } from "@/lib/pi/pi-prompt-optimize";
import {
  useLibraryRefGuard,
  useMissingLibraryRefs,
} from "@/lib/workspace/library-ref-guard";
import { isRemoteWorkspace, isWslRemoteProject, useRemoteProjects } from "@/lib/workspace/remote-projects";
import { ToolApprovalCard } from "@/components/agent-thread/tool-approval-card";
import { QuestionCard } from "@/components/agent-thread/question-card";
import { McpPromptDialog } from "@/components/agent-thread/mcp-prompt-dialog";
import { McpTaskStrip } from "@/components/agent-thread/mcp-task-strip";
import { usePendingQuestions } from "@/lib/pi/pi-question";
import { useInteractionSessionId } from "@/lib/pi/pi-interaction-session";
import { useSideChatScope } from "@/lib/side-chat/scope";
import { Button } from "@/components/ui/button";
import { ErrorBoundary } from "@/components/ui/error-boundary";
import {
  AuiIf,
  ComposerPrimitive,
  MessagePrimitive,
  useAui,
  useAuiState,
} from "@assistant-ui/react";
import {
  matchesShortcut,
  resolveComposerSubmitMode,
  useShortcuts,
  type ShortcutConfig,
} from "@/lib/shortcuts";
import {
  AlertTriangleIcon,
  ArrowRightLeftIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  Loader2Icon,
  MicIcon,
  PlusIcon,
  ServerIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { WorkspaceCreateDialog } from "@/components/agent-thread/workspace-create-dialog";
import { WorktreeControl } from "./worktree-control";
import { useWorktreeDraft } from "@/lib/workspace/worktree-draft";
import {
  ProjectFolderClosedIcon,
  ProjectFolderOpenIcon,
} from "@/components/icons/project-folder-icons";
import { useEffect, useRef, useState, type FC, type ReactNode } from "react";
import { isDesktop } from "@/lib/desktop-env";
import {
  projectLabelFor,
  useProjectLabel,
} from "@/lib/projects/project-display-name";
import {
  projectDisplayName,
  projectHasPath,
  projectPrimaryPath,
  sameProjectPath,
  useProjectEntityLabel,
  useProjectRegistry,
  type ProjectRecord,
} from "@/lib/pi/pi-projects";
import {
  forgetWorkspace,
  pathBasename,
  setWorkspace,
  useWorkspace,
  useWorkspaceProjectId,
  useWorkspaceSource,
} from "@/lib/workspace/workspace-store";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuFilter,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuList,
  DropdownMenuSearchInput,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { WorkspaceGitBranchMenu } from "./git-branch-menu";

const ModelPicker: FC = () => {
  return <PiModelPicker />;
};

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
/**
 * 仅有划词注释、输入框为空时的发送：assistant-ui 的 `canSend` 只看文本/附件，
 * 注释不在 composer state 里，`aui.composer.send()` 会直接拒绝——走
 * `thread.append` 发一条空正文用户消息，注释块由 ThreadController 在
 * `buildPiSendInput` 里从 store 并入正文。
 */
function sendAnnotationsOnly(aui: ReturnType<typeof useAui>): void {
  aui.thread.append({ role: "user", content: [] });
}

const ImeEnterGuard: FC<{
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
  /** 草稿里有划词注释：空正文也可发送（仅空闲态，见 sendAnnotationsOnly） */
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
      // 「仅注释、无正文」时库原生发送会被 canSend 挡住，任何绑定都由此接管
      const composerCanSend = aui.composer.getState().canSend;
      const annotationOnly = !composerCanSend && hasAnnotations;
      if (
        !composing &&
        matchesShortcut(event, send) &&
        (interceptSend || annotationOnly)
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
        // 自定义绑定无 steer 分支，不涉及不占队列的并入车道
        if (
          composerCanSend &&
          blockSendIfQueueFull(
            aui.thread.getState().isRunning || queueHasAny,
            queueCount,
          )
        ) {
          return;
        }
        if (annotationOnly) {
          // 运行中不抢并入车道：空正文注释发送只支持空闲态，排队请先打字
          if (aui.thread.getState().isRunning) return;
          if (blockSendIfQueueFull(queueHasAny, queueCount)) return;
          sendAnnotationsOnly(aui);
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

/** 草稿失效引用守卫的订阅边界：草稿文本每按一个键就变，但只有这条校验需要它。
 *  挂在 Composer 顶层会让整张输入卡（附件条/菜单/模式与模型选择器）随每次
 *  按键重渲，这部分开销直接算进键盘交互的 INP processing。 */
const LibraryRefGuard: FC<{ threadId: string }> = ({ threadId }) => {
  const draftText = useAuiState((s) => s.composer.text);
  useLibraryRefGuard(threadId, draftText);
  return null;
};

export const Composer: FC<{ empty?: boolean }> = ({ empty = false }) => {
  // 划词辅助会话：composer 收敛成「输入 + 发送」——workspace/附件入口/模式与
  // 模型等选择器全部让位（模型与目录随创建继承自父会话），见 SideChatScope。
  const sideChat = useSideChatScope() != null;
  // / 指令菜单（命令/技能/MCP 工具三分类）与 @ 提及（子智能体 + 资料库），
  // 数据聚合见 composer-commands.ts
  const mention = useComposerMention();
  const slash = useComposerSlashMenu();
  // 提问卡片与输入框互斥：Question 工具挂起期间整条 composer 让位给卡片
  // （作答/跳过 → question_answer 结算 → finish chunk 清空，composer 复原）
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  // 划词注释草稿：决定「仅注释」时是否允许空正文发送
  const hasAnnotations = useChatAnnotations(threadId).length > 0;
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
        <McpTaskStrip />
        <MissingReferencesBar />
        {/* 审批卡是独立数据源渲染：单卡崩了不该带走整个主区，局部兜底后
            聊天区仍可操作；错误仍由 ErrorBoundary 自动上报 */}
        <ErrorBoundary
          label="审批卡"
          fallback={(_error, retry) => (
            <div
              role="alert"
              className="border-border/60 bg-card relative z-10 mb-2 flex items-center gap-2.5 overflow-hidden rounded-2xl border px-4 py-2.5"
            >
              <AlertTriangleIcon className="text-destructive size-4 shrink-0" />
              <p className="text-muted-foreground min-w-0 flex-1 text-xs leading-relaxed">
                审批卡渲染失败，聊天区仍可使用。错误已记录到日志，可重试。
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0 rounded-full px-3.5"
                onClick={retry}
              >
                重试
              </Button>
            </div>
          )}
        >
          <ToolApprovalCard />
        </ErrorBoundary>
        {/* 问答档的切档提议（模型调 ask_needs_work）：与审批卡同一族——都是
            「模型在等你拍板」，所以放在同一层、用同一套卡壳与按钮样式 */}
        <AskNeedsWorkCard />
        {/* 目标常驻条：排在审批卡之后、输入区之前——它讲的是「这一轮跑得怎么样」，
            审批卡讲的是「这一轮卡在哪等你」，两者同时在场时目标态在更下面一层，
            视线自然先落在阻塞上 */}
        <GoalStrip />
        {/* 输入框底簇（紧贴输入卡，自下而上）：
            PromptQueueBar → 状态胶囊 → （上面是阻塞卡/目标条）
            · 队列条与输入卡是「连体灰背板」造型，两者必须相邻——队列条放
              最后，背板才能垫到输入卡圆角后面；
            · 状态胶囊夹在队列条上方（没有队列时就是紧贴输入卡），不能被
              顶到阻塞卡上面——那会离输入卡太远、和底簇割裂；
            · 有数据才展开（grid 0fr↔1fr），副屏内部自判不渲染 */}
        <ComposerTaskCapsules />
        <PromptQueueBar />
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
            <LibraryRefGuard threadId={threadId} />
            <ComposerQuotePreview />
            <ComposerAnnotations />
            <ComposerAttachments />
            <LibraryAutoHintsBar hidden={optimizing} />
            <ImeEnterGuard
              send={sendMessage}
              interceptSend={interceptSend}
              noModel={noModel}
              noModelHint={gate.hint}
              hasMissingRefs={missingRefs}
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
                placeholder={
                  sideChat
                    ? t("chat.composer.followUpPlaceholder")
                    : (gate.hint ?? t("chat.composer.mainPlaceholder"))
                }
                className={`aui-composer-input relative min-h-11 w-full px-2 py-1 text-[0.9375rem] leading-6 [&_.cm-editor]:bg-transparent [&_.cm-editor]:outline-none [&_.cm-content]:outline-none [&_.cm-editor]:max-h-48 [&_.cm-scroller]:overscroll-contain [&_.cm-scroller]:overflow-y-auto [&_.cm-placeholder]:pointer-events-none [&_.cm-placeholder]:truncate ${directiveChipVariants}`}
              />
            </ImeEnterGuard>
            <ComposerAction
              optimizing={optimizing}
              canOptimize={draftHasText && !noModel && !optimizing}
              onOptimize={handleOptimize}
            />
            {optimizing && <PromptOptimizeOverlay onCancel={handleCancelOptimize} />}
          </div>
        </div>
        {/* 工作目录 / 分支底栏：卡片正下方的一条同宽浅灰带（参考设计：白输入卡
            + 灰底「选择文件夹」条），下缘跟卡片同圆角。灰带顶端用 -mt-5 垫进
            卡片底部 20px，卡片 z-10 盖在上面，卡片下圆角缺口里透出的是灰带；
            pt-7 里除这 20px 外再留 8px 空隙，目录行不贴着卡片底边。谁在哪个
            目录里跑是这一轮的运行上下文、不是输入内容，所以仍挂在卡片外面，
            只是视觉上贴成一张卡的下沿。empty:hidden：两个胶囊都让位时（已有
            消息 / 网页端）整条连高度一起消失，不给 composer 留幽灵空隙。
            目录与分支只在开聊前的空会话显示 */}
        {sideChat ? null : (
          <div
            data-slot="aui-composer-footer"
            className={cn(
              "empty:hidden relative -mt-5 flex w-full items-center gap-1",
              "rounded-b-(--composer-radius) bg-muted px-4 pt-7 pb-2",
              "transition-colors",
            )}
          >
            <WorkspacePill />
            <WorktreeControl />
            <ComposerBranchMenu />
            {/* 开聊后底栏整条让位（WorkspaceSessionPill 只作备用实现保留） */}
            {/* <WorkspaceSessionPill /> */}
          </div>
        )}

        {/* 触发弹层与输入卡同宽：它挂在整张卡下沿，窄于卡片会像飘出来的
            悬浮块，而不是输入框的延伸 */}
        <GroupedTriggerPopover
          char="@"
          {...mention}
          emptyLabel={t("chat.composer.agentEmpty")}
          placement={isNewChat ? "up" : "auto"}
          className="w-full"
        />

        <GroupedTriggerPopover
          char="/"
          {...slash}
          emptyLabel={t("chat.composer.noMatch")}
          placement={isNewChat ? "up" : "auto"}
          className="w-full"
        />
      </ComposerPrimitive.Root>
    </ComposerPrimitive.TriggerPopoverRoot>
  );
};

/** Codex 风格 workspace 胶囊：显示当前工作目录。
 *  点击弹出最近选择列表（最多 5 个）+ 添加按钮；悬浮显示 × 取消选中。
 *  仅空会话（尚未产生消息）时显示——产品决策（2026-09-27）：对话历史里
 *  模型引用的绝对路径按当时的目录烘焙，有消息后中途换/清目录极易把项目
 *  对话换跑偏，故不提供入口（换目录请开新对话），只读展示交给
 *  WorkspaceSessionPill。sidecar 的
 *  set_session_cwd 命令与前端换绑通道保留，若日后要放开只需去掉此门控。
 *  × 必须与菜单触发按钮**同级**：base-ui 的 Menu 在 mousedown 即打开，
 *  嵌在触发按钮里的 × 靠 click 冒泡 stopPropagation 拦不住，点"清除"
 *  会先弹出最近列表、极易误点原目录把它选回去。 */
const WorkspacePill: FC = () => {
  const t = useT();
  const aui = useAui();
  const workspace = useWorkspace();
  const workspaceSource = useWorkspaceSource();
  const workspaceLabel = useProjectLabel(workspace);
  // 胶囊标签：项目实体名优先（附加目录里的会话 cwd 不是 primary，
  // 只按 cwd 查 localStorage 会显示成子目录名）
  const workspaceProjectId = useWorkspaceProjectId();
  const entityLabel = useProjectEntityLabel(workspaceProjectId);
  const registryProjects = useProjectRegistry();
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [query, setQuery] = useState("");
  // 远程项目显式入口：本地工作区只列项目主目录，远程项目按名单列
  const { projects: remoteProjects } = useRemoteProjects();
  const hasMessages = useAuiState((s) => s.thread.messages.length > 0);

  if (!isDesktop() || hasMessages) return null;

  // 列出全部工作区（项目主目录），不再是"最近用过的最多 5 条"：
  // 搜索框在下方菜单里对名称/路径做过滤，项目再多也能直接定位。
  // 已从侧栏移除的项目不再出现在选择器里；但当前正在用的项目要保留一行，
  // 否则胶囊会退回成裸目录、无法识别自己属于哪个工作区。
  const activeProjects = registryProjects.filter(
    (project) =>
      !project.archived &&
      (!project.hiddenFromSidebar || project.id === workspaceProjectId),
  );
  const findProjectForDir = (dir: string) => {
    const byPrimary = activeProjects.find((project) =>
      sameProjectPath(projectPrimaryPath(project), dir),
    );
    if (byPrimary) return byPrimary;
    const hits = activeProjects.filter((project) =>
      projectHasPath(project, dir),
    );
    return hits.length === 1 ? hits[0] : undefined;
  };
  const entryFor = (
    dir: string,
    projectOverride?: ProjectRecord,
  ): {
    key: string;
    path: string;
    projectId?: string;
    label: string;
    hint: string;
  } => {
    const project = projectOverride ?? findProjectForDir(dir);
    const isPrimary = project
      ? sameProjectPath(projectPrimaryPath(project), dir)
      : false;
    return {
      key: `${project?.id ?? "dir"}:${dir}`,
      path: dir,
      ...(project ? { projectId: project.id } : {}),
      // 附加目录：显示目录自己的名字，右侧标所属项目；主目录：显示项目名，
      // 右侧标父目录/文件夹。避免两条历史都显示成同一个项目名。
      label: project
        ? isPrimary
          ? projectDisplayName(project)
          : pathBasename(dir)
        : projectLabelFor(dir),
      hint:
        project && !isPrimary
          ? projectDisplayName(project)
          : dir.split(/[\\/]/u).filter(Boolean).slice(-2).join("/"),
    };
  };
  // 全部工作区 = 每个项目的主目录一行（附加目录归在同一项目下，不单列）
  const workspaceEntries = activeProjects.map((project) =>
    entryFor(projectPrimaryPath(project), project),
  );
  // 当前工作区可能来自会话同步或历史目录（不属于任何项目）：补在顶部，
  // 保证菜单里有勾选行
  if (
    workspace &&
    !workspaceEntries.some((entry) => sameProjectPath(entry.path, workspace))
  ) {
    const currentProject = workspaceProjectId
      ? activeProjects.find((project) => project.id === workspaceProjectId)
      : undefined;
    workspaceEntries.unshift(entryFor(workspace, currentProject));
  }
  const needle = query.trim().toLocaleLowerCase();
  const matchesQuery = (label: string, path: string): boolean =>
    !needle ||
    label.toLocaleLowerCase().includes(needle) ||
    path.toLocaleLowerCase().includes(needle);
  const visibleWorkspaces = workspaceEntries.filter((entry) =>
    matchesQuery(entry.label, entry.path),
  );
  // 远程项目并入同一列表：远程行带 SSH 徽标，不再单独分组（顶部独立分组
  // 会把搜索框顶到中间，且「远程/本地」两段清单重复渲染同一个项目名）。
  const visibleRemoteProjects = remoteProjects.filter((project) =>
    matchesQuery(project.name, project.remotePath),
  );
  const currentRemoteProject = workspace
    ? remoteProjects.find((project) =>
        sameProjectPath(project.remotePath, workspace),
      )
    : undefined;

  const clear = () => {
    // 胶囊 × 是用户显式的「不要这个工作区了」：连「下次新对话自动恢复」的
    // lastUsed 一起清（clearWorkspace 只作用于当前会话，恢复失败留空也走它）
    forgetWorkspace();
  };

  const add = () => {
    setOpen(false);
    setCreateOpen(true);
  };

  // 可搜索菜单：搜索框与列表走 Base UI 的 filterable menu（与模型选择器同款）。
  // Provider 必须包在 Menu.Root 外层才生效——菜单进「虚拟焦点」模式后 typeahead
  // 自动让位给输入框，字符键不会再被浮层的 typeahead preventDefault 吃掉
  // （手写 Input + 普通菜单的表现就是「打字没反应」）。过滤仍由下面自己算：
  // 本地工作区与远程项目是两份清单，故 filter={null} 只借它的输入/键盘管理。
  return (
    <DropdownMenuFilter value={query} onValueChange={setQuery} filter={null}>
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery("");
        }}
      >
      {/* 胶囊视觉在外层容器；主按钮（弹最近列表）与 ×（清除）为同级按钮。
          hover 时 × 直接顶到文件夹图标的位置（图标让位、文字不动），不把叉
          吊在名字后面：目录名长短不一时叉会跟着名字飘，还容易被读成名字的
          一部分；钉在图标格上位置恒定，也顺手把「这是可清除的目录」落在同一处 */}
      <div
        data-slot="aui-composer-workspace"
        className={cn(
          // 灰底栏里不再套自己的胶囊底：整条 footer 就是底，这里只是一行
          // 「图标 + 目录名」的点击区，hover 用极淡的前景叠加
          "group/pill relative inline-flex h-6 items-center rounded-md pl-1.5 pr-1 text-sm text-foreground/90 transition-colors",
          "hover:bg-foreground/[0.04]",
        )}
      >
        <Tooltip>
          <DropdownMenuTrigger
            render={
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={t("chat.composer.pickWorkspace")}
                    className="inline-flex h-full items-center gap-2 rounded-l-lg pl-0 hover:text-foreground"
                  >
                    {workspace ? (
                      <ProjectFolderOpenIcon className="size-3.5 shrink-0 group-hover/pill:invisible" />
                    ) : (
                      <ProjectFolderClosedIcon className="size-3.5 shrink-0" />
                    )}
                    <span className="truncate">
                      {workspace
                        ? (entityLabel ?? workspaceLabel ?? pathBasename(workspace))
                        : t("chat.composer.pickDirectory")}
                    </span>
                    {workspace && isRemoteWorkspace(workspace) && (
                      <span
                        data-slot="aui-composer-workspace-remote"
                        className="rounded bg-emerald-500/10 px-1 text-2xs text-emerald-600 dark:text-emerald-400"
                      >
                        {currentRemoteProject &&
                        isWslRemoteProject(currentRemoteProject)
                          ? "WSL"
                          : t("chat.composer.remote")}
                      </span>
                    )}
                    {workspace && workspaceSource === "session" && (
                      <span
                        data-slot="aui-composer-workspace-following"
                        className="rounded bg-muted px-1 text-2xs text-muted-foreground"
                      >
                        {t("chat.composer.follow")}
                      </span>
                    )}
                  </button>
                }
              />
            }
          />
          <TooltipContent side="top">
            <p className="break-all">
              {workspace ? (
                workspaceSource === "session" ? (
                  <>
                    {workspace}
                    <br />
                    {t("chat.composer.workspaceFollow")}
                  </>
                ) : (
                  workspace
                )
              ) : (
                t("chat.composer.pickWorkspace")
              )}
            </p>
          </TooltipContent>
        </Tooltip>
        {/* × 占住文件夹图标那一格（参考设计：浅灰圆形徽标 + 灰叉）：绝对定位
            在图标中心，图标只做 visibility 隐藏，行内宽度不变，悬停时文字不跳。
            平时不接指针，免得看不见的叉吃掉「点图标打开最近目录」的那一下 */}
        {workspace && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={t("chat.composer.clearWorkspace")}
                  onClick={clear}
                  className="bg-muted-foreground/15 text-muted-foreground hover:bg-muted-foreground/25 hover:text-foreground pointer-events-none absolute left-1 top-1/2 z-10 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full opacity-0 transition-[opacity,background-color,color] duration-150 ease-out group-hover/pill:pointer-events-auto group-hover/pill:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
                >
                  <XIcon className="size-3" />
                </button>
              }
            />
            <TooltipContent side="top">
              <p>{t("chat.composer.clearWorkspaceTitle")}</p>
            </TooltipContent>
          </Tooltip>
        )}
      </div>
      <DropdownMenuContent align="start" sideOffset={0} className="w-[21rem] p-0">
        {/* 搜索行与列表同底色、无独立卡片：搜索框只做 4% 前景色的浅底，
            不再用 Input 的默认灰底 + 聚焦转纯白（那会在浮层上浮出一块白卡，
            与「平面 + 色阶分层」割裂） */}
        <div className="px-1.5 pt-1.5 pb-1">
          <DropdownMenuSearchInput
            placeholder={t("chat.composer.search")}
            aria-label={t("chat.composer.search")}
          />
        </div>
        <DropdownMenuList className="max-h-60 overflow-y-auto overscroll-contain px-1 pb-1">
            {visibleWorkspaces.length > 0 || visibleRemoteProjects.length > 0 ? (
              visibleWorkspaces.map((entry) => {
                const active = sameProjectPath(entry.path, workspace ?? "");
                return (
                  <DropdownMenuItem
                    key={entry.key}
                    // base-ui 条目只认 onClick（无 Radix 的 onSelect），选中后保持
                    // 菜单展开要靠 closeOnClick=false——工作空间是多选式速切，收起反打断
                    closeOnClick={false}
                    onClick={() =>
                      setWorkspace(
                        entry.path,
                        "user",
                        entry.projectId ?? null,
                      )
                    }
                    // 用普通菜单项而不是 CheckboxItem：后者给右侧勾选标记固定
                    // 预留 pr-8，没勾时右侧永远空一块。这里把当前项的勾画在
                    // 文字前，路径列自然铺满。
                    className="gap-2 pe-2"
                  >
                    {active ? (
                      <CheckIcon className="text-primary size-3.5 shrink-0" />
                    ) : (
                      <ProjectFolderOpenIcon className="text-muted-foreground size-3.5 shrink-0" />
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {entry.label}
                    </span>
                    <span className="text-muted-foreground max-w-40 min-w-0 shrink-0 truncate text-end font-mono text-3xs">
                      {entry.hint}
                    </span>
                    <MenuHint text={entry.path} />
                  </DropdownMenuItem>
                );
              })
            ) : visibleRemoteProjects.length === 0 ? (
              <div className="text-muted-foreground px-2 py-3 text-center text-xs">
                {t("chat.composer.noHistory")}
              </div>
            ) : null}
            {/* 远程项目并入同一列表（顶部不再单列「远程项目」分组）：远程行用
            Server 图标 + SSH 徽标区分，语义与本地项目一致（点击切工作区）。
            右侧列远端路径，与本地行的父目录提示同列对齐。 */}
            {visibleRemoteProjects.map((project) => {
              const active = sameProjectPath(project.remotePath, workspace ?? "");
              return (
                <DropdownMenuItem
                  key={project.id}
                  closeOnClick={false}
                  onClick={() => setWorkspace(project.remotePath)}
                  className="gap-2 pe-2"
                >
                  {active ? (
                    <CheckIcon className="text-primary size-3.5 shrink-0" />
                  ) : (
                    <ServerIcon className="size-3.5 shrink-0 text-emerald-600" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  <span className="rounded bg-emerald-500/10 px-1 text-2xs text-emerald-600 dark:text-emerald-400">
                    {isWslRemoteProject(project)
                      ? "WSL"
                      : t("chat.composer.remote")}
                  </span>
                  <span className="text-muted-foreground max-w-40 min-w-0 shrink-0 truncate text-end font-mono text-3xs">
                    {project.remotePath}
                  </span>
                  <MenuHint text={project.remotePath} />
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuList>
         <DropdownMenuSeparator  />
       <div className="px-1 pb-1">
         {workspace && (
          <DropdownMenuItem onClick={clear}>
            <XIcon className="text-muted-foreground size-3.5 shrink-0" />
            {t("chat.composer.deselect")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={add}>
          <PlusIcon className="text-muted-foreground size-3.5 shrink-0" />
          {t("chat.composer.newWorkspace")}
        </DropdownMenuItem>
       </div>
      </DropdownMenuContent>
      <WorkspaceCreateDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        // 主目录被占用时的快捷入口：切到占用工作空间后立即开新对话
        //（createThread 会带 projectId，sidecar 侧同时唤回移除/归档的项目）
        onOpenExistingProject={() => {
          void aui.threads.switchToNewThread();
        }}
      />
      </DropdownMenu>
    </DropdownMenuFilter>
  );
};

/**
 * 有消息对话的只读工作目录胶囊（产品决策 2026-09-27）：对话开始后不提供
 * 换/清目录入口（见上方 WorkspacePill 注释），但仍需看到"这个对话在哪个
 * 目录跑"。视觉与 WorkspacePill 同一套：灰底栏里一行「图标 + 目录名」，
 * 不再套自己的白底/描边胶囊；点击像滑盖一样向下展开完整路径
 * （monospace 代码块质感小盒），再点收起。纯展示，无其他操作；
 * 未选目录（会话跑在任务工作区）时不显示。
 */
const WorkspaceSessionPill: FC = () => {
  const workspace = useWorkspace();
  const workspaceSource = useWorkspaceSource();
  const workspaceLabel = useProjectLabel(workspace);
  const workspaceProjectId = useWorkspaceProjectId();
  const entityLabel = useProjectEntityLabel(workspaceProjectId);
  const { projects: remoteProjects } = useRemoteProjects();
  const hasMessages = useAuiState((s) => s.thread.messages.length > 0);
  const [expanded, setExpanded] = useState(false);
  const currentRemoteProject = workspace
    ? remoteProjects.find((project) =>
        sameProjectPath(project.remotePath, workspace),
      )
    : undefined;

  if (!isDesktop() || !hasMessages || !workspace) return null;

  return (
    <div
      data-slot="aui-composer-workspace-session"
      className="min-w-0 max-w-[16rem] self-start"
      style={FOLD_DURATION_STYLE}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className={cn(
                "text-foreground/90 hover:bg-foreground/5 hover:text-foreground",
                "inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5",
                "rounded-lg pl-0 pr-1 text-sm transition-colors",
              )}
            >
              <ProjectFolderOpenIcon className="size-3.5 shrink-0" />
              <span className="truncate">
                {entityLabel ?? workspaceLabel ?? pathBasename(workspace)}
              </span>
              {isRemoteWorkspace(workspace) && (
                <span className="rounded bg-emerald-500/10 px-1 text-2xs text-emerald-600 dark:text-emerald-400">
                  {currentRemoteProject &&
                  isWslRemoteProject(currentRemoteProject)
                    ? "WSL"
                    : "远程"}
                </span>
              )}
              {workspaceSource === "session" && (
                <span className="rounded bg-muted px-1 text-2xs text-muted-foreground">
                  跟随
                </span>
              )}
              <ChevronDownIcon
                className={cn(
                  "size-3 shrink-0 transition-transform duration-(--animation-duration)",
                  FOLD_EASE,
                  !expanded && "-rotate-90",
                )}
              />
            </button>
          }
        />
        <TooltipContent side="top">
          <p className="break-all">{workspace}</p>
        </TooltipContent>
      </Tooltip>
      {/* 滑盖：向下展开完整路径（grid 行高 0fr↔1fr 过渡） */}
      <div
        className={cn(
          "grid transition-[grid-template-rows] duration-(--animation-duration)",
          FOLD_EASE,
          expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div className="overflow-hidden">
          <div className="bg-background/70 text-muted-foreground border-border/40 mt-1 break-all rounded-md border px-2.5 py-1.5 font-mono text-xs">
            {workspace}
          </div>
        </div>
      </div>
    </div>
  );
};

/**
 * 底栏分支胶囊：只在新会话的空态出现（开聊后底栏整条让位）。
 * 菜单本体与 Header 常驻胶囊共用 WorkspaceGitBranchMenu；worktree 草稿时
 * 让位给 WorktreeControl。
 */
const ComposerBranchMenu: FC = () => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const hasMessages = useAuiState((s) => s.thread.messages.length > 0);
  const worktreeDraft = useWorktreeDraft(threadId);
  // 与目录胶囊、WorktreeControl 同口径：开聊后底栏整条让位。少了这个门控
  // 时，只有分支胶囊还挂在灰底栏里，对话页底部仍能切分支（回归见 558b56e5）。
  // 分支切换仍有 Header 常驻胶囊入口，不受影响。
  if (hasMessages || worktreeDraft) return null;
  return <WorkspaceGitBranchMenu variant="composer" />;
};

/** 发送/停止/撤队共用按钮（单按钮四态，同一槽位，方块⇄箭头随输入切换）：
 *  - 空闲且模型不可用：↑ 禁用（悬停说明原因，见 pi-model-gate）；
 *  - 空闲：↑ 发送（库原生 Send，沿用其禁用谓词）；
 *  - 运行中输入为空：■ 停止生成——**永远**是停止，不再按队列是否非空改语义。
 *    停止 = 中止本轮；排队项保留并暂停自动派发（sidecar 收尾置
 *    pauseReason="stopped"，见 usePiRuntime.onCancel），用户
 *    点队列条的「继续排队发送」再派发。这里不再兼职「删除最近入队的消息」：队列
 *    非空时把 ■ 变成删除键，用户按"暂停"只会把排队消息悄悄丢掉、还得
 *    再点一次才真停（2026-10-05 反馈）；丢弃单条走队列条上的 ✕（逐项
 *    删除），语义各自单一；
 *  - 运行中输入有内容：↑ 点击=进发送队列（sidecar 当前轮结束后自动执行），
 *    ⌥/Alt+点击=并入当前轮（steer：注入活跃轮，不排队不中止）；
 *    键盘 Enter/⌘Enter 同提交语义，Shift+⌘/Ctrl+Enter=并入。
 *  运行中走手动 aui.composer.send({ steer }) 绕开 ComposerPrimitive.Send 的
 *  isRunning 禁用谓词；车道必须显式传（core 默认运行中并入当前轮，本应用
 *  语义相反：普通发送=排队，Alt/Shift+⌘Enter=并入） */
const AdaptiveSendButton: FC<{ blocked?: boolean }> = ({ blocked = false }) => {
  const aui = useAui();
  const t = useT();
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const canSend = useAuiState((s) => s.composer.canSend);
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const hasAnnotations = useChatAnnotations(threadId).length > 0;
  const gate = useModelGate();
  const noModel = !gate.usable;
  const gateHint = gate.hint;
  // bash 自动/显式转后台的任务（输入框上方「后台」胶囊的台账）：Stop 当前轮不会杀它们
  const runningBgTasks = useRunningBgTaskCount(threadId);
  // detached 子代理按会话计数（胶囊同源的会话索引）：别的会话的后台任务
  // 不算进本会话的停止提示
  const subSummary = useSubagentSessionSummary(threadId);
  // 资料库引用失效守卫：有失效引用（上方琥珀条）就拦下点击，bar 里一键移除
  const missingRefs = useMissingLibraryRefs(threadId);
  const hasMissingRefs = missingRefs.length > 0;
  // 改动（4a）：队列数据源换 react-pi state.queue（条目 id = 真实 reqId）
  const { queue } = usePiQueue();
  const queueItems = queue.followUp;
  const visibleQueueCount = withoutInternalReportEntries(queueItems).length;
  // 内部自动续轮报告不作为用户排队消息展示
  const hasVisibleQueue = visibleQueueCount > 0;

  // 优化进行中（在遮罩之下仍渲染禁用态，透模糊可辨）：任何状态下都不发送
  if (blocked) {
    return (
      <span tabIndex={-1} className="inline-flex">
        <button
          type="button"
          disabled
          aria-label={t("chat.composer.optimizingAria")}
          className="aui-composer-send inline-flex size-7 items-center justify-center rounded-xl bg-foreground/[0.06]"
        >
          <ArrowUpIcon className="aui-composer-send-icon size-4 text-muted-foreground" />
        </button>
      </span>
    );
  }
  if (isRunning && !canSend) {
    return (
      // onClickCapture：停止按钮只停当前回复，后台任务（detached 子代理与
      // bash 后台命令）不受影响。点下去时若还有在跑的，提示用户去对应入口停止
      // （bash 与子智能体都在输入框上方的「后台」胶囊）——capture 阶段触发，
      // 不干扰 Cancel 自身的停止逻辑（asChild 的事件合并不参与）
      <span
        className="inline-flex"
        onClickCapture={() => {
          const count = subSummary.detachedRunning + runningBgTasks;
          if (count > 0) {
            // 短提示走顶部居中的 message：右下角 notice 会压住右侧子智能体
            // 面板的 Composer
            toast.message(
              t("chat.composer.stopBackgroundInline", { count }),
            );
          }
        }}
      >
        <ComposerPrimitive.Cancel asChild>
          <TooltipIconButton
            tooltip={
              hasVisibleQueue
                ? t("chat.composer.stopWithQueue")
                : t("chat.composer.stop")
            }
            side="bottom"
            type="button"
            variant="default"
            size="icon"
            className="aui-composer-cancel size-7 rounded-full bg-primary! hover:bg-primary/85"
            aria-label={t("chat.composer.stop")}
          >
            {/* 停止符：圆角小方块，用 primary-foreground（深色主题下 primary 是浅色，
                bg-white 会直接溶进按钮里）；不用 size-3 的直角块——在 28px 圆里太满 */}
            <div className="bg-primary-foreground size-2.5 rounded-[2px]" />
          </TooltipIconButton>
        </ComposerPrimitive.Cancel>
      </span>
    );
  }
  if (isRunning) {
    return (
      <TooltipIconButton
        tooltip={t("chat.composer.sendQueued")}
        side="bottom"
        type="button"
        variant="default"
        size="icon"
        className="aui-composer-send size-7 rounded-full bg-primary!"
        aria-label={t("chat.composer.send")}
        onClick={(e) => {
          // 资料库引用失效守卫：有失效引用就不发（与 Enter 路径同一口径）
          if (hasMissingRefs) {
            toast.error(t("chat.composer.staleRef"));
            return;
          }
          // 显式车道（steer 选项）：store 暴露 queue adapter 后，不带选项的
          // 运行中发送会被 core 默认并入当前轮（message.steer ?? isRunning），
          // 排队语义必须显式声明 followUp 才能进队列、出排队条
          if (e.altKey && threadId) {
            // 显式 steer 车道（v3.1 清理：并入成功的反馈由队列条目消失承担，
            // 「已并入」徽标记账已随 pi-steer-intent 模块删除）；
            // 并入不占队列容量——但仅当真有活跃轮可并入（运行中）。空闲时
            // Alt+点击会落回普通排队路径（sidecar steer 落空降级排队），
            // 队列已满同样静默丢，一并守卫
            if (
              blockSendIfQueueFull(
                !isRunning && queueItems.length > 0,
                visibleQueueCount,
              )
            ) {
              return;
            }
            aui.composer.send({ steer: true });
            return;
          }
          // 队列容量守卫（见 pi-queue-limit）：运行中点击 = 进排队车道，
          // 排队已满则拦下提示（sidecar 静默拒绝 + 草稿已清 = 丢一条消息）
          if (blockSendIfQueueFull(true, visibleQueueCount)) {
            return;
          }
          aui.composer.send({ steer: false });
        }}
      >
        <ArrowUpIcon className="size-4 text-primary-foreground!" />
      </TooltipIconButton>
    );
  }
  // 空闲且模型不可用：整键禁用。禁用按钮收不到指针事件，tooltip 挂到外层可聚焦
  // span 上（不用 TooltipIconButton——它自带一层 Tooltip，嵌进来会弹两层同文案）
  if (noModel) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span tabIndex={0} className="inline-flex" aria-label={gateHint ?? undefined}>
              <button
                type="button"
                disabled
                aria-label={gateHint ?? t("chat.composer.send")}
                className="aui-composer-send inline-flex size-7 items-center justify-center rounded-xl bg-foreground/[0.06]"
              >
                <ArrowUpIcon className="aui-composer-send-icon size-4 text-muted-foreground" />
              </button>
            </span>
          }
        />
        <TooltipContent side="bottom">
          <p>{gateHint}</p>
        </TooltipContent>
      </Tooltip>
    );
  }
  // 失效引用：整键禁用置灰。tooltip 同样挂到外层可聚焦 span（禁用按钮收不到
  // 指针事件）；不走 TooltipIconButton 是为了避免 disabled 按钮弹不出提示
  if (hasMissingRefs) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              tabIndex={0}
              className="inline-flex"
              aria-label={t("chat.composer.staleRef")}
            >
              <button
                type="button"
                disabled
                aria-label={t("chat.composer.staleRef")}
                className="aui-composer-send inline-flex size-7 items-center justify-center rounded-full bg-foreground/[0.06]"
              >
                <ArrowUpIcon className="aui-composer-send-icon size-4 text-muted-foreground" />
              </button>
            </span>
          }
        />
        <TooltipContent side="bottom">
          <p>{t("chat.composer.staleRef")}</p>
        </TooltipContent>
      </Tooltip>
    );
  }
  // 仅有划词注释、没有正文/附件：库原生 Send 因 canSend=false 被禁用，这里
  // 自绘同款可用发送键，走 thread.append 发空正文消息（注释块由控制器并入）
  if (!canSend && hasAnnotations) {
    return (
      <TooltipIconButton
        tooltip={t("chat.composer.send")}
        side="bottom"
        type="button"
        variant="default"
        size="icon"
        className="aui-composer-send size-7 rounded-full bg-primary! text-primary-foreground!"
        aria-label={t("chat.composer.send")}
        onClick={() => {
          if (blockSendIfQueueFull(queueItems.length > 0, visibleQueueCount)) {
            return;
          }
          sendAnnotationsOnly(aui);
        }}
      >
        <ArrowUpIcon className="aui-composer-send-icon size-4" />
      </TooltipIconButton>
    );
  }
  return (
    // 空闲分支：库原生 Send。排队区非空（暂停/孤儿队列）时此刻发送会进
    // 排队车道——已满则 preventDefault 拦下（Radix composeEventHandlers 先跑
    // 消费者 onClick 并检查 defaultPrevented，命中即跳过库的 send 回调），
    // 草稿保留。
    // 不要在这里传 disabled：asChild 的 Slot 以子元素 props 为准，会盖掉库
    // 算好的禁用谓词（isDisabled || !canSend），导致空输入时按钮看似可用
    <ComposerPrimitive.Send
      asChild
      onClick={(e) => {
        if (blockSendIfQueueFull(queueItems.length > 0, visibleQueueCount)) {
          e.preventDefault();
        }
      }}
    >
      <TooltipIconButton
        tooltip={t("chat.composer.send")}
        side="bottom"
        type="button"
        variant="default"
        size="icon"
        className="aui-composer-send size-7 rounded-full bg-primary! text-primary-foreground! disabled:bg-foreground/[0.06]! disabled:text-muted-foreground! disabled:opacity-100!"
        aria-label={t("chat.composer.send")}
      >
        <ArrowUpIcon className="aui-composer-send-icon size-4" />
      </TooltipIconButton>
    </ComposerPrimitive.Send>
  );
};


/**
 * 问答档的切档提议：模型调 ask_needs_work 后冒一条，不弹窗、不自动切。
 * 用户点「切到编码」才发 set_mode；点「忽略」只是收起提示，本轮照常继续。
 *
 * 视觉与位置都对齐审批卡（ToolApprovalCard）：两者是同一族交互——模型卡住了、
 * 要用户拍一下板才能继续。此前这条是插在输入框内部的琥珀色小条，与审批卡
 * 一个在框外一个在框内、按钮一个实心一个描边，同一种事长得像两个物种。
 */
const AskNeedsWorkCard: FC = () => {
  const t = useT();
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const view = useAskNeedsWork(threadId);
  if (!threadId || !view) return null;

  const go = () => {
    if (!threadId) return;
    clearAskNeedsWork(threadId);
    void setSessionMode(threadId, "agent", "ask").catch((err) =>
      console.error("set_mode failed:", err),
    );
  };

  const dismiss = () => clearAskNeedsWork(threadId);

  return (
    <div
      data-slot="aui-ask-needs-work-card"
      className="border-border/60 relative z-10 mb-2 bg-card overflow-hidden rounded-2xl border"
    >
      <div className="flex items-start gap-2.5 px-4 py-2.5">
        <span className="mt-0.5 shrink-0 text-amber-500 [&_svg]:size-4">
          <ArrowRightLeftIcon />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{t("chat.composer.questionTitle")}</p>
          {view.reason && (
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              {view.reason}
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 rounded-lg px-3.5"
            onClick={dismiss}
          >
            <XIcon className="size-3.5" />
            {t("chat.composer.ignore")}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 rounded-lg px-3.5"
            onClick={go}
          >
            <ArrowRightLeftIcon className="size-3.5" />
            {t("chat.composer.switchToCode")}
          </Button>
        </div>
      </div>
    </div>
  );
};

/**
 * 录音波形：细条镜像居中、固定宽度右侧对齐；新电平从右侧进入，旧条被
 * motion layout 动画持续推向左边。每根条带一点确定性「纹理抖动」，纯电平
 * 平滑后的波形会显得过于整齐（假）；抖动只影响视觉高度，不改音频数据。
 *
 * 订阅在组件内部：录音中每 60ms 一个电平，只有这 97px 的波形重渲，
 * 工具栏其余按钮不跟着动。
 */
const RECORDING_WAVE_BARS = 20;

const RecordingWaveform: FC = () => {
  const { levels, seq } = useVoiceRecording();
  const reduced = useReducedMotion();
  const windowLevels = levels.slice(-RECORDING_WAVE_BARS);
  const entries = windowLevels.map((level, index) => {
    // 确定性抖动：同一根条在相邻两帧高度连续，但相邻条不齐平
    const jitter = 0.82 + ((index * 31 + seq * 17) % 97) / 97 * 0.36;
    return {
      // seq 单调递增：同一窗口滑动时 key 稳定，布局动画才能把旧条推向左边
      key: seq - (windowLevels.length - 1 - index),
      height: Math.min(22, Math.round(4 + level * 16 * jitter)),
      opacity: 0.55 + (index / Math.max(1, windowLevels.length - 1)) * 0.45,
    };
  });

  return (
    <span
      className="flex h-6 w-[97px] shrink-0 items-center justify-end overflow-hidden"
      aria-hidden
    >
      <motion.span
        layout
        className="flex items-center gap-[3px]"
        transition={reduced ? { duration: 0 } : SPRING_LAYOUT}
      >
        {entries.map((entry) => (
          <motion.span
            key={entry.key}
            layout
            initial={reduced ? false : { opacity: 0, scaleX: 0.4 }}
            animate={{
              opacity: entry.opacity,
              scaleX: 1,
              height: entry.height,
            }}
            transition={reduced ? { duration: 0 } : SPRING_SWAP}
            className="bg-current w-[2px] shrink-0 rounded-full"
          />
        ))}
      </motion.span>
    </span>
  );
};

const ComposerAction: FC<{
  /** 提示词优化进行中（发送键进禁用态，全锁的视觉一部分） */
  optimizing: boolean;
  /** 优化按钮可用谓词（有草稿 && 有模型 && 不在优化中） */
  canOptimize: boolean;
  onOptimize: () => void;
}> = ({ optimizing, canOptimize, onOptimize }) => {
  const t = useT();
  // 问答档底栏保持模型/思考档全量：档位与模式正交（sidecar 切档只换
  // system/tools，不改 thinkingLevel），隐藏入口只会让用户以为不能调。
  // 划词辅助会话：目录/附件入口让位（随创建继承）；权限胶囊与模型/思考/上下文
  // 读数保留——E 副屏同款。ModePicker 的下拉只含权限档位（能力模式不在
  // 其中），切档发 set_mode{mode:当前档, approvalLevel}，副屏守卫（仅 agent/ask）
  // 天然放行；plan/goal 的入口仍不存在，服务端守卫兜底。
  const sideChat = useSideChatScope() != null;
  // 语音输入总开关关闭时隐藏麦克风；网页端选本地模型也无法工作，一并隐藏
  const stt = useSttSettings();
  const sttReady =
    stt.settings.enabled &&
    (stt.settings.provider !== "local" || isDesktop());
  return (
    // flex-wrap：窄对话列（小窗口 + 右面板展开）时两组按钮各自成行，
    // 避免固有宽度撑破消息流（超长内容一律走截断，不靠横向滚动）
    // @container：本行自任容器——收成纯图标态的判据是「这条工具栏还剩多宽」，
    // 而栏宽随右面板开合/对话宽度档变化，跟窗口宽不是一回事，视口断点会判错；
    // 各按钮的文字在这个容器 < 42rem 时隐藏（@max-2xl:hidden），只留图标
    // 间距对齐 agy 的 surface-composer-card：输入区到工具行 18px（父级 gap-2
    // 只负责其余子节点，这里补 10px），工具行左右各留 4px（+ 外壳 6px = 10px）
    <div className="aui-composer-action-wrapper @container relative mt-2.5 flex flex-wrap items-center justify-between gap-y-1.5 px-1">
      <div className="flex items-center gap-1.5">
        {sideChat ? (
          // 副屏：只留权限胶囊（主动询问～完全访问）——下拉只有权限档位，
          // 能力模式（问答/计划/目标）不在其中，切档对副屏就是改「问不问」；
          // 全局 Shift+Tab 循环关闭：主会话同一监听也在跑，双实例会互相串台
          <ModePicker enableCycleShortcut={false} />
        ) : (
          <>
            {/* 「+」菜单：添加文件 / 优化提示词 / 模式 / 专家 / 技能 / 连接器
                （左栏分类 + 右栏条目；优化是直接动作，与附件同组） */}
            <ComposerPlusMenu
              canOptimize={canOptimize}
              optimizing={optimizing}
              onOptimize={onOptimize}
            />
            <ModePicker />
            {/* 能力模式胶囊（问答/计划/目标）：非能力档不渲染，连竖线一起消失 */}
            <CapabilityModeChip />
            {/* design 档独有的会话级主题胶囊（内部自判模式，非 design 不渲染） */}
            <DesignThemePicker />
          </>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        {/* 上下文占用读数：副屏保留——它回答的就是「这份继承上下文还剩多少」 */}
        <ContextButton />
        {/* 模型在副屏可见可切：创建时继承父会话的选择，切档定靶只落子会话。
            思考强度已并入模型选择面板底部（两级合并菜单）；
            各能力档都显示（档位与模式正交，见上方注释） */}
        <ModelPicker />
        {sideChat || !sttReady ? null : (
        <AuiIf condition={(s) => s.thread.capabilities.dictation}>
          <AuiIf condition={(s) => s.composer.dictation == null}>
            <ComposerPrimitive.Dictate asChild>
              <TooltipIconButton
                tooltip={t("chat.composer.voiceInput")}
                side="bottom"
                type="button"
                variant="ghost"
                size="icon"
                className="aui-composer-dictate text-muted-foreground hover:text-foreground size-8 rounded-lg"
                aria-label={t("chat.composer.voiceInput")}
              >
                <MicIcon className="aui-composer-dictate-icon size-4" />
              </TooltipIconButton>
            </ComposerPrimitive.Dictate>
          </AuiIf>
          <AuiIf condition={(s) => s.composer.dictation != null}>
            <span className="flex items-center gap-1.5">
              <span className="text-destructive flex h-8 items-center">
                <RecordingWaveform />
              </span>
              <ComposerPrimitive.StopDictation asChild>
                <TooltipIconButton
                  tooltip={t("chat.composer.stopVoiceInput")}
                  side="bottom"
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="aui-composer-stop-dictation text-destructive bg-destructive/10 hover:bg-destructive/15 size-8 shrink-0 rounded-full"
                  aria-label={t("chat.composer.stopVoiceInput")}
                >
                  <SquareIcon className="aui-composer-stop-dictation-icon size-3.5 fill-current" />
                </TooltipIconButton>
              </ComposerPrimitive.StopDictation>
            </span>
          </AuiIf>
        </AuiIf>
        )}
        <AdaptiveSendButton blocked={optimizing} />
      </div>
    </div>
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
