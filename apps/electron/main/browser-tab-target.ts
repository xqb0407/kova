/**
 * 浏览器工具的 tabId 定靶规则（纯函数，便于测试）。
 *
 * 背景：动作工具每个都带 tabId，而模型常见的 tabId 来自上一轮（面板重挂后
 * 标签换了 id）或干脆是编的。旧实现把这种情况与「guest 还没 attach」混为一谈，
 * 统一等满 PANEL_WAIT_MS(5s) 再报一句「call browser_tabs」——模型只能再跑一趟。
 *
 * 这里把三种情况分开：
 * - 已知标签：照常驱动（等待循环只用于「索引里有、guest 还没 attach」）。
 * - 未知 id + 会话里**只有一个**标签：直接用它（等价于省略 tabId），带说明返回。
 * - 未知 id + 多个/零个标签：立刻失败，错误里带上有效 id 列表。
 * - 索引还没同步（null）：无法判断，保持原来的等待行为。
 *
 * 多标签时故意不回退：未知 id 下「落到哪一页」纯属猜测，点错页面的代价
 * 高于多一轮往返（的 tabs.get 也选择显式失败而不是静默切）。
 */

export type BrowserTabTargetRow = {
  tabId: string;
  active: boolean;
  mounted: boolean;
};

export type BrowserTabTargetResult =
  /** requested 为空或在已知集合里：按原逻辑定靶 */
  | { kind: "ok" }
  /** 未知 id，但会话里恰好只有一个可用标签，直接落到它 */
  | { kind: "fallback"; tabId: string }
  /** 未知 id，且不止一个（或零个）可用标签：立刻失败并回传有效 id */
  | { kind: "unknown"; validIds: readonly string[] }
  /** 渲染端索引还没上报，无法判断：交给等待循环 */
  | { kind: "undetermined" };

/** 有效 id 列表最多回传给模型的条数（标签很多时别把错误文本撑爆） */
export const TAB_TARGET_VALID_ID_LIMIT = 10;

export function resolveBrowserTabTarget(
  requested: string,
  rows: readonly BrowserTabTargetRow[] | null,
): BrowserTabTargetResult {
  if (!requested) return { kind: "ok" };
  if (rows === null) return { kind: "undetermined" };
  if (rows.some((row) => row.tabId === requested)) return { kind: "ok" };
  // 只有会话里确实只有一个标签才敢回落（见文件头：多标签时“落到哪页”是猜测）
  if (rows.length === 1) return { kind: "fallback", tabId: rows[0]!.tabId };
  // 有效 id 按「已挂载优先」排序：模型挑第一个就能立即驱动
  const ordered = [...rows].sort((a, b) => Number(b.mounted) - Number(a.mounted));
  return {
    kind: "unknown",
    validIds: ordered.map((row) => row.tabId).slice(0, TAB_TARGET_VALID_ID_LIMIT),
  };
}

/** 未知 tabId 的统一口径：说清「不是这个会话的标签」并给出可用 id */
export function browserTabUnknownMessage(
  requested: string,
  validIds: readonly string[],
): string {
  const list =
    validIds.length > 0
      ? `Valid tab ids in this conversation: ${validIds.join(", ")}.`
      : "This conversation has no browser tabs yet; browser_navigate opens one.";
  return (
    `browser tab "${requested}" is not in this conversation. ${list} ` +
    "Omit tabId to target the active tab, or pass one of the ids above."
  );
}

/** 兜底说明拼进文本回程；图片信封（browser_shot）保持原样，不塞文本 */
export function withBrowserTabFallbackNote<T>(result: T, note: string): T {
  if (!note || !result || typeof result !== "object") return result;
  const output = (result as { output?: unknown }).output;
  if (typeof output !== "string") return result;
  return { ...(result as Record<string, unknown>), output: `${note}\n${output}` } as T;
}
