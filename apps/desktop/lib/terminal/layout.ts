/**
 * 终端窗格树（一个终端标签内可左右/上下分屏）。
 *
 * - leaf：一个 PTY 会话；sessionId 为 null = 刷新/重启后会话已消失，
 *   视图出「重新启动」卡；
 * - split：二分节点；direction=row 左右，column 上下；ratio 是 first
 *   子节点占比（0.2–0.8）；
 * - 树是纯数据，渲染/持久化/生命周期都以它为准，测试可直接断言。
 */
export type TerminalPaneLeaf = {
  kind: "leaf";
  /** 窗格 id（与终端会话 id 分离：重启会话时窗格不动） */
  id: string;
  sessionId: string | null;
};

export type TerminalPaneSplit = {
  kind: "split";
  id: string;
  direction: "row" | "column";
  /** first 子节点占比，0.2–0.8 */
  ratio: number;
  first: TerminalPaneNode;
  second: TerminalPaneNode;
};

export type TerminalPaneNode = TerminalPaneLeaf | TerminalPaneSplit;

export type TerminalSplitDirection = TerminalPaneSplit["direction"];

export const TERMINAL_PANE_MIN_RATIO = 0.2;
export const TERMINAL_PANE_MAX_RATIO = 0.8;

const clampRatio = (value: number): number =>
  Math.min(
    TERMINAL_PANE_MAX_RATIO,
    Math.max(TERMINAL_PANE_MIN_RATIO, value),
  );

export function createTerminalPane(
  sessionId: string | null,
  paneId = `pane-${crypto.randomUUID()}`,
): TerminalPaneLeaf {
  return { kind: "leaf", id: paneId, sessionId };
}

export function findTerminalPane(
  node: TerminalPaneNode,
  paneId: string | null | undefined,
): TerminalPaneLeaf | null {
  if (!paneId) return null;
  if (node.kind === "leaf") return node.id === paneId ? node : null;
  return (
    findTerminalPane(node.first, paneId) ??
    findTerminalPane(node.second, paneId)
  );
}

export function firstTerminalPane(
  node: TerminalPaneNode,
): TerminalPaneLeaf {
  return node.kind === "leaf" ? node : firstTerminalPane(node.first);
}

export function listTerminalPanes(node: TerminalPaneNode): TerminalPaneLeaf[] {
  if (node.kind === "leaf") return [node];
  return [...listTerminalPanes(node.first), ...listTerminalPanes(node.second)];
}

/** 存活会话 id（null = 刷新后悬空窗格，不算绑定） */
export function terminalPaneSessionIds(node: TerminalPaneNode): string[] {
  return listTerminalPanes(node).flatMap((pane) =>
    pane.sessionId ? [pane.sessionId] : [],
  );
}

export function countTerminalPanes(node: TerminalPaneNode): number {
  return node.kind === "leaf" ? 1 : countTerminalPanes(node.first) + countTerminalPanes(node.second);
}

/**
 * 把指定窗格拆成二分节点：新窗格作为 second（左右分屏在右、上下分屏在下）。
 * 目标窗格不存在时原样返回（调用方先用 find 校验）。
 */
export function splitTerminalPane(
  node: TerminalPaneNode,
  paneId: string,
  direction: TerminalSplitDirection,
  next: TerminalPaneLeaf,
  splitId = `split-${crypto.randomUUID()}`,
): TerminalPaneNode {
  if (node.kind === "leaf") {
    return node.id === paneId
      ? {
          kind: "split",
          id: splitId,
          direction,
          ratio: 0.5,
          first: node,
          second: next,
        }
      : node;
  }
  const inFirst = findTerminalPane(node.first, paneId);
  if (inFirst) {
    return {
      ...node,
      first: splitTerminalPane(node.first, paneId, direction, next, splitId),
    };
  }
  const inSecond = findTerminalPane(node.second, paneId);
  if (inSecond) {
    return {
      ...node,
      second: splitTerminalPane(node.second, paneId, direction, next, splitId),
    };
  }
  return node;
}

/**
 * 关闭指定窗格：父 split 折叠成剩下的兄弟；根 leaf 关闭返回 null
 * （调用方据此关标签/收起坞）。目标不存在时原样返回。
 */
export function closeTerminalPane(
  node: TerminalPaneNode,
  paneId: string,
): TerminalPaneNode | null {
  if (node.kind === "leaf") return node.id === paneId ? null : node;
  const first = closeTerminalPane(node.first, paneId);
  const second = closeTerminalPane(node.second, paneId);
  if (!first) return second;
  if (!second) return first;
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

export function setTerminalPaneSession(
  node: TerminalPaneNode,
  paneId: string,
  sessionId: string | null,
): TerminalPaneNode {
  if (node.kind === "leaf") {
    return node.id === paneId ? { ...node, sessionId } : node;
  }
  const first = setTerminalPaneSession(node.first, paneId, sessionId);
  const second = setTerminalPaneSession(node.second, paneId, sessionId);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

export function setTerminalSplitRatio(
  node: TerminalPaneNode,
  splitId: string,
  ratio: number,
): TerminalPaneNode {
  if (node.kind === "leaf") return node;
  if (node.id === splitId) return { ...node, ratio: clampRatio(ratio) };
  const first = setTerminalSplitRatio(node.first, splitId, ratio);
  const second = setTerminalSplitRatio(node.second, splitId, ratio);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

/** 水合/持久化校验：坏形状静默丢弃，返回 null 表示这条 shell 标签不可用 */
export function normalizeTerminalPaneNode(
  raw: unknown,
  depth = 0,
): TerminalPaneNode | null {
  if (!raw || typeof raw !== "object" || depth > 12) return null;
  const value = raw as Record<string, unknown>;
  if (value.kind === "leaf") {
    return typeof value.id === "string" && value.id.length > 0 && value.id.length <= 128
      ? {
          kind: "leaf",
          id: value.id,
          sessionId:
            typeof value.sessionId === "string" &&
            value.sessionId.length > 0 &&
            value.sessionId.length <= 256
              ? value.sessionId
              : null,
        }
      : null;
  }
  if (value.kind === "split") {
    const first = normalizeTerminalPaneNode(value.first, depth + 1);
    const second = normalizeTerminalPaneNode(value.second, depth + 1);
    if (!first || !second) return null;
    return {
      kind: "split",
      id:
        typeof value.id === "string" &&
        value.id.length > 0 &&
        value.id.length <= 128
          ? value.id
          : `split-${crypto.randomUUID()}`,
      direction: value.direction === "column" ? "column" : "row",
      ratio:
        typeof value.ratio === "number" && Number.isFinite(value.ratio)
          ? clampRatio(value.ratio)
          : 0.5,
      first,
      second,
    };
  }
  return null;
}
