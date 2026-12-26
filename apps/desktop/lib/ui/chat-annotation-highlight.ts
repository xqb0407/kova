/**
 * 划词注释在消息正文里的高亮（CSS Custom Highlight API）+ 角标/下划线测量。
 *
 * 与 Ctrl+F（thread-find.tsx）同一条思路：不往 markdown 渲染树里插 <mark>，
 * 而是按 DOM 现算 Range 注册到 `::highlight(name)`——消息重渲/流式更新后
 * 重新计算即可，删除注释时摘掉注册项，高亮立刻消失。
 *
 * 每个线程一个独立注册名：主会话与划词辅助会话可能同时可见，共用同一名字
 * 会互相覆盖。
 *
 * 角标数字（1、2…）与蓝色下划线不能用 ::highlight 画（伪元素无法出角标），
 * 这里顺带把 Range 的视口坐标（包围盒 + 逐行矩形）算出来，交给覆盖层渲染。
 */
import type { ChatAnnotation } from "@/lib/composer/chat-annotation";

type HighlightRegistryLike = {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
};
type HighlightCtor = new (...ranges: Range[]) => unknown;

const getRegistry = (): HighlightRegistryLike | undefined =>
  (
    globalThis.CSS as unknown as { highlights?: HighlightRegistryLike } | undefined
  )?.highlights;

const getHighlightCtor = (): HighlightCtor | undefined =>
  (globalThis as unknown as { Highlight?: HighlightCtor } | undefined)?.Highlight;

/** 线程键 → 合法且唯一的 CSS 自定义高亮名 */
export function chatAnnotationHighlightName(threadKey: string): string {
  const safe = threadKey.replace(/[^A-Za-z0-9_-]/g, "_");
  return `kova-chat-annotation-${safe}`;
}

/** ::highlight() 不在 Lightning CSS 已知伪元素表里，写进 .css 会让 next build
 *  报伪元素非法；规则随注册按需注入到 <style>（与 thread-find 同法）。 */
function highlightCss(name: string): string {
  return `
::highlight(${name}) {
  background-color: color-mix(in oklab, oklch(0.88 0.11 250) 22%, transparent);
  color: inherit;
}
.dark ::highlight(${name}) {
  background-color: color-mix(in oklab, oklch(0.55 0.13 250) 22%, transparent);
  color: inherit;
}
`;
}

const STYLE_SLOT = "chat-annotation-highlight";

function ensureStyle(name: string): void {
  if (typeof document === "undefined") return;
  const existing = Array.from(
    document.querySelectorAll<HTMLStyleElement>(
      `style[data-slot="${STYLE_SLOT}"]`,
    ),
  ).find((style) => style.dataset.highlightName === name);
  if (existing) {
    existing.textContent = highlightCss(name);
    return;
  }
  const style = document.createElement("style");
  style.dataset.slot = STYLE_SLOT;
  style.dataset.highlightName = name;
  style.textContent = highlightCss(name);
  document.head.appendChild(style);
}

function removeStyle(name: string): void {
  if (typeof document === "undefined") return;
  for (const style of document.querySelectorAll<HTMLStyleElement>(
    `style[data-slot="${STYLE_SLOT}"]`,
  )) {
    if (style.dataset.highlightName === name) style.remove();
  }
}

export function clearChatAnnotationHighlight(name: string): void {
  getRegistry()?.delete(name);
  removeStyle(name);
}

type TextIndex = {
  nodes: Text[];
  starts: number[];
  text: string;
};

function indexTextNodes(root: HTMLElement): TextIndex {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const textNode = node as Text;
    starts.push(text.length);
    nodes.push(textNode);
    text += textNode.data;
  }
  return { nodes, starts, text };
}

function locateOffset(
  index: TextIndex,
  offset: number,
): { node: Text; offset: number } | null {
  if (index.nodes.length === 0) return null;
  if (offset <= 0) return { node: index.nodes[0]!, offset: 0 };
  for (let i = 0; i < index.nodes.length; i++) {
    const start = index.starts[i]!;
    const length = index.nodes[i]!.data.length;
    if (offset <= start + length) {
      return { node: index.nodes[i]!, offset: offset - start };
    }
  }
  const last = index.nodes[index.nodes.length - 1]!;
  return { node: last, offset: last.data.length };
}

/** 原文在消息文本里的最近出现位置（DOM 重排导致偏移漂移时的兜底） */
function nearestIndexOf(
  text: string,
  quote: string,
  nearOffset: number,
): number {
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (
    let at = text.indexOf(quote);
    at >= 0;
    at = text.indexOf(quote, at + Math.max(1, quote.length))
  ) {
    const distance = Math.abs(at - nearOffset);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = at;
    }
  }
  return best;
}

function rangeForAnnotation(
  messageEl: HTMLElement,
  annotation: ChatAnnotation,
): Range | null {
  const index = indexTextNodes(messageEl);
  if (!index.text) return null;
  const quote = annotation.text;
  if (!quote) return null;

  let start = annotation.startOffset;
  let end = annotation.endOffset;
  const matchesStored =
    start >= 0 &&
    end <= index.text.length &&
    end - start === quote.length &&
    index.text.slice(start, end) === quote;
  if (!matchesStored) {
    const found = nearestIndexOf(index.text, quote, annotation.startOffset);
    if (found < 0) return null;
    start = found;
    end = found + quote.length;
  }

  const startPos = locateOffset(index, start);
  const endPos = locateOffset(index, end);
  if (!startPos || !endPos) return null;
  const range = document.createRange();
  range.setStart(startPos.node, startPos.offset);
  range.setEnd(endPos.node, endPos.offset);
  return range.collapsed ? null : range;
}

export type ChatAnnotationRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type ChatAnnotationMarker = {
  id: string;
  /** 1-based 序号（与输入框芯片、弹层标题角标一致） */
  order: number;
  text: string;
  comment: string;
  /** 选区包围盒（视口坐标），角标居中挂在其上沿 */
  rect: ChatAnnotationRect;
  /** 选区逐行矩形（视口坐标），用于画蓝色下划线 */
  lines: ChatAnnotationRect[];
};

/** 把同一行的多个片段矩形合并成一条下划线（避免行内拆分处出现断口） */
function mergeLineRects(rects: readonly DOMRect[]): ChatAnnotationRect[] {
  const lines: ChatAnnotationRect[] = [];
  for (const r of rects) {
    if (r.width <= 0 || r.height <= 0) continue;
    const existing = lines.find(
      (line) => Math.abs(line.top - r.top) < Math.max(2, r.height * 0.5),
    );
    if (existing) {
      const right = Math.max(existing.left + existing.width, r.right);
      existing.left = Math.min(existing.left, r.left);
      existing.width = right - existing.left;
    } else {
      lines.push({
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
      });
    }
  }
  return lines;
}

/**
 * 按当前草稿注释重算高亮并写入注册表，返回角标/下划线所需的视口坐标。
 * `scope` 限定在单个线程根内（消息 id 是 `pi-msg:<seq>`，主/副会话会撞号）。
 */
export function syncChatAnnotationHighlights(
  annotations: readonly ChatAnnotation[],
  scope: ParentNode,
  highlightName: string,
): ChatAnnotationMarker[] {
  const registry = getRegistry();
  const Highlight = getHighlightCtor();

  if (annotations.length === 0) {
    clearChatAnnotationHighlight(highlightName);
    return [];
  }

  const ranges: Range[] = [];
  const markers: ChatAnnotationMarker[] = [];
  annotations.forEach((annotation, index) => {
    if (!annotation.messageId) return;
    const messageEl = scope.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(annotation.messageId)}"]`,
    );
    if (!messageEl) return;
    const range = rangeForAnnotation(messageEl, annotation);
    if (!range) return;
    ranges.push(range);

    const bounds = range.getBoundingClientRect();
    const lines = mergeLineRects(Array.from(range.getClientRects()));
    const rect: ChatAnnotationRect =
      bounds.width > 0 && bounds.height > 0
        ? {
            left: bounds.left,
            top: bounds.top,
            width: bounds.width,
            height: bounds.height,
          }
        : (lines[0] ?? { left: 0, top: 0, width: 0, height: 0 });
    // 消息在隐藏容器/未布局（display:none、窗口最小化）时矩形为 0：不画角标，
    // 否则 fixed 覆盖层会把角标堆到视口左上角
    if (rect.width <= 0 || rect.height <= 0) return;
    markers.push({
      id: annotation.id,
      order: index + 1,
      text: annotation.text,
      comment: annotation.comment,
      rect,
      lines,
    });
  });

  if (!registry || !Highlight) return markers;

  if (ranges.length === 0) {
    // 目标消息暂未挂载（窗口化/折叠）：摘掉旧 Range，等 DOM 变更后重算
    registry.delete(highlightName);
    return markers;
  }
  ensureStyle(highlightName);
  registry.set(highlightName, new Highlight(...ranges));
  return markers;
}
