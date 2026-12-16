/**
 * 顶部锚点的几何口径（与 @assistant-ui/react 的 top-anchor 实现同口径）。
 *
 * 应用侧有两处要用：
 *  - thread-viewport.tsx：把 clamp 配置登记给框架（框架默认 10em/6em 会把
 *    视口放得下的长消息也裁掉）；
 *  - promote-top-anchor.tsx：「立即发送」时按同一口径计算垫片与钉位目标——
 *    目标必须与框架后续算出的完全一致，差出来的那一段会被框架再补一次
 *    平滑滚动（就是用户感知的「慢慢拉到视口」）。
 *
 * 框架源码见 @assistant-ui/react/dist/primitives/thread/topAnchor/。
 */

/** sticky composer 页脚（与 thread-preview-rail / thread-viewport 同一选择器） */
export const THREAD_FOOTER_SELECTOR = ".aui-thread-viewport-footer";
/** 超视口被裁切时至少保留的可见高度：再长的消息也能看到一段完整上下文 */
const MIN_VISIBLE_PX = 96;
/** 超视口被裁切时留给回复/状态的比例：可视区的 40% */
const ASSISTANT_RESERVE_RATIO = 0.4;
/** 视口上下留一点余量，避免消息边缘贴死 */
const EDGE_MARGIN_PX = 8;

/** 顶锚 clamp 配置（px）：框架侧的 tallerThan / visibleHeight */
export interface TopAnchorClamp {
  tallerThan: number;
  visibleHeight: number;
}

/**
 * 框架登记进 viewport store 的那份 clamp（targetConfig）的当前值。
 *
 * 框架算垫片用的是**登记值**，不是现算值：mountTopAnchorReserve.apply()
 * 拿 state.targetConfig 去算。应用侧要复刻同一个数才能和框架逐位一致——
 * 现算的话，窗口缩放或 composer 变高后的那一两帧里两边会差一截（长用户
 * 消息时 visibleHeight 随可用高度变，能差几十 px），两个写方就又各写各的。
 *
 * 由 TopAnchorClampSync（视口内、能拿到 store 的那处）发布，折叠锁读同一份。
 */
let publishedClamp: TopAnchorClamp | null = null;

/** 发布当前生效的 clamp（视口内那处调用；传 null = 没有顶锚） */
export const publishTopAnchorClamp = (clamp: TopAnchorClamp | null): void => {
  publishedClamp = clamp;
};

/** 读当前生效的 clamp（没人发布过 = null） */
export const readTopAnchorClamp = (): TopAnchorClamp | null => publishedClamp;

/** 可用高度 → 框架顶部锚点的数值配置（px） */
export const clampFor = (usableHeight: number) => ({
  tallerThan: Math.max(0, usableHeight - EDGE_MARGIN_PX),
  visibleHeight: Math.min(
    usableHeight,
    Math.max(
      MIN_VISIBLE_PX,
      Math.round(usableHeight * (1 - ASSISTANT_RESERVE_RATIO)),
    ),
  ),
});

/** 视口可用高度：扣掉 sticky composer 页脚（thread-viewport 的 measure 同源） */
export const viewportUsableHeight = (viewport: HTMLElement): number =>
  Math.max(
    0,
    viewport.clientHeight -
      (viewport.querySelector<HTMLElement>(THREAD_FOOTER_SELECTOR)?.offsetHeight ??
        0),
  );

/** 元素相对文档的纵向偏移（与框架 getDocumentOffsetTop 同口径） */
const documentOffsetTop = (element: HTMLElement): number => {
  let top = 0;
  let current: HTMLElement | null = element;
  while (current) {
    top += current.offsetTop;
    current = current.offsetParent as HTMLElement | null;
  }
  return top;
};

/** 元素在视口滚动内容里的纵向偏移（与框架 getLayoutOffsetTop 同口径：
 *  只累加到视口本身，视口自己的 padding/offset 不算进去） */
export const layoutOffsetTop = (
  element: HTMLElement,
  ancestor: HTMLElement,
): number => {
  let top = 0;
  let current: HTMLElement | null = element;
  while (current && current !== ancestor) {
    top += current.offsetTop;
    current = current.offsetParent as HTMLElement | null;
  }
  if (current === ancestor) return top;
  // 兜底与框架同口径：offsetParent 链没走到祖先时，按文档偏移差算
  return documentOffsetTop(element) - documentOffsetTop(ancestor);
};

/** 顶锚 clamp 的唯一口径：可用高度先取整再算。
 *
 *  框架侧登记给顶锚的 config（thread-viewport.tsx 的 TopAnchorClampSync）
 *  用的就是 `Math.round` 之后的可用高度。应用侧要复刻框架算出来的绝对值
 *  （垫片高度、目标滚动位置）就必须用同一个取整口径——差 0.5px 就足以让
 *  「两个写方各写一次同一块垫片」变成每帧互相覆盖：滚动范围每帧抖一下，
 *  浏览器夹取后又被回钉 → 整条消息上下轻抖。 */
export const clampForViewport = (viewport: HTMLElement) =>
  clampFor(Math.round(viewportUsableHeight(viewport)));

/** 与框架 computeTopAnchorTargetScrollTop 同口径：普通高度气泡钉到视口顶；
 *  超高气泡只保留底部 visibleHeight（动态 clamp 与 thread-viewport 一致）。 */
export const topAnchorScrollTop = (
  viewport: HTMLElement,
  anchor: HTMLElement,
  /** 框架登记的那份 clamp；不给就按当前视口现算 */
  clamp?: TopAnchorClamp | null,
): number => {
  const usable = viewportUsableHeight(viewport);
  const anchorTop = layoutOffsetTop(anchor, viewport);
  if (usable <= 0) return anchorTop;
  const { tallerThan, visibleHeight } = clamp ?? clampForViewport(viewport);
  const anchorHeight = anchor.offsetHeight;
  return (
    anchorTop +
    Math.max(
      0,
      anchorHeight - (anchorHeight <= tallerThan ? anchorHeight : visibleHeight),
    )
  );
};
