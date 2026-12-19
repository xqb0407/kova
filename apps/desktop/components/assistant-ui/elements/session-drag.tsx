"use client";

import {
  createContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type FC,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { FolderInputIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  piSessionCwdMap,
  piSessionProjectIdMap,
  piSessionProjectMap,
} from "@/lib/pi/pi-thread-adapter";
import { resolveDropIntent } from "@/lib/thread-list/session-drop";

/**
 * 会话拖拽移动到项目：按住会话行拖动超过阈值进入拖拽，悬停高亮可接收的
 * 项目组头，松开即换绑 cwd——与行菜单「移动到项目…」走同一条
 * moveSessionToDirectory 链路，落点语义一致。
 *
 * 结构：
 * - 外部 store 只存「拖拽元信息 + 命中目标」；逐帧指针坐标不过 React——
 *   ghost 位置由控制器经 subscribeGhostMove 直改 DOM，命中变化才触发渲染。
 * - 拖拽源是任意列表行（经列表层的 SessionDragContext 拿控制器；未挂
 *   控制器的树里行自然不可拖，如移动端与批量模式）；落点是本地项目组头上的
 *   PROJECT_DROP_ATTR（远程组头不设落点：cwd 是远端路径）。
 * - 命中检测 elementFromPoint + closest，免维护注册表；ghost 与列表的
 *   悬浮高亮均 pointer-events-none，不会挡住命中。
 * - 仅响应鼠标/触控板（pointerType touch 排除，触屏滚动优先），拖拽结束
 *   短窗吞掉 click——拖完松手不激活会话。
 */

/** 项目组头上的落点标记（值 = 组 cwd） */
export const PROJECT_DROP_ATTR = "data-project-drop";
/** 组头对应的项目实体 id（共享同一 primary 的两个项目靠它区分落点） */
export const PROJECT_DROP_ID_ATTR = "data-project-drop-id";

/** 按下后位移超过该值才进入拖拽，与点击（激活会话）区分 */
const DRAG_START_PX = 6;

export interface SessionDragSource {
  sessionId: string;
  title: string;
}

interface SessionDragStore {
  source: SessionDragSource | null;
  overCwd: string | null;
  /** 悬停落点的项目 id（旧 cwd 分组为 null） */
  overProjectId: string | null;
}

const IDLE: SessionDragStore = {
  source: null,
  overCwd: null,
  overProjectId: null,
};

let dragStore: SessionDragStore = IDLE;
const dragListeners = new Set<() => void>();

const setDragStore = (next: SessionDragStore) => {
  dragStore = next;
  for (const listener of dragListeners) listener();
};

const subscribeDrag = (listener: () => void) => {
  dragListeners.add(listener);
  return () => {
    dragListeners.delete(listener);
  };
};

export const useSessionDragStore = (): SessionDragStore =>
  useSyncExternalStore(
    subscribeDrag,
    () => dragStore,
    () => IDLE,
  );

/** 当前拖拽悬停的项目组 cwd（未悬停在有效落点上为 null） */
export const useSessionDragOverCwd = (): string | null =>
  useSyncExternalStore(
    subscribeDrag,
    () => dragStore.overCwd,
    () => null,
  );

/** 悬停落点的项目 id：共享同一 primary 的两个卡片靠它区分高亮 */
export const useSessionDragOverProjectId = (): string | null =>
  useSyncExternalStore(
    subscribeDrag,
    () => dragStore.overProjectId,
    () => null,
  );

/** 该会话行是否正在被拖拽（行置灰用） */
export const useIsSessionDragged = (
  sessionId: string | null | undefined,
): boolean =>
  useSyncExternalStore(
    subscribeDrag,
    () => sessionId != null && dragStore.source?.sessionId === sessionId,
    () => false,
  );

// --- ghost 位置：逐帧事件（不过 React 状态） ---

type GhostMoveListener = (x: number, y: number) => void;
const ghostListeners = new Set<GhostMoveListener>();
let lastPoint = { x: 0, y: 0 };

const emitGhostMove = (x: number, y: number) => {
  lastPoint = { x, y };
  for (const listener of ghostListeners) listener(x, y);
};

const subscribeGhostMove = (listener: GhostMoveListener) => {
  ghostListeners.add(listener);
  return () => {
    ghostListeners.delete(listener);
  };
};

// --- 拖拽后吞 click：松手不激活会话。短窗自愈，未跟发 click 也不会永久吞掉 ---

/** 会话列表根：只有落在列表里的 click 才可能是"误激活会话" */
const THREAD_LIST_SELECTOR = '[data-slot="aui_thread-list-items"]';

let swallowClickUntil = 0;
const clickSwallower = (event: MouseEvent) => {
  if (Date.now() >= swallowClickUntil) {
    window.removeEventListener("click", clickSwallower, true);
    return;
  }
  // 只吞列表内的 click（拖完松手不激活会话）。确认框等 portal 在列表外——
  // 落组确认框就在松手后立即出现，全局 capture 会把用户点「移动」的第一下
  // 拦掉（表现为点了没反应），所以按事件目标收窄。
  const target = event.target;
  if (target instanceof Element && target.closest(THREAD_LIST_SELECTOR)) {
    event.preventDefault();
    event.stopPropagation();
  }
};
const swallowClicksAfterDrag = () => {
  swallowClickUntil = Date.now() + 300;
  window.addEventListener("click", clickSwallower, true);
};

// --- 控制器与行侧 API ---

export interface SessionDragApi {
  /** 门控（桌面/批量/运行中/挂起/worktree）由调用方经 canStartSessionDrag 判定 */
  onRowPointerDown: (
    event: ReactPointerEvent,
    source: SessionDragSource,
  ) => void;
}

export const SessionDragContext = createContext<SessionDragApi | null>(null);

/**
 * 列表层挂一块即可（置顶 / 任务 / 项目三分区共用）：返回经 context 下发的
 * 行按下处理器；拖到组头松开时调 onDrop(sessionId, targetCwd, title)
 * （由调用方决定直接移动或先确认）。
 */
export const useSessionDragController = (
  onDrop: (
    sessionId: string,
    targetCwd: string,
    title: string,
    targetProjectId?: string,
  ) => void,
): SessionDragApi => {
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;
  const teardownRef = useRef<(() => void) | null>(null);

  const api = useMemo<SessionDragApi>(
    () => ({
      onRowPointerDown: (event, source) => {
        if (!source.sessionId) return;
        if (event.button !== 0 || event.pointerType === "touch") return;
        if (dragStore.source) return;
        const startX = event.clientX;
        const startY = event.clientY;
        // 拖回自己所属的项目不算有效落点（same-dir 语义直接静默取消）
        const ownCwd =
          piSessionProjectMap.get(source.sessionId) ||
          piSessionCwdMap.get(source.sessionId) ||
          "";
        const ownProjectId = piSessionProjectIdMap.get(source.sessionId) ?? null;
        let dragging = false;

        const endDrag = (perform: boolean) => {
          teardownRef.current = null;
          window.removeEventListener("pointermove", onPointerMove);
          window.removeEventListener("pointerup", onPointerUp);
          window.removeEventListener("pointercancel", onPointerCancel);
          document.body.style.userSelect = "";
          document.body.style.cursor = "";
          if (!dragging) return;
          dragging = false;
          const targetCwd = perform ? dragStore.overCwd : null;
          const targetProjectId = perform ? dragStore.overProjectId : null;
          setDragStore(IDLE);
          swallowClicksAfterDrag();
          if (targetCwd)
            onDropRef.current(
              source.sessionId,
              targetCwd,
              source.title,
              targetProjectId ?? undefined,
            );
        };

        const onPointerMove = (e: PointerEvent) => {
          if (!dragging) {
            if (
              Math.hypot(e.clientX - startX, e.clientY - startY) < DRAG_START_PX
            )
              return;
            dragging = true;
            // 行内文字随指针划过会被框选；拖拽期间整体禁用选择
            document.body.style.userSelect = "none";
            document.body.style.cursor = "grabbing";
            setDragStore({
              source: { sessionId: source.sessionId, title: source.title },
              overCwd: null,
              overProjectId: null,
            });
          }
          emitGhostMove(e.clientX, e.clientY);
          const el = document.elementFromPoint(e.clientX, e.clientY);
          const hitEl = el?.closest(`[${PROJECT_DROP_ATTR}]`);
          const hitCwd = hitEl?.getAttribute(PROJECT_DROP_ATTR) ?? null;
          const hitProjectId =
            hitEl?.getAttribute(PROJECT_DROP_ID_ATTR) || null;
          // 命中 → 最终意图：未命中、拖回自己所属项目都是 null
          //（共享 primary 的项目判定见 lib/thread-list/session-drop）
          const intent = resolveDropIntent({
            ownCwd,
            ownProjectId,
            hitCwd,
            hitProjectId,
          });
          const over = intent?.cwd ?? null;
          const overProjectId = intent?.projectId ?? null;
          if (
            dragStore.overCwd !== over ||
            dragStore.overProjectId !== overProjectId
          )
            setDragStore({ ...dragStore, overCwd: over, overProjectId });
        };
        const onPointerUp = () => endDrag(true);
        const onPointerCancel = () => endDrag(false);

        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerCancel);
        teardownRef.current = () => endDrag(false);
      },
    }),
    [],
  );

  // 拖拽中途列表卸载（切 tab/换布局）时收尾，避免全局监听泄漏
  useEffect(() => () => teardownRef.current?.(), []);

  return api;
};

/** 拖拽悬浮牌：跟随指针的小药丸，显示被拖会话标题（位置直改 DOM 不走渲染）。
 *  悬停到有效落点上时整块淡出：牌子正好坐在指针上方，指针靠行顶时会压住
 *  落点 ring 的顶边（ring 显示不全）；落点此时自有 ring + 底色表达，会话名
 *  由松手确认框兜底，150ms 淡出软化扫过组头时的明灭 */
export const SessionDragGhost: FC = () => {
  const { source, overCwd } = useSessionDragStore();
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!source) return;
    const place = (x: number, y: number) => {
      const el = ref.current;
      if (el)
        el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -110%)`;
    };
    place(lastPoint.x, lastPoint.y);
    return subscribeGhostMove(place);
  }, [source]);

  if (!source) return null;
  // portal 到 body：侧边栏内层列常驻 translate-x-0（fixed 后代的包含块）+
  // aside overflow-hidden，就地渲染会被裁剪在侧栏范围内
  return createPortal(
    // transform 定位是物理坐标，不用 start-0（RTL 下会从右缘起算）
    <div
      ref={ref}
      aria-hidden
      className="pointer-events-none fixed left-0 top-0 z-[100] will-change-transform"
    >
      <div
        className={cn(
          "bg-popover text-popover-foreground border-border/60 shadow-lg flex max-w-56 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-sm animate-in fade-in-0 zoom-in-95",
          overCwd ? "opacity-0" : "opacity-100",
          "transition-opacity duration-150",
        )}
      >
        <FolderInputIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{source.title || "新对话"}</span>
      </div>
    </div>,
    document.body,
  );
};
