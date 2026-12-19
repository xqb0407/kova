"use client";

/**
 * 电脑控制标签页。
 *
 * - 用户在「+」菜单打开本标签（或 agent 调 `computer_*` 时自动唤起），
 *   选一个本机窗口 → 渲染端直采桌面流播放（失败回退主进程 JPEG 帧流）；
 *   两种帧源都画到同一块 `<canvas>`：按设备像素算版面 + 高质量重采样，
 *   避免 `<video>` 被 CSS 缩放后在 Retina 上发糊（见 lib/computer/stage-layout.ts）；
 * - 画面本身只在本面板显示；会不会进模型上下文由设置里的「允许看图」决定
 *   （见 computer-config.ts），面板从不私自上传；
 * - 点画面只做坐标反算 + 读数，**不产生输入**：真正操作窗口的是 agent 的
 *   `computer_act`（前台档、逐次审批、落审计），面板负责把它标出来；
 * - 收到 `computer:action` 广播时顶部亮一条动作提示，4s 后自动消失；
 * - 三项开关默认全关（设置 → 智能体 → 电脑控制），关掉后主进程直接拒发帧；
 *   总开关关闭时本标签的入口（卡片/+菜单）整个隐藏，已开的标签自动关闭
 *   （见 tab-registry 的 useComputerPanelAvailability）。
 *
 * 帧背压：每消费一帧回 cu_frame_ack；解码来不及就丢帧并照样回执，
 * 避免主进程因为一次卡顿就停摆（主进程侧另有 2s ack 超时兜底）。
 *
 * 样式口径（DESIGN.md）：平面色阶分层，画面用实底容器而不是半透明叠色
 * （`/40`、`/80` 这类叠色在深色窗口材质上会发灰、显得糊）；静态面不加阴影。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FC,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  CheckIcon,
  ChevronDownIcon,
  Loader2Icon,
  Maximize2Icon,
  Minimize2Icon,
  MonitorIcon,
  MousePointer2Icon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  ShieldAlertIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TabEmpty } from "./tab-empty";
import { isDesktop } from "@/lib/desktop-env";
import { updatePanelTab, type PanelTab } from "@/lib/panels/panel-tabs";
import { requestSettingsSection } from "@/lib/connector-nav";
import {
  actComputer,
  ackComputerFrame,
  fetchComputerStatus,
  killComputerUse,
  listComputerRoots,
  listenComputerActions,
  listenComputerFrameEnd,
  listenComputerFrames,
  listenComputerKill,
  startComputerFrame,
  stopComputerFrame,
  type CuActionEvent,
  type CuFrame,
  type CuRoot,
  type CuStatus,
  type CuStreamInfo,
} from "@/lib/computer/computer";
import type { UnlistenFn } from "@/desktop-bridge/event";
import { computeStageLayout } from "@/lib/computer/stage-layout";
import { cn } from "@/lib/utils";
import {
  refreshComputerConfig,
  useComputerUseEnabled,
} from "@/lib/settings/computer-use-config";

/**
 * 主路径：渲染端直采桌面源（Electron 桌面流经 WGC/DXGI 视频管线），
 * 解码出的当前帧统一画到面板 canvas（不经主进程抓缩略图、也不重新编码 JPEG）。
 * 直采失败时才回退主进程的 JPEG 帧流。
 */
async function openDesktopStream(sourceId: string, maxFrameRate: number): Promise<MediaStream> {
  const constraints = {
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: "desktop",
        chromeMediaSourceId: sourceId,
        minWidth: 640,
        minHeight: 360,
        maxWidth: 3840,
        maxHeight: 2160,
        maxFrameRate,
      },
    },
  } as unknown as MediaStreamConstraints;
  return navigator.mediaDevices.getUserMedia(constraints);
}

/** 帧尺寸：主进程 JPEG 回退路径的抓取尺寸（视频直采不用它） */
const FRAME_MIN_DIM = 1280;
const FRAME_MAX_DIM = 1920;
const FRAME_SUPERSAMPLE = 2;

/**
 * 画质档。
 * - 视频直采（主路径）：只决定 `maxFrameRate`（流畅 15fps / 清晰 30fps），
 *   清晰度由原生视频管线 + canvas 设备像素重采样保证；
 * - 主进程 JPEG 回退：fps 是唯一有效的省 CPU 旋钮（desktopCapturer 每 tick
 *   抓全部窗口），清晰度靠 quality + 超采样。
 */
const QUALITY_PRESETS = {
  smooth: { fps: 3, quality: 72, videoFps: 15 },
  sharp: { fps: 6, quality: 84, videoFps: 30 },
} as const;
type QualityMode = keyof typeof QUALITY_PRESETS;

/** 帧字节 → Blob：主进程传 ArrayBuffer，经桥后可能是 Uint8Array（两种都收） */
function jpegBlob(image: ArrayBuffer | Uint8Array): Blob {
  if (image instanceof ArrayBuffer) return new Blob([image], { type: "image/jpeg" });
  const copy = new ArrayBuffer(image.byteLength);
  new Uint8Array(copy).set(image);
  return new Blob([copy], { type: "image/jpeg" });
}

/** 主进程错误码 → 用户能读懂的文案（其余原样展示） */
function friendlyError(raw: string): string {
  if (raw.includes("computer-use-disabled")) return "电脑控制已在设置里关闭。";
  if (raw.includes("permission-required: screen_recording")) {
    return "缺少「屏幕录制」权限，请在系统设置中授予后重启应用。";
  }
  if (/NotAllowedError|Permission denied/i.test(raw)) {
    return "系统拒绝了屏幕采集授权，请检查隐私设置里的屏幕录制权限。";
  }
  if (/Could not start video source|NotReadableError|Requested device not found/i.test(raw)) {
    return "无法读取该窗口画面（窗口可能已最小化，或被系统限制采集）。";
  }
  return raw;
}

/** 空态/错误态共用的居中提示：图标 + 说明 + 可选操作 */
const HintBlock: FC<{
  icon: FC<{ className?: string }>;
  text: string;
  children?: ReactNode;
}> = ({ icon: Icon, text, children }) => (
  <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
    <Icon className="text-muted-foreground size-6" />
    <p className="text-muted-foreground max-w-72 text-xs leading-relaxed">{text}</p>
    {children}
  </div>
);

const SecondaryButton: FC<{
  children: ReactNode;
  onClick: () => void;
}> = ({ children, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className="bg-muted hover:bg-muted/80 text-foreground h-7 rounded-md px-2.5 text-xs transition-colors"
  >
    {children}
  </button>
);

const DisabledHint: FC = () => (
  <HintBlock
    icon={ShieldAlertIcon}
    text="电脑控制默认关闭（Beta：目前只有 Windows 能真实操作）。开启后画面只显示在这个面板里；要让 AI 看到画面，还要在设置里单独打开「允许看图」。"
  >
    <SecondaryButton onClick={() => requestSettingsSection("browser")}>
      去设置开启
    </SecondaryButton>
  </HintBlock>
);

/** 开机自检逐行出现的间隔：三行 + 光标共约 450ms，首帧先到就立即整块卸载 */
const BOOT_STEP_MS = 150;

/**
 * 开机自检（POST）风启动画面：流已建立、首帧未到的黑屏窗口期盖在 stage 上。
 * 纯过场——首帧一到立即整块卸载，绝不拦在画面前面；行文是真实状态
 * （流已接通、在等首帧），不是装样子的假自检。prefers-reduced-motion
 * 免 stagger、光标静止。
 */
const StageBoot: FC<{ title: string | null }> = ({ title }) => {
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setStep(3);
      return;
    }
    const timers = [1, 2, 3].map((n) => setTimeout(() => setStep(n), n * BOOT_STEP_MS));
    return () => timers.forEach((timer) => clearTimeout(timer));
  }, []);
  return (
    <div className="min-w-0 flex-1 px-5 font-mono text-xs leading-6 text-muted-foreground">
      <p>KOVA VIDEO BIOS</p>
      {step >= 1 ? (
        // truncate 含 white-space:nowrap 会和 pre 打架（空格塌缩、列不齐）：
        // 这里用 pre + overflow/ellipsis 组合，等宽空格保留、超长标题仍截断
        <p className="overflow-hidden text-ellipsis whitespace-pre">
          {"SOURCE  "}
          {title ?? "…"}
        </p>
      ) : null}
      {step >= 2 ? <p className="whitespace-pre">STREAM  LINKED</p> : null}
      {step >= 3 ? (
        <p className="whitespace-pre">
          {"FRAME   "}
          <span className="animate-[boot-cursor_1.1s_linear_infinite] motion-reduce:animate-none">
            ▊
          </span>
        </p>
      ) : null}
    </div>
  );
};

const RootPicker: FC<{
  roots: readonly CuRoot[];
  onPick: (root: CuRoot) => void;
}> = ({ roots, onPick }) => {
  const [query, setQuery] = useState("");
  const keyword = query.trim().toLowerCase();
  const matched = keyword
    ? roots.filter((root) => root.title.toLowerCase().includes(keyword))
    : roots;
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** 键盘高亮项：焦点留在搜索框，↑↓ 移动高亮、Enter 选中 */
  const [activeIndex, setActiveIndex] = useState(0);
  const active = matched.length > 0 ? Math.min(activeIndex, matched.length - 1) : -1;

  useEffect(() => {
    setActiveIndex(0);
  }, [keyword]);

  // 键盘移动高亮时把它滚进视口（鼠标移入的行本来就在视口里）
  useEffect(() => {
    if (active < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const moveActive = (delta: number) => {
    if (matched.length === 0) return;
    setActiveIndex((index) => {
      const current = Math.min(index, matched.length - 1);
      return (current + delta + matched.length) % matched.length;
    });
  };

  const onSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // 中文输入法确认候选词时的方向键/回车不算列表导航
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === "Enter") {
      const target = active >= 0 ? matched[active] : undefined;
      if (target) {
        event.preventDefault();
        onPick(target);
      }
    } else if (event.key === "Escape" && query) {
      event.preventDefault();
      setQuery("");
    }
  };

  const clearQuery = () => {
    setQuery("");
    inputRef.current?.focus();
  };

  return (
    <div className="flex h-full min-h-0 items-center justify-center p-4">
      <div className="flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-lg p-1.5">
        <div className="flex shrink-0 items-center justify-between gap-3 px-2 pt-1 pb-1.5">
          <span className="text-foreground text-ui font-medium">选择一个窗口</span>
          <span className="text-muted-foreground text-2xs tabular-nums">
            {keyword ? `${matched.length} / ${roots.length}` : `${roots.length} 个窗口`}
          </span>
        </div>

        {/* 搜索框与列表项沿用可搜索菜单（DropdownMenuSearchInput/Item）的形制，
            面板内与下拉菜单观感一致 */}
        <div className="relative shrink-0">
          <SearchIcon className="text-muted-foreground pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onSearchKeyDown}
            placeholder="搜索窗口标题…"
            aria-label="搜索窗口标题"
            role="combobox"
            aria-expanded
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-controls={listId}
            aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
            spellCheck={false}
            autoComplete="off"
            autoFocus
            className="bg-muted/60 placeholder:text-muted-foreground focus-visible:bg-background focus-visible:ring-ring/50 h-8 w-full rounded-lg border border-transparent ps-8 pe-8 text-sm outline-none transition-colors focus-visible:ring-1"
          />
          {query ? (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={clearQuery}
              className="text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:ring-ring/40 absolute end-1.5 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded-sm transition-colors focus-visible:ring-2 focus-visible:outline-none"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : null}
        </div>

        <div className="bg-border my-1.5 -mx-1.5 h-px shrink-0" />

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {/* 空态不能塞进 role="listbox"：listbox 直接子节点只该是 option/group，
              否则读屏器可能吞掉这段提示。listbox 本身保留，aria-controls 不断链 */}
          {matched.length === 0 ? (
            <div className="text-muted-foreground flex flex-col items-center gap-1 px-3 py-6 text-center text-ui">
              <p role="status">没有匹配「{query.trim()}」的窗口</p>
              <button
                type="button"
                onClick={clearQuery}
                className="text-foreground hover:bg-hover focus-visible:ring-ring/40 h-7 rounded-md px-2 transition-colors focus-visible:ring-2 focus-visible:outline-none"
              >
                清除筛选
              </button>
            </div>
          ) : null}
          <div
            id={listId}
            role="listbox"
            aria-label="可投屏窗口"
            className="flex flex-col gap-0.5"
          >
            {matched.map((root, index) => {
              const selected = index === active;
              return (
                <button
                  key={root.rootId}
                  id={`${listId}-${index}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  tabIndex={-1}
                  data-index={index}
                  title={root.title}
                  onClick={() => onPick(root)}
                  onMouseMove={() => {
                    if (activeIndex !== index) setActiveIndex(index);
                  }}
                  className={cn(
                    "flex h-8 w-full items-center gap-2 rounded-lg px-2 text-start text-sm transition-colors outline-none",
                    selected ? "bg-hover" : "hover:bg-hover",
                  )}
                >
                  {root.icon ? (
                    // 应用图标是主进程给的小 data URL（96px），直接挂 img 即可
                    <img src={root.icon} alt="" className="size-4 shrink-0 rounded-sm" />
                  ) : (
                    <MonitorIcon className="text-muted-foreground size-4 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{root.title}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};

export const ComputerTab: FC<{ tab: PanelTab }> = ({ tab }) => {
  const enabled = useComputerUseEnabled();
  const [status, setStatus] = useState<CuStatus | null>(null);
  const [roots, setRoots] = useState<CuRoot[]>([]);
  const [rootsLoading, setRootsLoading] = useState(false);
  const [rootsError, setRootsError] = useState<string | null>(null);
  const [rootId, setRootId] = useState<string | null>(tab.rootId ?? null);
  const [stream, setStream] = useState<CuStreamInfo | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  /** 画面适配：fit = 缩到面板内；actual = 原始像素大小，可滚动 */
  const [fitMode, setFitMode] = useState<"fit" | "actual">("fit");
  /** 画质档：流畅（3fps）/ 清晰（6fps）；切换会重建流 */
  const [qualityMode, setQualityMode] = useState<QualityMode>("smooth");
  const [frameSize, setFrameSize] = useState<{ width: number; height: number } | null>(null);
  /** 当前画面通道：video = 渲染端直采（主路径）；frames = 主进程 JPEG 回退 */
  const [renderMode, setRenderMode] = useState<"video" | "frames">("video");
  /**
   * 页面是否可见。窗口最小化/切到别的应用时 Chromium 会置 `document.hidden`：
   * 这时继续解码视频或让主进程抓帧纯属浪费，直接停流，回来再重建。
   */
  const [pageVisible, setPageVisible] = useState(true);
  const [restartNonce, setRestartNonce] = useState(0);
  const [clickPoint, setClickPoint] = useState<{ x: number; y: number } | null>(null);
  /** agent 最近一次动作（computer:action 广播）：活动横幅只亮几秒，不做常驻 */
  const [lastAction, setLastAction] = useState<CuActionEvent | null>(null);
  /** 面板点击转发失败/被门控时的提示（不占错误态，不打断投屏） */
  const [actionHint, setActionHint] = useState<string | null>(null);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  /** 画面 stage（p-2 容器）：可用区要从它的内容盒量，别假设内边距是 8px */
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamIdRef = useRef<string | null>(null);
  /** 直采的 MediaStream：组件卸载/换窗口/暂停时停轨 */
  const mediaRef = useRef<MediaStream | null>(null);
  /** canvas 2D 上下文缓存：复用同一上下文，避免每帧 getContext */
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  /** 帧尺寸镜像：尺寸不变就不 setState，避免每帧重渲染整个面板 */
  const frameSizeRef = useRef<{ width: number; height: number } | null>(null);
  /** 当前像素源：video = 直采（解码到隐藏 <video>）；frames = 主进程 JPEG 帧 */
  const renderModeRef = useRef<"video" | "frames">("video");
  /** 回退路径最近一帧的位图：改版面/切窗口尺寸时重画，下一帧到来时替换并 close */
  const lastBitmapRef = useRef<ImageBitmap | null>(null);

  /** 释放回退路径保留的重画位图（停流/暂停/换窗口都该清） */
  const clearLastBitmap = useCallback(() => {
    lastBitmapRef.current?.close();
    lastBitmapRef.current = null;
  }, []);

  /**
   * 同步直采源尺寸。`loadedmetadata` 只来一次；捕获窗口被拖动/缩放时
   * `videoWidth/videoHeight` 会变，Chromium 触发的是 video 的 `resize` 事件，
   * 所以两处都走这里。尺寸没变就不 setState。
   */
  const syncVideoSize = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth <= 0) return;
    const prev = frameSizeRef.current;
    if (prev?.width === video.videoWidth && prev?.height === video.videoHeight) return;
    frameSizeRef.current = { width: video.videoWidth, height: video.videoHeight };
    setFrameSize(frameSizeRef.current);
  }, []);

  const currentRoot = roots.find((root) => root.rootId === rootId) ?? null;

  /**
   * 把当前源帧画进 canvas（canvas.width/height 已是设备像素版面尺寸）。
   * 每次重设 imageSmoothing：改 canvas.width 会把上下文状态重置回默认。
   */
  const paintSurface = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return;
    const ctx =
      ctxRef.current && ctxRef.current.canvas === canvas
        ? ctxRef.current
        : canvas.getContext("2d");
    if (!ctx) return;
    ctxRef.current = ctx;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (renderModeRef.current === "video") {
      const video = videoRef.current;
      if (!video || video.readyState < 2 || video.videoWidth <= 0) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    } else {
      const bitmap = lastBitmapRef.current;
      if (!bitmap) return;
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    }
  }, []);

  /**
   * 画面尺寸 / 面板尺寸 / fit 切换 → 重算设备像素版面并重画当前帧。
   * canvas 位图按设备像素设，CSS 尺寸按 dpr 折算，避免浏览器二次缩放。
   */
  const applyCanvasLayout = useCallback(() => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    const source = frameSizeRef.current;
    if (!canvas || !stage || !source) return;
    // p-2 是 rem：界面字号档位会改根 font-size，不能按固定 8px 扣
    const stageStyle = getComputedStyle(stage);
    const padX =
      (parseFloat(stageStyle.paddingLeft) || 0) + (parseFloat(stageStyle.paddingRight) || 0);
    const padY =
      (parseFloat(stageStyle.paddingTop) || 0) + (parseFloat(stageStyle.paddingBottom) || 0);
    const layout = computeStageLayout({
      source,
      availWidth: Math.max(1, stage.clientWidth - padX),
      availHeight: Math.max(1, stage.clientHeight - padY),
      dpr: window.devicePixelRatio || 1,
      mode: fitMode,
    });
    if (canvas.width !== layout.pixelWidth) canvas.width = layout.pixelWidth;
    if (canvas.height !== layout.pixelHeight) canvas.height = layout.pixelHeight;
    canvas.style.width = `${layout.cssWidth}px`;
    canvas.style.height = `${layout.cssHeight}px`;
    paintSurface();
  }, [fitMode, paintSurface]);

  const refreshStatus = useCallback(async () => {
    setStatus(await fetchComputerStatus());
  }, []);

  const refreshRoots = useCallback(async (force = false) => {
    setRootsLoading(true);
    setRootsError(null);
    try {
      const res = await listComputerRoots(force);
      // 主进程说没开（别的窗口刚关掉）：同步镜像，让视图切回「去设置开启」
      if (!res.enabled) {
        void refreshComputerConfig();
        setRoots([]);
        return;
      }
      setRoots(res.roots);
      if (res.error) setRootsError(res.error);
      // 目标窗口没了（关闭/最小化到托盘后被系统移除）：清掉选中，回到选择态
      setRootId((prev) => (prev && res.roots.some((r) => r.rootId === prev) ? prev : null));
    } catch (err) {
      setRootsError(err instanceof Error ? err.message : String(err));
    } finally {
      setRootsLoading(false);
    }
  }, []);

  // 面板每次打开都重读总开关：别让别的窗口改过设置后这里还停在旧镜像
  useEffect(() => {
    void refreshComputerConfig();
    void refreshStatus();
  }, [refreshStatus]);

  // agent 的动作广播：横幅只标出来，不驱动任何输入（面板仍是观察窗口）。
  // 4s 后自动消失，避免"AI 在操作"看起来像常驻状态。
  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    void listenComputerActions((event) => {
      setLastAction(event);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setLastAction(null), 4000);
    }).then((off) => {
      unlisten = off;
    });
    return () => {
      if (timer) clearTimeout(timer);
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refreshRoots();
  }, [enabled, refreshRoots]);

  // 页面可见性：Electron 窗口最小化/切到别的应用时 hidden 为真。
  // 这里只同步状态，真正的停流在下面的启动 effect 里统一处理。
  useEffect(() => {
    const sync = () => setPageVisible(!document.hidden);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);

  /** 停掉直采视频轨并断开 video（换窗口/暂停/停止/卸载都要走它） */
  const closeMedia = useCallback(() => {
    const media = mediaRef.current;
    mediaRef.current = null;
    if (media) for (const track of media.getTracks()) track.stop();
    const video = videoRef.current;
    if (video) video.srcObject = null;
  }, []);

  // 选窗口 → 开流；换窗口/关面板/关开关/暂停都会先停旧流。
  // 主路径是渲染端 getUserMedia 直采（原生视频管线，清晰且几乎不吃 CPU）；
  // 直采不可用（老内核/权限/平台限制）才回退主进程 desktopCapturer 的 JPEG 流。
  useEffect(() => {
    if (!enabled || !rootId || paused || !pageVisible) return;
    let cancelled = false;
    let streamId: string | null = null;
    setStreamError(null);
    setEnded(null);
    setFrameSize(null);
    frameSizeRef.current = null;
    clearLastBitmap();
    setClickPoint(null);
    setStream(null);
    const panelPx = Math.round(
      (bodyRef.current?.clientWidth ?? 640) * (window.devicePixelRatio || 1),
    );
    const maxDim = Math.max(
      FRAME_MIN_DIM,
      Math.min(FRAME_MAX_DIM, panelPx * FRAME_SUPERSAMPLE),
    );
    const preset = QUALITY_PRESETS[qualityMode];

    const begin = async () => {
      try {
        const info = await startComputerFrame({
          rootId,
          maxDim,
          fps: preset.fps,
          quality: preset.quality,
          mode: "renderer",
        });
        if (cancelled) return;
        streamId = info.streamId;
        streamIdRef.current = info.streamId;
        try {
          const media = await openDesktopStream(rootId, preset.videoFps);
          if (cancelled) {
            for (const track of media.getTracks()) track.stop();
            return;
          }
          mediaRef.current = media;
          renderModeRef.current = "video";
          setRenderMode("video");
          setStream(info);
        } catch (directErr) {
          // 直采失败：回退主进程 JPEG 帧流（尺寸/latency 都差一档，但能用）
          console.warn("[computer] 渲染端直采失败，回退主进程帧流", directErr);
          const fallback = await startComputerFrame({
            rootId,
            maxDim,
            fps: preset.fps,
            quality: preset.quality,
            mode: "main",
          });
          if (cancelled) {
            void stopComputerFrame(fallback.streamId);
            return;
          }
          streamId = fallback.streamId;
          streamIdRef.current = fallback.streamId;
          renderModeRef.current = "frames";
          setRenderMode("frames");
          setStream(fallback);
        }
      } catch (err) {
        if (cancelled) return;
        setStreamError(err instanceof Error ? err.message : String(err));
        void refreshStatus();
      }
    };
    void begin();
    return () => {
      cancelled = true;
      closeMedia();
      clearLastBitmap();
      if (streamId) void stopComputerFrame(streamId);
      if (streamIdRef.current === streamId) streamIdRef.current = null;
      setStream(null);
    };
  }, [
    enabled,
    rootId,
    paused,
    pageVisible,
    qualityMode,
    restartNonce,
    refreshStatus,
    closeMedia,
    clearLastBitmap,
  ]);

  // video 元素在 stream 之后才挂载：在这里把 MediaStream 接上并自动播放
  // （它在 DOM 里只是解码源，肉眼看到的是 canvas 重采样后的画面）
  useEffect(() => {
    const media = mediaRef.current;
    const video = videoRef.current;
    if (!media || !video) return;
    if (video.srcObject !== media) {
      video.srcObject = media;
      void video.play().catch(() => undefined);
    }
  }, [stream, renderMode]);

  // 直采源尺寸可能在流中途变化（拖动/缩放被投窗口）：`loadedmetadata` 只来一次，
  // 规范里 track 尺寸变化发的是 video 的 `resize`，两处都要同步。
  useEffect(() => {
    if (renderMode !== "video" || !stream) return;
    const video = videoRef.current;
    if (!video) return;
    syncVideoSize();
    const onResize = () => syncVideoSize();
    video.addEventListener("resize", onResize);
    return () => video.removeEventListener("resize", onResize);
  }, [renderMode, stream, syncVideoSize]);

  // 画面尺寸 / 面板尺寸 / fit 切换 → 重算设备像素版面并重画当前帧。
  // useLayoutEffect：首帧到达时 canvas 要在绘制前就拿到位图尺寸——用 passive
  // effect 会先以默认 300×150 绘制一帧再放大，开机画面换入时会闪一下小黑框。
  useLayoutEffect(() => {
    applyCanvasLayout();
  }, [applyCanvasLayout, frameSize, stream]);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const observer = new ResizeObserver(() => applyCanvasLayout());
    observer.observe(body);
    return () => observer.disconnect();
  }, [applyCanvasLayout]);

  // 跨屏拖动 / 页面缩放会改 devicePixelRatio，但元素 CSS 尺寸可能不变，
  // ResizeObserver 不会触发：按当前 dpr 挂一条 media query，变化后重算版面。
  useEffect(() => {
    let disposed = false;
    let query: MediaQueryList | null = null;
    let onChange: (() => void) | null = null;

    const bind = () => {
      if (disposed) return;
      const mql = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      const handler = () => {
        applyCanvasLayout();
        mql.removeEventListener("change", handler);
        query = null;
        onChange = null;
        bind();
      };
      query = mql;
      onChange = handler;
      mql.addEventListener("change", handler);
    };

    bind();
    return () => {
      disposed = true;
      if (query && onChange) query.removeEventListener("change", onChange);
    };
  }, [applyCanvasLayout]);

  // 直采视频帧 → canvas：优先 requestVideoFrameCallback（只在新帧真正 presented 时
  // 重画）；隐藏的 <video> 不保证有帧送进合成器，再用一条轻量 rAF 看门狗兜底：
  // 500ms 还没等到 rVFC 就退回按画质档帧率定时重画，rVFC 一旦生效会停掉这条 rAF。
  useEffect(() => {
    if (renderMode !== "video" || !stream) return;
    const video = videoRef.current;
    if (!video) return;
    const fps = Math.max(1, QUALITY_PRESETS[qualityMode].videoFps);
    const interval = 1000 / fps;
    // 1ms 容差：60Hz 屏上 30fps 的相邻回调差 33.3ms，不扣会退成 15fps
    const minInterval = interval - 1;
    const startedAt = performance.now();
    let lastPaint = 0;
    let raf = 0;
    let frameCallback = 0;
    let stopped = false;

    const paint = (now: number) => {
      lastPaint = now;
      paintSurface();
    };

    if (typeof video.requestVideoFrameCallback === "function") {
      let sawFrame = false;
      const onFrame: VideoFrameRequestCallback = (now) => {
        if (stopped) return;
        if (!sawFrame) {
          // rVFC 已经能驱动重画，停掉兜底的 rAF
          sawFrame = true;
          if (raf) {
            cancelAnimationFrame(raf);
            raf = 0;
          }
        }
        if (now - lastPaint >= minInterval) paint(now);
        frameCallback = video.requestVideoFrameCallback(onFrame);
      };
      frameCallback = video.requestVideoFrameCallback(onFrame);

      // 隐藏的 <video> 不保证有帧送进合成器，rVFC 可能一次都不触发：
      // 500ms 还没等到就按档位退回定时重画；一旦 rVFC 生效会自己停掉这条 rAF。
      const watchdog = (now: number) => {
        if (stopped) return;
        if (now - startedAt >= 500 && now - lastPaint >= minInterval) {
          paint(now);
        }
        raf = requestAnimationFrame(watchdog);
      };
      raf = requestAnimationFrame(watchdog);
    } else {
      const tick = (now: number) => {
        if (stopped) return;
        if (now - lastPaint >= minInterval) paint(now);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }

    return () => {
      stopped = true;
      if (raf) cancelAnimationFrame(raf);
      if (frameCallback && typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(frameCallback);
      }
    };
  }, [renderMode, stream, qualityMode, paintSurface]);

  // 帧渲染：始终挂一个监听器，用 ref 过滤「是不是当前流」
  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    let off: UnlistenFn | null = null;
    let busy = false;
    let lastStreamId: string | null = null;
    let lastSeq = 0;

    const draw = async (frame: CuFrame) => {
      const bitmap = await createImageBitmap(jpegBlob(frame.jpeg));
      // 解码期间流可能被停掉/换掉：不要再把旧帧塞回 lastBitmapRef，
      // 否则刚 clear 掉的位图会被这张迟到的帧重新挂回去。
      if (!alive || frame.streamId !== streamIdRef.current) {
        bitmap.close();
        return;
      }
      // 留一帧做重画源：改版面/切 fit 时不用等下一帧（回退路径只有 3–6fps）
      lastBitmapRef.current?.close();
      lastBitmapRef.current = bitmap;
      // 尺寸不变不 setState：每帧 setState 会把整块面板（含下拉菜单树）重渲染
      const prev = frameSizeRef.current;
      if (!prev || prev.width !== frame.width || prev.height !== frame.height) {
        frameSizeRef.current = { width: frame.width, height: frame.height };
        setFrameSize(frameSizeRef.current);
      } else {
        paintSurface();
      }
    };

    void listenComputerFrames((frame) => {
      if (frame.streamId !== streamIdRef.current) return;
      if (frame.streamId !== lastStreamId) {
        lastStreamId = frame.streamId;
        lastSeq = 0;
      }
      // seq 只增：重复/乱序帧直接丢
      if (frame.seq <= lastSeq) return;
      lastSeq = frame.seq;
      if (busy) {
        // 上一帧还在解码：丢这帧，但照样回执，别把主进程卡在等 ack 上
        void ackComputerFrame(frame.streamId, frame.seq);
        return;
      }
      busy = true;
      void draw(frame)
        .catch(() => undefined)
        .finally(() => {
          busy = false;
          void ackComputerFrame(frame.streamId, frame.seq);
        });
    }).then((unlisten) => {
      if (alive) off = unlisten;
      else unlisten();
    });

    return () => {
      alive = false;
      off?.();
      clearLastBitmap();
    };
  }, [paintSurface, clearLastBitmap]);

  // 流被主进程结束（目标窗口关闭 / 抓图连续失败）
  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    let off: UnlistenFn | null = null;
    void listenComputerFrameEnd((end) => {
      if (end.streamId !== streamIdRef.current) return;
      streamIdRef.current = null;
      clearLastBitmap();
      setStream(null);
      setEnded(
        end.reason === "root-gone"
          ? "目标窗口已关闭"
          : end.reason === "error"
            ? (end.message ?? "投屏中断")
            : "已停止",
      );
      void refreshRoots();
    }).then((unlisten) => {
      if (alive) off = unlisten;
      else unlisten();
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [refreshRoots, clearLastBitmap]);

  // 全局中止（cu_kill）：命令面停不了渲染端的 MediaStream，靠这条广播收尾
  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    let off: UnlistenFn | null = null;
    void listenComputerKill(() => {
      closeMedia();
      clearLastBitmap();
      streamIdRef.current = null;
      setStream(null);
      setFrameSize(null);
      frameSizeRef.current = null;
      setClickPoint(null);
      setPaused(false);
      setEnded("已被全局中止");
    }).then((unlisten) => {
      if (alive) off = unlisten;
      else unlisten();
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [closeMedia, clearLastBitmap]);

  const pickRoot = (root: CuRoot | null) => {
    setRootId(root?.rootId ?? null);
    setEnded(null);
    setPaused(false);
    setClickPoint(null);
    updatePanelTab(tab.id, { rootId: root?.rootId, title: root?.title });
  };

  /** 暂停：停流但保留窗口选择，继续时按原选择重开 */
  const pauseStream = () => {
    if (stream) void stopComputerFrame(stream.streamId);
    closeMedia();
    clearLastBitmap();
    streamIdRef.current = null;
    setStream(null);
    setFrameSize(null);
    frameSizeRef.current = null;
    setClickPoint(null);
    setPaused(true);
  };

  const resumeStream = () => {
    setPaused(false);
    setEnded(null);
    setRestartNonce((n) => n + 1);
  };

  const stopStream = () => {
    if (stream) void stopComputerFrame(stream.streamId);
    closeMedia();
    clearLastBitmap();
    streamIdRef.current = null;
    setStream(null);
    setFrameSize(null);
    frameSizeRef.current = null;
    setClickPoint(null);
    setPaused(false);
    setEnded("已停止");
  };

  const killStream = async () => {
    await killComputerUse();
    closeMedia();
    clearLastBitmap();
    streamIdRef.current = null;
    setStream(null);
    setFrameSize(null);
    frameSizeRef.current = null;
    setClickPoint(null);
    setPaused(false);
    setEnded("已停止");
  };

  /** 画面点击：坐标换算回源帧像素（canvas 的显示尺寸与源帧尺寸可能不同） */
  const onSurfacePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!stream) return;
    const canvas = canvasRef.current;
    const source = frameSize;
    if (!canvas || !source) return;
    const sourceWidth = source.width;
    const sourceHeight = source.height;
    if (sourceWidth <= 0 || sourceHeight <= 0) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.round(((event.clientX - rect.left) / rect.width) * sourceWidth);
    const y = Math.round(((event.clientY - rect.top) / rect.height) * sourceHeight);
    setClickPoint({ x, y });

    // 转发成真实点击：与 agent 的 computer_act 走同一个 cu_act（同一套门控/审计），
    // 面板侧不做本地放行。没开前台档就只读坐标并说明原因。
    if (!status?.foreground || !rootId) {
      setActionHint("前台控制未开启：这里的点击只读坐标，不会真的点到窗口上。");
      return;
    }
    void actComputer({
      rootId,
      actions: [{ action: "click", x, y, frameWidth: sourceWidth, frameHeight: sourceHeight }],
    })
      .then(() => setActionHint(null))
      .catch((err: unknown) => setActionHint(friendlyError(String(err))));
  };

  if (!isDesktop()) {
    return <TabEmpty icon={MonitorIcon} text="电脑控制只在桌面端可用" />;
  }

  if (!enabled) return <DisabledHint />;

  const permission = status?.permissions.screenRecording;
  const permissionHint =
    status?.platform === "darwin" &&
    (permission === "denied" || permission === "restricted" || permission === "not-determined")
      ? "macOS 需要「屏幕录制」权限：系统设置 → 隐私与安全性 → 屏幕录制，勾选 Kova 后重启应用。"
      : null;

  // 正在等 cu_frame_start 返回（不是列表加载——刷新列表不能把正在投的画面藏掉）
  const connecting = !stream && !paused && !ended && !streamError && rootId !== null;

  return (
    <div className="bg-background flex h-full min-h-0 flex-col">
      <div className="border-border/60 flex h-8 shrink-0 items-center gap-1 border-b px-2">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                disabled={roots.length === 0}
                className="hover:bg-muted flex h-6 min-w-0 items-center gap-1 rounded-md px-1.5 text-xs transition-colors disabled:opacity-50"
              >
                <MonitorIcon className="text-muted-foreground size-3.5 shrink-0" />
                <span className="max-w-40 truncate">{currentRoot?.title ?? "选择窗口"}</span>
                <ChevronDownIcon className="text-muted-foreground size-3 shrink-0" />
              </button>
            }
          />
          {/* 菜单默认 w-max：窗口标题很长时会顶到可用宽度，撑满整个面板；
              限个上限，配合 item 里的 truncate 才会真正截断 */}
          <DropdownMenuContent align="start" className="max-h-96 max-w-80 min-w-52 overflow-y-auto">
            {/* Base UI 要求 GroupLabel 必须在 Group/RadioGroup 内，裸放会抛
                MenuGroupContext is missing */}
            <DropdownMenuGroup>
              <DropdownMenuLabel>窗口</DropdownMenuLabel>
              {roots.map((root) => (
                <DropdownMenuItem key={root.rootId} onClick={() => pickRoot(root)}>
                  <span className="min-w-0 flex-1 truncate">{root.title}</span>
                  {root.rootId === rootId ? (
                    <CheckIcon className="text-primary ml-2 size-3 shrink-0" />
                  ) : null}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void refreshRoots(true)}>
              <RefreshCwIcon className="text-muted-foreground size-3.5" />
              <span>刷新窗口列表</span>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => requestSettingsSection("browser")}>
              <SettingsIcon className="text-muted-foreground size-3.5" />
              <span>电脑控制设置</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <button
          type="button"
          aria-label="刷新窗口列表"
          title="刷新窗口列表"
          onClick={() => void refreshRoots(true)}
          className="text-muted-foreground hover:bg-muted hover:text-foreground flex size-6 items-center justify-center rounded-md transition-colors"
        >
          <RefreshCwIcon className="size-3.5" />
        </button>

        <button
          type="button"
          onClick={() => setQualityMode((mode) => (mode === "smooth" ? "sharp" : "smooth"))}
          title={
            qualityMode === "smooth"
              ? "流畅：点击切到清晰（直采 30fps / 回退 6fps）"
              : "清晰：点击切到流畅（直采 15fps / 回退 3fps）"
          }
          className="text-muted-foreground hover:bg-muted hover:text-foreground h-6 shrink-0 rounded-md px-1.5 text-2xs transition-colors"
        >
          {qualityMode === "smooth" ? "流畅" : "清晰"}
        </button>

        <span className="bg-muted text-muted-foreground ml-auto shrink-0 rounded-full px-2 py-0.5 text-2xs tabular-nums">
          {stream && frameSize
            ? `${frameSize.width}×${frameSize.height} · ${
                renderMode === "video" ? "实时" : `${stream.fps}fps`
              }`
            : paused
              ? "已暂停"
              : "只读预览"}
        </span>

        {stream ? (
          <>
            <button
              type="button"
              aria-label={fitMode === "fit" ? "按原始大小查看" : "适应面板大小"}
              title={fitMode === "fit" ? "原始大小" : "适应面板"}
              onClick={() => setFitMode((mode) => (mode === "fit" ? "actual" : "fit"))}
              className="text-muted-foreground hover:bg-muted hover:text-foreground flex size-6 items-center justify-center rounded-md transition-colors"
            >
              {fitMode === "fit" ? (
                <Maximize2Icon className="size-3.5" />
              ) : (
                <Minimize2Icon className="size-3.5" />
              )}
            </button>
            <button
              type="button"
              aria-label="暂停投屏"
              title="暂停"
              onClick={pauseStream}
              className="text-muted-foreground hover:bg-muted hover:text-foreground flex size-6 items-center justify-center rounded-md transition-colors"
            >
              <PauseIcon className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label="停止投屏"
              title="停止"
              onClick={stopStream}
              className="text-muted-foreground hover:bg-muted hover:text-foreground flex size-6 items-center justify-center rounded-md transition-colors"
            >
              <SquareIcon className="size-3.5" />
            </button>
          </>
        ) : paused ? (
          <button
            type="button"
            aria-label="继续投屏"
            title="继续"
            onClick={resumeStream}
            className="text-muted-foreground hover:bg-muted hover:text-foreground flex size-6 items-center justify-center rounded-md transition-colors"
          >
            <PlayIcon className="size-3.5" />
          </button>
        ) : null}
      </div>

      {permissionHint ? (
        <div className="border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-2xs leading-relaxed text-amber-700 dark:text-amber-400">
          {permissionHint}
        </div>
      ) : null}

      {stream && renderMode === "frames" ? (
        <div className="border-border/60 bg-muted text-muted-foreground shrink-0 border-b px-3 py-1 text-2xs leading-relaxed">
          兼容模式：原生直采不可用，已回退主进程抓帧（{stream.fps}fps），画面与流畅度都会打折。
        </div>
      ) : null}

      {/* agent 动作提示：让用户看见"它刚刚点了哪儿"。不是常驻状态条，
          4s 后自动消失；面板本身仍然不产生任何输入。 */}
      {lastAction && (!rootId || lastAction.rootId === rootId) ? (
        <div className="border-primary/30 bg-primary/10 text-foreground shrink-0 border-b px-3 py-1 text-2xs leading-relaxed">
          AI 正在操作此窗口：
          {lastAction.steps.map((step) => step.detail).join(" → ")}
          {lastAction.outcome === "worked" ? "（已执行）" : "（未完成）"}
        </div>
      ) : null}

      {actionHint ? (
        <div className="border-border/60 bg-muted text-muted-foreground shrink-0 border-b px-3 py-1 text-2xs leading-relaxed">
          {actionHint}
        </div>
      ) : null}

      <div ref={bodyRef} className="relative flex min-h-0 flex-1 flex-col">
        {stream ? (
          <>
            {/* 解码源：只负责把直采 MediaStream 解成可画的帧，画面统一交给
                下面的 canvas（按设备像素重采样，隐藏它避免双份渲染） */}
            <video
              ref={videoRef}
              autoPlay
              muted
              playsInline
              onLoadedMetadata={syncVideoSize}
              aria-hidden
              className="pointer-events-none absolute top-0 left-0 h-px w-px opacity-0"
            />
            <div
              ref={stageRef}
              className={
                fitMode === "fit"
                  ? "bg-muted flex min-h-0 flex-1 items-center justify-center overflow-hidden p-2"
                  : "bg-muted min-h-0 flex-1 overflow-auto p-2"
              }
            >
              {stream && !frameSize ? (
                // 首帧未到：黑屏窗口期放开机自检画面（同一块「显示器」形制，
                // 首帧到达这帧直接换 canvas，不闪空档）
                <div className="bg-black ring-border flex h-full w-full items-center rounded-md ring-1">
                  <StageBoot title={currentRoot?.title ?? null} />
                </div>
              ) : (
                <canvas
                  ref={canvasRef}
                  onPointerDown={onSurfacePointerDown}
                  className="bg-black ring-border shrink-0 rounded-md ring-1"
                  style={{ cursor: "crosshair" }}
                />
              )}
            </div>
          </>
        ) : paused ? (
          <HintBlock icon={PauseIcon} text="投屏已暂停（窗口选择保留）">
            <div className="flex items-center gap-2">
              <SecondaryButton onClick={resumeStream}>继续</SecondaryButton>
              <button
                type="button"
                onClick={stopStream}
                className="text-muted-foreground hover:text-foreground h-7 rounded-md px-2.5 text-xs transition-colors"
              >
                停止
              </button>
            </div>
          </HintBlock>
        ) : connecting ? (
          <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-xs">
            <Loader2Icon className="size-3.5 animate-spin" />
            正在连接窗口画面…
          </div>
        ) : streamError ? (
          <HintBlock icon={MonitorIcon} text={friendlyError(streamError)}>
            <div className="flex items-center gap-2">
              <SecondaryButton onClick={() => setRestartNonce((n) => n + 1)}>
                重试
              </SecondaryButton>
              <button
                type="button"
                onClick={() => void killStream()}
                className="text-muted-foreground hover:text-foreground h-7 rounded-md px-2.5 text-xs transition-colors"
              >
                全部中止
              </button>
            </div>
          </HintBlock>
        ) : ended ? (
          <HintBlock icon={SquareIcon} text={ended}>
            <SecondaryButton
              onClick={() => {
                setEnded(null);
                setRestartNonce((n) => n + 1);
              }}
            >
              重新开始
            </SecondaryButton>
          </HintBlock>
        ) : rootsError ? (
          <HintBlock icon={MonitorIcon} text={`读取窗口列表失败：${rootsError}`}>
            <SecondaryButton onClick={() => void refreshRoots(true)}>重试</SecondaryButton>
          </HintBlock>
        ) : rootsLoading ? (
          <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-xs">
            <Loader2Icon className="size-3.5 animate-spin" />
            读取窗口列表…
          </div>
        ) : roots.length === 0 ? (
          <TabEmpty icon={MonitorIcon} text="没有可投屏的窗口（打开一个应用后再刷新）" />
        ) : (
          <RootPicker roots={roots} onPick={pickRoot} />
        )}

        {stream && clickPoint ? (
          <span className="bg-background border-border/60 text-muted-foreground pointer-events-none absolute bottom-3 left-3 flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-2xs tabular-nums">
            <MousePointer2Icon className="size-3" />
            画面坐标 {clickPoint.x}, {clickPoint.y}
          </span>
        ) : null}
      </div>
    </div>
  );
};
