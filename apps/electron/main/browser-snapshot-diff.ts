/**
 * 快照增量（P2.3）：把两次快照的元素集合与可见文本行做 diff，动作之间只回
 * "变了什么"，而不是每次都灌一份全量树。
 *
 * 前提是 ref 已稳定：页面脚本用 `role|name|selector` 的 FNV-1a 哈希生成 ref
 * （见 browser-snapshot.ts 的 SNAPSHOT_JS），同一元素在两次快照里 ref 相同，
 * 才谈得上"同一个元素变了"。
 *
 * 文本：只 diff 元素会让"页面正文变了、可交互元素没变"的页面（列表刷新、结果
 * 追加、状态文案切换）回一句"页面没有变化"，把模型骗过去——所以 Frame 也带
 * 可见文本行（`text`），按集合比增删。不做完整行级 diff：成对的"改了哪一行"
 * 噪音大，而增删已经足以让模型知道该重读。
 *
 * 本模块是纯函数（不 import electron、不碰 DOM），bun test 直接驱动。
 */

export type SnapshotElementLike = {
  ref: string;
  role?: string;
  tag?: string;
  name?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  text?: string;
  selector?: string;
  inViewport?: boolean;
};

export type SnapshotFrame = {
  /** 单调递增的快照序号（跨页面重建时重新计数） */
  id: number;
  url: string;
  title: string;
  elements: SnapshotElementLike[];
  /** 页面可见文本行（集合语义，去重）。缺省 = 只 diff 元素 */
  text?: string[];
};

export type SnapshotChange = {
  ref: string;
  role: string;
  name: string;
  /** 变化前的关键状态摘要 */
  from: string;
  /** 变化后的关键状态摘要 */
  to: string;
};

export type SnapshotDelta = {
  added: SnapshotElementLike[];
  removed: SnapshotElementLike[];
  changed: SnapshotChange[];
  /** 两次都在且状态一致的元素数（用于告诉模型"其余没动"） */
  unchanged: number;
  /** 新增的可见文本行 */
  textAdded: string[];
  /** 消失的可见文本行 */
  textRemoved: string[];
  /** 两次都在的文本行数 */
  textUnchanged: number;
};

/** 元素"状态"签名：只比这些字段，位置/视口变化不算变化（否则每次滚动都是 diff） */
export function elementSignature(el: SnapshotElementLike): string {
  return [
    el.role ?? el.tag ?? "",
    el.name ?? "",
    el.value ?? "",
    el.checked === undefined ? "" : String(el.checked),
    el.disabled === true ? "1" : "",
    el.text ?? "",
  ].join("\u0001");
}

/** 状态摘要（给人/模型看的一行），用于 changed 的 from/to */
function describeState(el: SnapshotElementLike): string {
  const parts: string[] = [];
  // 页面脚本只在值非空时写 value/checked/disabled，所以这里按"字段是否存在"描述，
  // 空值一侧如实显示为 (empty)，而不是伪造成 value=""。
  if (el.value) parts.push(`value="${el.value}"`);
  if (el.checked !== undefined) parts.push(el.checked ? "checked" : "unchecked");
  if (el.disabled === true) parts.push("disabled");
  if (parts.length === 0) return el.text ? `text="${el.text}"` : "(empty)";
  return parts.join(" ");
}

function label(el: SnapshotElementLike): string {
  const role = el.role || el.tag || "element";
  const name = (el.name ?? "").replace(/\s+/g, " ").trim();
  return name ? `${role} "${name}"` : role;
}

/**
 * 可见文本 → 行集合：一处收口归一化（折叠空白、丢空行、去重），保证两次快照
 * 里同一段正文派生出同一行，否则排版抖动就会被当成"文本变了"。
 */
export function normalizeTextLines(lines: readonly string[] | undefined): string[] {
  if (!Array.isArray(lines)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of lines) {
    const line = String(raw ?? "")
      .replace(/\s+/gu, " ")
      .trim();
    if (line.length === 0 || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

/** 快照里的可见文本行（`tag "正文…"`）。给主进程建 Frame 用；模型看的是
 *  格式化后的全量/delta 文本，这里只管比对口径。没有正文的节点不产出行
 *  （否则每个空容器都会变成一条"文本变化"）。 */
export function snapshotTextLines(
  nodes: readonly { tag?: string; text?: string; name?: string }[] | undefined,
): string[] {
  if (!Array.isArray(nodes)) return [];
  const lines: string[] = [];
  for (const node of nodes) {
    const body = String(node.text ?? node.name ?? "").trim();
    if (body.length === 0) continue;
    const tag = String(node.tag ?? "").toLowerCase().trim();
    lines.push(tag ? `${tag} ${body}` : body);
  }
  return normalizeTextLines(lines);
}

/** 计算 delta。`prev` 为空（首次快照）时由调用方走全量，不调本函数。
 * 注意：URL 变化（页面导航）时应由调用方判为全量——跨文档的 ref 没有可比性。
 */
export function diffSnapshots(prev: SnapshotFrame, next: SnapshotFrame): SnapshotDelta {
  const prevByRef = new Map(prev.elements.map((el) => [el.ref, el]));
  const nextByRef = new Map(next.elements.map((el) => [el.ref, el]));
  const added: SnapshotElementLike[] = [];
  const changed: SnapshotChange[] = [];
  let unchanged = 0;
  for (const el of next.elements) {
    const before = prevByRef.get(el.ref);
    if (!before) {
      added.push(el);
      continue;
    }
    const fromSignature = elementSignature(before);
    const toSignature = elementSignature(el);
    if (fromSignature === toSignature) {
      unchanged += 1;
      continue;
    }
    changed.push({
      ref: el.ref,
      role: el.role || el.tag || "element",
      name: el.name ?? "",
      from: describeState(before),
      to: describeState(el),
    });
  }
  const removed: SnapshotElementLike[] = [];
  for (const el of prev.elements) if (!nextByRef.has(el.ref)) removed.push(el);

  // 文本：按行集合比增删（见文件头）。元素没变但正文变了，这里必须报出来。
  const prevText = new Set(normalizeTextLines(prev.text));
  const nextTextLines = normalizeTextLines(next.text);
  const nextText = new Set(nextTextLines);
  let textUnchanged = 0;
  const textAdded: string[] = [];
  for (const line of nextTextLines) {
    if (prevText.has(line)) textUnchanged += 1;
    else textAdded.push(line);
  }
  const textRemoved = [...prevText].filter((line) => !nextText.has(line));

  return { added, removed, changed, unchanged, textAdded, textRemoved, textUnchanged };
}

/** delta 里各段的展示上限：再多就该跑全量了 */
const MAX_DELTA_ITEMS = 40;

function clamp(value: string, max: number): string {
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function elementLine(prefix: string, el: SnapshotElementLike): string {
  const parts = [`${prefix} ${label(el)}`, `[ref=${el.ref}]`];
  if (el.inViewport === false) parts.push("offscreen");
  if (el.selector) parts.push(`sel=${clamp(String(el.selector), 120)}`);
  return parts.join(" ");
}

/**
 * 把 delta 渲染成文本段。刻意不重复页面文本树：增量只回答"变了什么"，
 * 需要完整结构时模型应显式传 `full: true`。
 */
export function formatSnapshotDelta(
  delta: SnapshotDelta,
  meta: { id: number; url: string; title: string; total: number },
): string {
  const lines: string[] = [];
  const textAdded = delta.textAdded ?? [];
  const textRemoved = delta.textRemoved ?? [];
  const textNote =
    textAdded.length > 0 || textRemoved.length > 0
      ? `；文本行 新增 ${textAdded.length} / 消失 ${textRemoved.length}`
      : "";
  const summary =
    `（增量快照 #${meta.id}：新增 ${delta.added.length} / 消失 ${delta.removed.length} / ` +
    `变化 ${delta.changed.length} / 未变 ${delta.unchanged}；共 ${meta.total} 个可交互元素${textNote}。` +
    "增量覆盖可交互元素与可见文本行——布局/样式变化需要 full: true）";
  lines.push(clamp(meta.url, 300));
  if (meta.title) lines.push(clamp(meta.title, 200));
  lines.push(summary);
  const nothingChanged =
    delta.added.length === 0 &&
    delta.removed.length === 0 &&
    delta.changed.length === 0 &&
    textAdded.length === 0 &&
    textRemoved.length === 0;
  if (nothingChanged) {
    lines.push("（页面没有变化）");
    return lines.join("\n");
  }
  let shown = 0;
  const budget = (): boolean => {
    if (shown >= MAX_DELTA_ITEMS) {
      lines.push(`（还有更多变化未列出，请传 full: true 取全量）`);
      return false;
    }
    shown += 1;
    return true;
  };
  for (const el of delta.added) {
    if (!budget()) break;
    lines.push(elementLine("+", el));
  }
  for (const el of delta.removed) {
    if (!budget()) break;
    lines.push(elementLine("-", el));
  }
  for (const change of delta.changed) {
    if (!budget()) break;
    const name = change.name ? ` "${clamp(change.name, 80)}"` : "";
    lines.push(`~ ${change.role}${name} [ref=${change.ref}] ${change.from} → ${change.to}`);
  }
  // 文本行变化排在最后：元素变化通常才是模型要动手的地方，正文变化是佐证
  for (const line of textAdded) {
    if (!budget()) break;
    lines.push(`+ 文本 ${clamp(line, 160)}`);
  }
  for (const line of textRemoved) {
    if (!budget()) break;
    lines.push(`- 文本 ${clamp(line, 160)}`);
  }
  return lines.join("\n");
}
