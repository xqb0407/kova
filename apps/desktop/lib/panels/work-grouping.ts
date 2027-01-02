import type { PartState } from "@assistant-ui/react";

/**
 * 过程面的分组路径（`GroupedParts.groupBy` 的纯函数核心）。
 *
 * 一条消息里「思考 + 工具调用」按相邻关系归进 `group-work`，同一段过程只渲染
 * 一个工作块。两类特殊成员：
 * - 配对到工具行的 `data-image`（read 读图 / generate_image 成图）交给工具行
 *   展开区画，本层不渲染——但**必须留在 `group-work` 里**（返回 `["group-work"]`
 *   而不是空数组）：空路径会被分组库当成叶节点，把一段并行生图（工具 → 图 →
 *   工具 → 图）劈成好几个「已调用 N 个工具」块。
 * - 未配对的 `data-image` 走独立的 `group-images` 画廊。
 */
export type WorkGroupContext = {
  /** 答案面（不分组，正文/错误占位才渲染） */
  onlyAnswer: boolean;
  /** 过程面（答案面正文在这里只作断段占位，不渲染） */
  onlyProcess: boolean;
  /** 被设置隐藏的思考（「显示思考过程」关闭 / 非本轮首条思考） */
  hiddenReasoning: (part: PartState) => boolean;
  /** 过程叙述正文：过程面里属于这一集合的正文由 Markdown 渲染，其余正文不画 */
  processTexts: WeakSet<object> | null;
  /** 夹在连续 Task 之间的思考/空白正文（并入委派组，不断段） */
  delegationBridge: WeakSet<object>;
  /** 本轮 generate_image 调用的 toolCallId 集合（成图配对用） */
  generateImageCallIds: ReadonlySet<string>;
};

export type WorkGroupPath = readonly `group-${string}`[];

export function workPartGroupPath(
  part: PartState,
  ctx: WorkGroupContext,
): WorkGroupPath {
  if (
    !ctx.onlyAnswer &&
    part.type === "data" &&
    (part as { name?: string }).name === "image"
  ) {
    const d = (part as { data?: { toolName?: string; toolCallId?: string | null } }).data;
    if (d?.toolName === "read") return ["group-work"];
    const callId = d?.toolCallId;
    // 生图统一由「生成图片」工具行的展开区画一次：过程面/答案面都不再摊一份
    if (callId && ctx.generateImageCallIds.has(callId)) return ["group-work"];
    return ["group-images"];
  }
  // answer 面不分组：非正文 part 直接不渲染，分组容器会留下空标题
  if (ctx.onlyAnswer) return [];
  // 夹在连续 Task 之间的思考/空白正文：并进委派组，别让「思考完成」把每个
  // Task 拆成单子节点；空白正文本身不渲染，只是不能断组。
  if (ctx.delegationBridge.has(part)) {
    if (part.type === "reasoning") {
      return ctx.hiddenReasoning(part)
        ? ["group-work", "group-delegations"]
        : ["group-work", "group-delegations", "group-reasoning"];
    }
    return ["group-work", "group-delegations"];
  }
  // 工具间隙的空白正文（provider 常在 toolCall 前塞 "\n\n"）不算断段：它渲染
  // 不出任何东西，却会把一段过程劈成两个工作块。
  if (part.type === "text" && !(part.text ?? "").trim()) return ["group-work"];
  // 过程面里被跳过不画的答案面正文同样不能把前后两段工作拆成两个折叠组。
  if (
    ctx.onlyProcess &&
    part.type === "text" &&
    ctx.processTexts &&
    !ctx.processTexts.has(part)
  ) {
    return ["group-work"];
  }
  // 思考：仍是内层可折叠组，父路径并进 group-work——外层工作块收起时整块不挂载。
  if (part.type === "reasoning") {
    return ctx.hiddenReasoning(part)
      ? ["group-work"]
      : ["group-work", "group-reasoning"];
  }
  // Task 委派单独再分一层：连续投出的多个子智能体收进同一可折叠组。
  if (part.type === "tool-call" && part.toolName === "Task") {
    return ["group-work", "group-delegations"];
  }
  // 剩下的工具（含 generate_image）都归工作块
  if (part.type === "tool-call") return ["group-work"];
  return [];
}
