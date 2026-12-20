/**
 * Task 委派折叠 · 纯逻辑。
 *
 * GroupedParts 只合并「相邻且路径相同」的 part。模型连续派多个子智能体时，
 * 中间通常会夹 reasoning（消息里的「思考完成」）；如果只按相邻 part 分组，
 * 每个 Task 都会变成单子节点，折叠头不会出现。
 *
 * 这里找出「两个 Task 之间只隔着 reasoning / 空白正文」的中间 part，交给
 * 分组层并进同一个委派组。非空正文、其它工具、图片等仍是天然边界——
 * 跨过它们折叠会把正文/别的动作也藏起来，语义不对。
 */
export type DelegationGroupingPart = {
  type: string;
  toolName?: string;
  text?: string;
};

export function delegationBridgePartIndices(
  parts: readonly DelegationGroupingPart[],
): ReadonlySet<number> {
  const bridge = new Set<number>();
  let afterTask = false;
  let pending: number[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.type === "tool-call" && part.toolName === "Task") {
      // 第二个及之后的 Task：把上一个 Task 以来攒下的思考/空白正文并进组。
      if (afterTask) {
        for (const index of pending) bridge.add(index);
      }
      pending = [];
      afterTask = true;
      continue;
    }
    if (
      part.type === "reasoning" ||
      (part.type === "text" && !(part.text ?? "").trim())
    ) {
      if (afterTask) pending.push(i);
      continue;
    }
    // 非空正文或其它工具：结束当前连续委派段；前面攒的中间 part 不跨段并入。
    afterTask = false;
    pending = [];
  }

  return bridge;
}
