"use client";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type FC,
} from "react";
import { ThreadPrimitive, useThreadViewportStore } from "@assistant-ui/react";
import { reportFrontendWarning } from "@/lib/frontend-logging";
import { isResizing, onResizeSettled } from "@/lib/ui/resize-session";
import { registerTopAnchorReserveRecomputer } from "@/lib/ui/top-anchor-reserve";
import {
  clampFor,
  publishTopAnchorClamp,
  THREAD_FOOTER_SELECTOR,
  viewportUsableHeight,
} from "@/lib/ui/top-anchor-target";

type ThreadViewportProps = Omit<
  ComponentProps<typeof ThreadPrimitive.Viewport>,
  "ref" | "topAnchorMessageClamp"
>;

/** 视口 DOM（框架登记在 store 里；兜底用选择器） */
const VIEWPORT_SELECTOR = '[data-slot="aui_thread-viewport"]';

/**
 * 同步顶部锚定的长消息 clamp（**视口内**渲染，模式以 viewport store 为准）。
 *
 * 为什么必须住在视口里：模式（turnAnchor）由框架的 viewport store 在**挂载时
 * 读一次就冻结**（ThreadViewportProvider 里 makeThreadViewportStore(options)，
 * 注释写明「Viewport options are initial configuration」）——它是初始配置，
 * 改 prop 不会热更新。视口外的组件拿不到这个 store，只能读 prop；prop 改了
 * 而 store 没改（开发时热更新）时两边就打架：一半以为在顶部锚定、框架以为在
 * 贴底，行为拧着。视口内的组件读 store，和框架同一份事实源，不会分叉。
 *
 * 框架默认 `tallerThan = 10em`、`visibleHeight = 6em`：用户消息只要超过
 * 约 160px 就只保留最后约 96px——哪怕视口完全放得下整条消息，顶部也会被
 * 裁掉，表现就是发完长消息后要往上滚才能看全。
 *
 * 这里量出「视口高度 - sticky composer 高度」作为真正可用的阅读高度：
 *   · 消息放得下 → 不裁切，顶部锚定后整条可见；
 *   · 确实超过视口 → 才保留底部一段（可视区 60%），给回复和状态留 40%。
 */
const TopAnchorClampSync: FC<{ declaredAnchor?: "top" | "bottom" }> = ({
  declaredAnchor,
}) => {
  const store = useThreadViewportStore();
  // 模式只认 store（和框架同一份事实源）
  const topAnchorMode = store.getState().turnAnchor === "top";
  const [usableHeight, setUsableHeight] = useState(0);

  // 声明的模式与 store 不一致 = 改了 turnAnchor 但视口没有重新挂载。
  // 框架的视口配置是初始配置，热更新切不了模式——不报出来就成了「行为不对
  // 但说不清哪里不对」。提醒一句：重启应用（或重挂视口）才生效。
  useEffect(() => {
    if (declaredAnchor === undefined) return;
    const actual = store.getState().turnAnchor;
    if (declaredAnchor === actual) return;
    reportFrontendWarning(
      `[thread-viewport] turnAnchor 已改成 "${declaredAnchor}"，但视口 store 仍是 "${actual}"：框架的视口配置在挂载时冻结，热更新切不了模式，需重启应用才生效。`,
    );
  }, [declaredAnchor, store]);

  // 可用高度测量：视口本身 + sticky composer 页脚（composer 是多行输入，
  // 页脚会自己长高——不跟着观察的话，可用高度会偏大）。
  useLayoutEffect(() => {
    if (!topAnchorMode) return;
    const viewport =
      store.getState().element.viewport ??
      document.querySelector<HTMLElement>(VIEWPORT_SELECTOR);
    if (!viewport) return;

    const measure = () => {
      // 拖拽调宽期间逐帧测量会与布局互相踩踏；松手后由 resize-settled 补一次
      if (isResizing()) return;
      const next = Math.round(viewportUsableHeight(viewport));
      setUsableHeight((current) => (current === next ? current : next));
    };

    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    observer?.observe(viewport);
    const footer = viewport.querySelector<HTMLElement>(THREAD_FOOTER_SELECTOR);
    if (footer) observer?.observe(footer);
    const offSettled = onResizeSettled(measure);

    return () => {
      observer?.disconnect();
      offSettled();
    };
  }, [store, topAnchorMode]);

  const config = useMemo(() => clampFor(usableHeight), [usableHeight]);

  // 发布当前 clamp 给折叠锁：框架算垫片用的是 store 里登记的那份，
  // 折叠锁要复刻同一个数，否则两个写方各算各的（见 top-anchor-target.ts）。
  useEffect(() => {
    if (!topAnchorMode) {
      publishTopAnchorClamp(null);
      return;
    }
    publishTopAnchorClamp(config);
    return () => publishTopAnchorClamp(null);
  }, [config, topAnchorMode]);

  useEffect(() => {
    if (!topAnchorMode) return;
    if (usableHeight <= 0) return;

    const apply = () => {
      const state = store.getState();
      const target = state.element.target;
      if (!target) return;
      state.registerAnchorTargetElement(target, config);
    };

    apply();
    // 折叠面板（思考/工具组/轮过程）的高度变化不在框架的观察范围内；
    // useScrollLock 在动画结束后调这里，按新的 scrollHeight 重写垫片。
    const offRecompute = registerTopAnchorReserveRecomputer(apply);
    const unsubscribe = store.subscribe((state) => {
      const target = state.element.target;
      if (!target) return;
      if (
        state.targetConfig?.tallerThan === config.tallerThan &&
        state.targetConfig?.visibleHeight === config.visibleHeight
      ) {
        return;
      }
      // 框架在 target 挂载/重新激活时会用默认 10em/6em 再登记一次，这里抢回来
      state.registerAnchorTargetElement(target, config);
    });
    return () => {
      offRecompute();
      unsubscribe();
    };
  }, [store, config, usableHeight, topAnchorMode]);

  return null;
};

/**
 * 视口包装：把框架顶部锚定的长消息 clamp 改成按视口实际可用高度动态计算。
 *
 * 滚动定位仍由框架的 top-anchor 逻辑和 ViewportScrollManager 负责；
 * 模式（turnAnchor）是视口的初始配置，改了要重启应用才生效（见
 * {@link TopAnchorClampSync} 里的说明）。
 */
export const ThreadViewport: FC<ThreadViewportProps> = ({
  children,
  ...props
}) => {
  const viewportRef = useRef<HTMLDivElement>(null);

  return (
    <ThreadPrimitive.Viewport ref={viewportRef} {...props}>
      {children}
      {/* clamp 的模式闸在组件内部（读 store），这里无条件挂载 */}
      <TopAnchorClampSync declaredAnchor={props.turnAnchor} />
    </ThreadPrimitive.Viewport>
  );
};
